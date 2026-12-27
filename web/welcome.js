import { ACCESS } from './composer.js';
import { short } from './projects.js';
import { AGENTS, h, icon, spinner } from './dom.js';
import { activeModel, modelsPanel, saveModels, useModel } from './models.js';
import { $, act, api, folder, go, inApp, state, tell, toast, ui } from './state.js';

/** Setting Rinforzo up: which AIs are there, where to work, and what agents may do. One page, and every part can wait. */

const ABOUT = { claude: ['Claude', 'Through Claude Code, with your own Claude plan'], codex: ['Codex', 'OpenAI’s agent, with your own ChatGPT plan'], local: ['A model on this Mac', 'Private, and works without the internet'] };
const KEY = { claude: ['anthropic', 'Anthropic API key'], codex: ['openai', 'OpenAI API key'] };
const w = { open: null, project: null, found: null, access: null, count: false, share: false, waiting: null, servers: null };

export const firstVisit = () => !state.config.welcomed && !state.runs.length && !state.config.recentProjects.length;
const readyOnes = () => AGENTS.filter((a) => isReady(a));
/** A local model that Rinforzo can start itself is as good as loaded. */
const isReady = (a) => Boolean(state.agents?.[a]?.ok || (a === 'local' && activeModel()?.start));

export function welcomePage() {
  Object.assign(w, { open: null, servers: null, project: w.project ?? state.config.recentProjects[0] ?? null, count: state.config.countHistory || w.count, share: state.config.share || w.share });
  queueMicrotask(paintWelcome);
  if (!state.agents) void ui.loadAgents();
  return h('div', { class: 'welcome' }, h('div', { class: 'grab drag' }), h('div', { class: 'welcome-in' },
    h('header', {}, h('img', { src: '/icon.svg', alt: '' }), h('h1', { class: 'hello' }), h('p', {}, 'Give a task to Claude, Codex and a model on your own Mac. They can work on it together, or you can talk to one at a time.')),
    h('section', { class: 'step' }, h('h2', {}, 'Your AIs'), h('div', { class: 'ais' })),
    h('section', { class: 'step' }, h('h2', {}, 'Project'), h('div', { class: 'where-to' })),
    h('section', { class: 'step' }, h('h2', {}, 'Agents may'), h('div', { class: 'may' })),
    h('section', { class: 'step' }, h('h2', {}, 'Usage'), h('div', { class: 'counting' })),
    h('footer', {})));
}
export function paintWelcome() {
  if (!$('.welcome')) return;
  const n = readyOnes().length;
  $('.hello').replaceChildren('Welcome to Rinforzo. ', h('span', {}, !state.agents ? 'Looking for your AIs…' : n ? `${n === 1 ? 'One AI is' : n === 2 ? 'Two AIs are' : 'All three AIs are'} ready.` : 'Set up one AI to begin.'));
  paintAis();
  paintProject();
  $('.may').replaceChildren(h('div', { class: 'options', role: 'radiogroup', 'aria-label': 'What agents may do' }, ['look', 'code', 'app'].map((key) => { const [title, about, glyph] = ACCESS[key]; return option({ on: access() === key, glyph, title, about, onclick: () => { w.access = key; paintWelcome(); } }); })),
    h('p', { class: 'hint' }, 'You pick this again for every task. Full access to your files and screen is off until you turn it on there.'));
  $('.counting').replaceChildren(h('label', { class: 'tick-row' }, h('span', {}, h('b', {}, 'Count tokens from Claude Code and Codex'), h('p', {}, 'Shows what you used in the past 90 days, and what it would cost at API prices. It keeps counts from their logs on this Mac, no text, and sends nothing anywhere.')),
    h('span', { class: 'switch' }, h('input', { type: 'checkbox', checked: w.count, onchange: (e) => { w.count = e.target.checked; } }))),
  h('label', { class: 'tick-row' }, h('span', {}, h('b', {}, 'Share anonymous counts with the developer'), h('p', {}, 'Once a day: how many tasks ran, how they ended and which features were used. Never your prompts, files, names or models.')),
    h('span', { class: 'switch' }, h('input', { type: 'checkbox', checked: w.share, onchange: (e) => { w.share = e.target.checked; } }))));
  $('.welcome footer').replaceChildren(h('span', { class: 'hint' }, 'You can change all of this later in Settings.'), h('button', { class: `btn large ${n ? 'primary' : ''}`, onclick: act(start) }, n ? 'Start' : 'Skip for now'));
}
const option = ({ on, glyph, title, about, onclick }) => h('button', { class: 'option', type: 'button', role: 'radio', 'aria-checked': String(on), onclick }, icon(glyph), h('span', {}, h('b', {}, title), about && h('p', { class: about.startsWith('~') || about.startsWith('/') ? 'path' : '' }, about)));
/** Changing code is only possible in a project. */
const access = () => (w.project || w.access === 'look' ? w.access ?? 'code' : 'look');

