import { SOURCE, count, duration, h, icon, when } from './dom.js';
import { comparison, dots } from './charts.js';
import { activeModel, MODEL_STATE, useModel } from './models.js';
import { act, api, go, state, ui } from './state.js';

/** The latest speed from a request long enough to time. A few tokens give a number that is mostly noise. */
const ENOUGH = { prefillTps: (m) => m.promptTokens - (m.cachedTokens ?? 0) >= 64, decodeTps: (m) => m.outputTokens >= 16 };
export const latest = (key) => {
  // Speeds of the model in use, not of whichever answered last.
  const own = state.metrics.filter((m) => m[key] && (!state.local?.ok || m.model === state.local.model));
  return (own.findLast(ENOUGH[key]) ?? own.at(-1))?.[key];
};

/** Before the first measurement: what is known about the model, and how to get a number. */
function notYet() {
  const m = activeModel();
  if (!m) return null;
  const { local } = state;
  const others = local.models.filter((x) => !x.active);
  const fact = (name, value) => value && h('div', { class: 'fact' }, h('span', {}, name), h('b', {}, value));
  const canRun = m.state !== 'off' || m.start;
  return h('section', { class: 'panel pad stack', 'aria-label': 'The model in use' },
    h('div', {}, h('h2', {}, `${m.name} has not been timed yet`), h('p', { class: 'hint' }, canRun ? 'Every answer it gives is timed, and shown here. A benchmark gives steadier numbers.' : 'Its server is not running. Start it yourself, or give Rinforzo the command that does.')),
    h('div', { class: 'two-facts' }, h('div', {}, fact('State', MODEL_STATE[m.state]), fact('Runs on', m.runtime), fact('Context window', local.contextSize && `${local.contextSize.toLocaleString()} tokens`)), h('div', {}, fact('This Mac', state.hardware), fact('Address', m.url.replace(/^https?:\/\//, '')), fact('Other models', others.length > 0 && others.map((x) => x.name).join(', ')))),
    h('div', { class: 'row' }, canRun && h('button', { class: 'btn', type: 'button', onclick: () => { Object.assign(state.drafts.get('new'), { mode: 'solo', agent: 'local' }); go('#/new'); } }, icon('chat'), 'Ask it something'),
      m.state === 'off' && m.start && h('button', { class: 'btn', type: 'button', onclick: act(() => useModel(m.id)) }, 'Load it now'), !canRun && h('button', { class: 'btn', type: 'button', onclick: () => go('#/settings/models') }, 'Local models')));
}

const benchForm = { size: 'medium', runs: null, compare: true };
export function speedPage() {
  const figure = (label, m, show) => {
    const [value, unit] = m ? show(m.value) : [];
    return h('div', { class: 'figure' }, h('span', { class: 'soft' }, label), h('strong', {}, m ? [`${m.source === 'estimated' ? '~' : ''}${value} `, h('small', {}, unit)] : h('small', {}, 'unavailable')), h('span', { class: 'source', title: m?.note }, m ? SOURCE[m.source] : ''));
  };
  const time = (ms) => (ms < 1000 ? [ms.toFixed(0), 'ms'] : [(ms / 1000).toFixed(1), 's']);
  const running = state.bench?.state === 'running';
  const report = running ? state.bench : state.lastBench;
  const rows = state.metrics.slice(-25).reverse();
  const ARM = { task: 'Task', bench: 'Benchmark', rinforzo: 'Compare, Rinforzo', direct: 'Compare, curl' };
  return h('div', { class: 'page' },
    h('header', { class: 'page-head' }, h('h1', {}, 'Model speed'), h('div', { class: 'facts' }, state.local?.ok ? [h('span', {}, state.local.model), h('span', {}, state.local.runtime), h('span', {}, state.hardware), state.local.sleeping && h('span', {}, 'Asleep, loads on first use')] : h('span', {}, `${activeModel()?.name ?? 'The local model'} is not loaded.`))),
    latest('prefillTps') || latest('decodeTps')
      ? h('section', { class: 'panel figures', 'aria-label': 'Latest request' }, figure('Read', latest('prefillTps'), (v) => [v.toFixed(0), 'tok/s']), figure('Write', latest('decodeTps'), (v) => [v.toFixed(1), 'tok/s']), figure('First token', state.metrics.findLast((m) => m.ttftMs)?.ttftMs, time))
      : notYet(),
    h('section', { class: 'panel pad stack' }, h('div', {}, h('h2', {}, 'Benchmark'), h('p', { class: 'hint' }, 'Repeats a fixed prompt with no cache. Comparing also sends the same request with plain curl, to show whether Rinforzo slows the model down.')),
      h('div', { class: 'bench-form' },
        h('label', { class: 'field' }, h('span', {}, 'Prompt'), h('select', { disabled: running, onchange: (e) => { benchForm.size = e.target.value; } }, [['short', 'Short, about 120 tokens'], ['medium', 'Medium, about 1,000 tokens'], ['long', 'Long, about 4,000 tokens']].map(([v, l]) => h('option', { value: v, selected: benchForm.size === v }, l)))),
        h('label', { class: 'field' }, h('span', {}, 'Runs'), h('input', { type: 'number', min: 2, max: 50, value: (benchForm.runs ??= state.config.bench.runs), disabled: running, onchange: (e) => { benchForm.runs = Math.min(Math.max(Math.round(+e.target.value) || state.config.bench.runs, 2), 50); e.target.value = benchForm.runs; } })),
        h('label', { class: 'switch', style: { paddingBottom: '8px' } }, h('input', { type: 'checkbox', checked: benchForm.compare, disabled: running, onchange: (e) => { benchForm.compare = e.target.checked; } }), h('b', {}, 'Compare')),
        running ? h('button', { class: 'btn danger', onclick: act(() => api('POST', '/api/bench/cancel')) }, icon('stop'), 'Stop') : h('button', { class: 'btn primary', disabled: !state.local?.ok && !activeModel()?.start, onclick: act(async () => { state.bench = await api('POST', '/api/bench', benchForm); ui.main(); }) }, 'Run')),
      running && h('div', { class: 'stack', style: { gap: '6px' } }, h('div', { class: 'progress' }, h('i', { style: { width: `${(report.done / report.total) * 100}%` } })), h('span', { class: 'hint num' }, report.done ? `${report.done} of ${report.total} requests` : 'Warming up')),
      report && benchResult(report)),
    state.metrics.length > 0 && h('div', { class: 'charts' }, [['prefillTps', 'Read speed'], ['decodeTps', 'Write speed']].map(([key, name]) => h('section', { class: 'panel pad' }, h('h2', {}, name), h('p', { class: 'hint' }, 'Tokens per second for each request. The dotted line is the median.'), dots(state.metrics, key, name)))),
    rows.length > 0 && h('section', { class: 'panel pad' }, h('h2', { style: { marginBottom: '8px' } }, 'Recent requests'), h('div', { class: 'scroll' }, h('table', { class: 'tight' },
      h('thead', {}, h('tr', {}, h('th', {}, 'Time'), h('th', {}, 'From'), h('th', { class: 'r' }, 'Read'), h('th', { class: 'r' }, 'Write'), h('th', {}, 'Source'), h('th', { class: 'r' }, 'In'), h('th', { class: 'r' }, 'Out'), h('th', { class: 'r' }, 'Total'), h('th', {}, 'Start'))),
      h('tbody', {}, rows.map((m) => h('tr', {}, h('td', { class: 'num' }, when(m.ts)), h('td', {}, ARM[m.arm]), h('td', { class: 'r', title: m.prefillTps?.note }, m.prefillTps?.value.toFixed(0) ?? 'n/a'), h('td', { class: 'r', title: m.decodeTps?.note }, m.decodeTps?.value.toFixed(1) ?? 'n/a'),
        h('td', {}, [...new Set([m.prefillTps?.source, m.decodeTps?.source].filter(Boolean))].map((s) => SOURCE[s]).join(', ') || 'n/a'), h('td', { class: 'r' }, count(m.promptTokens)), h('td', { class: 'r' }, count(m.outputTokens)), h('td', { class: 'r' }, duration(m.totalMs)), h('td', {}, `${m.start}${m.contended ? ', shared' : ''}`))))))));
}
function benchResult(r) {
  if (r.state === 'failed' && !r.done) return h('div', { class: 'notice bad' }, icon('warn'), r.error);
  if (!r.decode) return '';
  const part = (label, s, unit, source) => s && h('span', {}, `${label} `, h('b', {}, `${source === 'estimated' ? '~' : ''}${s.median.toFixed(1)} ${unit}`), ` (middle half ${s.q1.toFixed(1)} to ${s.q3.toFixed(1)}${source === 'client' || source === 'estimated' ? `, ${SOURCE[source]}` : ''})`);
  return h('div', {}, h('div', { class: 'facts' }, h('span', {}, `${r.state === 'running' ? 'So far' : when(r.ts)}: ${r.decode.n} runs, ${r.size} prompt`), part('Read', r.prefill, 'tok/s', r.sources?.prefill), part('Write', r.decode, 'tok/s', r.sources?.decode)),
    r.comparisons.length > 0 && comparison(r),
    r.verdict === 'inconclusive' && r.state === 'done' && h('p', { class: 'hint', style: { marginTop: '8px' } }, 'The spread between runs is wider than the limit, so this cannot say either way. More runs narrow it.'),
    r.state === 'failed' && h('div', { class: 'notice bad', style: { marginTop: '10px' } }, icon('warn'), r.error), r.notes.map((n) => h('div', { class: 'notice warn', style: { marginTop: '10px' } }, icon('warn'), n)));
}
