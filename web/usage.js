import { AGENTS, h, icon, money, tokens, until, when, spinner } from './dom.js';
import { leftOf, level, moment, percent, windowsOf } from './limits.js';
import { SHORT } from './names.js';
import { cents, loadSavings, savedBy, savedText, savingsPanel } from './savings.js';
import { $, act, api, go, kept, state, ui } from './state.js';
import { askCodexReset, claudeResetButton, claudeResetVisible, resetsLine } from './resets.js';

/** How much of each plan is left, and what was used: by day, by AI and by model, in tokens and at API prices. */

const LONG = { all: 'All', claude: 'Claude', codex: 'Codex (ChatGPT)', local: 'Local models' };
const PLAN = { claude: 'Claude', codex: 'Codex and ChatGPT' };

// --- Limits ---

export function gauge(w, timed) {
  const left = leftOf(w);
  const used = Math.min(1, Math.max(0, w.used));
  const time = timed && w.resetsAt && w.minutes ? Math.min(1, Math.max(0, (w.resetsAt - Date.now()) / (w.minutes * 60_000))) : null;
  return h('span', { class: `gauge ${level(left)}` }, used > 0 && h('i', { style: { width: `${used * 100}%` } }), time !== null && h('i', { class: 'time', style: { left: `${time * 100}%` }, title: `${percent(time)} of the time is left` }));
}
/** The same in small, always in view beside the conversations. */
export function sideLimits() {
  const rows = state.limits.flatMap((l) => windowsOf(l).map((w) => ({ ...w, agent: l.agent })));
  return rows.length > 0 && h('button', { class: 'side-limits', 'aria-label': 'Plan limits', onclick: () => go('#/usage') }, rows.map((w) => h('span', { class: `side-limit agent-${w.agent}`, title: w.resetsAt ? `Resets ${moment(w.resetsAt)}` : '' },
    h('i', { class: 'swatch' }), h('span', {}, `${SHORT[w.agent]} ${w.label.toLowerCase()}`), h('b', { class: `${level(leftOf(w))}-text` }, `${percent(leftOf(w))} left`), gauge(w))));
}
function pace(w) {
  if (w.used >= 1) return 'Used up.';
  if (!w.resetsAt || !w.minutes || w.used <= 0) return '';
  const whole = w.minutes * 60_000;
  const gone = whole - (w.resetsAt - Date.now());
  // Too early to tell anything from.
  if (gone < whole * 0.05) return '';
  const end = w.used / (gone / whole);
  return end <= 1 ? `At this pace, about ${percent(1 - end)} will be left then.` : `At this pace it runs out in about ${until(Date.now() + ((1 - w.used) / w.used) * gone)}.`;
}
const limitCard = (agent) => {
  const l = state.limits.find((x) => x.agent === agent);
  const windows = l ? windowsOf(l) : [];
  return h('section', { class: `panel pad limit-card agent-${agent}` }, h('h3', { class: 'row' }, h('i', { class: 'swatch' }), PLAN[agent], h('span', { class: 'soft' }, l?.plan ?? state.agents?.[agent]?.plan ?? '')),
    windows.map((w) => h('div', { class: 'limit' }, h('div', { class: 'row' }, h('span', {}, w.label), h('b', { class: `${level(leftOf(w))}-text` }, `${percent(leftOf(w))} left`)), gauge(w, true),
      h('p', { title: w.resetsAt ? moment(w.resetsAt) : '' }, w.resetsAt ? `Resets in ${until(w.resetsAt)}, ${moment(w.resetsAt)}. ` : w.used > 0 ? 'When it resets is not known. ' : 'Nothing used since it reset. ', pace(w)))),
    !windows.length && h('p', { class: 'soft' }, l ? l.note ?? 'No limits reported.' : h('span', { class: 'row' }, spinner(), 'Asking…')),
    agent === 'codex' && resetsLine(l?.resets) && h('div', { class: 'row' }, h('span', { class: l?.resets?.count ? '' : 'soft' }, resetsLine(l.resets)), l?.resets?.count > 0 && h('button', { class: 'btn small', type: 'button', onclick: () => askCodexReset() }, 'Use a reset')),
    agent === 'claude' && claudeResetVisible(l) && h('div', { class: 'row', style: { flexWrap: 'wrap' } }, h('p', { class: 'soft' }, 'Got a limit reset from Anthropic? Use it on claude.ai.'), claudeResetButton()));
};
export function paintLimits() { $('.limit-cards')?.replaceChildren(...['claude', 'codex'].map(limitCard)); }

