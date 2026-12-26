import { AGENT, ago, h, icon, until } from './dom.js';
import { leftOf, level, percent, windowsOf } from './limits.js';
import { MODEL_STATE, useModel } from './models.js';
import { activeLocal } from './names.js';
import { hasContent } from './paste.js';
import { cents, savedBy } from './savings.js';
import { latest } from './speed.js';
import { $, act, folder, go, part, state, threadList } from './state.js';
import { gauge, rowsIn } from './usage.js';
import { statusMark } from './work.js';

/** What the page for a new task shows under the message box. All of it is real, and a part with nothing to say is not there. */

export function paintStart() {
  const box = $('.start-more');
  if (!box) return;
  paintIdeas();
  const threads = threadList().slice(0, 5);
  const plans = state.limits.map((l) => [l.agent, windowsOf(l).toSorted((a, b) => leftOf(a) - leftOf(b))[0]]).filter(([, w]) => w);
  const model = activeLocal();
  const speed = latest('decodeTps');
  const saved = state.usage ? savedBy(rowsIn('month', 'local')) : null;
  const key = JSON.stringify([threads.map((t) => [t.id, t.title, t.last.state, ago(t.last.createdAt), t.last.asks?.length]), plans.map(([a, w]) => [a, w.used, w.resetsAt && until(w.resetsAt)]), model?.id, model?.name, model?.state, speed?.value, saved]);
  part(box, key, () => [recent(threads), h('div', { class: 'start-side' }, limits(plans), local(model, speed, saved))]);
}
const recent = (threads) => threads.length > 0 && h('section', { class: 'start-part' }, h('h2', {}, 'Pick up again'), threads.map((t) => h('button', { class: 'start-row', type: 'button', title: t.title, onclick: () => go(`#/thread/${t.id}`) },
  statusMark(t.last, false), h('span', {}, h('b', {}, t.title), h('small', {}, t.project ? folder(t.project) : 'No project')), h('time', {}, ago(t.last.createdAt)))));
const limits = (plans) => plans.length > 0 && h('section', { class: 'start-part' }, h('h2', {}, 'Plan limits'), plans.map(([a, w]) => h('button', { class: `start-row agent-${a}`, type: 'button', title: 'See all limits', onclick: () => go('#/usage') },
  h('i', { class: 'swatch' }), h('span', {}, h('b', {}, `${AGENT[a].name}, ${w.label.toLowerCase()}`), h('small', {}, w.resetsAt ? `Resets in ${until(w.resetsAt)}` : w.used > 0 ? 'Tightest limit now' : 'Nothing used yet'), gauge(w)), h('strong', { class: `${level(leftOf(w))}-text` }, `${percent(leftOf(w))} left`))));
function local(model, speed, saved) {
  if (!model || (model.state === 'off' && !model.start && saved === null && !speed)) return null;
  return h('section', { class: 'start-part' }, h('h2', {}, 'On this Mac'),
    h('div', { class: 'start-row agent-local' }, h('i', { class: 'swatch' }), h('span', {}, h('b', {}, model.name), h('small', {}, [MODEL_STATE[model.state], speed && `writes ${speed.source === 'estimated' ? '~' : ''}${speed.value.toFixed(0)} tokens a second`].filter(Boolean).join(', '))),
      model.state === 'off' && model.start ? h('button', { class: 'btn small', type: 'button', onclick: act(() => useModel(model.id)) }, 'Load') : h('button', { class: 'plain', type: 'button', title: 'Model speed', 'aria-label': 'Model speed', onclick: () => go('#/speed') }, icon('speed'))),
    saved !== null && h('button', { class: 'start-row', type: 'button', onclick: () => go('#/usage') }, icon('chart'), h('span', {}, h('b', {}, `You saved ${cents(saved)}`), h('small', {}, 'In 30 days, against OpenRouter’s prices'))));
}

/** A few ways to begin that fit the project and what agents may do in it. */
function ideas() {
  const d = state.draft;
  if (!d.project) return ['Help me plan a new project', 'Look something up on the web and sum it up', 'Explain the code I paste here'];
  const name = folder(d.project);
  const may = ['code', 'full'].includes(d.access);
  return [`Explain how ${name} works`, may ? `Find a bug in ${name} and fix it` : `Look for bugs in ${name}`, d.access === 'app' ? `Run ${name} and tell me what does not work` : may ? `Add the tests that ${name} misses most` : `What should I improve first in ${name}?`];
}
function paintIdeas() {
  const box = $('.ideas');
  if (!box) return;
  const d = state.draft;
  const list = ideas();
  part(box, list.join('\n'), () => list.map((text) => h('button', { class: 'btn', type: 'button', onclick: () => {
    const area = $('.composer textarea');
    area.value = text;
    area.dispatchEvent(new Event('input'));
    area.focus();
  } }, text)));
  // They would write over what is in the box, so they are there only while it is empty.
  box.classList.toggle('away', hasContent(d));
}
