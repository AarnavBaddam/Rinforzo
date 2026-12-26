import { h, icon } from './dom.js';
import { act, kept } from './state.js';

/**
 * Long pasted text, kept in a small box of its own instead of flooding the message box. A draft holds its pasted parts in
 * `pasted`, each with its text and `at`, its place in what was typed. They are put back in that place when it is sent.
 */

const linesIn = (text) => text.replace(/\n$/, '').split('\n').length;
export const isLong = (text) => text.length > 1000 || linesIn(text) >= 8;
export const pastedLabel = (text) => { const n = linesIn(text); return n > 1 ? `Pasted text, ${n.toLocaleString()} lines` : `Pasted text, ${text.length.toLocaleString()} characters`; };

const inOrder = (d) => [...(d.pasted ?? [])].sort((a, b) => a.at - b.at);
export const hasContent = (d) => Boolean(d.prompt.trim() || d.pasted?.some((p) => p.text.trim()));

/** The whole message as it is sent, and where its pasted parts are in it, as [start, length]. */
export function whole(d) {
  const parts = inOrder(d);
  const spans = [];
  let text = '';
  let from = 0;
  for (const [i, p] of parts.entries()) {
    const at = Math.min(p.at, d.prompt.length);
    text += d.prompt.slice(from, at);
    from = at;
    if (text && !text.endsWith('\n')) text += '\n';
    spans.push([text.length, p.text.length]);
    text += p.text;
    const rest = d.prompt.slice(from, parts[i + 1]?.at);
    if (!p.text.endsWith('\n') && (rest ? !rest.startsWith('\n') : i < parts.length - 1)) text += '\n';
  }
  text += d.prompt.slice(from);
  // The server trims a message, so the places are counted in the trimmed one.
  const cut = text.length - text.trimStart().length;
  text = text.trim();
  return { text, spans: spans.map(([s, n]) => { const start = Math.max(s - cut, 0); return [start, Math.min(s + n - cut, text.length) - start]; }).filter(([, n]) => n > 0) };
}
/** The other way round: a message as typed text with pasted parts, so that it can be edited and sent again. */
export function takeApart(text, spans = []) {
  let prompt = '';
  let from = 0;
  const pasted = [];
  for (const [start, n] of spans) {
    prompt += text.slice(from, start);
    pasted.push({ text: text.slice(start, start + n), at: prompt.length });
    from = start + n;
  }
  return { prompt: prompt + text.slice(from), pasted };
}
/** Keep every pasted part in its place while the text around it changes. What is typed right at one goes after it. */
export function moveWith(d, before, after) {
  if (!d.pasted?.length) return;
  let head = 0;
  while (head < before.length && head < after.length && before[head] === after[head]) head++;
  let tail = 0;
  while (tail < before.length - head && tail < after.length - head && before[before.length - 1 - tail] === after[after.length - 1 - tail]) tail++;
  for (const p of d.pasted) if (p.at > head) p.at = p.at >= before.length - tail ? p.at + after.length - before.length : head;
}
/** Make a pasted part ordinary text of the message again. */
function putBack(d, part) {
  const order = inOrder(d);
  const head = d.prompt.slice(0, part.at);
  const rest = d.prompt.slice(part.at);
  const text = `${head && !head.endsWith('\n') ? '\n' : ''}${part.text}${rest && !rest.startsWith('\n') && !part.text.endsWith('\n') ? '\n' : ''}`;
  for (const p of order.slice(order.indexOf(part) + 1)) p.at += text.length;
  d.prompt = head + text + rest;
  d.pasted = d.pasted.filter((p) => p !== part);
}

