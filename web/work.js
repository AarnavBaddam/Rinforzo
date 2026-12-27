import { AGENT, SOURCE, STATE, count, duration, fileDiffs, h, icon, markdown, since, spinner } from './dom.js';
import { openChatGit } from './chat-git.js';
import { askNow } from './composer.js';
import { gitLink } from './git.js';
import { canQueue } from './queue.js';
import { describe, merged, speaks, stepKey, toolCalls } from './log.js';
import { effortName, usedModel } from './names.js';
import { $, act, api, asksOf, diffOf, go, isOver, keyed, ordered, part, rootOf, say, state, toast, ui } from './state.js';
import { followTimeline, paintTracks } from './timeline.js';

/** The workspace beside a conversation: what the agents of one run are doing, and what came of it. */

const TABS = { progress: ['Progress', 'people'], changes: ['Changes', 'edit'], terminal: ['Terminal', 'terminal'], browser: ['Screen', 'screen'] };
const EDITS = ['edit_file', 'write_file', 'delete_file'];
const COMMANDS = ['run_command', 'check_command'];

export function statusMark(t, words = true) {
  if (!isOver(t) && asksOf(t).length) return h('span', { class: 'status waiting', title: 'Waiting for you' }, icon('warn'), words && 'Waiting for you');
  const glyph = { completed: 'check', failed: 'cross', timed_out: 'clock', cancelled: 'stop', queued: 'clock' }[t.state];
  return h('span', { class: `status ${t.state} agent-${t.agent}`, title: STATE[t.state] }, glyph ? icon(glyph) : spinner(), words && STATE[t.state]);
}

export const shownRun = () => state.thread?.runs.find((r) => r.id === state.work.run) ?? state.thread?.runs.at(-1);
const pictures = (run) => run.events.filter((e) => e.kind === 'screenshot' && e.data.id);
const commands = (run) => [...toolCalls(run.events).values()].filter((c) => COMMANDS.includes(c.start.data.name));
const changed = (run) => ordered(run).filter((t) => diffOf(t)?.files.length);

/** Worth showing without being asked: there is more to see than one agent's answer. */
export const worthOpening = (run) => { const { permissions: p } = rootOf(run); return p.write || p.app || p.screen || run.tasks.size > 1; };
/** Beside the conversation when there is room for both. style.css has the same number, and shows one at a time below it. */
const BOTH = 640;
export const isOpen = () => state.work.open ?? (($('.main')?.clientWidth ?? innerWidth) >= BOTH + 120 && Boolean(state.thread?.runs.some(worthOpening)));

/** Until the user picks a tab, show whatever the agents are busy with, and in the end what they made. */
function followed(run) {
  if (isOver(rootOf(run))) return changed(run).length ? 'changes' : pictures(run).length ? 'browser' : 'progress';
  const last = run.events.findLast((e) => ['tool_start', 'delegated', 'plan', 'screenshot'].includes(e.kind));
  if (!last) return 'progress';
  const name = last.data.name ?? '';
  return last.kind === 'screenshot' || /^(browser|simulator|screen)_/.test(name) ? 'browser' : COMMANDS.includes(name) ? 'terminal' : EDITS.includes(name) ? 'changes' : 'progress';
}

export function show(tab, run, task = null) {
  Object.assign(state.work, { open: true, tab, run, task, shot: null });
  ui.paint();
}

let hide = () => {};
/** `edge` is the handle between it and the conversation, and `toggle` puts it away. */
export function workspace(edge, toggle) {
  hide = toggle;
  const body = h('div', { class: 'work-body', onscroll: () => { if (moved(body)) ui.paint(); } });
  return h('section', { class: 'work', 'aria-label': 'Workspace' }, edge, h('div', { class: 'work-bar drag' }), body);
}

// --- Where the user is reading ---
//
// The place belongs to the user. Drawing may never move it: what stays on the page is kept, not made again, and the first
// thing in view stays where it is when something above it grows. New activity is followed only from the very end.

