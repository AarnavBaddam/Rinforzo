import { h, icon } from './dom.js';
import { editText, pastedIn, rememberPasted } from './paste.js';
import { $, act, api, isOver, part, rootOf, state } from './state.js';

/**
 * Messages written while the agents still work. The server keeps them and sends them, one after the other, so they also go
 * out with no window open. What this page expects of it:
 *
 *   GET /api/state  has  queue: { items: [{ id, threadId, prompt }], paused: { [threadId]: { reason, error? } } }
 *     items are in the order they will be sent; reason is 'stopped', 'failed' or 'restarted'. No `queue` there means that
 *     this server cannot queue, and the page then does without.
 *   { type: 'queue', queue }                  the same, over /api/events, after every change
 *   POST   /api/queue        a run request with `continues`; answers with the item
 *   PATCH  /api/queue/:id    { prompt }
 *   DELETE /api/queue/:id
 *   POST   /api/queue/:id/move   { to }       its new place among those of its conversation, from 0
 *   POST   /api/queue/resume     { threadId } go on after a pause, with the next one at once
 */

const WHY = { stopped: 'You stopped the last message.', failed: 'The last message failed.', restarted: 'Secondo was restarted.' };
export const canQueue = () => state.queue !== null;
const mine = () => (state.thread && state.queue ? state.queue.items.filter((i) => i.threadId === state.thread.id) : []);

/** Where long pasted text is in what waits. A message gets a new id when it is sent, so it is found again by its words. */
const spans = new Map();
export function gotQueue(queue) {
  state.queue = queue && Array.isArray(queue.items) ? { items: queue.items, paused: queue.paused ?? {} } : null;
  for (const i of state.queue?.items ?? []) { const found = pastedIn(i); if (found.length) spans.set(i.prompt, found); }
  paintQueue();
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
  const paused = items.length ? state.queue.paused[state.thread.id] : null;
  const last = state.thread?.runs.at(-1);
  const busy = Boolean(last && !isOver(rootOf(last)));
  const scrolled = box.querySelector('ol')?.scrollTop ?? 0;
  const key = JSON.stringify([items.map((i) => [i.id, i.prompt]), paused, paused && busy]);
  if (box.dataset.key === key) return;
  part(box, key, () => items.length > 0 && [
    h('div', { class: `queue-head ${paused ? 'paused' : ''}`, role: 'status' }, icon(paused ? 'warn' : 'clock'),
      paused ? h('span', {}, h('b', {}, `Paused, ${items.length} waiting. `), WHY[paused.reason] ?? paused.error ?? 'Sending has stopped.') : h('span', {}, h('b', {}, `${items.length} waiting. `), items.length === 1 ? 'Sent when this one is done.' : 'Sent one after the other.'),
      paused && h('button', { class: 'btn small', type: 'button', disabled: busy, title: busy ? 'It is still working' : 'Send the first one now, and go on with the others after it', onclick: act(() => api('POST', '/api/queue/resume', { threadId: state.thread.id })) }, 'Send next')),
    h('ol', { 'aria-label': 'Messages that wait' }, items.map((item, i) => {
      const words = oneLine(item.prompt);
      const does = (what, glyph, name, run, off = false) => h('button', { class: 'plain', type: 'button', title: name, 'aria-label': `${name}: ${words.slice(0, 60)}`, 'data-does': `${what}/${item.id}`, disabled: off, onclick: (e) => { pressed = e.detail ? null : `${what}/${item.id}`; void act(run)(e); } }, icon(glyph));
      const move = (to) => () => api('POST', `/api/queue/${item.id}/move`, { to });
      return h('li', {}, h('span', { class: 'place' }, i + 1), h('span', { class: 'words', title: item.prompt.slice(0, 1200) }, words), h('div', {},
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
