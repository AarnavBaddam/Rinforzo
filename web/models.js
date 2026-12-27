import { h, icon } from './dom.js';
import { $, act, api, state, toast, ui } from './state.js';

export const MODEL_STATE = { ready: 'Loaded', asleep: 'Asleep', loading: 'Loading…', off: 'Not loaded' };
export const activeModel = () => state.local?.models.find((m) => m.active);
/** Nobody can use it now: its server is not running, and Rinforzo has no command to start it. */
const unreachable = (m) => m.state === 'off' && !m.start;
/** Switch to a local model. When something else holds the memory, ask before stopping it. */
export async function useModel(id, stopOthers = false) {
  $('.standing')?.remove();
  try {
    gotLocal(await api('POST', `/api/local/${id}/use`, { stopOthers }));
  } catch (error) {
    gotLocal(state.local);
    const by = error.data?.inTheWay;
    if (!by) { toast(error.message, true); return; }
    const wanted = state.local.models.find((m) => m.id === id);
    const close = () => $('.standing')?.remove();
    $('#toasts').append(h('div', { class: 'toast standing' },
      h('p', {}, h('b', {}, `${by.name} is loaded`), ` and Rinforzo did not start it. It and ${wanted.name} may not fit in memory together.`),
      h('div', { class: 'row' }, h('button', { class: 'btn small primary', onclick: act(() => useModel(id, true)) }, `Stop it and switch`), h('button', { class: 'btn small', onclick: close }, `Keep ${by.name}`))));
  }
}
export function gotLocal(local) {
  const before = activeModel();
  state.local = local;
  if (state.config && local) state.config.local.active = local.active;
  const now = activeModel();
  // Only news about the model just asked for is worth interrupting for.
  if (before?.state === 'loading' && now?.id === before.id && now.state !== 'loading') { if (now.error) toast(now.error, true); else toast(`${now.name} is ready.`); }
  for (const el of document.querySelectorAll('.model-pick')) el.replaceWith(modelPicker(el.dataset.label === 'yes'));
  if (state.view.name === 'settings') { $('#models')?.replaceWith(modelsPanel()); $('#at-once')?.replaceWith(atOncePanel()); }
  if (state.view.name === 'speed') ui.main();
  ui.pills();
  if (now?.state !== before?.state || now?.id !== before?.id) ui.loadAgents();
}
export function modelPicker(label) {
  const models = state.local?.models ?? [];
  const now = activeModel();
  return h('div', { class: `model-pick is-${now?.state} ${now && unreachable(now) ? 'gone' : ''}`, 'data-label': label ? 'yes' : 'no' }, h('i', { class: 'light' }),
    h('select', { 'aria-label': 'Local model', title: now ? `${now.name}: ${MODEL_STATE[now.state]}` : '', onchange: (e) => useModel(e.target.value) }, models.map((m) => h('option', { value: m.id, selected: m.active }, unreachable(m) ? `${m.name} (not running)` : m.name))),
    label && h('span', { class: 'hint' }, now ? { ready: 'Loaded and ready.', asleep: 'Asleep. Loads when a task needs it.', loading: 'Loading…', off: now.start ? 'Not loaded. Loads when a task needs it.' : 'Not running. Start its server yourself.' }[now.state] : ''));
}

/** What this Mac has, how many models it runs at once and why, and the user's say in it. */
export function atOncePanel() {
  const { local } = state;
  if (!local?.specs) return h('div', { class: 'panel', id: 'at-once' });
  const { specs, most, possible, atOnce, why, running } = local;
  const wish = Math.min(state.config.local.parallel, possible);
  const change = act(async () => { state.config = await api('PATCH', '/api/config', { local: { parallel: Number($('#at-once select').value) } }); gotLocal(await api('GET', '/api/local')); toast('Saved.'); });
  const row = (title, tag, about, control) => h('div', { class: 'item' }, h('div', {}, h('b', {}, title, tag), h('p', {}, about)), h('div', { class: 'control' }, control));
  return h('div', { class: 'panel', id: 'at-once' },
    row([specs.chip, `${Math.round(specs.totalBytes / 1024 ** 3)} GB of memory`].filter(Boolean).join(', '), h('span', { class: `tag ${running ? 'good' : 'soft'}` }, running ? `${running} loaded now` : 'None loaded now'), why),
    row('Models at once', null, ['Automatic goes by the memory of this Mac and the size of your models. Other local jobs wait their turn.',
      atOnce < most && ` With the models on your list it comes to ${atOnce}. To run one of them more than once, its start command has to name the port of its address.`],
    h('select', { 'aria-label': 'Models at once', onchange: change }, Array.from({ length: possible + 1 }, (_, n) => h('option', { value: n, selected: n === wish }, n ? String(n) : `Automatic (${possible})`)))));
}

