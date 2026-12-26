import { h } from './dom.js';
import { $, kept } from './state.js';

/**
 * The edges of the sidebar and of the workspace, which can be dragged. A width is a CSS variable on the page, and
 * style.css holds it within bounds, so that it also stays right while the window changes size.
 */
const EDGES = {
  side: { label: 'Width of the sidebar', of: '.side', grows: 1, least: 200, most: () => Math.min(440, innerWidth - 420) },
  work: { label: 'Width of the workspace', of: '.work', grows: -1, least: 280, most: () => ($('.thread')?.clientWidth ?? innerWidth) - 340 },
};
const root = document.documentElement;
for (const name of Object.keys(EDGES)) { const w = Number(kept(`width-${name}`)); if (w > 0) root.style.setProperty(`--${name}`, `${w}px`); }

export function edge(name) {
  const { label, of, grows, least, most } = EDGES[name];
  const width = () => Math.round($(of)?.getBoundingClientRect().width ?? 0);
  const tell = () => { bar.setAttribute('aria-valuemin', least); bar.setAttribute('aria-valuemax', Math.max(least, Math.round(most()))); bar.setAttribute('aria-valuenow', width()); };
  const set = (w) => { root.style.setProperty(`--${name}`, `${Math.round(Math.max(least, Math.min(w, most())))}px`); tell(); };
  const save = () => kept(`width-${name}`, String(width()));
  let from = null;
  const end = () => { if (!from) return; from = null; root.classList.remove('resizing'); save(); };
  const bar = h('div', { class: `edge edge-${name}`, role: 'separator', tabindex: '0', 'aria-orientation': 'vertical', 'aria-label': label, title: 'Drag to change the width. Double-click to reset.',
    onpointerdown: (e) => { if (e.button) return; e.preventDefault(); bar.focus({ focusVisible: false }); bar.setPointerCapture(e.pointerId); from = { x: e.clientX, w: width() }; root.classList.add('resizing'); },
    onpointermove: (e) => { if (from) set(from.w + (e.clientX - from.x) * grows); },
    onpointerup: end, onpointercancel: end, onlostpointercapture: end,
    // The app moves its window by the page's top row, and this lies across it.
    onmousedown: (e) => e.stopPropagation(),
    ondblclick: () => { root.style.removeProperty(`--${name}`); kept(`width-${name}`, ''); tell(); },
    onkeydown: (e) => {
      const step = { ArrowLeft: -1, ArrowRight: 1 }[e.key];
      const to = step ? width() + step * grows * (e.shiftKey ? 64 : 16) : { Home: least, End: most() }[e.key];
      if (to === undefined) return;
      e.preventDefault();
      set(to);
      save();
    },
    onfocus: () => tell() });
  queueMicrotask(tell);
  return bar;
}
addEventListener('resize', () => { for (const [name, { of }] of Object.entries(EDGES)) { const w = $(of)?.getBoundingClientRect().width; if (w) $(`.edge-${name}`)?.setAttribute('aria-valuenow', Math.round(w)); } });