/** Where the page last put the workspace, or saw it. Anything else is the user's doing. */
let placed = 0;
/** At the end of the steps or the terminal, and going along with what is added. */
let along = false;
let looked = null;
/** Where each tab of each run was left. */
const left = new Map();

/** Has the user scrolled since? Then the tab stays, too, until they ask to follow again. True when that is news. */
function moved(body) {
  if (!body.dataset.tab || !body.clientHeight || Math.abs(body.scrollTop - placed) < 1) return false;
  placed = body.scrollTop;
  left.set(body.dataset.tab, placed);
  along = placed > 0 && body.scrollHeight - body.clientHeight - placed < 4;
  return hold(body.dataset.tab);
}
function hold(where) {
  if (state.work.tab) return false;
  const [run, tab] = where.split('/');
  Object.assign(state.work, { tab, run });
  return true;
}
/** The first thing in view, and what it is part of: the smallest may be drawn again. */
function inView(body) {
  const { top } = body.getBoundingClientRect();
  const found = [];
  for (let el = body; el && found.length < 4;) {
    el = [...el.children].find((c) => c.getBoundingClientRect().bottom > top + 1);
    if (el) found.unshift([el, el.getBoundingClientRect().top]);
  }
  return found;
}
function steady(body, draw) {
  const from = placed;
  const seen = from > 0 && !along ? inView(body) : [];
  draw();
  const [el, was] = seen.find(([x]) => x.isConnected && x.getClientRects().length) ?? [];
  // Counted within the content: with less in it, the browser may have pulled the page up while it was drawn.
  let to = el ? Math.max(el.getBoundingClientRect().top + body.scrollTop - was, 0) : from;
  // Less to show than before would pull the page up. There is room below for as long as it is needed.
  const room = body.lastElementChild;
  if (along) to = Infinity;
  const end = room.getBoundingClientRect().top - body.getBoundingClientRect().top + body.scrollTop;
  const need = to > 0 && to < Infinity ? Math.max(Math.ceil(to + body.clientHeight - end), 0) : 0;
  if (room.offsetHeight !== need) room.style.height = `${need}px`;
  if (to === Infinity) to = body.scrollHeight - body.clientHeight;
  if (Math.abs(body.scrollTop - to) >= 1) body.scrollTop = to;
  placed = body.scrollTop;
}

export function paintWork() {
  const latest = shownRun();
  if (!latest || !isOpen()) return;
  const body = $('.work-body');
  moved(body);
  const run = shownRun();
  const tab = state.work.tab ?? followed(run);
  const counts = { changes: new Set(changed(run).flatMap((t) => diffOf(t).files.map((f) => f.path))).size, terminal: commands(run).length, browser: pictures(run).length };
  const turn = state.thread.runs.indexOf(run) + 1;
  const live = !isOver(rootOf(state.thread.runs.at(-1)));
  part($('.work-bar'), JSON.stringify([run.id, tab, state.work.tab, counts, state.thread.runs.length, live]), () => [
    h('button', { class: 'plain to-chat', type: 'button', title: 'Back to the conversation (⌘J)', 'aria-label': 'Back to the conversation', onclick: () => hide() }, icon('back')),
    h('div', { class: 'tabs', role: 'tablist' }, Object.entries(TABS).map(([key, [label, glyph]]) =>
      h('button', { role: 'tab', 'aria-selected': String(tab === key), title: label, onclick: () => { Object.assign(state.work, { tab: key, run: run.id }); ui.paint(); } }, icon(glyph), h('span', {}, label), counts[key] > 0 && h('small', {}, counts[key])))),
    state.thread.runs.length > 1 && h('span', { class: 'hint turn' }, `Message ${turn}`),
    state.work.tab && live && h('button', { class: 'btn small', title: 'Show what the agents are doing as they do it', onclick: () => { Object.assign(state.work, { tab: null, run: null, task: null }); followTimeline(state.thread.runs.at(-1).id); along = false; ui.paint(); } }, 'Follow'),
  ]);
  const where = `${run.id}/${tab}`;
  if (body.dataset.tab !== where) {
    body.dataset.tab = where;
    body.replaceChildren();
    // Back to where the user left it. The terminal is read from its end.
    along = tab === 'terminal' && !left.has(where);
    placed = state.work.tab ? left.get(where) ?? 0 : 0;
  }
  // Another agent's steps were asked for, not more of the same.
  if (tab === 'progress' && looked !== state.work.task) along = false;
  looked = state.work.task;
  steady(body, () => ({ progress, changes, terminal, browser })[tab](body, run));
}
/** Time goes on while agents work: only the bars and their times. */
export function tickWork() {
  const tracks = $('.work .tracks');
  const run = shownRun();
  if (tracks && run && isOpen() && !isOver(rootOf(run))) paintTracks(tracks, run);
}
const slots = (body, ...names) => {
  if (!body.childElementCount) body.append(...names.map((n) => h('div', { class: n })), h('div', { class: 'room', 'aria-hidden': 'true' }));
  return [...body.children];
};
const nothing = (glyph, text) => h('div', { class: 'nothing' }, icon(glyph), h('p', {}, text));

