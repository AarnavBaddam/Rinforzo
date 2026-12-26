import { h, money, when } from './dom.js';
import { api, state } from './state.js';

/** What the local models' tokens would have cost on OpenRouter. The server finds the rates, and each period is priced here from its own tokens. */

const STALE = 10 * 60_000;
let asking = null;
export function loadSavings(again = false) {
  if (!again && state.savings && Date.now() - state.savings.readAt < STALE) return Promise.resolve();
  asking ??= api('GET', '/api/savings').then((s) => { state.savings = { ...s, models: s.models ?? [], readAt: Date.now() }; }).finally(() => { asking = null; });
  return asking;
}
const number = (x) => typeof x === 'number' && Number.isFinite(x) && x >= 0;
/** What is known of a model on OpenRouter. Without rates there is no price: an amount nobody can explain is not shown. */
const priced = (model) => { const m = state.savings?.models.find((x) => x.model === model); return m?.rates && m.matched && number(m.rates.input) && number(m.rates.output) ? m : null; };

const cost = (r, { input, cached, output }) => ((r.input + r.written) * input + r.cached * (number(cached) ? cached : input) + r.output * output) / 1e6;
/** What these rows saved. Null when none of them has a price, so that nothing unknown is shown as nothing. */
export function savedBy(rows) {
  let usd = null;
  for (const r of rows) { const m = r.source === 'local' && priced(r.model); if (m) usd = (usd ?? 0) + cost(r, m.rates); }
  return usd;
}
export const cents = (usd) => (usd > 0 && usd < 0.01 ? 'less than a cent' : money(usd));
/** "You saved $1.20", or why there is no amount. */
export function savedText(rows) {
  const usd = savedBy(rows);
  if (usd !== null) return `You saved ${cents(usd)}`;
  if (!rows.some((r) => r.source === 'local')) return 'Not used';
  return state.savings ? 'No price to compare with' : 'Looking up prices…';
}

const kindOf = (m) => (m.matchKind === 'exact' || m.matchKind === 'chosen' ? '' : 'closest');
const rate = (n) => `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 4 })}`;
/** Each local model in a period: what it saved, and what that was worked out from. */
export function savingsPanel(rows, period) {
  const models = new Map();
  for (const r of rows) if (r.source === 'local') models.set(r.model, [...(models.get(r.model) ?? []), r]);
  if (!models.size) return null;
  const s = state.savings;
  const at = s?.at ? (s.at < 1e12 ? s.at * 1000 : s.at) : null;
  const all = savedBy(rows);
  const priceless = [...models.keys()].filter((m) => !priced(m)).length;
  return h('section', { class: 'panel pad savings', 'aria-label': 'What your local models saved' },
    h('div', { class: 'row spread' }, h('h3', {}, all === null ? 'Local models' : `You saved ${cents(all)} with local models`), h('span', { class: 'hint' }, period)),
    [...models].map(([model, own]) => {
      const m = priced(model);
      const usd = savedBy(own);
      return h('div', { class: 'saving agent-local' }, h('i', { class: 'swatch' }), h('div', {}, h('b', {}, own[0].name),
        !s ? h('p', {}, 'Looking up prices…')
          : m ? [h('p', {}, kindOf(m) ? 'Not on OpenRouter itself. The closest model there is ' : 'On OpenRouter as ', h('code', {}, m.matched), kindOf(m) ? ', so this is a rough comparison.' : '.'),
            h('p', { class: 'num' }, `For each million tokens: ${rate(m.rates.input)} in, ${number(m.rates.cached) ? `${rate(m.rates.cached)} from the cache, ` : ''}${rate(m.rates.output)} out.${number(m.rates.cached) ? '' : ' It lists no lower price for the cache.'}`)]
            : h('p', {}, 'No model on OpenRouter to compare it with, so there is no amount.')),
      h('strong', { class: 'num' }, usd === null ? '' : `You saved ${cents(usd)}`));
    }),
    s && h('p', { class: 'hint' }, all === null ? (s.source === 'unavailable' || s.source === 'fallback' ? 'OpenRouter’s prices could not be read just now.' : '')
      : `What the same tokens would have cost on OpenRouter${at ? `, at prices read ${when(at)}` : ''}.${priceless ? ` ${priceless === 1 ? 'One model has' : `${priceless} models have`} no price, and ${priceless === 1 ? 'is' : 'are'} not in the sum.` : ''} Electricity is not counted.`));
}
