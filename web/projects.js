import { h, icon } from './dom.js';
import { api, folder, inApp, state, tell, toast } from './state.js';

/** The projects in the sidebar: folders the user put on the list. The server checks each path and keeps the list. */

export const listed = () => state.config?.projects ?? [];
export const short = (path) => path.replace(/^\/Users\/[^/]+/, '~');

async function save(path) {
  const before = listed();
  state.config = await api('POST', '/api/projects', { path });
  // The server answers with the real folder behind a link or a ~, so what is new is what was added.
  const added = listed().find((p) => !before.includes(p));
  return added ?? listed().find((p) => [p, short(p)].includes(path.replace(/(.)\/+$/, '$1'))) ?? path;
}
/** Let the user pick a folder and put it on the list. Its path, or null when they changed their mind. */
export async function addProject() {
  const picked = inApp ? await tell('folder') : null;
  // An app that does not answer leaves typing it.
  if (picked) return picked.path ? save(picked.path) : null;
  return askPath();
}
function askPath() {
  return new Promise((done) => {
    let path = null;
    const field = h('input', { type: 'text', placeholder: '~/code/my-project', 'aria-label': 'Project folder', spellcheck: 'false', autocomplete: 'off', oninput: () => { wrong.hidden = true; } });
    const wrong = h('p', { class: 'bad', role: 'alert', hidden: true });
    const add = h('button', { class: 'btn primary', type: 'submit' }, 'Add project');
    const submit = async (e) => {
      e.preventDefault();
      if (!field.value.trim()) { field.focus(); return; }
      add.disabled = true;
      try { path = await save(field.value.trim()); box.close(); } catch (error) { wrong.textContent = error.message; wrong.hidden = false; field.focus(); } finally { add.disabled = false; }
    };
    const box = h('dialog', { class: 'ask-path', 'aria-label': 'Add a project', onclose: () => { box.remove(); done(path); } }, h('form', { onsubmit: submit },
      h('h2', {}, 'Add a project'), h('p', { class: 'soft' }, 'Type the path of its folder on this Mac.'), field, wrong,
      h('div', { class: 'row end' }, h('button', { class: 'btn', type: 'button', onclick: () => box.close() }, 'Cancel'), add)));
    document.body.append(box);
    box.showModal();
    field.focus();
  });
}
export async function removeProject(path) {
  state.config = await api('DELETE', '/api/projects', { path });
  toast(`${folder(path)} is off the list. No files or conversations were deleted.`);
}