// --- Progress: the plan, every agent on one clock, and one agent in detail ---

function progress(body, run) {
  const [plan, tracks, detail, did] = slots(body, 'plan', 'tracks', 'detail', 'did');
  const root = rootOf(run);
  paintPlan(plan, root.plan);
  paintTracks(tracks, run);
  const t = run.tasks.get(state.work.task) ?? root;
  taskDetail(detail, run, t);
  paintDid(did, run, t);
}
/** The plan, with what is finished crossed off. Made once and changed in place, so that a step is seen being crossed off. */
function paintPlan(box, plan) {
  box.hidden = !plan;
  if (!plan) return;
  const { summary, steps, done = [] } = plan;
  part(box, JSON.stringify([summary, steps]), () => [h('div', { class: 'row spread' }, h('h3', {}, 'Plan'), h('span', { class: 'hint num plan-count' })), h('p', { class: 'soft' }, summary),
    steps.length > 0 && [h('div', { class: 'progress', role: 'progressbar', 'aria-label': 'Steps finished', 'aria-valuemin': 0, 'aria-valuemax': steps.length }, h('i')), h('ol', { class: 'plan-steps' }, steps.map((s) => h('li', {}, h('span', { class: 'plan-mark' }, icon('check')), h('span', {}, h('span', { class: 'plan-words' }, s), h('span', { class: 'unseen' })))))]]);
  if (!steps.length) return;
  say(box.querySelector('.plan-count'), `${done.length} of ${steps.length} done`);
  const bar = box.querySelector('.progress');
  bar.setAttribute('aria-valuenow', done.length);
  bar.firstChild.style.width = `${(done.length / steps.length) * 100}%`;
  for (const [i, li] of [...box.querySelectorAll('.plan-steps li')].entries()) { li.classList.toggle('done', done.includes(i)); say(li.querySelector('.unseen'), done.includes(i) ? ' (done)' : ''); }
}
const DONE = [['read_file', 'read', 'file'], ['list_files find_files search', 'searched', 'time'], ['edit_file write_file delete_file', 'changed files', 'time'], ['run_command', 'ran', 'command'], ['web_search web_fetch', 'used the web', 'time'],
  ['browser_open browser_look browser_click browser_type browser_screenshot', 'used the browser', 'time'], ['screen_look screen_do', 'used the screen', 'time']];