// --- The AIs ---

function paintAis() {
  const typing = $('.ais input');
  // Not while something is being typed there.
  if (typing && document.activeElement?.closest('.ais') && document.activeElement.value) return;
  $('.ais').replaceChildren(...AGENTS.map((a) => (a === 'local' ? localRow() : cloudRow(a))));
}
const row = (a, about, control, more) => h('div', { class: `setup agent-${a}` }, h('i', { class: 'swatch' }), h('div', {}, h('b', {}, ABOUT[a][0]), h('p', {}, about)), control, more && h('div', { class: 'more' }, more));
const ready = (text = 'Ready') => h('span', { class: 'ready' }, icon('check'), text);
const opener = (a, label = 'Set up') => h('button', { class: `btn small ${w.open === a ? 'ghost' : a === 'local' ? '' : 'primary'}`, 'aria-expanded': String(w.open === a), onclick: () => { w.open = w.open === a ? null : a; paintAis(); } }, w.open === a ? 'Close' : label);
const copyable = (text) => h('div', { class: 'copyable' }, h('code', {}, text), h('button', { class: 'plain', type: 'button', title: 'Copy', 'aria-label': `Copy ${text}`, onclick: act(async () => { await navigator.clipboard.writeText(text); toast('Copied.'); }) }, icon('copy')));

function cloudRow(a) {
  const s = state.agents?.[a];
  if (!s) return row(a, ABOUT[a][1], spinner());
  if (s.ok) return row(a, s.plan ? `${s.plan}. ${s.detail}` : s.detail, ready());
  const what = s.installed === false ? 'install' : 'signin';
  const { install, signin } = state.setup[a];
  const key = h('input', { type: 'password', placeholder: KEY[a][1], 'aria-label': KEY[a][1], autocomplete: 'off' });
  return row(a, s.detail, opener(a), w.open === a && [
    h('p', {}, what === 'install' ? 'This installs it with the command from its maker, then signs you in. It runs in Terminal, where you can follow it.' : 'This opens Terminal and signs you in through your browser.'),
    ...(what === 'install' ? [copyable(install), copyable(signin)] : [copyable(signin)]),
    h('div', { class: 'row' }, h('button', { class: 'btn small primary', onclick: act(async () => { await api('POST', `/api/setup/${a}/${what}`, {}); w.waiting = a; paintAis(); }) }, icon('terminal'), what === 'install' ? 'Install and sign in' : 'Sign in'), w.waiting === a && h('span', { class: 'row hint' }, spinner(), 'Waiting for you to finish in Terminal')),
    what === 'signin' && h('form', { class: 'row', onsubmit: (e) => { e.preventDefault(); void act(async () => { if (!key.value.trim()) return; await api('PUT', `/api/secret/${KEY[a][0]}`, { value: key.value.trim() }); key.value = ''; toast('Saved in your Keychain.'); await ui.loadAgents(); })(); } }, h('span', { class: 'hint' }, 'Or pay by use:'), key, h('button', { class: 'btn small' }, 'Save')),
  ]);
}
function localRow() {
  const now = activeModel();
  const s = state.agents?.local;
  if (isReady('local')) return row('local', `${now.name}${s?.ok ? '' : ', loads when you need it'}`, ready());
  const { servers } = w;
  return row('local', `Optional. ${ABOUT.local[1]}`, opener('local'), w.open === 'local' && [
    !servers ? [h('p', {}, 'Rinforzo works with Ollama, LM Studio, llama.cpp and any other server with the OpenAI chat format. Start yours, then look for it.')]
      : servers.length ? h('div', { class: 'options many' }, servers.map((m) => option({ on: false, glyph: 'chip', title: m.model, about: `${m.name}, ${m.url}`, onclick: act(() => addModel(m)) })))
        : h('p', {}, 'No model server is answering on this Mac. In Ollama or LM Studio, start the server, then look again.'),
    h('div', { class: 'row' }, h('button', { class: `btn small ${servers?.length ? '' : 'primary'}`, onclick: act(async () => { w.servers = await api('POST', '/api/local/find', {}); paintAis(); }) }, icon('search'), servers ? 'Look again' : 'Find my models'),
      h('a', { href: '#/settings/models', onclick: () => void finish() }, 'Enter an address yourself')),
  ]);
}
/** A model that answered goes on the list and is used from now on. The example entry nobody changed makes way for it. */
export async function addModel({ name, url, model }) {
  const { models } = state.local;
  const slug = model.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'model';
  const others = models.filter((m) => !(m.id === 'local' && m.name === 'Local model' && !m.start && !m.model) && m.id !== slug);
  await saveModels([...others, { id: slug, name: model.split('/').at(-1), url, start: null, model }]);
  await useModel(slug);
  await ui.loadAgents();
  toast(`${model} from ${name} is on your list.`);
}

