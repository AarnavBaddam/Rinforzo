import { agree, loadMac, screenReady } from './access.js';
import { paintContext } from './context.js';
import { AGENT, AGENTS, h, icon, trio, until } from './dom.js';
import { limitOf, moment, outOf, resetText } from './limits.js';
import { choice, openMenu, pill } from './menu.js';
import { modelPicker, useModel } from './models.js';
import { activeLocal, effortFor, effortName, effortsOf, modelFor, modelsOf, SHORT, standardModel } from './names.js';
import { addProject, listed, short } from './projects.js';
import { canQueue, enqueue, paintQueue } from './queue.js';
import { hasContent, isLong, moveWith, pastedBoxes, pastedIn, rememberPasted, takeApart, whole } from './paste.js';
import { LIMITS } from './settings.js';
import { $, act, api, folder, go, inApp, isOver, kept, part, rootOf, state, tell, toast, ui } from './state.js';
import { resetButton } from './resets.js';

const BLURB = { team: 'One of them leads: it plans, hands out work and combines the answers', claude: 'Strong at planning, code and review', codex: 'OpenAI’s agent. Strong at code and review', local: 'Private, on this Mac' };
export const ACCESS = {
  look: ['Look only', 'Read and search files and the web.', 'eye'],
  app: ['App control', 'Also run it, and try it in a browser or an iPhone simulator.', 'globe'],
  code: ['Change code', 'Also edit files in its own copy. Yours change only when you apply the result.', 'edit'],
  full: ['Full access', 'Any file on this Mac and any command, without asking. Works on your real files.', 'bolt'],
};
const usesLocal = (d) => d.agent === 'local' || (d.mode === 'team' && d.team.includes('local'));

/** Whether the message box is shown past its usual five lines. */
let expanded = false;
/** The message box, for a new conversation or to go on with the open one. */
export function composer() {
  expanded = false;
  const d = state.draft;
  d.pasted ??= [];
  d.files ??= [];
  const area = h('textarea', {
    rows: 1, 'aria-label': 'Message', placeholder: hintText(), value: d.prompt,
    oninput: () => { moveWith(d, d.prompt, area.value); d.prompt = area.value; earlier = null; fit(); paintPasted(); paintSend(); },
    onpaste: (e) => paste(e, area),
    onscroll: () => paintOverflow(area),
    onpointerdown: () => { earlier = null; },
    onkeydown: (e) => {
      if (e.key === 'Enter' && e.metaKey && !e.shiftKey && !e.isComposing && running() && canQueue()) { e.preventDefault(); void send(true); return; }
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); void send(); return; }
      if ((e.key === 'ArrowUp' || e.key === 'ArrowDown') && !e.shiftKey && !e.altKey && !e.metaKey && !e.ctrlKey && !e.isComposing) { if (leaf(e.key === 'ArrowUp' ? 1 : -1)) e.preventDefault(); return; }
      // Any other key means the user is at work in the text, where the arrows move the cursor.
      if (!['Shift', 'Alt', 'Meta', 'Control'].includes(e.key)) earlier = null;
    },
  });
  earlier = null;
  const overflowNote = h('span', { class: 'overflow-note' });
  const overflowButton = h('button', { type: 'button', class: 'overflow-btn', 'aria-expanded': 'false', onclick: () => { expanded = !expanded; overflowButton.setAttribute('aria-expanded', String(expanded)); fit(); area.focus({ preventScroll: true }); } });
  const overflow = h('div', { class: 'overflow', hidden: true }, overflowNote, overflowButton);
  const box = h('div', { class: 'composer' }, h('div', { class: 'trouble' }), h('div', { class: 'quick', role: 'group', 'aria-label': 'Quick questions' }), h('section', { class: 'queue', 'aria-label': 'Messages that wait' }),
    h('div', { class: 'box' }, h('div', { class: 'pastes', role: 'list', 'aria-label': 'Attached' }), overflow, area, h('div', { class: 'bar' }, h('div', { class: 'segment who', role: 'radiogroup', 'aria-label': 'Who answers' }), h('div', { class: 'pills with' }), attachButton(), h('div', { class: 'send' }))),
    h('div', { class: 'pills under' }));
  box.addEventListener('mousedown', (e) => { if (['box', 'bar', 'pills with', 'pastes'].includes(e.target.className)) { e.preventDefault(); area.focus(); } });
  // A narrower box takes more lines, whether the window or a panel made it so.
  let width = 0;
  new ResizeObserver(([entry]) => { const w = Math.round(entry.contentRect.width); if (w && w !== width) { width = w; if (area.value) fit(); } }).observe(area);
  // Once it is on the page. Not on the next frame: a window in the background draws none.
  queueMicrotask(() => { paintPills(); paintPasted(); paintSend(); paintQueue(); paintQuick(); if (d.prompt) fit(); if (document.activeElement === document.body) area.focus(); });
  return box;
}
/** The box grows with what is in it, up to five lines, or more when expanded. */
function fit() {
  const area = $('.composer textarea');
  if (!area) return;
  const style = getComputedStyle(area);
  const line = parseFloat(style.lineHeight);
  const padding = parseFloat(style.paddingTop) + parseFloat(style.paddingBottom);
  const five = 5 * line + padding;
  const cap = expanded ? Math.max(five, 0.45 * innerHeight) : five;
  const scrollTop = area.scrollTop;
  area.style.height = 'auto';
  area.style.height = `${Math.min(area.scrollHeight, cap)}px`;
  if (area.selectionStart === area.value.length && area.selectionEnd === area.value.length) area.scrollTop = area.scrollHeight;
  else area.scrollTop = scrollTop;
  paintOverflow(area);
}
/** Show how much of the text is above or below the part that fits. */
function paintOverflow(area) {
  const bar = area.closest('.box')?.querySelector('.overflow');
  if (!bar) return;
  const note = bar.querySelector('.overflow-note');
  const button = bar.querySelector('.overflow-btn');
  const style = getComputedStyle(area);
  const line = parseFloat(style.lineHeight);
  const padding = parseFloat(style.paddingTop) + parseFloat(style.paddingBottom);
  const total = Math.round((area.scrollHeight - padding) / line);
  const above = Math.round(area.scrollTop / line);
  const visible = Math.floor((area.clientHeight - padding) / line);
  const below = Math.max(total - above - visible, 0);
  const hidden = total <= 5;
  if (bar.hidden !== hidden) bar.hidden = hidden;
  const text = expanded && visible >= total ? '' : above > 0 ? `${above} line${above === 1 ? '' : 's'} above` : `${below} line${below === 1 ? '' : 's'} below`;
  if (note.textContent !== text) note.textContent = text;
  const label = expanded ? 'Show less' : 'Show all';
  if (button.textContent !== label) button.textContent = label;
  if (button.getAttribute('aria-expanded') !== String(expanded)) button.setAttribute('aria-expanded', String(expanded));
}