/** What one agent did, step by step with the time. The conversation shows only the last few, and none once it is over. */
function paintDid(box, run, t) {
  const calls = toolCalls(run.events);
  const steps = merged(run.events.filter((e) => e.taskId === t.id && !['completed', 'message', 'plan', 'artifact'].includes(e.kind) && speaks(e, calls)));
  box.hidden = !steps.length;
  if (!box.firstChild) box.append(h('div', { class: 'row spread' }), h('p', { class: 'soft' }), h('ol', { class: 'steps timed' }));
  const [head, sum, list] = box.children;
  part(head, String(steps.length), () => [h('h3', {}, 'Step by step'), h('span', { class: 'hint' }, `${steps.length} ${steps.length === 1 ? 'step' : 'steps'}`)]);
  const names = [...calls.values()].filter((c) => c.start.taskId === t.id).map((c) => c.start.data.name);
  const sums = DONE.map(([names2, did, what]) => [names.filter((n) => names2.split(' ').includes(n)).length, did, what]).filter(([n]) => n).map(([n, did, what]) => `${did} ${n} ${what}${n === 1 ? '' : 's'}`).join(', ');
  part(sum, sums, () => sums && [sums.replace(/^./, (c) => c.toUpperCase()), '.']);
  sum.hidden = !sums;
  keyed(list, steps.slice(-60), (e) => stepKey(e, calls), (e) => {
    const [text, glyph, tone = ''] = describe(e, calls);
    return h('li', { class: tone }, h('span', { class: 'glyph' }, icon(glyph)), h('div', {}, text), h('time', {}, since(e.ts, rootOf(run).createdAt)));
  });
}
const MAY = [['full', 'full access'], ['write', 'may change code'], ['app', 'app control'], ['screen', 'uses your screen']];
/** Each part by itself, so that text coming in does not close what the user opened. */
function taskDetail(box, run, t) {
  const isRoot = t.id === run.id;
  const u = t.result?.usage ?? {};
  // A summary made on the way is measured too, but has no speed.
  const metric = run.events.findLast((e) => e.taskId === t.id && e.kind === 'metric' && (e.data.prefillTps || e.data.decodeTps));
  if (!box.firstChild) box.append(...['row spread', 'task-title', 'facts', 'hint', 'trouble-is', 'prose', 'asked', 'ask-lead'].map((c) => h('div', { class: c })));
  const [head, title, facts, place, trouble, said, asked, ask] = box.children;
  part(head, [t.id, t.state, asksOf(t).length].join(), () => [h('h3', { class: `row agent-${t.agent}` }, h('i', { class: 'swatch' }), AGENT[t.agent].name, h('span', { class: 'soft' }, t.role === 'solo' ? '' : t.role)), statusMark(t)]);
  part(title, isRoot ? '' : t.title, () => (isRoot ? null : t.title));
  part(facts, [t.id, t.state, usedModel(t), t.context?.used, metric?.seq].join(), () => {
    const m = metric?.data;
    return [usedModel(t) && h('span', {}, usedModel(t)), t.effort && h('span', {}, `${effortName(t.effort)} effort`),
      typeof t.context?.used === 'number' && t.context.size > 0 && h('span', { title: `${t.context.used.toLocaleString()} of ${t.context.size.toLocaleString()} tokens${t.context.estimated ? ', an estimate' : ''}` }, `Context ${t.context.estimated ? '~' : ''}${Math.round((t.context.used / t.context.size) * 100)}% full`),
      h('span', {}, MAY.find(([k]) => t.permissions[k])?.[1].replace(/^./, (c) => c.toUpperCase()) ?? 'Look only', t.permissions.screen && t.permissions.full ? ', uses your screen' : ''),
      t.result && h('span', {}, `Took ${duration(t.result.timing.totalMs)}`), t.result?.timing.queuedMs > 500 && h('span', {}, `Waited ${duration(t.result.timing.queuedMs)}`),
      u.inputTokens !== undefined && h('span', {}, `${count(u.inputTokens)} tokens in, ${count(u.outputTokens)} out`),
      u.costUsd > 0 && h('span', { title: 'What this would cost at API prices, as reported by Claude Code' }, `$${u.costUsd.toFixed(3)} API value`),
      m?.prefillTps && h('span', { title: SOURCE[m.prefillTps.source] }, `Read ${m.prefillTps.source === 'estimated' ? '~' : ''}${m.prefillTps.value.toFixed(0)} tok/s`),
      m?.decodeTps && h('span', { title: SOURCE[m.decodeTps.source] }, `Write ${m.decodeTps.source === 'estimated' ? '~' : ''}${m.decodeTps.value.toFixed(1)} tok/s`)];
  });
  part(place, t.workspace?.branch ?? '', () => t.workspace && ['Works in its own copy, on branch ', h('code', {}, t.workspace.branch)]);
  // The lead's own answer is already in the conversation.
  const error = !isRoot && t.result?.error;
  part(trouble, error || '', () => error && h('div', { class: 'notice bad' }, icon('warn'), error));
  part(said, isRoot ? '' : `${t.id}/${t.output_text.length}`, () => !isRoot && t.output_text && markdown(t.output_text));
  part(asked, !isRoot && t.contentKept && t.prompt ? t.id : '', () => !isRoot && t.contentKept && t.prompt && h('details', {}, h('summary', { class: 'soft' }, 'What it was asked'), h('div', { class: 'prompt' }, [t.prompt, t.contextPrompt].filter(Boolean).join('\n\n'))));
  part(ask, [t.id, t.state, isRoot, isOver(rootOf(run)), canQueue()].join(), () => !isRoot && ['queued', 'running'].includes(t.state) && !isOver(rootOf(run)) && canQueue() && h('button', { class: 'btn small', type: 'button', title: `Ask the lead about ${AGENT[t.agent].name}`, 'aria-label': `Ask the lead about ${AGENT[t.agent].name}`, onclick: act(() => askNow(`What is ${AGENT[t.agent].name} doing on "${t.title}", and is it going well?`)) }, 'Ask the lead about this'));
}

