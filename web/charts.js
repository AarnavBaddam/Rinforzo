import { h, SOURCE } from './dom.js';

const nice = (max) => {
  const step = 10 ** Math.floor(Math.log10(max || 1));
  return [1, 1.5, 2, 3, 4, 5, 7.5, 10].map((m) => m * step).find((v) => v >= max) ?? max;
};
const median = (v) => { const s = [...v].sort((a, b) => a - b); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };

/** Redraw a chart to fit whatever width it is given. */
function fluid(draw, label) {
  const box = h('div', { class: 'plot', role: 'img', 'aria-label': label });
  let width = 0;
  new ResizeObserver(([entry]) => {
    const w = Math.round(entry.contentRect.width);
    if (w && w !== width) { width = w; box.replaceChildren(...draw(w, box)); }
  }).observe(box);
  return box;
}

/**
 * One dot per request. Requests are separate events with different prompts, so no line joins
 * them. A hollow dot is an estimate.
 */
export function dots(metrics, key, name) {
  const points = metrics.filter((m) => m[key]).slice(-80);
  if (!points.length) return h('p', { class: 'empty' }, 'No measurements yet.');
  const values = points.map((m) => m[key].value);
  const mid = median(values);
  return fluid((width, box) => {
    const H = 190, L = 40, R = 12, T = 12, B = 24;
    const top = nice(Math.max(...values) * 1.05);
    const x = (i) => L + (points.length === 1 ? (width - L - R) / 2 : 6 + (i / (points.length - 1)) * (width - L - R - 12));
    const y = (v) => T + (1 - v / top) * (H - T - B);
    const tip = h('div', { class: 'tip', hidden: true });
    const ring = h('circle', { r: 7.5, class: 'ring', visibility: 'hidden' });
    const move = (e) => {
      const px = e.clientX - svg.getBoundingClientRect().left;
      let best = 0;
      points.forEach((_, i) => { if (Math.abs(x(i) - px) < Math.abs(x(best) - px)) best = i; });
      const m = points[best];
      const cx = x(best);
      ring.setAttribute('cx', cx); ring.setAttribute('cy', y(m[key].value)); ring.setAttribute('visibility', 'visible');
      tip.hidden = false;
      tip.replaceChildren(
        h('strong', {}, `${m[key].source === 'estimated' ? '~' : ''}${m[key].value.toFixed(1)} tok/s`), h('span', {}, SOURCE[m[key].source]),
        h('span', {}, `${m.promptTokens ?? '?'} tokens in, ${m.outputTokens ?? '?'} out`),
        h('span', {}, `${new Date(m.ts).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })}${m.contended ? ', model was shared' : ''}`));
      const w = tip.offsetWidth;
      tip.style.left = `${Math.min(Math.max(cx - w / 2, 0), box.clientWidth - w)}px`;
      const above = y(m[key].value) - tip.offsetHeight - 14;
      tip.style.top = `${above >= 0 ? above : y(m[key].value) + 16}px`;
    };
    const leave = () => { tip.hidden = true; ring.setAttribute('visibility', 'hidden'); };
    const svg = h('svg', { viewBox: `0 0 ${width} ${H}`, width, height: H, onpointermove: move, onpointerleave: leave },
      [0, top / 2, top].map((v) => [h('line', { x1: L, x2: width - R, y1: y(v), y2: y(v), class: v ? 'grid' : 'axis' }), h('text', { x: L - 8, y: y(v) + 4, 'text-anchor': 'end' }, v >= 10_000 ? `${v / 1000}k` : v % 1 ? v.toFixed(1) : v)]),
      h('line', { x1: L, x2: width - R, y1: y(mid), y2: y(mid), class: 'mid' }),
      points.map((m, i) => h('circle', { cx: x(i), cy: y(m[key].value), r: 4.5, class: m[key].source === 'estimated' ? 'dot hollow' : 'dot' })),
      ring,
      h('text', { x: L, y: H - 6 }, points.length > 1 ? 'older' : ''), h('text', { x: width - R, y: H - 6, 'text-anchor': 'end' }, 'latest'));
    return [svg, tip];
  }, `${name}: ${points.length} requests, median ${mid.toFixed(1)} tokens per second`);
}

const VERDICT = { pass: ['good', 'Within the limit'], fail: ['bad', 'Over the limit'], inconclusive: ['unsure', 'Too noisy to say'] };
const METRIC = { decode: 'Write speed', prefill: 'Read speed', total: 'Total time' };

/** Slowdown of Rinforzo against curl: a range and its median, with the limit marked. */
export function comparison(report) {
  const { comparisons, thresholdPct } = report;
  const reach = Math.max(thresholdPct * 2, ...comparisons.flatMap((c) => c.intervalPct.map(Math.abs))) * 1.08;
  const at = (v) => `${((v + reach) / (2 * reach)) * 100}%`;
  return h('div', { class: 'compare' },
    comparisons.map((c) => {
      const [tone, label] = VERDICT[c.verdict];
      const [lo, hi] = c.intervalPct;
      return h('div', { class: 'compare-row', title: `95% range ${lo.toFixed(2)}% to ${hi.toFixed(2)}%` },
        h('span', { class: 'compare-name' }, METRIC[c.metric]),
        h('div', { class: 'compare-track' },
          h('i', { class: 'zero', style: { left: at(0) } }), h('i', { class: 'limit', style: { left: at(thresholdPct) } }),
          h('i', { class: 'range', style: { left: at(lo), width: `${((hi - lo) / (2 * reach)) * 100}%` } }), h('i', { class: 'point', style: { left: at(c.slowdownPct) } })),
        h('span', { class: 'compare-value' }, `${Math.abs(c.slowdownPct).toFixed(2)}% ${c.slowdownPct >= 0 ? 'slower' : 'faster'}`),
        h('span', { class: `verdict ${tone}` }, label));
    }),
    h('div', { class: 'compare-row compare-axis', 'aria-hidden': 'true' }, h('span'), h('div', { class: 'compare-track' },
      h('span', { style: { left: '0' } }, 'faster'), h('span', { style: { left: at(0) } }, 'same'), h('span', { style: { left: at(thresholdPct) }, class: 'limit-label' }, `${thresholdPct}% limit`), h('span', { style: { right: '0' } }, 'slower')), h('span'), h('span')));
}