/** The boxes above the text. `changed` is called after each change, with true when the text of the message changed too. */
export function pastedBoxes(d, changed) {
  return inOrder(d).map((p) => {
    const name = pastedLabel(p.text);
    const before = d.prompt.slice(0, p.at).trim();
    const place = before ? `Goes in after “${before.length > 40 ? `…${before.slice(-40)}` : before}”` : d.prompt.trim() ? 'Goes in before your text' : '';
    return h('div', { class: 'pasted-box', role: 'listitem' },
      h('button', { class: 'plain look', type: 'button', title: ['View or edit', place].filter(Boolean).join('. '), onclick: () => edit(p, () => { if (!p.text.trim()) d.pasted = d.pasted.filter((x) => x !== p); changed(false); }) }, icon('file'), h('span', {}, name)),
      h('button', { class: 'plain', type: 'button', title: 'Put it back as plain text', 'aria-label': `Put back as plain text: ${name}`, onclick: () => { putBack(d, p); changed(true); } }, icon('undo')),
      h('button', { class: 'plain', type: 'button', title: 'Remove', 'aria-label': `Remove: ${name}`, onclick: () => { d.pasted = d.pasted.filter((x) => x !== p); changed(false); } }, icon('cross')));
  });
}
const edit = (part, done) => editText({ title: 'Pasted text', text: part.text, about: pastedLabel, save: (text) => { part.text = text; done(); } });
/** A longer text in a window of its own. It stays open, with what was typed, when saving fails. */
export function editText({ title, text, about = () => '', mono = true, save }) {
  const area = h('textarea', { class: mono ? '' : 'words', 'aria-label': title, spellcheck: String(!mono), value: text, oninput: () => { count.textContent = about(area.value); } });
  const count = h('span', { class: 'hint' }, about(text));
  const box = h('dialog', { class: 'paste-view', 'aria-label': title, onclose: () => box.remove() }, h('div', { class: 'row spread' }, h('h2', {}, title), count), area,
    h('div', { class: 'row end' }, h('button', { class: 'btn', type: 'button', onclick: () => box.close() }, 'Cancel'), h('button', { class: 'btn primary', type: 'button', onclick: act(async () => { await save(area.value); box.close(); }) }, 'Save')));
  document.body.append(box);
  box.showModal();
  area.focus();
  area.setSelectionRange(0, 0);
  area.scrollTop = 0;
}

// --- In the conversation ---

/** Read once: this is looked at each time a conversation is drawn. Another window of the app may add to it. */
let places = null;
addEventListener('storage', (e) => { if (e.key === 'pasted') places = null; });
const read = () => { try { places ??= JSON.parse(kept('pasted') ?? '{}'); } catch { places = {}; } return places; };
/** Remember where the pasted parts of a sent message are. Only the places are kept here, never the text. */
export function rememberPasted(id, text, spans) {
  if (!spans.length) return;
  places = Object.fromEntries(Object.entries({ ...read(), [id]: { of: text.length, spans } }).slice(-300));
  kept('pasted', JSON.stringify(places));
}
export function pastedIn(task) {
  const found = read()[task.id];
  return found && found.of === task.prompt.length ? found.spans.filter(([, n]) => n > 0) : [];
}
/** A message the user sent, with its long pasted parts folded up. Nothing is left out: opening one shows all of it. */
export function sentMessage(task) {
  const { prompt } = task;
  const spans = pastedIn(task);
  const out = [];
  let from = 0;
  const say = (text) => { const t = text.replace(/^\n/, '').replace(/\n$/, ''); if (t) out.push(h('span', {}, t)); };
  for (const [start, n] of spans) {
    say(prompt.slice(from, start));
    const text = prompt.slice(start, start + n);
    out.push(isLong(text) ? h('details', { class: 'pasted-part' }, h('summary', {}, icon('file'), h('span', {}, pastedLabel(text)), icon('down')), h('pre', {}, text)) : h('span', {}, text));
    from = start + n;
  }
  say(prompt.slice(from));
  // One sent from elsewhere, or typed at length.
  const n = linesIn(prompt);
  if (spans.length || (n <= 24 && prompt.length <= 2400)) return h('div', { class: 'bubble' }, out);
  const text = h('div', { class: 'fold' }, prompt);
  const more = h('button', { class: 'show-all', type: 'button', 'aria-expanded': 'false', onclick: () => { const shown = !text.classList.toggle('fold'); more.setAttribute('aria-expanded', String(shown)); more.textContent = shown ? 'Show less' : label; } });
  const label = n > 1 ? `Show all ${n.toLocaleString()} lines` : `Show all ${prompt.length.toLocaleString()} characters`;
  more.textContent = label;
  return h('div', { class: 'bubble' }, text, more);
}