// --- Changes ---

function changes(body, run) {
  const [box] = slots(body, 'changes');
  const list = changed(run);
  const edits = run.events.filter((e) => e.kind === 'tool_start' && EDITS.includes(e.data.name));
  const key = JSON.stringify([list.map((t) => [t.id, t.state, diffOf(t).applied, diffOf(t).discarded, discarding === t.id]), isOver(rootOf(run)) || edits.length]);
  part(box, key, () => {
    if (list.length) return list.map((t) => change(run, t));
    if (isOver(rootOf(run))) return nothing('edit', 'No files were changed.');
    const files = [...new Set(edits.map((e) => e.data.detail).filter(Boolean))];
    if (!edits.length) return nothing('edit', 'Files the agents change appear here.');
    return h('section', { class: 'card' }, h('h3', { class: 'row' }, spinner(), 'Being edited'), h('ul', { class: 'files' }, files.map((f) => h('li', {}, f))), h('p', { class: 'hint' }, rootOf(run).permissions.full ? 'These are your real files. You can review the change, and undo it, once the agent is done.' : 'You can review and apply the change once the agent is done.'));
  });
}
function change(run, t) {
  const d = diffOf(t);
  const clashes = run.events.filter((e) => e.kind === 'conflict' && (e.taskId === t.id || e.data.otherTaskId === t.id));
  const shared = [...new Set(clashes.flatMap((e) => e.data.files ?? []))];
  const before = (d.includes ?? []).filter((id) => { const x = state.thread.runs.map((r) => r.tasks.get(id)).find(Boolean); return x && !diffOf(x)?.applied && !diffOf(x)?.discarded; });
  const files = fileDiffs(d.patch);
  return h('section', { class: `change agent-${t.agent}` },
    h('div', { class: 'change-head' }, h('i', { class: 'swatch' }), h('div', {}, h('b', {}, t.parentId ? t.title : AGENT[t.agent].name), h('span', { class: 'hint' }, `${t.parentId ? `${AGENT[t.agent].name}, ` : ''}${d.files.length} ${d.files.length === 1 ? 'file' : 'files'}`)), changeButtons(t, d)),
    !d.live && !d.discarded && t.state !== 'completed' && h('div', { class: 'notice warn' }, icon('warn'), 'This agent did not finish, so its change cannot be applied from here. You can still open its copy.'),
    shared.length > 0 && !d.applied && !d.discarded && h('div', { class: 'notice warn' }, icon('warn'), `Another agent also changed ${shared.join(', ')}. Applying both may not work.`),
    before.length > 0 && !d.applied && !d.discarded && h('div', { class: 'notice' }, icon('edit'), 'This builds on an earlier change in this conversation. Applying it applies that one first.'),
    d.files.map((f, i) => { const one = files.find((x) => x.path === f.path); return h('details', { class: 'file', open: i < 12 }, h('summary', {}, icon('file'), h('span', { class: 'path', title: f.path }, h('bdi', {}, f.path)), one?.kind && h('small', { class: 'soft' }, one.kind), f.added > 0 && h('span', { class: 'plus' }, `+${f.added}`), f.removed > 0 && h('span', { class: 'minus' }, `-${f.removed}`)), one?.body ? numbered(one.body) : h('p', { class: 'hint' }, 'Nothing to show for this file.')); }));
}
export function changeButtons(t, d) {
  if (d.discarded) return h('span', { class: 'status cancelled' }, d.live ? 'Undone' : 'Discarded');
  if (d.live) return h('div', { class: 'row' }, h('span', { class: 'status completed' }, icon('check'), 'In your files'), isOver(t) && toGit(t), isOver(t) && discardButton(t, 'Undo', 'Put the old files back?', 'Your files are back as they were.'));
  return h('div', { class: 'row' },
    t.workspace && h('button', { class: 'btn small ghost', title: `Open its copy\n${t.workspace.path}\nBranch ${t.workspace.branch}`, 'aria-label': 'Open its copy', onclick: act(() => api('POST', `/api/tasks/${t.id}/open`)) }, icon('out')),
    discardButton(t),
    d.applied ? [h('span', { class: 'status completed' }, icon('check'), 'Applied'), toGit(t)]
      : t.state === 'completed' && h('button', { class: 'btn small primary', onclick: act(async () => { await api('POST', `/api/tasks/${t.id}/apply`); toast('Applied. The changes are uncommitted in your project.'); }) }, 'Apply'));
}
const toGit = (t) => h('button', { class: 'btn small', title: 'Commit this and push it', onclick: () => { if (t.projectDir) go(gitLink(t.projectDir)); else { const btn = document.querySelector('[data-menu="chat-git"]'); if (btn) openChatGit(btn); else go('#/git'); } } }, icon('branch'), 'Commit…');
let discarding = null;
/** Asks once more in place, since a discarded change cannot be brought back. */
function discardButton(t, label = 'Discard', question = 'Delete it for good?', done = 'Discarded.') {
  const sure = discarding === t.id;
  return h('button', { class: `btn small ${sure ? 'danger' : 'ghost'}`, onclick: act(async () => {
    if (!sure) { discarding = t.id; ui.paint(); setTimeout(() => { if (discarding === t.id) { discarding = null; ui.paint(); } }, 5000); return; }
    discarding = null;
    await api('POST', `/api/tasks/${t.id}/discard`);
    toast(done);
  }) }, sure ? question : label);
}
export const isDiscarding = (id) => discarding === id;
/** Changed lines with their line numbers in the old and the new file. */
function numbered(body) {
  const MAX = 2000;
  const lines = body.split('\n');
  let a = 0;
  let b = 0;
  return h('pre', { class: 'diff' }, lines.slice(0, MAX).map((l) => {
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)/.exec(l);
    if (hunk) { a = +hunk[1]; b = +hunk[2]; return h('span', { class: 'hunk' }, h('i', {}, ''), h('i', {}, ''), ` ${hunk[3].trim() || '⋯'}\n`); }
    if (l.startsWith('\\')) return null;
    const kind = l.startsWith('+') ? 'add' : l.startsWith('-') ? 'del' : '';
    return h('span', { class: kind }, h('i', {}, kind === 'add' ? '' : a++), h('i', {}, kind === 'del' ? '' : b++), `${l[0] ?? ' '} ${l.slice(1)}\n`);
  }), lines.length > MAX && h('span', { class: 'hunk' }, ` ${lines.length - MAX} more lines. Use "secondo diff" to see them all.\n`));
}