// --- Tokens ---

const RANGES = { day: ['Past 24 hours', 0], week: ['7 days', 7], month: ['30 days', 30], quarter: ['90 days', 90] };
const view = { who: 'all', range: 'month', by: 'tokens', table: false };
try { Object.assign(view, JSON.parse(kept('usage') ?? '{}')); } catch { /* as it was */ }
const set = (change) => { Object.assign(view, change); kept('usage', JSON.stringify(view)); paintTokens(); };

const HOUR = 3_600_000;
const total = (r) => r.input + r.cached + r.written + r.output;
const add = (rows, of) => rows.reduce((n, r) => n + (of(r) ?? 0), 0);
/** At API prices, of the AIs that have a bill to compare with. A local model has none, and what it saved is never part of this. */
const api$ = (rows) => add(rows, (r) => (r.source === 'local' ? 0 : r.usd));
const hasLocal = (rows) => rows.some((r) => r.source === 'local');
const hasCloud = (rows) => rows.some((r) => r.source !== 'local');
const dayKey = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
/** The days or hours of a range, oldest first, as [key, name, short name]. */
function steps(range) {
  const n = RANGES[range][1];
  // The oldest hour is only partly inside the last 24.
  if (!n) { const now = Math.floor(Date.now() / HOUR) * HOUR; return Array.from({ length: 25 }, (_, i) => { const d = new Date(now - (24 - i) * HOUR); return [d.getTime(), `${d.toLocaleDateString([], { weekday: 'short' })}, ${d.toLocaleTimeString([], { hour: 'numeric' })}`, d.toLocaleTimeString([], { hour: 'numeric' })]; }); }
  return Array.from({ length: n }, (_, i) => { const d = new Date(); d.setHours(12, 0, 0, 0); d.setDate(d.getDate() - (n - 1 - i)); return [dayKey(d), d.toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' }), d.toLocaleDateString([], n === 7 ? { weekday: 'short' } : { month: 'short', day: 'numeric' })]; });
}
export const rowsIn = (range, who = view.who) => {
  const { days, hours } = state.usage;
  const first = RANGES[range][1] ? steps(range)[0][0] : 0;
  return (first ? days.filter((r) => r.at >= first) : hours).filter((r) => who === 'all' || r.source === who);
};
const radios = (label, options, now, pick) => h('div', { class: 'segment', role: 'radiogroup', 'aria-label': label }, options.map(([key, name, mark]) => h('button', { type: 'button', role: 'radio', class: mark ? `agent-${mark}` : '', 'aria-checked': String(now === key), onclick: () => pick(key) }, mark && h('i', { class: 'swatch' }), name)));

export function usagePage() {
  queueMicrotask(() => { paintLimits(); paintTokens(); });
  return h('div', { class: 'page usage' },
    h('header', { class: 'page-head' }, h('h1', {}, 'Usage'), h('div', { class: 'row' }, h('span', { class: 'read-at' }), h('button', { class: 'plain', title: 'Read again', 'aria-label': 'Read again', onclick: act(async () => { const [limits, usage] = await Promise.all([api('POST', '/api/limits'), api('POST', '/api/usage')]); state.limits = limits; state.usage = usage; paintLimits(); paintTokens(); await loadSavings(true).then(paintTokens); }) }, icon('again')))),
    h('section', {}, h('div', { class: 'row spread' }, h('h2', {}, 'Plan limits'), h('span', { class: 'hint' }, 'The line on a bar marks the time left')), h('div', { class: 'limit-cards' })),
    h('section', { class: 'spent' }));
}
function paintTokens() {
  const box = $('.usage .spent');
  if (!box) return;
  const at = $('.read-at');
  const read = Math.max(0, ...state.limits.map((l) => l.at));
  at.textContent = state.usage?.scanning ? 'Counting…' : read ? `Updated ${when(read)}` : '';
  if (!state.usage) { box.replaceChildren(h('div', { class: 'empty' }, spinner())); return; }
  const { history, prices, since, error } = state.usage;
  const rows = rowsIn(view.range);
  const saved = add(rows, (r) => r.saved);
  const start = AGENTS.filter((a) => since[a] && (view.who === 'all' || view.who === a)).map((a) => since[a]);
  const link = (url, name) => h('a', { href: url, target: '_blank', rel: 'noreferrer noopener' }, name);
  box.replaceChildren(...[
    h('div', { class: 'usage-bar' }, h('h2', {}, 'Tokens used'), radios('Which AI', [['all', LONG.all], ...AGENTS.map((a) => [a, LONG[a], a])], view.who, (who) => set({ who }))),
    !history && h('div', { class: 'panel pad offer', style: { marginBottom: '12px' } }, h('div', {}, h('b', {}, 'Count what you use outside Rinforzo too?'), h('p', {}, 'Claude Code and Codex keep logs on this Mac. Rinforzo can add up their token counts. It keeps counts, model names and times, no text, and sends nothing anywhere.')),
      h('button', { class: 'btn primary', onclick: act(async () => { state.config = await api('PATCH', '/api/config', { countHistory: true }); await loadUsage(); }) }, 'Count them')),
    h('div', { class: 'ranges', role: 'radiogroup', 'aria-label': 'Period' }, Object.entries(RANGES).map(([key, [name]]) => {
      const own = rowsIn(key);
      return h('button', { class: 'range-tile', type: 'button', role: 'radio', 'aria-checked': String(view.range === key), onclick: () => set({ range: key }) }, h('span', {}, name), h('strong', {}, tokens(add(own, total))), view.who !== 'local' && h('small', {}, `${money(api$(own))} at API prices`),
        (view.who === 'local' || (view.who === 'all' && savedBy(own) !== null)) && h('small', { class: 'saved' }, `${savedText(own)}${view.who === 'all' ? ' with local models' : ''}`));
    })),
    h('div', { class: 'panel pad', style: { marginTop: '12px' } },
      h('div', { class: 'row spread' }, h('h3', {}, `${view.by === 'tokens' ? 'Tokens' : view.who === 'local' ? 'What you saved' : 'API price'} per ${view.range === 'day' ? 'hour' : 'day'}`),
        h('div', { class: 'row' }, radios('Show', [['tokens', 'Tokens'], ['usd', view.who === 'local' ? 'Saved' : 'API price']], view.by, (by) => set({ by })), h('button', { class: 'plain', 'aria-pressed': String(view.table), title: view.table ? 'Show as a chart' : 'Show as a table', 'aria-label': 'Show as a table', onclick: () => set({ table: !view.table }) }, icon('table')))),
      view.table ? byTime(rows) : bars(rows), legend(rows),
      view.by === 'usd' && view.who === 'all' && hasLocal(rows) && h('p', { class: 'hint', style: { marginTop: '8px' } }, `${view.table ? 'The total leaves out' : 'The bars leave out'} local models, which have no API bill. What they saved is shown apart.`)),
    rows.length > 0 && h('div', { class: 'panel scroll', style: { marginTop: '12px' } }, byModel(rows)),
    savingsPanel(rows, RANGES[view.range][0]),
    h('div', { class: 'fine', style: { marginTop: '16px' } },
      error && h('p', { class: 'bad' }, error),
      saved > 0.005 && h('p', {}, `Without caching, the same work would have cost about ${money(saved)} more.`),
      view.who !== 'local' && h('p', {}, 'API prices show what these tokens would cost at the standard rates of ', link(prices.sources.claude, 'Anthropic'), ' and ', link(prices.sources.codex, 'OpenAI'), `, as of ${new Date(`${prices.date}T12:00`).toLocaleDateString([], { month: 'long', day: 'numeric', year: 'numeric' })}. They are an estimate and not a bill: a plan costs the same however much you use.`),
      h('p', {}, `${history ? 'Counts work in Rinforzo, and all of Claude Code and Codex on this Mac' : 'Counts work in Rinforzo'}${start.length ? `, since ${new Date(Math.min(...start)).toLocaleDateString([], { month: 'long', day: 'numeric' })}` : ''}. Chats in the ChatGPT and Claude apps and websites, other computers, and local models used outside Rinforzo are not included.`)),
  ].filter(Boolean));
}
/** Who is what colour, and how much of it was theirs. */
function legend(rows) {
  const who = view.who === 'all' ? AGENTS : [view.who];
  return h('div', { class: 'legend' }, who.map((a) => { const own = rows.filter((r) => r.source === a); return h('span', { class: `agent-${a}` }, h('i', { class: 'swatch' }), LONG[a], h('b', {}, tokens(add(own, total))), a === 'local' ? own.length > 0 && h('span', { class: 'hint' }, savedText(own).toLowerCase()) : h('span', { class: 'hint' }, `${money(api$(own))} at API prices`)); }));
}
/** What a bar or a cell counts. Prices are what an API would charge, and for local models alone what they saved. The two are never added up. */
const value = (r) => (view.by === 'tokens' ? total(r) : r.source !== 'local' ? r.usd ?? 0 : view.who === 'local' ? savedBy([r]) ?? 0 : 0);
const shown = (n) => (view.by === 'tokens' ? tokens(n) : money(n));
/** Round steps for the scale: 1, 2, 2.5 or 5 of something. */
function scale(max) {
  if (max <= 0) return [];
  const raw = max / 4;
  const ten = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((x) => x * ten).find((x) => x >= raw);
  return Array.from({ length: Math.ceil(max / step - 1e-9) + 1 }, (_, i) => i * step);
}
/** As many digits as the steps of the scale need to tell them apart. */
function mark(n, step) {
  if (view.by === 'tokens') return tokens(n);
  const digits = [0, 2, 3, 4, 5].find((d) => Math.abs(step * 10 ** d - Math.round(step * 10 ** d)) < 1e-9) ?? 6;
  return `$${n.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits })}`;
}
/** An amount with what it means: a price for the AIs with an API, a saving for local models, both when there are both. */
const worth = (rows) => [hasCloud(rows) && `${money(api$(rows))} at API prices`, hasLocal(rows) && (savedBy(rows) === null ? !hasCloud(rows) && 'no price to compare with' : `saved ${cents(savedBy(rows))}`)].filter(Boolean).join(', ');
function bars(rows) {
  const by = new Map();
  for (const r of rows) by.set(r.at, [...(by.get(r.at) ?? []), r]);
  const list = steps(view.range);
  const lines = scale(Math.max(0, ...list.map(([key]) => add(by.get(key) ?? [], value))));
  if (!lines.length) return h('div', { class: 'empty' }, state.usage.scanning ? 'Counting…' : rows.length && view.by === 'usd' ? (view.who === 'local' ? savedText(rows) : 'Nothing with an API price in this time.') : 'Nothing used in this time.');
  const top = lines.at(-1);
  // Names under the bars, as many as there is room for.
  const every = Math.ceil(list.length / (view.range === 'week' ? 7 : 6));
  const box = h('div', { class: 'bars' });
  const hide = () => box.querySelector('.tip')?.remove();
  const tip = (i, column) => {
    hide();
    const own = by.get(list[i][0]) ?? [];
    const line = (name, n, mark) => h('div', { class: `row ${mark ? `agent-${mark}` : ''}` }, h('span', {}, mark && h('i', { class: 'swatch' }), name), h('b', {}, n));
    const el = h('div', { class: 'tip', role: 'status' }, h('b', {}, list[i][1]),
      view.who === 'all' ? AGENTS.map((a) => [a, own.filter((r) => r.source === a)]).filter(([, x]) => x.length).map(([a, x]) => line(SHORT[a], `${tokens(add(x, total))}, ${worth(x)}`, a))
        : [['New input', 'input'], ['Cache read', 'cached'], ['Cache written', 'written'], ['Output', 'output']].map(([name, k]) => [name, add(own, (r) => r[k])]).filter(([, n]) => n).map(([name, n]) => line(name, tokens(n))),
      own.length ? line('Total', `${tokens(add(own, total))}, ${worth(own)}`) : h('span', {}, 'Nothing used'));
    box.append(el);
    // Beside the bar, on the side with more room.
    const right = column.offsetLeft + column.offsetWidth;
    el.style.left = `${column.offsetLeft > box.offsetWidth - right ? Math.max(column.offsetLeft - el.offsetWidth - 8, -44) : right + 8}px`;
  };
  box.append(...lines.map((n) => h('div', { class: 'line', style: { bottom: `${(n / top) * 100}%` } }, h('span', {}, mark(n, lines[1])))),
    h('div', { class: 'columns', onpointerleave: hide, onkeydown: (e) => { const to = { ArrowLeft: 'previousElementSibling', ArrowRight: 'nextElementSibling' }[e.key]; if (to && document.activeElement[to]) { e.preventDefault(); document.activeElement[to].focus(); } } },
      list.map(([key, name, short], i) => {
        const own = by.get(key) ?? [];
        const parts = AGENTS.toReversed().map((a) => [a, add(own.filter((r) => r.source === a), value)]).filter(([, n]) => n > 0);
        return h('button', { class: 'column', type: 'button', tabindex: i === list.length - 1 ? '0' : '-1', 'aria-label': `${name}: ${tokens(add(own, total))} tokens${own.length ? `, ${worth(own)}` : ''}`, onpointerenter: (e) => tip(i, e.currentTarget), onfocus: (e) => tip(i, e.currentTarget), onblur: hide },
          parts.map(([a, n]) => h('i', { class: `agent-${a}`, style: { height: `${(n / top) * 100}%` } })), (list.length - 1 - i) % every === 0 && h('span', { class: 'day' }, short));
      })));
  return box;
}
function byTime(rows) {
  const who = view.who === 'all' ? AGENTS : [view.who];
  const list = steps(view.range).toReversed().map(([key, name]) => [name, rows.filter((r) => r.at === key)]).filter(([, own]) => own.length);
  return h('div', { class: 'scroll', style: { margin: '10px 0 14px' } }, list.length ? h('table', { class: 'usage-table' }, h('thead', {}, h('tr', {}, h('th', {}, view.range === 'day' ? 'Hour' : 'Day'), who.map((a) => h('th', { class: 'r' }, `${LONG[a]}${view.by === 'usd' && a === 'local' ? ', saved' : ''}`)), view.who === 'all' && h('th', { class: 'r' }, view.by === 'usd' ? 'Total at API prices' : 'Total'))),
    h('tbody', {}, list.map(([name, own]) => h('tr', {}, h('td', {}, name), who.map((a) => { const x = own.filter((r) => r.source === a); return h('td', { class: 'r' }, view.by === 'usd' && a === 'local' ? (x.length && savedBy(x) === null ? 'No price' : money(savedBy(x) ?? 0)) : shown(add(x, value))); }), view.who === 'all' && h('td', { class: 'r' }, shown(add(own, value))))))) : h('div', { class: 'empty' }, 'Nothing used in this time.'));
}
function byModel(rows) {
  const models = new Map();
  for (const r of rows) { const key = `${r.source}/${r.model}`; models.set(key, [...(models.get(key) ?? []), r]); }
  const list = [...models.values()].sort((a, b) => add(b, total) - add(a, total));
  const cells = (own) => [...['input', 'written', 'cached', 'output'].map((k) => h('td', { class: 'r' }, tokens(add(own, (r) => r[k])))), h('td', { class: 'r' }, h('b', {}, tokens(add(own, total))))];
  const cost = (own) => (own[0].source === 'local' ? h('span', { class: savedBy(own) === null ? 'hint' : 'saved' }, savedText(own)) : own.every((r) => r.usd === null) ? h('span', { class: 'hint' }, 'No price listed') : money(api$(own)));
  return h('table', { class: 'usage-table' }, h('thead', {}, h('tr', {}, h('th', {}, 'Model'), ['New input', 'Cache written', 'Cache read', 'Output', 'Total', view.who === 'local' ? 'Saved' : 'At API prices'].map((name) => h('th', { class: 'r' }, name)))),
    h('tbody', {}, list.map((own) => h('tr', {}, h('td', {}, h('span', { class: `row agent-${own[0].source}` }, h('i', { class: 'swatch' }), own[0].name)), cells(own), h('td', { class: 'r' }, cost(own))))),
    list.length > 1 && h('tfoot', {}, h('tr', {}, h('td', {}, 'Total'), cells(rows), h('td', { class: 'r' }, hasCloud(rows) && h('div', {}, money(api$(rows))), hasLocal(rows) && savedBy(rows) !== null && h('div', { class: 'saved' }, `You saved ${cents(savedBy(rows))}`)))));
}

let asking = null;
/** Fetch the counts again. News comes with every finished request, so several share one trip. */
export function loadUsage() {
  asking ??= (async () => { state.usage = await api('GET', '/api/usage'); paintTokens(); ui.start?.(); void savings(); })().finally(() => { asking = null; });
  return asking;
}
/** Prices come from the internet and may take a while, so the counts do not wait for them. A model used for the first time has to be looked up. */
async function savings() {
  const local = state.usage?.days.filter((r) => r.source === 'local') ?? [];
  if (!local.length) return;
  const unknown = state.savings && local.some((r) => !state.savings.models.some((m) => m.model === r.model)) && Date.now() - state.savings.readAt > 60_000;
  try { await loadSavings(unknown); } catch { state.savings ??= { models: [], source: 'unavailable', at: null, readAt: Date.now() }; }
  paintTokens();
  ui.start?.();
}
let soon = null;
export function usageNews() {
  if (!['usage', 'new'].includes(state.view.name)) { state.usage = null; return; }
  soon ??= setTimeout(() => { soon = null; loadUsage().catch(() => {}); }, 700);
}
