import { ago, h, icon } from './dom.js';
import { go, state } from './state.js';

/** Search conversations and everything the app can do, from the keyboard. */
export function openFind(actions, threads) {
  if (document.querySelector('.find')) return;
  let items = [];
  let at = 0;
  const list = h('div', { class: 'find-list', role: 'listbox', id: 'found', 'aria-label': 'Results' });
  const input = h('input', { type: 'text', placeholder: 'Search tasks and actions', 'aria-label': 'Search', role: 'combobox', 'aria-expanded': 'true', 'aria-controls': 'found', spellcheck: 'false', autocomplete: 'off', oninput: () => { at = 0; draw(); } });
  const box = h('dialog', { class: 'find', 'aria-label': 'Search', onclose: () => box.remove(), onclick: (e) => { if (e.target === box) box.close(); }, onkeydown: (e) => {
    const step = { ArrowDown: 1, ArrowUp: -1 }[e.key];
    if (step && items.length) { e.preventDefault(); at = (at + step + items.length) % items.length; mark(); }
    if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); pick(items[at]); }
  } }, input, list);
  const pick = (item) => { if (!item) return; box.close(); item.run(); };
  const mark = () => { for (const [i, el] of [...list.querySelectorAll('button')].entries()) { el.setAttribute('aria-selected', String(i === at)); if (i === at) { el.scrollIntoView({ block: 'nearest' }); input.setAttribute('aria-activedescendant', el.id); } } };
  const draw = () => {
    const words = input.value.toLowerCase().split(/\s+/).filter(Boolean);
    const fits = (text) => words.every((w) => text.toLowerCase().includes(w));
    // What was said in a conversation counts too, as far as it was saved.
    const said = (t) => state.runs.filter((r) => r.threadId === t.id).map((r) => `${r.title} ${r.prompt ?? ''}`).join(' ');
    const found = threads.filter((t) => !words.length || fits(said(t))).slice(0, words.length ? 30 : 6).map((t) => ({ title: t.title, note: ago(t.last.createdAt), glyph: 'chat', run: () => go(`#/thread/${t.id}`) }));
    const doable = actions.filter((a) => fits(`${a.title} ${a.words ?? ''}`));
    items = words.length ? [...found, ...doable] : [...doable, ...found];
    list.replaceChildren(...(items.length ? items.map((item, i) => h('button', { type: 'button', role: 'option', id: `found-${i}`, tabindex: '-1', 'aria-selected': String(i === at), onclick: () => pick(item), onpointermove: () => { if (at !== i) { at = i; mark(); } } }, item.mark ?? icon(item.glyph), h('span', {}, item.title), h('small', {}, item.note))) : [h('p', { class: 'hint' }, 'Nothing found.')]));
  };
  document.body.append(box);
  draw();
  box.showModal();
  input.focus();
}