// --- Terminal ---

function terminal(body, run) {
  const [box] = slots(body, 'terminal');
  const list = commands(run);
  const asked = new Set(state.asks.filter((a) => a.kind === 'command').map((a) => a.taskId));
  const over = isOver(rootOf(run));
  if (!list.length) { keyed(box, [over], (x) => `none/${x}`, () => nothing('terminal', over ? 'No commands were run.' : 'Commands the agents run appear here.')); return; }
  // One that is done never changes again, so it keeps its place in long output.
  keyed(box, list, ({ start, end }) => `${start.seq}/${end ? 'end' : [asked.has(start.taskId), over]}`, ({ start, end }) => {
    const { output, note, ok, denied } = end?.data ?? {};
    return h('div', { class: `command agent-${start.agent}` },
      h('div', { class: 'command-head' }, h('i', { class: 'swatch', title: AGENT[start.agent].name }), h('code', {}, start.data.name === 'check_command' ? `# checked on ${start.data.detail ?? 'a command'}` : start.data.detail ?? '(not saved)'), h('time', {}, since(start.ts, rootOf(run).createdAt))),
      output && h('pre', {}, output.trimEnd()),
      !end ? h('span', { class: 'command-note' }, !over && spinner(), over ? 'Never finished' : asked.has(start.taskId) ? 'Waiting for you' : 'Running') : (note || denied || !ok) && h('span', { class: `command-note ${ok ? '' : 'bad'}` }, denied ? 'You did not allow this' : note ?? 'Failed'));
  });
}