// --- The project ---

function paintProject() {
  const paths = [...new Set([w.project, ...(w.found ?? []), ...state.config.recentProjects].filter(Boolean))];
  const pick = (path) => { w.project = path; paintWelcome(); };
  const typed = h('input', { type: 'text', placeholder: '~/code/my-project', 'aria-label': 'Project folder', spellcheck: 'false' });
  $('.where-to').replaceChildren(...[
    h('div', { class: 'options many', role: 'radiogroup', 'aria-label': 'Project' }, paths.map((p) => option({ on: w.project === p, glyph: 'folder', title: folder(p), about: short(p), onclick: () => pick(p) })),
      option({ on: !w.project, glyph: 'chat', title: 'No project yet', about: 'Ask questions, and choose a folder when you need one.', onclick: () => pick(null) })),
    h('div', { class: 'row', style: { marginTop: '6px', flexWrap: 'wrap' } },
      inApp ? h('button', { class: 'btn small', onclick: async () => { const { path } = (await tell('folder')) ?? {}; if (path) pick(path); } }, icon('folder'), 'Choose a folder…') : h('form', { class: 'row', onsubmit: (e) => { e.preventDefault(); if (typed.value.trim()) pick(typed.value.trim()); } }, typed, h('button', { class: 'btn small' }, 'Use')),
      h('button', { class: 'btn small', title: 'Looks in the logs of Claude Code and Codex for folders you worked in', onclick: act(async () => { w.found = await api('POST', '/api/projects/find', {}); paintProject(); if (!w.found.length) toast('No projects found in the logs of Claude Code or Codex.'); }) }, icon('search'), 'Find my projects'),
      h('span', { class: 'hint' }, 'from Claude Code and Codex')),
  ]);
}

// --- Leaving ---

async function finish() {
  const recentProjects = [...new Set([w.project, ...(w.found ?? []), ...state.config.recentProjects].filter(Boolean))].slice(0, 8);
  state.config = await api('PATCH', '/api/config', { welcomed: true, countHistory: w.count, share: w.share, ...(recentProjects.length ? { recentProjects } : {}) });
}
async function start() {
  await finish();
  const d = state.drafts.get('new');
  const ready = readyOnes();
  Object.assign(d, { project: w.project ?? '', access: access(), settled: true, ...(ready.length ? { mode: ready.length > 1 ? 'team' : 'solo', agent: ready[0], team: ready } : {}) });
  go('#/new');
}
/** Setting up happens in Terminal: look now and then whether it is done. */
let looking = false;
setInterval(async () => {
  if (looking || !w.waiting || state.view.name !== 'welcome') return;
  looking = true;
  try {
    await ui.loadAgents();
    if (state.agents?.[w.waiting]?.ok) { toast(`${ABOUT[w.waiting][0]} is ready.`); Object.assign(w, { waiting: null, open: null }); paintWelcome(); }
  } finally { looking = false; }
}, 3000);