// --- Pasted text, and messages from before ---

function paste(e, area) {
  const text = (e.clipboardData?.getData('text/plain') ?? '').replace(/\r\n?/g, '\n');
  if (!isLong(text)) return;
  e.preventDefault();
  const d = state.draft;
  // It takes the place of what was selected, as any paste does.
  if (area.selectionStart !== area.selectionEnd) {
    area.setRangeText('', area.selectionStart, area.selectionEnd, 'start');
    moveWith(d, d.prompt, area.value);
    d.prompt = area.value;
    fit();
  }
  d.pasted.push({ text, at: area.selectionStart });
  earlier = null;
  paintPasted();
  paintSend();
}
function paintPasted() {
  const d = state.draft;
  $('.composer .pastes')?.replaceChildren(...pastedBoxes(d, (textToo) => { earlier = null; if (textToo) showText(); paintPasted(); paintSend(); $('.composer textarea')?.focus(); }),
    ...(d.files ?? []).map((path) => h('div', { class: 'pasted-box', role: 'listitem', title: path }, h('span', { class: 'look' }, icon('clip'), h('span', {}, folder(path))),
      h('button', { class: 'plain', type: 'button', title: 'Remove', 'aria-label': `Remove: ${folder(path)}`, onclick: () => { d.files = d.files.filter((f) => f !== path); paintPasted(); $('.composer textarea')?.focus(); } }, icon('cross')))));
}
/** Files go along by their path: the server reads them, so nothing is sent from here. It checks each when the message goes. */
async function attach(button) {
  const d = state.draft;
  const picked = inApp ? await tell('files', { folder: d.project ?? '' }) : null;
  // A browser never tells where a file is, and an app from before this has no answer. Then the path is typed.
  if (!picked) { openMenu(button, attachMenu, 'Attach a file'); return; }
  if (!picked.paths?.length) return;
  d.files = [...new Set([...(d.files ?? []), ...picked.paths])];
  if (state.draft !== d) return;
  paintPasted();
  $('.composer textarea')?.focus();
}
const attachButton = () => h('button', { class: 'plain attach', type: 'button', 'data-menu': 'attach', 'aria-haspopup': 'dialog', 'aria-expanded': 'false', title: 'Attach a file', 'aria-label': 'Attach a file', onclick: (e) => void attach(e.currentTarget) }, icon('clip'));
function attachMenu({ close }) {
  const d = state.draft;
  const field = h('input', { type: 'text', placeholder: d.project ? 'src/app.js or ~/Documents/notes.txt' : '~/Documents/notes.txt', 'aria-label': 'Path of the file', spellcheck: 'false', autocomplete: 'off' });
  queueMicrotask(() => field.focus());
  return h('div', { class: 'menu-part first' }, h('div', { class: 'menu-title' }, 'Attach a file on this Mac, by its path'),
    h('form', { class: 'row', onsubmit: (e) => { e.preventDefault(); const path = field.value.trim().replace(/^(['"])(.*)\1$/, '$2'); if (!path) return; d.files = [...new Set([...(d.files ?? []), path])]; close(); paintPasted(); $('.composer textarea')?.focus(); } }, field, h('button', { class: 'btn' }, 'Attach')));
}
/** Show the draft's text in the box, with the cursor at its end. */
function showText() {
  const area = $('.composer textarea');
  if (!area) return;
  area.value = state.draft.prompt;
  fit();
  area.focus();
  area.setSelectionRange(area.value.length, area.value.length);
  area.scrollTop = area.scrollHeight;
}
/** Put an earlier message in the box. What is already there stays, above it. */
export function useAgain(task) {
  const d = state.draft;
  const { prompt, pasted } = takeApart(task.prompt, pastedIn(task));
  const before = d.prompt.trim() ? `${d.prompt.trimEnd()}\n\n` : hasContent(d) ? d.prompt : '';
  Object.assign(d, { prompt: before + prompt, pasted: [...d.pasted, ...pasted.map((p) => ({ ...p, at: p.at + before.length }))], files: [...new Set([...(d.files ?? []), ...(task.files ?? [])])] });
  earlier = null;
  showText();
  paintPasted();
  paintSend();
}
/** Leafing through earlier messages: the list, and the place in it. Null when the user is not doing that. */
let earlier = null;
function leaf(step) {
  const d = state.draft;
  if (!earlier) {
    if (step < 0 || d.prompt || d.pasted.length) return false;
    const own = (state.thread?.runs ?? []).map(rootOf).reverse();
    const list = [...own, ...state.runs.filter((r) => !own.some((o) => o.id === r.id))].filter((r) => r.contentKept && r.prompt);
    earlier = { list: list.filter((r, i) => list.findIndex((x) => x.prompt === r.prompt) === i), at: -1 };
  }
  const { list, at } = earlier;
  const to = Math.min(at + step, list.length - 1);
  if (to < 0 && at < 0) { earlier = null; return false; }
  if (to === at) return true;
  const keep = earlier;
  Object.assign(d, to < 0 ? { prompt: '', pasted: [] } : takeApart(list[to].prompt, pastedIn(list[to])));
  showText();
  paintPasted();
  paintSend();
  earlier = to < 0 ? null : Object.assign(keep, { at: to });
  return true;
}

// --- Around the message ---

const hintText = () => { const d = state.draft; const busy = running(); return busy && canQueue() ? `Queue a message, or ask ${busy.role === 'lead' ? 'the lead' : AGENT[busy.agent].spoken}` : d.mode === 'solo' ? `Message ${AGENT[d.agent].spoken}` : state.thread ? 'Reply, or ask for the next change' : 'Describe a task, or ask a question'; };
/** Talking to one AI does not change who leads the team: picking Team brings back the team as it was. */
function pick(d, change) {
  if (d.mode === 'team') d.lead = d.agent;
  Object.assign(d, change);
  if (d.mode === 'team') d.agent = d.lead ?? AGENTS.find((a) => d.team.includes(a) && state.agents?.[a]?.ok) ?? d.agent;
}
/** Draw everything around the message again: who answers, with which model, where, and what they may do. */
export function paintPills() {
  if (!$('.composer')) return;
  const d = state.draft;
  // Turned off in Settings since it was picked.
  if (d.access === 'full' && !state.config.allow.full) d.access = 'look';
  if (!state.config.allow.screen) d.screen = false;
  const team = d.mode === 'team';
  const who = (n, key, label, mark, on, change) => {
    const health = state.agents?.[key];
    const gone = health?.ok === false;
    const benched = team && key !== 'team' && key !== d.agent && !d.team.includes(key);
    return h('button', { type: 'button', role: 'radio', class: `agent-${key} ${gone || benched ? 'unused' : ''}`, 'aria-checked': String(on), 'aria-label': label, title: `${gone ? `Not ready. ${health.detail}` : benched ? `Not on the team. ${BLURB[key]}` : BLURB[key]}${inApp ? ` (⌘${n})` : ''}`, onclick: () => { pick(d, change); paintPills(); $('.composer textarea')?.focus(); } }, mark, h('span', { class: 'word' }, label));
  };
  $('.composer .who').replaceChildren(who(1, 'team', 'Team', trio(), team, { mode: 'team' }), ...AGENTS.map((a, i) => who(i + 2, a, SHORT[a], h('i', { class: 'swatch' }), !team && d.agent === a, { mode: 'solo', agent: a })));
  const lead = modelFor(d.agent);
  $('.composer .with').replaceChildren(...[
    team && pill('team', h('i', { class: `swatch agent-${d.agent}` }), `Led by ${lead?.name ?? AGENT[d.agent].spoken}`, teamMenu, 'Who is on the team'),
    !team && (d.agent === 'local' ? state.local && modelPicker(false) : pill('model', null, modelLabel(d.agent), modelMenu, `Model for ${AGENT[d.agent].name}`)),
  ].filter(Boolean));
  const [access, , glyph] = ACCESS[d.access];
  const levels = effortsOf(d.agent);
  $('.composer .under').replaceChildren(...[
    !state.thread && pill('project', icon('folder'), d.project ? folder(d.project) : 'Choose a project', projectMenu, 'Project', needsProject() ? 'needed' : ''),
    pill('access', icon(glyph), access, accessMenu, 'What agents may do', { look: '', full: 'strong' }[d.access] ?? 'on'),
    h('button', { class: `pill ${d.screen ? 'strong' : ''}`, type: 'button', 'aria-pressed': String(d.screen), title: d.screen ? 'Agents may see your screen and use your mouse and keyboard. Click to turn off.' : 'Let agents see your screen and use your mouse and keyboard', onclick: () => void useScreen(!d.screen) }, icon('screen'), h('span', {}, d.screen ? 'Using my screen' : 'Use my screen')),
    levels.length > 0 && pill('effort', icon('speed'), effortLabel(d.agent), effortMenu, `How hard ${lead?.name ?? AGENT[d.agent].spoken} thinks`),
    h('span', { class: 'ctx' }),
    team && usesLocal(d) && state.local && modelPicker(false),
  ].filter(Boolean));
  paintContext();
  const area = $('.composer textarea');
  area.placeholder = hintText();
  const title = $('.start h1');
  if (title) title.textContent = `What should ${team ? 'the team' : AGENT[d.agent].spoken} do?`;
  paintTrouble();
  ui.start?.();
}
if (inApp) document.addEventListener('keydown', (e) => {
  const button = e.metaKey && !e.shiftKey && !e.altKey && !e.ctrlKey && /^[1-4]$/.test(e.key) && document.querySelectorAll('.who button')[e.key - 1];
  if (button) { e.preventDefault(); button.click(); }
});
/** On the very first visit, start with whoever is there to answer. */
export function settle() {
  const d = state.drafts.get('new');
  const ready = AGENTS.filter((a) => state.agents?.[a]?.ok);
  if (kept('draft') || d.settled || !ready.length) return;
  Object.assign(d, { settled: true, mode: ready.length > 1 ? 'team' : 'solo', agent: ready[0], team: ready });
}
/** Turn a permission on or off for this conversation. The first time, the user has to agree to it. */
async function useScreen(on) {
  const d = state.draft;
  if (on && !state.mac) await loadMac().catch(() => {});
  d.screen = on && (screenReady() || await agree('screen'));
  paintPills();
}
async function useAccess(key) {
  const d = state.draft;
  if (key === 'full' && !state.config.allow.full && !(await agree('full'))) return;
  d.access = key;
  paintPills();
}
const needsProject = () => ['app', 'code'].includes(state.draft.access) && !state.draft.project && !state.thread;
const running = () => { const last = state.thread?.runs.at(-1); return last && !isOver(rootOf(last)) ? rootOf(last) : null; };

// --- When an AI cannot answer ---

/** What stands in the way of sending, or of what was sent, with a way on. */
export function paintTrouble() {
  const box = $('.composer .trouble');
  if (!box) return;
  const d = state.draft;
  const team = d.mode === 'team';
  const last = state.thread && rootOf(state.thread.runs.at(-1));
  const failed = limitOf(last);
  const out = failed ?? outOf(d.agent);
  const absent = !out && state.agents?.[d.agent]?.ok === false ? d.agent : null;
  // A team does without a helper that is not there, but it should not go on asking for one.
  const benched = team ? d.team.filter((a) => a !== d.agent && a !== out?.agent).map((a) => outOf(a)).filter(Boolean) : [];
  const ways = out ? waysOn(out.agent) : [];
  const alone = failed?.resume ? (failed.resetsAt ? ` It will continue automatically in about ${until(failed.resetsAt)}, at ${moment(failed.resetsAt)}.` : ' It will continue automatically once the limit resets.') : null;
  const text = out && (failed ? `${AGENT[out.agent].name} stopped at its plan’s limit.${alone ?? resetText(out)} ${alone ? 'Or continue now with another AI.' : 'Your message can go to another AI.'}` : `${AGENT[out.agent].name} has used up its plan’s limit${out.label ? ` (${out.label.toLowerCase()})` : ''}.${resetText(out)}`);
  part(box, JSON.stringify([text, ways, absent && state.agents[absent].detail, benched, last?.id, last?.state, last?.result?.limit?.resume, last?.contentKept, state.limits.map((l) => [l.agent, l.resets?.count, l.note]), d.agent, d.mode]), () => [
    out && h('div', { class: 'notice warn out-of' }, icon('warn'), h('div', {}, h('p', {}, text),
      h('div', { class: 'row ways' }, out && resetButton(out.agent, failed && last), ways.map((w) => h('button', { class: `btn small ${w.why ? 'unused' : ''}`, type: 'button', disabled: Boolean(w.why), title: w.why || (failed ? 'Sends the message that failed, in this conversation' : 'Switches the message box'), onclick: act(() => goOn(w, out.agent, failed && last)) },
        h('i', { class: `swatch agent-${w.agent}` }), `Continue with ${w.name}`)),
        failed && last.contentKept && h('button', { class: 'btn small ghost', type: 'button', onclick: act(() => api('POST', `/api/tasks/${last.id}/resume`, { on: !failed.resume })) }, failed.resume ? 'Don’t continue automatically' : 'Continue automatically after the reset')))),
    absent && h('div', { class: 'notice warn' }, icon('warn'), h('span', {}, state.agents[absent].detail), h('button', { class: 'btn small', onclick: () => go(absent === 'local' ? '#/settings/models' : '#/settings/agents') }, 'Set up')),
    benched.map((l) => h('div', { class: 'notice warn' }, icon('warn'), h('span', {}, `${AGENT[l.agent].name} is on the team, but has used up its plan’s limit.${resetText(l)}`), resetButton(l.agent), h('button', { class: 'btn small', onclick: () => { d.team = d.team.filter((a) => a !== l.agent); paintPills(); } }, `Leave ${SHORT[l.agent]} out`))),
  ]);
}
/** Everyone who could take over, with the reason when one cannot. */
export function waysOn(out) {
  const cloud = ['codex', 'claude'].filter((a) => a !== out).map((a) => ({ agent: a, name: SHORT[a], why: state.agents?.[a]?.ok === false ? state.agents[a].detail : outOf(a) ? 'Its plan’s limit is used up too' : '' }));
  const local = (state.local?.models ?? []).map((m) => ({ agent: 'local', id: m.id, name: m.name, why: m.state === 'off' && !m.start ? 'Its server is not running' : '' }));
  return [...cloud, ...local];
}
async function goOn({ agent, id }, out, failed) {
  const d = state.draft;
  if (id && activeLocal()?.id !== id) {
    await useModel(id);
    // Something else holds the memory. That question is on the screen, and comes first.
    if (activeLocal()?.id !== id) return;
  }
  if (d.mode === 'team') Object.assign(d, { agent, lead: agent, team: [...new Set([...d.team.filter((a) => a !== out), agent])] });
  else pick(d, { mode: 'solo', agent });
  if (failed && failed.contentKept) await post(failed.prompt, pastedIn(failed), failed.files ?? []);
  else if (failed) toast('That message was not saved, so it cannot be sent again.', true);
  paintPills();
  paintSend();
}

// --- Sending ---

const askedTo = () => { const busy = running(); return busy && canQueue() ? busy.role === 'lead' ? 'the lead' : AGENT[busy.agent].name : null; };
const askList = (busy) => busy.role === 'lead' ? ['How long will this take?', 'What is each agent doing?', 'What is left to do?'] : ['How long will this take?', 'What are you doing now?', 'What is left to do?'];
/** Questions on their way or arrived but not answered yet, by their words. */
function pendingAsks() {
  const pending = new Set((state.queue?.items ?? []).filter((i) => i.threadId === state.thread?.id && i.sending && i.ask).map((i) => i.prompt));
  const replied = new Set(); const told = [];
  const events = state.thread?.runs.at(-1)?.events ?? [];
  for (const e of events) { if (e.kind === 'told' && e.data?.ask) told.push(e.data); if (e.kind === 'replied') for (const id of e.data?.ids ?? []) replied.add(id); }
  for (const t of told) if (!replied.has(t.id)) pending.add(t.text);
  return pending;
}
/** One-click questions above the queue, while a run works. */
export function paintQuick() {
  const box = $('.composer .quick');
  if (!box) return;
  const busy = running();
  const pending = pendingAsks();
  part(box, JSON.stringify([busy?.id, busy?.role, busy?.agent, canQueue(), [...pending]]), () => busy && canQueue() ? [h('span', { class: 'quick-label' }, busy.role === 'lead' ? 'Ask the lead' : `Ask ${AGENT[busy.agent].name}`), ...askList(busy).map((q) => h('button', { class: 'quick-q', type: 'button', disabled: pending.has(q), title: `Ask: ${q}`, 'aria-label': q, onclick: act(() => askNow(q)) }, q))] : []);
}
ui.paintQuick = paintQuick;
export function paintSend() {
  const slot = $('.composer .send');
  if (!slot) return;
  const busy = running();
  const queues = busy && canQueue();
  part(slot, `${busy?.id}/${queues}`, () => [
    busy && h('button', { class: 'round stop', type: 'button', title: 'Stop', 'aria-label': 'Stop', onclick: () => api('POST', `/api/tasks/${busy.id}/cancel`).catch((e) => toast(e.message, true)) }, icon('stop')),
    queues && h('button', { class: 'ask-now', type: 'button', title: `Ask ${askedTo() ?? 'the lead'} now and get an answer while the work goes on (⌘Return)`, 'aria-label': 'Ask', onclick: () => void send(true) }, 'Ask'),
    (!busy || queues) && h('button', { class: 'round go', type: 'button', title: queues ? 'Send after this one (Return)' : 'Send (Return)', 'aria-label': queues ? 'Send after this one' : 'Send', onclick: () => void send() }, icon('send'))]);
  const button = slot.querySelector('.go');
  if (button) button.disabled = !hasContent(state.draft);
  const askButton = slot.querySelector('.ask-now');
  if (askButton) askButton.disabled = !hasContent(state.draft);
  paintQuick();
  const area = $('.composer textarea');
  if (area.placeholder !== hintText()) area.placeholder = hintText();
  $('.ideas')?.classList.toggle('away', hasContent(state.draft));
}

let sending = false;
/** The draft as seen by the run at work: its agent, mode and team, with the rest of the draft. */
const asRun = (d, busy) => ({ ...d, mode: busy.role === 'lead' ? 'team' : 'solo', agent: busy.agent, ...(busy.role === 'lead' ? { team: busy.team ?? d.team } : {}) });
async function send(asAsk = false) {
  const d = state.draft;
  if (sending || !hasContent(d)) return;
  const busy = running();
  if (busy && !canQueue()) { toast('It is still working on your last message. Wait for it, or stop it first.'); return; }
  if (needsProject()) { toast('Choose the project folder first, or give full access.'); $('[data-menu=project]')?.click(); return; }
  sending = true;
  try {
    const { text, spans } = whole(d);
    const files = d.files ?? [];
    // Only what was sent goes out of the box. The user may have typed on meanwhile.
    const was = d.prompt;
    const pasted = [...d.pasted];
    const sent = () => { const more = d.prompt === was ? '' : d.prompt.startsWith(was) ? d.prompt.slice(was.length).trimStart() : d.prompt; Object.assign(d, { prompt: more, pasted: d.pasted.filter((p) => !pasted.includes(p)).map((p) => ({ ...p, at: Math.max(p.at - was.length, 0) })), files: (d.files ?? []).filter((f) => !files.includes(f)) }); earlier = null; };
    if (busy) { if (!(await mayScreen(d))) return; await enqueue({ ...request(asAsk && canQueue() ? asRun(d, busy) : d, text, files), continues: busy.id, ...(asAsk && canQueue() ? { ask: true } : {}) }, spans); sent(); emptied(d); } else await post(text, spans, files, sent);
  } catch (error) { toast(error.message, true); } finally { sending = false; }
}
/** Send one question to the run at work, leaving the box alone. */
export async function askNow(text) {
  const busy = running();
  if (!busy || !canQueue()) return;
  if (pendingAsks().has(text)) { toast('You already asked that. The answer is on its way.'); return; }
  try { await enqueue({ ...request(asRun(state.draft, busy), text, []), continues: busy.id, ask: true }, []); paintQueue(); paintQuick(); } catch (error) { toast(error.message, true); }
}
/** Turned off in System Settings, or by an update, since it was last used? */
async function mayScreen(d) { if (!d.screen) return true; await loadMac(); return screenReady() || agree('screen'); }
/** What a message is sent with: who answers, how hard each one thinks, and what they may do. */
function request(d, text, files) {
  const team = d.mode === 'team';
  const efforts = team ? Object.fromEntries(d.team.map((a) => [a, effortFor(a, asMember(a, d))]).filter(([, level]) => level)) : {};
  return { prompt: text, mode: d.mode, agent: d.agent, model: d.models?.[d.agent] ?? null, effort: effortFor(d.agent, d), ...(team ? { team: d.team, efforts } : {}), ...(files.length ? { files } : {}),
    projectDir: d.project || null, write: d.access === 'code', app: d.access === 'app', full: d.access === 'full', screen: d.screen };
}
const remember = (d) => kept('draft', JSON.stringify({ mode: d.mode, agent: d.agent, lead: d.mode === 'team' ? d.agent : d.lead, team: d.team, models: d.models, efforts: d.efforts, access: d.access, screen: d.screen }));
/** Show what is left in the box once a message is on its way. */
function emptied(d) {
  if (d !== state.draft) return;
  expanded = false;
  const area = $('.composer textarea');
  if (area) { if (area.value !== d.prompt) area.value = d.prompt; fit(); area.focus(); }
  paintPasted();
  paintSend();
}
/** Send a message the way the box is set, in the open conversation or a new one. `sent` is called once it is on its way. */
async function post(text, spans, files, sent = () => {}) {
  const d = state.draft;
  if (!(await mayScreen(d))) return;
  const task = await api('POST', '/api/runs', { ...request(d, text, files), ...(state.thread ? { continues: state.thread.runs.at(-1).id } : {}) });
  rememberPasted(task.id, task.prompt, spans);
  sent();
  remember(d);
  void tell('started');
  if (!state.runs.some((r) => r.id === task.id)) state.runs.unshift(task);
  if (!state.thread) { go(`#/thread/${task.threadId}`); return; }
  ui.addRun(task, true);
  emptied(d);
}

// --- The menus ---

const maker = (a) => (a === 'claude' ? 'Claude Code' : 'Codex');
export const modelLabel = (a, d = state.draft) => modelFor(a, d)?.name ?? `${AGENT[a].name} picks the model`;
/** The models of one agent: the featured ones, and the rest once asked for. `d` holds the pick, `set` changes it. */
export function modelChoices(a, d, set, { memo, draw }) {
  const picked = d.models?.[a] ?? null;
  const all = modelsOf(a);
  const more = all.filter((m) => m.group === 'more');
  memo.more ??= more.some((m) => m.id === picked);
  const row = (m) => choice({ on: picked === m.id, title: m.name, about: m.note || undefined, onclick: () => set(m.id) });
  const usual = standardModel(a);
  return h('div', { role: 'radiogroup', 'aria-label': `Model for ${AGENT[a].name}` },
    choice({ on: !picked, title: usual ? `Default (${usual.name})` : 'Default', about: state.config[a]?.model ? 'From Settings' : usual ? `What ${maker(a)} uses unless told otherwise` : `Whichever ${maker(a)} picks. It has not said which`, onclick: () => set(null) }),
    picked && !all.some((m) => m.id === picked) && choice({ on: true, title: picked, onclick: () => set(picked) }),
    all.filter((m) => m.group !== 'more').map(row), memo.more && more.map(row),
    more.length > 0 && h('button', { class: 'see-more', type: 'button', 'aria-expanded': String(memo.more), onclick: () => { memo.more = !memo.more; draw(); } }, icon('down'), memo.more ? 'See fewer' : `See more (${more.length})`));
}
const modelMenu = (menu) => {
  const a = state.draft.agent;
  return [h('div', { class: 'menu-title' }, `Model for ${AGENT[a].name}`), modelChoices(a, state.draft, (id) => { state.draft.models = { ...state.draft.models, [a]: id }; paintPills(); menu.close(); }, menu)];
};

/** The level in Settings counts when none is picked here. */
const usualEffort = (a) => state.config?.[a]?.effort ?? null;
export const effortLabel = (a, d = state.draft) => { const now = effortFor(a, d) ?? usualEffort(a); return now ? `${effortName(now)} effort` : 'Default effort'; };
export function effortChoices(a, d, set) {
  const now = effortFor(a, d);
  const model = modelFor(a, d)?.name ?? AGENT[a].spoken;
  return [h('div', { class: 'menu-title' }, `How hard ${model} thinks`), h('div', { role: 'radiogroup', 'aria-label': 'Effort' },
    choice({ on: !now, title: 'Default', about: usualEffort(a) ? `${effortName(usualEffort(a))}, from Settings` : `What ${model} does when it is not told`, onclick: () => set(null) }),
    effortsOf(a, d).map((key) => choice({ on: now === key, title: effortName(key), about: { low: 'Quickest, and uses the least', max: 'Slowest, and uses the most' }[key], onclick: () => set(key) })))];
}
const effortMenu = ({ close }) => { const d = state.draft; return effortChoices(d.agent, d, (key) => { setEffort(d, d.agent, key); close(); }); };

/** How one of the team works: on the model from Settings. Only the lead uses the one picked for this conversation. */
const asMember = (a, d) => (a === d.agent ? d : { ...d, models: {} });
function setEffort(d, a, level) {
  d.efforts = { ...d.efforts, [a]: level };
  if (d === state.drafts.get('new')) remember(d);
  paintPills();
}
function teamMenu(menu) {
  const d = state.draft;
  const set = (change) => { Object.assign(d, change); paintPills(); menu.draw(); };
  const member = (a) => {
    const leads = d.agent === a;
    const on = d.team.includes(a);
    const gone = state.agents?.[a]?.ok === false;
    const as = asMember(a, d);
    const usual = usualEffort(a);
    const model = modelFor(a, as)?.name;
    const helps = leads && (a === 'claude' || a === 'codex');
    const onlyLead = helps && !d.team.some((x) => x !== a);
    return h('div', { class: `member agent-${a} ${(on || leads) && !gone ? '' : 'unused'}`, title: gone ? `Not ready. ${state.agents[a].detail}` : '' }, h('i', { class: 'swatch' }),
      h('div', {}, h('b', {}, AGENT[a].name), h('small', {}, gone ? 'Not ready' : helps ? (state.config.leadHelps || onlyLead ? 'Leads, and a second one works' : 'Only leads') : leads ? (on ? 'Leads and helps' : 'Only leads') : on ? model ?? 'On the team' : 'Not on the team')),
      // Changed in place: the row already shows what was picked, so nothing is drawn again and nothing moves.
      h('select', { 'aria-label': `Effort for ${AGENT[a].name}`, title: `How hard ${model ?? AGENT[a].spoken} thinks`, disabled: !(on || leads), onchange: (e) => setEffort(d, a, e.target.value || null) },
        h('option', { value: '', selected: !effortFor(a, as) }, usual ? `Default (${effortName(usual).toLowerCase()})` : 'Default'), effortsOf(a, as).map((level) => h('option', { value: level, selected: effortFor(a, as) === level }, effortName(level)))),
      h('label', { class: 'switch' }, helps
        ? h('input', { type: 'checkbox', role: 'switch', checked: state.config.leadHelps, 'aria-label': `${AGENT[a].name} also works as a second agent`, title: `${AGENT[a].name} also works as a second agent`, onchange: async (e) => { try { state.config = await api('PATCH', '/api/config', { leadHelps: e.target.checked }); } catch (error) { toast(error.message, true); } paintPills(); menu.draw(); } })
        : h('input', { type: 'checkbox', role: 'switch', checked: on, 'aria-label': `${AGENT[a].name} on the team`, title: on ? 'On the team' : 'Not on the team', onchange: () => set({ team: on ? d.team.filter((x) => x !== a) : AGENTS.filter((x) => x === a || d.team.includes(x)) }) })));
  };
  return [
    h('div', { class: 'menu-part first' },
      h('label', { class: 'menu-row' }, 'Led by', h('select', { onchange: (e) => { menu.memo.more = undefined; const next = e.target.value; set(next !== d.agent && !d.team.includes(d.agent) ? { agent: next, team: AGENTS.filter((x) => x === d.agent || d.team.includes(x)) } : { agent: next }); } }, AGENTS.map((a) => h('option', { value: a, selected: d.agent === a }, AGENT[a].name)))),
      h('div', { class: 'menu-title' }, 'The team, and how hard each one thinks'),
      h('div', { class: 'team-list' }, AGENTS.map(member))),
    d.agent !== 'local' && [h('div', { class: 'menu-title' }, `Model for ${AGENT[d.agent].name}, as the lead`), modelChoices(d.agent, d, (id) => set({ models: { ...d.models, [d.agent]: id } }), menu)],
  ];
}
function accessMenu({ close }) {
  const d = state.draft;
  return [h('div', { role: 'radiogroup', 'aria-label': 'What agents may do' }, Object.entries(ACCESS).map(([key, [title, about]]) => choice({ on: d.access === key, title, about, onclick: () => { close(); void useAccess(key); } }))),
    h('p', { class: 'menu-note' }, d.access === 'full' && state.config.commands === 'sandboxed' ? 'With full access, commands run without limits.' : LIMITS[state.config.commands], ' ', h('a', { href: '#/settings/rules', onclick: close }, 'Change'))];
}
function projectMenu({ close }) {
  const d = state.draft;
  const use = (path) => { d.project = path; paintPills(); close(); };
  const known = [...listed(), ...state.config.recentProjects.filter((p) => !listed().includes(p))];
  return [
    h('div', { role: 'radiogroup', 'aria-label': 'Project' }, known.map((p) => choice({ on: d.project === p, title: folder(p), about: short(p), onclick: () => use(p) })),
      choice({ on: !d.project, title: 'No project', about: 'A question, or a task anywhere on this Mac.', onclick: () => { if (['app', 'code'].includes(d.access)) d.access = 'look'; use(''); } })),
    h('div', { class: 'menu-part' }, h('button', { class: 'btn', type: 'button', onclick: act(async () => { close(); const path = await addProject(); if (path) { d.project = path; paintPills(); ui.side(); } }) }, icon('plus'), 'Add project…')),
  ];
}

/** Go on the way the last message went, unless the user picked otherwise. */
export function followOn(threadId, root) {
  const { permissions: p } = root;
  if (!state.drafts.has(threadId)) state.drafts.set(threadId, { prompt: '', pasted: [], files: [], team: [...AGENTS], models: root.model && root.agent !== 'local' ? { [root.agent]: root.model } : {}, efforts: { ...root.efforts, ...(root.effort ? { [root.agent]: root.effort } : {}) }, mode: root.role === 'lead' ? 'team' : 'solo', agent: root.agent, project: root.projectDir ?? '', screen: Boolean(p.screen), access: p.full ? 'full' : p.write ? 'code' : p.app ? 'app' : 'look', ...(root.team.length ? { team: [...root.team] } : {}) });
  state.draft = state.drafts.get(threadId);
}
/** Start new conversations the way the last one was sent, as far as the user still allows it. */
export function recall() {
  let last = {};
  // Until 0.6 there was a second OpenAI agent, which is Codex now.
  try { last = JSON.parse((kept('draft') ?? '{}').replaceAll('"openai"', '"codex"')); } catch { /* start fresh */ }
  const d = state.drafts.get('new');
  if (['team', 'solo'].includes(last.mode) && AGENTS.includes(last.agent) && Array.isArray(last.team)) Object.assign(d, { mode: last.mode, agent: last.agent, lead: AGENTS.includes(last.lead) ? last.lead : undefined, team: AGENTS.filter((a) => last.team.includes(a)), models: last.models ?? {}, efforts: last.efforts ?? {} });
  d.project ||= state.config.recentProjects[0] ?? '';
  if (['code', 'app'].includes(last.access) && d.project) d.access = last.access;
  if (last.access === 'full' && state.config.allow.full) d.access = 'full';
  if (last.screen && state.config.allow.screen) d.screen = true;
}