// --- Browser ---

function browser(body, run) {
  const [box] = slots(body, 'browser');
  const list = pictures(run);
  const now = list.find((e) => e.data.id === state.work.shot) ?? list.at(-1);
  const strip = box.querySelector('.strip');
  const at = strip && [strip.scrollLeft, strip.scrollWidth - strip.clientWidth - strip.scrollLeft < 4];
  part(box, `${list.length}/${now?.data.id}/${isOver(rootOf(run))}`, () => {
    if (!now) return nothing('globe', isOver(rootOf(run)) ? 'No pictures were taken, or they are no longer kept.' : 'What agents see on your screen, in the browser and in simulators appears here.');
    return [
      h('figure', { class: 'screen' }, h('figcaption', {}, h('i', { class: `swatch agent-${now.agent}` }), h('span', {}, (now.data.label ?? 'Picture').replace(/^./, (c) => c.toUpperCase())), h('time', {}, since(now.ts, rootOf(run).createdAt))),
        h('img', { src: `/api/pictures/${now.data.id}`, alt: `Picture of ${now.data.label ?? 'the screen'}`, onerror: (e) => e.target.replaceWith(nothing('eye', 'This picture is no longer kept.')) })),
      list.length > 1 && h('div', { class: 'strip' }, list.map((e) => h('button', { 'aria-pressed': String(e === now), title: e.data.label, onclick: () => { state.work.shot = e.data.id; state.work.tab = 'browser'; ui.paint(); } }, h('img', { src: `/api/pictures/${e.data.id}`, alt: e.data.label, onerror: (x) => x.target.parentNode.remove() })))),
    ];
  });
  const fresh = box.querySelector('.strip');
  if (at && fresh && fresh !== strip) fresh.scrollLeft = at[1] ? fresh.scrollWidth : at[0];
}
