import { AGENT, AGENTS, ago, beat, h, icon, markdown, spinner, when } from './dom.js';
import { loadMac } from './access.js';
import { paintAsks } from './asks.js';
import { composer, followOn, paintPills, paintSend, paintTrouble, recall, settle, useAgain } from './composer.js';
import { paintContext } from './context.js';
import { openFind } from './find.js';
import { gitLink, gitPage, loadGit } from './git.js';
import { openChatGit } from './chat-git.js';
import { opens } from './menu.js';
import { answeredIds, describe, isAnswer, isQuestion, isTold, merged, speaks, stepKey, toolCalls, waitingFor } from './log.js';
import { gotLocal, modelPicker, stopEditing, useModel } from './models.js';
import { clock, usedModel } from './names.js';
import { edge } from './panels.js';
import { pastedIn, sentMessage } from './paste.js';
import { gotRemote, loadPhone } from './phone.js';
import { addProject, listed, removeProject } from './projects.js';
import { gotQueue, paintQueue, wasQueued } from './queue.js';
import { settingsPage } from './settings.js';
import { feedbackDialog } from './feedback.js';
import { joinSkydive, leaveSkydive, openSkydive, paintSkydive, skydivePage, tickSkydive } from './skydive.js';
import { speedPage } from './speed.js';
import { paintStart } from './start.js';
import { $, act, api, asksOf, diffOf, folder, go, inApp, isOver, isSmall, kept, keyed, ordered, part, rootOf, say, state, tell, theme, threadList, toast, ui } from './state.js';
import { loadUsage, paintLimits, sideLimits, usageNews, usagePage } from './usage.js';
import { firstVisit, paintWelcome, welcomePage } from './welcome.js';
import { changeButtons, isDiscarding, isOpen, paintWork, show, statusMark, tickWork, workspace } from './work.js';

const app = $('#app');
const PAGES = { git: gitPage, usage: usagePage, speed: speedPage, settings: settingsPage };

// --- Moving around ---

