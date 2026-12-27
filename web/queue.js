import { h, icon } from './dom.js';
import { editText, pastedIn, rememberPasted } from './paste.js';
import { $, act, api, isOver, part, rootOf, state, ui } from './state.js';

/**
 * Messages written while the agents still work. The server keeps them and sends them, one after the other, so they also go
 * out with no window open. Send now hands one to the agent at work instead: it stays here, marked, until it has arrived, and
 * the conversation then shows it at its place in the steps (a `told` event). What this page expects of the server:
 *
 *   GET /api/state  has  queue: { items: [{ id, threadId, prompt, sending?, ask? }], paused: { [threadId]: { reason, error? } } }
 *     items are in the order they will be sent, but one with `sending` goes ahead of the others; reason is 'stopped', 'failed', 'restarted', 'blocked' or 'limit'. No `queue` there means that
 *     this server cannot queue, and the page then does without.
 *   { type: 'queue', queue }                  the same, over /api/events, after every change
 *   POST   /api/queue        a run request with `continues`; answers with the item. With `ask: true` it is a question for the
 *     agent at work, which answers it at its next step. When it arrives there is a `told` event with `ask: true`, and when it
 *     is answered a `replied` event with the question ids.
 *   PATCH  /api/queue/:id    { prompt }
 *   DELETE /api/queue/:id
 *   POST   /api/queue/:id/now                 to the agent at work, at its next step, or else as the next message at once
 *   POST   /api/queue/:id/move   { to }       its new place among those of its conversation, from 0
 *   POST   /api/queue/resume     { threadId } go on after a pause, with the next one at once
 */

const WHY = { stopped: 'You stopped the last message.', failed: 'The last message failed.', restarted: 'Secondo was restarted.', limit: 'They go out once the plan’s limit has reset.' };
export const canQueue = () => state.queue !== null;
const mine = () => (state.thread && state.queue ? state.queue.items.filter((i) => i.threadId === state.thread.id) : []);

/** Where long pasted text is in what waits. A message gets a new id when it is sent, so it is found again by its words. */
const spans = new Map();
export function gotQueue(queue) {
  state.queue = queue && Array.isArray(queue.items) ? { items: queue.items, paused: queue.paused ?? {} } : null;
  for (const i of state.queue?.items ?? []) { const found = pastedIn(i); if (found.length) spans.set(i.prompt, found); }
  paintQueue();
  ui.paintQuick?.();
}
/** Put a message in line. Fails without having taken anything away. */
export async function enqueue(request, parts) {
  const item = await api('POST', '/api/queue', request);
  if (parts.length) { spans.set(item.prompt, parts); rememberPasted(item.id, item.prompt, parts); }
}
/** One of these has been sent, as this task. */
export function wasQueued(task) {
  const found = spans.get(task.prompt);
  if (!found) return;
  spans.delete(task.prompt);
  rememberPasted(task.id, task.prompt, found);
}

let pressed = null;
const oneLine = (text) => text.replace(/\s+/g, ' ').trim().slice(0, 300);
export function paintQueue() {
  const box = $('.composer .queue');
  if (!box) return;
  const items = mine();
  const paused = items.some((i) => !i.sending) ? state.queue.paused[state.thread.id] : null;
  const last = state.thread?.runs.at(-1);
  const busy = Boolean(last && !isOver(rootOf(last)));
  const scrolled = box.querySelector('ol')?.scrollTop ?? 0;
  const key = JSON.stringify([items.map((i) => [i.id, i.prompt, i.sending, i.ask]), paused, paused && busy]);
  if (box.dataset.key === key) return;
  // The words that took the place of a pressed button hold its focus, also when something else here changes.
  pressed ??= box.contains(document.activeElement) && document.activeElement.classList.contains('arrives') ? document.activeElement.dataset.does : null;
  const going = items.filter((i) => i.sending).length;
  const left = items.length - going;
  part(box, key, () => items.length > 0 && [
    h('div', { class: `queue-head ${paused ? 'paused' : ''}`, role: 'status' }, icon(paused ? 'warn' : 'clock'),
      paused ? h('span', {}, h('b', {}, `Paused, ${left} waiting. `), WHY[paused.reason] ?? paused.error ?? 'Sending has stopped.') : h('span', {}, going > 0 && h('b', {}, `${going} on ${going === 1 ? 'its' : 'their'} way. `), left > 0 && [h('b', {}, `${left} waiting. `), left === 1 ? 'Sent when this one is done.' : 'Sent one after the other.']),
      paused && h('button', { class: 'btn small', type: 'button', disabled: busy, title: busy ? 'It is still working' : 'Send the first one now, and go on with the others after it', onclick: act(() => api('POST', '/api/queue/resume', { threadId: state.thread.id })) }, 'Send next')),
    h('ol', { 'aria-label': 'Messages that wait' }, items.map((item, i) => {
      const words = oneLine(item.prompt);
      const does = (what, glyph, name, run, off = false) => h('button', { class: 'plain', type: 'button', title: name, 'aria-label': `${name}: ${words.slice(0, 60)}`, 'data-does': `${what}/${item.id}`, disabled: off, onclick: (e) => { pressed = e.detail ? null : `${what}/${item.id}`; void act(run)(e); } }, icon(glyph));
      const move = (to) => () => api('POST', `/api/queue/${item.id}/move`, { to });
      return h('li', {}, h('span', { class: 'place' }, i + 1), h('span', { class: 'words', title: item.prompt.slice(0, 1200) }, words), item.sending ? h('div', {},
        item.ask && h('span', { class: 'ask-label' }, 'Question'),
        h('span', { class: 'arrives', tabindex: -1, 'data-does': `now/${item.id}`, title: 'The agent gets it with the result of what it is doing now. If it finishes first, this goes out as the next message.' }, item.ask ? 'Answered at its next step' : 'Arrives at its next step'),
        does('remove', 'cross', 'Take it back', () => api('DELETE', `/api/queue/${item.id}`))) : h('div', {},
        item.ask && h('span', { class: 'ask-label' }, 'Question'),
        h('button', { class: 'btn small now', type: 'button', title: 'Reaches the agent at its next step, without stopping its work. If nothing is running, it is sent at once.', 'aria-label': `Send now: ${words.slice(0, 60)}`, 'data-does': `now/${item.id}`, onclick: (e) => { pressed = e.detail ? null : `now/${item.id}`; void act(() => api('POST', `/api/queue/${item.id}/now`))(e); } }, 'Send now'),
        does('up', 'up', 'Move up', move(i - 1), i === 0), does('down', 'down', 'Move down', move(i + 1), i === items.length - 1),
        does('edit', 'edit', 'Edit', () => edit(item)), does('remove', 'cross', 'Remove', () => api('DELETE', `/api/queue/${item.id}`))));
    }))]);
  const list = box.querySelector('ol');
  if (list) list.scrollTop = scrolled;
  // From the keyboard, the button that moved a message goes along with it.
  if (!pressed) return;
  const [what, id] = pressed.split('/');
  pressed = null;
  const again = [`${what}/${id}`, `${what === 'up' ? 'down' : 'up'}/${id}`, `edit/${id}`].map((does) => box.querySelector(`[data-does="${does}"]:not(:disabled)`)).find(Boolean);
  (again ?? $('.composer textarea'))?.focus({ preventScroll: true });
}
function edit(item) {
  editText({ title: 'Message that waits', text: item.prompt, mono: false, save: async (text) => {
    if (!text.trim()) throw new Error('Write something, or remove the message instead.');
    if (text === item.prompt) return;
    await api('PATCH', `/api/queue/${item.id}`, { prompt: text });
  } });
}