let editing = null;
export const stopEditing = () => { editing = null; };
const plainModel = ({ id, name, url, start, model }) => ({ id, name, url, start, model });
export async function saveModels(models) {
  state.config = await api('PATCH', '/api/config', { local: { models: models.map(plainModel) } });
  editing = null;
  gotLocal(await api('GET', '/api/local'));
}
export function modelsPanel() {
  const models = state.local?.models ?? [];
  const redraw = () => $('#models')?.replaceWith(modelsPanel());
  const row = (m) => (editing === m.id ? modelForm(m) : h('div', { class: `model-row is-${m.state} ${unreachable(m) ? 'unused' : ''}` },
    h('i', { class: 'light' }),
    h('div', {}, h('b', {}, m.name, h('span', { class: `tag ${m.state === 'ready' ? 'good' : 'soft'}` }, m.copies > 1 ? `${MODEL_STATE.ready}, ${m.copies} copies` : MODEL_STATE[m.state])),
      h('p', {}, m.url, m.runtime ? `, ${m.runtime}` : '', m.start ? [', starts with ', h('code', {}, m.start)] : ', you start it yourself'),
      m.error && h('p', { class: 'bad' }, m.error)),
    h('div', { class: 'row' },
      m.active ? h('span', { class: 'status completed' }, icon('check'), 'In use') : h('button', { class: 'btn small primary', onclick: act(() => useModel(m.id)) }, 'Use'),
      m.active && m.state === 'off' && m.start && h('button', { class: 'btn small', onclick: act(() => useModel(m.id)) }, 'Load now'),
      m.ours && h('button', { class: 'btn small', onclick: act(async () => gotLocal(await api('POST', `/api/local/${m.id}/stop`, {}))) }, m.state === 'loading' ? 'Cancel' : 'Unload'),
      h('button', { class: 'btn small', onclick: () => { editing = m.id; redraw(); } }, 'Edit'))));
  return h('div', { class: 'panel', id: 'models' }, models.map(row),
    editing === 'new' ? modelForm(null) : h('div', { class: 'model-add' }, h('button', { class: 'btn', onclick: () => { editing = 'new'; redraw(); $('#models form input')?.focus(); } }, icon('plus'), 'Add a model')));
}
function modelForm(m) {
  const { models } = state.local;
  const field = (name, label, hint, value, placeholder, required) => h('label', { class: 'field' }, h('span', {}, label), h('input', { type: 'text', name, value: value ?? '', placeholder, required, spellcheck: 'false', autocomplete: 'off' }), h('span', { class: 'hint' }, hint));
  const save = act(async () => {
    const v = Object.fromEntries([...new FormData($('#models form'))].map(([k, x]) => [k, x.trim()]));
    const slug = v.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 30) || 'model';
    let id = m?.id ?? slug;
    for (let n = 2; !m && models.some((x) => x.id === id); n++) id = `${slug}-${n}`;
    const next = { id, name: v.name, url: v.url, start: v.start || null, model: v.model || null };
    await saveModels(m ? models.map((x) => (x.id === m.id ? next : x)) : [...models, next]);
    toast(m ? 'Saved.' : `${next.name} is on the list.`);
  });
  return h('form', { class: 'model-form', onsubmit: (e) => { e.preventDefault(); void save(); } },
    h('div', { class: 'two' },
      field('name', 'Name', 'What you want to call it.', m?.name, 'Qwen4 35B', true),
      field('url', 'Address', 'Where its server answers. Any server with the OpenAI chat format works.', m?.url, 'http://127.0.0.1:8080', true),
      field('start', 'Start command', 'Optional. What you would type in Terminal to start its server.', m?.start, 'llama-server -m model.gguf'),
      field('model', 'Model on that server', 'Optional. Only needed when one server offers several.', m?.model, 'The first one it lists')),
    h('div', { class: 'row' }, h('button', { class: 'btn primary', type: 'submit' }, m ? 'Save' : 'Add'), h('button', { class: 'btn', type: 'button', onclick: () => { editing = null; $('#models').replaceWith(modelsPanel()); } }, 'Cancel'),
      m && models.length > 1 && h('button', { class: 'btn danger', type: 'button', onclick: act(async () => { await saveModels(models.filter((x) => x.id !== m.id)); toast(`${m.name} is off the list. Its files are still on your Mac.`); }) }, 'Remove from list')));
}