async function route() {
  const [name, id] = location.hash.replace(/^#\/?/, '').split('/');
  // The small window is for Skydive alone. The big one shows the rest.
  if (isSmall && name !== 'skydive') { void tell('open', { at: location.hash }); history.replaceState(null, '', '#/skydive'); if (!$('.sky')) await route(); return; }
  stopEditing();
  if (narrow.matches) sideHidden = true;
  // "run" is what links from earlier versions say.
  const wanted = ['thread', 'run'].includes(name) && id;
  const welcome = name === 'welcome' || (['', 'new'].includes(name) && firstVisit());
  if (name !== 'skydive') leaveSkydive();
  arrive();
  state.view = wanted ? { name: 'thread', id } : { name: welcome ? 'welcome' : PAGES[name] || name === 'skydive' ? name : 'new', part: id };
  if (wanted) {
    const same = state.thread && (state.thread.id === id || state.thread.runs.some((r) => r.id === id));
    if (!same) { state.thread = null; state.work = { open: null, tab: null, shot: null, run: null, task: null }; }
    renderAll();
    await loadThread(id);
    return;
  }
  state.thread = null;
  state.draft = state.drafts.get('new');
  renderAll();
  if (name === 'skydive') void openSkydive();
  // What the local model saved is on this page too. Without it the page is complete all the same.
  if (state.view.name === 'new' && !state.usage) loadUsage().catch(() => {});
  if (name === 'usage') loadUsage().catch((e) => toast(e.message, true));
  if (name === 'speed') loadSpeed().catch((e) => toast(e.message, true));
  if (name === 'settings' && id === 'phone') loadPhone().catch((e) => toast(e.message, true));
  if (name === 'settings') { void loadAgents(); void loadMac().then(() => { if (state.view.name === 'settings') renderMain(); }).catch(() => {}); }
}
/** Let the new page come in softly. Only when the user goes somewhere: a page that is drawn again stays still. */
let arriving = 0;
function arrive() {
  clearTimeout(arriving);
  app.classList.add('arriving');
  arriving = setTimeout(() => app.classList.remove('arriving'), 500);
}
const asRun = ({ id, tasks, events }) => ({ id, tasks: new Map(tasks.map((t) => [t.id, t])), events });
async function loadThread(id) {
  try {
    const { id: threadId, runs } = await api('GET', `/api/threads/${id}`);
    if (state.view.id !== id) return;
    state.thread = { id: threadId, runs: runs.map(asRun) };
    state.view.id = threadId;
    followOn(threadId, rootOf(state.thread.runs.at(-1)));
    renderSide();
    renderMain();
  } catch (error) { if (state.view.id === id) { toast(error.message, true); go('#/new'); } }
}
/**
 * Show a new run of the open conversation. News of it may have come in already. The page goes to it when the user sent it
 * just now. One from the queue may come while they read something else, and then they stay there.
 */
function addRun(task, sentNow = false) {
  const { thread } = state;
  if (!thread || thread.id !== task.threadId) return;
  const known = thread.runs.some((r) => r.id === task.id);
  if (known && !sentNow) return;
  if (!known) thread.runs.push({ id: task.id, tasks: new Map([[task.id, task]]), events: [] });
  if (sentNow || !state.work.tab) Object.assign(state.work, { run: null, task: null, tab: null, shot: null });
  if (sentNow) atEnd = true;
  paintThread();
}
/** Take over what the server has now, in place, so that a lost connection does not cost the user their place. */
async function refreshThread() {
  const { id } = state.thread;
  const { runs } = await api('GET', `/api/threads/${id}`);
  if (state.thread?.id !== id) return;
  state.thread.runs = runs.map(asRun);
  renderSide();
  renderMeter();
  paintThread();
}
async function loadSpeed() {
  const [metrics, benches] = await Promise.all([api('GET', '/api/metrics'), api('GET', '/api/benches')]);
  state.metrics = metrics;
  state.lastBench = benches.find((b) => b.done > 0) ?? null;
  if (state.view.name === 'speed') renderMain();
}
async function loadAgents() {
  try {
    state.agents = await api('GET', '/api/agents');
    if (state.view.name === 'settings') renderMain();
    if (state.view.name === 'welcome') paintWelcome();
    if (state.view.name === 'usage') paintLimits();
    settle();
    paintPills();
    paintSkydive();
  } catch (error) { toast(error.message, true); }
}

// --- Frame ---

/** Too narrow for the sidebar and a page: one is shown at a time. */
const narrow = matchMedia('(max-width: 820px)');
let sideHidden = narrow.matches || kept('side') === 'hidden';
narrow.addEventListener('change', () => { sideHidden = narrow.matches || kept('side') === 'hidden'; $('.frame')?.classList.toggle('wide', sideHidden); });
function toggleSide() { sideHidden = !sideHidden; if (!narrow.matches) kept('side', sideHidden ? 'hidden' : 'shown'); $('.frame')?.classList.toggle('wide', sideHidden); }
function toggleWork() { if (!state.thread) return; state.work.open = !isOpen(); paintThread(); }

function renderAll() {
  if (state.view.name === 'welcome') { app.replaceChildren(welcomePage()); return; }
  const page = (name, label, glyph, key, run = () => go(`#/${name}`)) => h('button', { 'aria-current': state.view.name === name ? 'page' : null, onclick: run }, icon(glyph), label, key && inApp && h('kbd', {}, key));
  app.replaceChildren(h('div', { class: `frame ${sideHidden ? 'wide' : ''}` },
    h('aside', { class: 'side' },
      h('div', { class: 'mark drag' }, h('img', { src: '/icon.svg', alt: '' }), h('span', {}, 'Sýnolo'), h('button', { class: 'plain', title: 'Hide the sidebar (⌘B)', 'aria-label': 'Hide the sidebar', onclick: toggleSide }, icon('side'))),
      h('nav', { class: 'nav' }, page('new', 'New task', 'plus', '⌘N', () => newTask()), page('find', 'Search', 'search', '⌘K', find), page('skydive', 'Hands-on', 'dive'), page('git', 'Git', 'branch'), page('usage', 'Usage', 'chart'), page('speed', 'Model speed', 'speed')),
      h('div', { class: 'projects-bar' }, h('h2', {}, 'Projects'), h('button', { class: 'btn small ghost', type: 'button', title: 'Put a folder on the list', onclick: act(newProject) }, icon('plus'), 'Add project')),
      h('div', { class: 'threads' }),
      h('div', { class: 'side-top-foot' }),
      h('div', { class: 'side-foot' }, state.local && modelPicker(false), h('button', { class: 'plain', title: 'Settings (⌘,)', 'aria-label': 'Settings', 'aria-pressed': String(state.view.name === 'settings'), onclick: () => go('#/settings') }, icon('gear')))),
    edge('side'),
    h('main', { class: 'main' })));
  renderSide();
  renderMeter();
  renderMain();
}
async function newProject() {
  const path = await addProject();
  if (!path) return;
  if (folded.delete(path)) kept('folded', JSON.stringify([...folded]));
  renderSide();
  // Someone about to write a task most likely wants it there.
  if (state.view.name === 'new') { state.draft.project = path; paintPills(); }
  $(`.project[data-path="${CSS.escape(path)}"]`)?.scrollIntoView({ block: 'nearest' });
  toast(`${folder(path)} is on the list.`);
}
function find() {
  const talk = (mode, agent) => () => { const d = state.drafts.get('new'); Object.assign(d, { mode, ...(agent ? { agent } : {}) }); newTask(); };
  openFind([
    { title: 'New task', note: inApp ? '⌘N' : '', glyph: 'plus', run: () => newTask() },
    { title: 'Add project', words: 'folder new open', glyph: 'folder', run: () => void act(newProject)() },
    { title: 'Send feedback', words: 'complaint bug idea problem help', glyph: 'chat', run: () => feedbackDialog() },
    { title: 'Hands-on', words: 'computer use screen voice talk mouse control', glyph: 'dive', run: () => go('#/skydive') },
    { title: 'Git: commit and push', words: 'commit push branch repository git', glyph: 'branch', run: () => { const btn = document.querySelector('[data-menu="chat-git"]'); if (state.thread && btn) openChatGit(btn); else go('#/git'); } },
    { title: 'Usage and plan limits', words: 'tokens cost price saved', glyph: 'chart', run: () => go('#/usage') },
    { title: 'Model speed', words: 'benchmark tokens per second', glyph: 'speed', run: () => go('#/speed') },
    { title: 'Settings', note: inApp ? '⌘,' : '', glyph: 'gear', run: () => go('#/settings') },
    ...AGENTS.map((a) => ({ title: `Talk to ${AGENT[a].spoken}`, words: 'new chat ask', mark: h('i', { class: `swatch agent-${a}` }), run: talk('solo', a) })),
    { title: 'Give the team a task', words: 'new talk together', glyph: 'people', run: talk('team') },
    ...(state.local?.models ?? []).filter((m) => !m.active).map((m) => ({ title: `Switch to ${m.name}`, words: 'local model use', glyph: 'chip', run: () => useModel(m.id) })),
    { title: 'Show or hide the sidebar', note: '⌘B', glyph: 'side', run: toggleSide },
  ], threadList());
}
/** Start in the project that is open, unless told which. */
function newTask(project = state.thread && rootOf(state.thread.runs[0]).projectDir) {
  if (project) state.drafts.get('new').project = project;
  go('#/new');
}

/** The projects on the list first, in the order they were put there, then every other one that has conversations, newest first. */
function projects() {
  const groups = new Map(listed().map((path) => [path, []]));
  for (const t of threadList()) { const key = t.project ?? ''; if (!groups.has(key)) groups.set(key, []); groups.get(key).push(t); }
  return groups;
}
const folded = new Set(JSON.parse(kept('folded') ?? '[]'));
let deleting = null;
function renderSide() {
  const box = $('.threads');
  // Seen even when this tab is in the background.
  document.title = state.asks.length ? `(${state.asks.length}) Sýnolo` : 'Sýnolo';
  void tell('badge', { count: state.asks.length });
  if (!box) return;
  const groups = [...projects()];
  const known = listed();
  const at = box.scrollTop;
  const key = JSON.stringify([groups.map(([project, threads]) => [project, known.includes(project), folded.has(project), threads.map((t) => [t.id, t.title, t.last.agent, t.last.state, asksOf(t.last).length, ago(t.last.createdAt)])]), deleting, state.thread?.id, state.view.id]);
  part(box, key, () => (groups.length ? groups.map(([project, threads]) => h('section', { class: 'project', 'data-path': project },
    h('div', { class: 'project-head' },
      h('button', { class: 'plain name', 'aria-expanded': String(!folded.has(project)), title: project || 'Conversations without a project', onclick: () => { if (!folded.delete(project)) folded.add(project); kept('folded', JSON.stringify([...folded])); renderSide(); } }, icon(project ? 'folder' : 'chat'), h('span', {}, project ? folder(project) : 'No project')),
      known.includes(project) && h('button', { class: 'plain take-off', title: 'Remove from the list. No files or conversations are deleted.', 'aria-label': `Remove ${folder(project)} from the list. No files or conversations are deleted.`, onclick: act(async () => { await removeProject(project); renderSide(); }) }, icon('cross')),
      h('button', { class: 'plain', title: project ? `New task in ${folder(project)}` : 'New task without a project', 'aria-label': project ? `New task in ${folder(project)}` : 'New task without a project', onclick: () => { state.drafts.get('new').project = project; go('#/new'); } }, icon('plus'))),
    !folded.has(project) && threads.map(threadRow))) : h('p', { class: 'hint none' }, 'Projects you add and tasks you start appear here.')));
  box.scrollTop = at;
}
/** Where a conversation stands, in the space of one letter. */
function leadMark(r) {
  const glyph = !isOver(r) ? (asksOf(r).length ? 'warn' : null) : { failed: 'cross', timed_out: 'clock' }[r.state];
  const waits = !isOver(r) && asksOf(r).length;
  return h('span', { class: `lead-mark agent-${r.agent} ${waits ? 'low-text' : glyph ? 'out-text' : ''}`, title: waits ? 'Waiting for you' : isOver(r) ? '' : 'Working' }, glyph ? icon(glyph) : isOver(r) ? h('i', { class: 'swatch' }) : spinner());
}
function threadRow(t) {
  const sure = deleting === t.id;
  const over = isOver(t.last);
  return h('div', { class: `thread-row ${sure ? 'sure' : ''}`, 'aria-current': state.thread?.id === t.id || state.view.id === t.id ? 'page' : null },
    h('button', { class: 'open', title: t.title, onclick: () => go(`#/thread/${t.id}`) }, leadMark(t.last), h('span', { class: 'title' }, t.title), h('time', { title: new Date(t.last.createdAt).toLocaleString() }, ago(t.last.createdAt))),
    over && h('button', { class: 'plain delete', title: 'Delete', 'aria-label': `Delete ${t.title}`, onclick: act(async () => {
      if (!sure) { deleting = t.id; renderSide(); setTimeout(() => { if (deleting === t.id) { deleting = null; renderSide(); } }, 4000); return; }
      deleting = null;
      await api('DELETE', `/api/threads/${t.id}`);
    }) }, sure ? 'Delete?' : icon('trash')));
}
function renderMeter() { $('.side-top-foot')?.replaceChildren(...[sideLimits()].filter(Boolean)); }
const sideButton = () => h('button', { class: 'plain show-side', title: 'Show the sidebar (⌘B)', 'aria-label': 'Show the sidebar', onclick: toggleSide }, icon('side'));
function renderMain() {
  const main = $('.main');
  if (!main) return;
  const { name } = state.view;
  if (name === 'thread') { main.replaceChildren(state.thread ? threadPage() : h('div', { class: 'boot' }, spinner())); if (state.thread) { paintThread(); toEnd(); } return; }
  if (name === 'skydive') { main.replaceChildren(h('div', { class: 'top drag' }, sideButton(), h('h1', {}, 'Hands-on'), h('div', { class: 'row sky-top' })), skydivePage()); return; }
  const at = $('.sheet')?.scrollTop ?? 0;
  main.replaceChildren(h('div', { class: 'top drag' }, sideButton()), PAGES[name] ? h('div', { class: 'sheet' }, PAGES[name]())
    : h('div', { class: 'start' }, h('div', { class: 'start-in' }, h('h1', {}), composer(), h('div', { class: 'ideas' }), h('div', { class: 'start-more' }))));
  if ($('.sheet')) $('.sheet').scrollTop = at;
}

// --- A conversation ---

/** Is the end in view? The conversation follows what is new only then, and never pulls back someone who scrolls away. */
let atEnd = true;
/** Where the page last put the conversation, or saw it. */
let talkAt = 0;
function readTalk() { const t = $('.talk'); if (Math.abs(t.scrollTop - talkAt) < 1) return; talkAt = t.scrollTop; atEnd = fromEnd() < 4; }
function toEnd() { const t = $('.talk'); t.scrollTop = t.scrollHeight; talkAt = t.scrollTop; atEnd = true; }
function threadPage() {
  atEnd = true;
  const talk = h('div', { class: 'talk', onscroll: () => { readTalk(); showEnd(); } }, h('div', { class: 'turns' }));
  // The message box takes room from the conversation as it grows. Whoever was reading the end stays there.
  new ResizeObserver(() => { if (!talk.isConnected) return; if (atEnd) toEnd(); showEnd(); }).observe(talk);
  return h('div', { class: 'thread' }, h('section', { class: 'chat', 'aria-label': 'Conversation' }, h('header', { class: 'top drag' }), talk, h('div', { class: 'below' }, h('button', { class: 'to-end', hidden: true, title: 'Go to the end', 'aria-label': 'Go to the end', onclick: () => { const t = $('.talk'); t.scrollTo({ top: t.scrollHeight, behavior: 'smooth' }); } }, icon('end'))), composer()), workspace(edge('work'), toggleWork));
}
const fromEnd = () => { const t = $('.talk'); return t.scrollHeight - t.scrollTop - t.clientHeight; };
function showEnd() { const to = $('.to-end'); if (to) to.hidden = fromEnd() < 160; }
function paintThread() {
  const { thread } = state;
  if (state.view.name !== 'thread' || !thread || !$('.turns')) return;
  const first = rootOf(thread.runs[0]);
  const last = rootOf(thread.runs.at(-1));
  const open = isOpen();
  $('.thread').classList.toggle('with-work', open);
  part($('.chat > .top'), JSON.stringify([thread.id, last.id, last.state, asksOf(last).length, open]), () => [sideButton(), first.projectDir && h('button', { class: 'where', type: 'button', title: `${first.projectDir}\nBranches, commits and pushing`, onclick: () => go(gitLink(first.projectDir)) }, folder(first.projectDir)), h('h1', { title: first.title }, first.title), h('button', { class: 'plain git-btn', type: 'button', 'data-menu': 'chat-git', 'aria-haspopup': 'dialog', 'aria-expanded': 'false', title: 'Git: commit and push', 'aria-label': 'Git', ...opens(openChatGit) }, icon('branch'), h('span', {}, 'Git')), statusMark(last),
    h('button', { class: 'plain', 'aria-pressed': String(open), title: `${open ? 'Hide' : 'Show'} the workspace (⌘J)`, 'aria-label': 'Workspace', onclick: toggleWork }, icon('panel'))]);
  readTalk();
  const box = $('.turns');
  for (const [i, run] of thread.runs.entries()) {
    if (!box.children[i]) box.append(h('article', { class: 'turn' }, ['said', 'by', 'log', 'asks', 'answer', 'made', 'foot'].map((c) => h('div', { class: c }))));
    paintTurn(box.children[i], run);
  }
  if (atEnd) toEnd();
  showEnd();
  paintSend();
  paintQueue();
  paintContext();
  paintTrouble();
  paintWork();
}

const opened = new Set();
const sentFiles = (files) => h('div', { class: 'said-files' }, files.map((f) => h('span', { title: f }, icon('file'), folder(f))));
function paintTurn(el, run) {
  const [said, by, log, asks, answer, made, foot] = el.children;
  const root = rootOf(run);
  const over = isOver(root);
  part(said, `${root.contentKept}/${root.prompt.length}/${pastedIn(root).length}`, () => (root.auto ? h('p', { class: 'by-itself' }, icon('again'), 'The limit reset, so this continued automatically.') : root.contentKept ? [sentMessage(root), root.files?.length > 0 && sentFiles(root.files), h('div', { class: 'said-more' },
    h('button', { class: 'plain', type: 'button', title: 'Copy the message', 'aria-label': 'Copy the message', onclick: act(async () => { await navigator.clipboard.writeText(root.prompt); toast('Copied.'); }) }, icon('copy')),
    h('button', { class: 'plain', type: 'button', title: 'Use again: put it in the message box', 'aria-label': 'Use again', onclick: () => useAgain(root) }, icon('again')))]
    : h('div', { class: 'bubble' }, h('span', { class: 'soft' }, 'This message was not saved.'))));
  part(by, `${root.agent}/${usedModel(root)}`, () => h('div', { class: `row agent-${root.agent}` }, h('i', { class: 'swatch' }), h('b', {}, AGENT[root.agent].name), usedModel(root) && h('span', { class: 'soft' }, usedModel(root)), root.role === 'lead' && h('span', { class: 'soft' }, 'leading the team')));
  paintLog(log, run, root, over);
  paintAsks(asks, root);
  part(answer, [root.state, root.output_text.length, root.contentKept].join(), () => answerBody(root, over));
  answer.className = `answer agent-${root.agent}`;
  const list = ordered(run).filter((t) => diffOf(t)?.files.length);
  part(made, JSON.stringify(list.map((t) => { const d = diffOf(t); return [t.id, t.state, d.applied, d.discarded, isDiscarding(t.id)]; })), () => list.map((t) => madeCard(run, t)));
  const cost = [...run.tasks.values()].reduce((n, t) => n + (t.result?.usage.costUsd ?? 0), 0);
  part(foot, `${root.state}`, () => over && root.contentKept && root.output_text && [
    h('button', { class: 'plain', title: 'Copy the answer', 'aria-label': 'Copy the answer', onclick: act(async () => { await navigator.clipboard.writeText(root.output_text); toast('Copied.'); }) }, icon('copy')),
    h('span', {}, when(root.endedAt)), cost > 0 && h('span', { title: 'What this would cost at API prices, as reported by Claude Code' }, `$${cost.toFixed(3)} API value`)]);
}
const RECENT = 5;
/** What the agents did: the last few steps while they work, one line once they are done. What the user said meanwhile always shows. */
function paintLog(box, run, root, over) {
  const open = opened.has(run.id);
  const calls = toolCalls(run.events);
  // How a run ended shows in other ways.
  const steps = merged(run.events.filter((e) => (e.taskId !== run.id || !['completed', 'failed', 'timed_out', 'cancelled', 'artifact'].includes(e.kind)) && speaks(e, calls)));
  const did = steps.filter((e) => !isTold(e) && !isAnswer(e));
  if (!box.firstChild) box.append(h('button', { class: 'log-head', type: 'button', onclick: () => { if (!opened.delete(run.id)) opened.add(run.id); paintThread(); } }, spinner(`agent-${root.agent}`), h('span', { class: 'clock' }), h('small'), icon('down')), h('ol', { class: 'steps' }));
  const [head, list] = box.children;
  const [spin, time, many, down] = head.children;
  head.setAttribute('aria-expanded', String(open));
  spin.hidden = over;
  say(time, clock(root));
  say(many, did.length ? `${did.length} ${did.length === 1 ? 'step' : 'steps'}` : '');
  down.style.display = did.length > (over ? 0 : RECENT) ? '' : 'none';
  const recent = new Set(over ? [] : did.slice(-RECENT));
  const shown = open ? steps : steps.filter((e) => isTold(e) || isAnswer(e) || recent.has(e));
  list.hidden = !shown.length;
  keyed(list, shown, (e) => stepKey(e, calls, waitingFor(e, run.events, over)), (e) => {
    if (isTold(e)) return h('li', { class: 'you-said' }, isQuestion(e) && h('div', { class: 'qa-label' }, 'Question'), e.data.text ? sentMessage({ id: e.data.id, prompt: e.data.text }) : h('div', { class: 'bubble' }, h('span', { class: 'soft' }, 'This message was not saved.')), e.data.files?.length > 0 && sentFiles(e.data.files), waitingFor(e, run.events, over) && h('p', { class: 'qa-waiting' }, spinner(), 'Waiting for an answer'), isQuestion(e) && over && !answeredIds(run.events).has(e.data.id) && h('p', { class: 'qa-waiting' }, 'The run ended before it answered this.'));
    if (isAnswer(e)) return h('li', { class: `replied agent-${e.agent}` }, h('div', { class: 'qa-head' }, h('i', { class: 'swatch', title: AGENT[e.agent].name }), h('b', {}, AGENT[e.agent].name), h('span', { class: 'qa-label' }, 'Answer')), e.data.text ? h('div', { class: 'prose' }, markdown(e.data.text)) : h('div', { class: 'bubble' }, h('span', { class: 'soft' }, 'This answer was not saved.')));
    const [text, glyph, tone = ''] = describe(e, calls);
    return h('li', { class: `agent-${e.agent} ${tone}` }, h('span', { class: 'glyph', title: AGENT[e.agent].name }, icon(glyph)), h('div', {}, text));
  });
}
function answerBody(t, over) {
  const trouble = over && t.result?.error && h('div', { class: 'notice bad' }, icon('warn'), h('span', {}, t.result.error));
  if (!t.contentKept && over) return [trouble, h('p', { class: 'soft' }, 'This answer was not saved. To keep prompts and answers after a restart, turn on saving in ', h('a', { href: '#/settings' }, 'Settings'), '.')];
  if (t.output_text) return [h('div', { class: `prose ${over ? '' : 'typing'}`, style: beat() }, markdown(t.output_text)), trouble];
  return over ? trouble || h('p', { class: 'soft' }, t.state === 'cancelled' ? 'Stopped before it answered.' : 'No text.') : null;
}
function madeCard(run, t) {
  const d = diffOf(t);
  const sum = (k) => d.files.reduce((n, f) => n + f[k], 0);
  return h('section', { class: `made-card agent-${t.agent}` },
    h('button', { class: 'plain review', title: 'Review the change', onclick: () => show('changes', run.id, t.id) }, icon('edit'), h('span', {}, h('b', {}, d.files.length === 1 ? (d.live ? folder(d.files[0].path) : d.files[0].path) : `${d.files.length} files changed`), h('small', {}, `${AGENT[t.agent].name} `, h('span', { class: 'plus' }, `+${sum('added')}`), ' ', h('span', { class: 'minus' }, `-${sum('removed')}`)))),
    changeButtons(t, d));
}

// --- Live updates ---

let queued = false;
function schedule() {
  if (queued) return;
  queued = true;
  setTimeout(() => { queued = false; paintThread(); paintSkydive(); }, 80);
}
const openRun = (id) => state.thread?.runs.find((r) => r.id === id);
function receive(m) {
  if (m.type === 'event') {
    const run = openRun(m.event.rootId);
    if (m.event.kind === 'replied' && document.hidden && (!run || !run.events.some((e) => e.seq === m.event.seq))) void tell('notify', { title: `${AGENT[m.event.agent].name} answered you`, body: m.event.data.text ? m.event.data.text.slice(0, 80) : 'This answer was not saved.', thread: m.event.rootId });
    if (run && !run.events.some((e) => e.seq === m.event.seq)) { run.events.push(m.event); schedule(); }
  } else if (m.type === 'task') {
    const { task } = m;
    const { id, rootId, agent, asks } = task;
    const waited = state.asks.length;
    const news = asks.filter((a) => !state.asks.some((x) => x.id === a.id));
    state.asks = [...state.asks.filter((a) => a.taskId !== id), ...asks.map((a) => ({ ...a, taskId: id, rootId, agent }))];
    const old = state.runs.find((r) => r.id === id);
    if (!task.parentId) {
      if (old) state.runs[state.runs.indexOf(old)] = task; else { state.runs.unshift(task); wasQueued(task); }
      addRun(task);
      joinSkydive(task);
    }
    if (news.length) void tell('notify', { title: `${AGENT[agent].name} is waiting for you`, body: news[0].text, thread: task.threadId });
    else if (old && !isOver(old) && isOver(task) && task.state !== 'cancelled') void tell('notify', { title: task.state === 'completed' ? 'Task done' : 'Task stopped', body: task.title, thread: task.threadId });
    if (!task.parentId || waited !== state.asks.length) { renderSide(); paintStart(); }
    if (state.view.name === 'git' && isOver(task)) void loadGit(true);
    const run = openRun(rootId);
    if (run) { run.tasks.set(id, task); schedule(); }
  } else if (m.type === 'text') {
    const task = openRun(m.rootId)?.tasks.get(m.taskId);
    if (task) { task.output_text += m.delta; schedule(); }
  } else if (m.type === 'forgotten') {
    state.runs = state.runs.filter((r) => r.threadId !== m.threadId);
    state.drafts.delete(m.threadId);
    if (state.thread?.id === m.threadId) go('#/new'); else { renderSide(); paintStart(); }
  } else if (m.type === 'metric') {
    state.metrics.push(m.metric);
    if (state.view.name === 'speed' && m.metric.arm === 'task') renderMain();
  } else if (m.type === 'local') gotLocal(m.local);
  else if (m.type === 'queue') gotQueue(m.queue);
  else if (m.type === 'remote') gotRemote(m.remote);
  else if (m.type === 'limits') { state.limits = m.limits; paintLeft(); }
  else if (m.type === 'usage') usageNews();
  else if (m.type === 'bench') {
    state.bench = m.report;
    if (m.report.state !== 'running') {
      if (m.report.done) state.lastBench = m.report;
      if (m.report.state === 'failed') toast(m.report.error, true);
    }
    if (state.view.name === 'speed') renderMain();
  }
}
/** Everything that tells how much of a plan is left. */
function paintLeft() { renderMeter(); paintLimits(); paintTrouble(); paintStart(); paintSkydive(); }
/** Clocks move on while agents work. */
setInterval(() => {
  tickSkydive();
  const last = state.view.name === 'thread' && state.thread?.runs.at(-1);
  if (!last || isOver(rootOf(last))) return;
  const text = $('.turn:last-child .clock');
  if (text) say(text, clock(rootOf(last)));
  tickWork();
}, 500);

/** Times until a reset, and how long ago things were. */
setInterval(() => { if (document.hidden) return; paintLeft(); renderSide(); }, 60_000);

async function load() {
  const [s, local, metrics] = await Promise.all([api('GET', '/api/state'), api('GET', '/api/local'), api('GET', '/api/metrics')]);
  Object.assign(state, { version: s.version, runs: s.runs, asks: s.asks, config: s.config, limits: s.limits, setup: s.setup, usage: null, bench: s.bench, hardware: s.hardware, local, metrics });
  gotQueue(s.queue);
}

let connected = false;
function listen() {
  const source = new EventSource('/api/events');
  source.onmessage = (e) => receive(JSON.parse(e.data));
  source.onopen = async () => {
    try {
      // Load again on every reconnect, so nothing missed while away stays missing.
      await load();
      if (connected) toast('Connected again.');
      const again = connected;
      if (!connected) recall();
      connected = true;
      if (again && state.view.name === 'thread' && state.thread) await refreshThread(); else await route();
      // The app covers the page with its opening until now.
      void tell('ready');
      void loadAgents();
    } catch (error) { toast(error.message, true); }
  };
  // A page kept for the Back button would hold on to its line to the server, and browsers allow only a few.
  window.addEventListener('pagehide', () => source.close(), { once: true });
  let warned = false;
  source.onerror = () => { if (connected && !warned) { warned = true; toast(`Lost the Sýnolo server. Trying to reconnect.${inApp ? '' : ' If it stays away, run: synolo ui'}`, true); setTimeout(() => { warned = false; }, 30_000); } };
}

Object.assign(ui, { route, main: renderMain, meter: renderMeter, paint: paintThread, loadAgents, addRun, side: renderSide, pills: () => { paintPills(); paintSkydive(); }, start: paintStart, paintLeft,
  /** What macOS allows has changed. Not under the user's hands: a dialog that is open draws itself. */
  mac: () => { if (state.view.name === 'settings' && state.view.part === 'rules' && !$('.agree')) renderMain(); paintSkydive(); } });

// The app has these in its menus, and calls them from there.
const COMMANDS = { new: () => newTask(), find, side: toggleSide, work: toggleWork, usage: () => go('#/usage'), settings: () => go('#/settings'), speed: () => go('#/speed'), git: () => go('#/git'), skydive: () => go('#/skydive') };
// Nothing to go to before setup is done.
const command = (name) => { if (state.config && state.view.name !== 'welcome') COMMANDS[name]?.(); };
window.addEventListener('synolo', (e) => command(e.detail));
if (inApp) {
  document.documentElement.classList.add('in-app');
  window.addEventListener('focus', () => { if (document.activeElement === document.body) $('.composer textarea, .sky textarea')?.focus(); });
  document.addEventListener('mousedown', (e) => { if (e.button === 0 && e.target.closest('.drag') && !e.target.closest('button, a, input, select, .edge')) void tell(e.detail === 2 ? 'zoom' : 'drag'); });
} else {
  document.addEventListener('keydown', (e) => { const name = (e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && { b: 'side', j: 'work', k: 'find' }[e.key]; if (name) { e.preventDefault(); command(name); } });
}
theme();
// Picked in the other window.
window.addEventListener('storage', (e) => { if (e.key === 'theme') theme(); });
window.addEventListener('hashchange', route);
window.addEventListener('pageshow', (e) => { if (e.persisted) listen(); });
window.addEventListener('resize', schedule);
listen();
