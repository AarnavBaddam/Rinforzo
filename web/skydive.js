import { agree, loadMac, macHint, screenReady } from './access.js';
import { paintAsks } from './asks.js';
import { effortChoices, effortLabel, modelChoices, modelLabel, waysOn } from './composer.js';
import { AGENT, AGENTS, h, icon, markdown, since, beat, spinner } from './dom.js';
import { limitOf, outOf, resetText } from './limits.js';
import { describe, toolCalls } from './log.js';
import { pill } from './menu.js';
import { modelPicker, useModel } from './models.js';
import { activeLocal, clock, effortFor, effortsOf, fastModel, modelFor, SHORT } from './names.js';
import { $, act, api, go, inApp, isOver, isSmall, kept, part, rootOf, state, tell, toast, ui } from './state.js';
import { resetButton } from './resets.js';

/**
 * Skydive: tell the computer what to do, by typing or talking, watch it happen, stop it at once, and change direction as
 * it goes. Small enough for a floating window. Each instruction is an ordinary run by one agent that may use the screen,
 * so it takes the same agreement and the same permissions as in a conversation, and the server checks them again.
 */

const sky = {
  /** Who drives, with the model and effort for each: the same shape as the draft of a conversation. */
  d: { agent: null, models: {}, efforts: {} },
  text: '',
  /** The conversation the instructions belong to. */
  thread: null,
  busy: false,
  /** Said while the last one was still being sent. */
  next: null,
};
try { Object.assign(sky.d, JSON.parse(kept('skydive') ?? '{}')); } catch { /* start fresh */ }
const voice = { can: null, on: false, free: false, before: '', trouble: '' };

const here = () => state.view.name === 'skydive';
const last = () => { const run = here() && state.thread?.runs.at(-1); return run ? rootOf(run) : null; };
const working = () => { const t = last(); return t && !isOver(t) ? t : null; };
const spent = (a) => outOf(a, modelFor(a, sky.d));

/** A quick model and little thinking: what counts here is the time between looking and doing. */
function settle() {
  const { d } = sky;
  if (!state.agents) return;
  if (!AGENTS.includes(d.agent)) d.agent = AGENTS.find((a) => state.agents[a]?.ok) ?? 'claude';
  const a = d.agent;
  if (!(a in d.models)) d.models[a] = fastModel(a)?.id ?? null;
  if (!(a in d.efforts)) d.efforts[a] = effortsOf(a, d).includes('low') ? 'low' : null;
}
const choose = (change) => { Object.assign(sky.d, change); settle(); kept('skydive', JSON.stringify(sky.d)); paintSkydive(); };

// --- Telling it what to do ---

async function send(text = sky.text) {
  text = text.trim();
  if (!text) return;
  const typed = text === sky.text.trim();
  if (sky.busy) { sky.next = text; if (typed) clear(); return; }
  sky.busy = true;
  paintSkydive();
  let sent = false;
  try {
    // What it is doing now stops first. The new instruction goes on in the same conversation, so it knows what was under way.
    const now = working();
    await Promise.all([now && halt(now), loadMac()]);
    // The user has to have agreed, and macOS too. Either may have changed since the last instruction.
    if (!screenReady() && !(await agree('screen'))) return;
    const { d } = sky;
    const before = last();
    const task = await api('POST', '/api/runs', { prompt: text, mode: 'solo', agent: d.agent, model: d.agent === 'local' ? null : d.models[d.agent] ?? null, effort: effortFor(d.agent, d), projectDir: null, write: false, app: false, full: false, screen: true, ...(before ? { continues: before.id } : {}) });
    sent = true;
    if (typed && sky.text.trim() === text) clear();
    void tell('started');
    if (!state.runs.some((r) => r.id === task.id)) state.runs.unshift(task);
    sky.thread = task.threadId;
    if (state.thread?.id === task.threadId) ui.addRun(task); else await openSkydive();
  } catch (error) { toast(error.message, true); } finally {
    sky.busy = false;
    // One that waited its turn and could not be sent goes back in the box, so that it is not lost.
    if (!sent && !typed && !sky.text.trim()) { sky.text = text; const area = $('.sky textarea'); if (area) area.value = text; }
    paintSkydive();
    const { next } = sky;
    sky.next = null;
    if (next) void send(next);
  }
}
/** Stop a run, and wait until it has let go of the screen. */
async function halt(task) {
  await api('POST', `/api/tasks/${task.id}/cancel`);
  for (let n = 0; n < 150; n++) {
    const now = state.runs.find((r) => r.id === task.id);
    if (!now || isOver(now)) return;
    await new Promise((done) => setTimeout(done, 80));
  }
  throw new Error('It has not stopped yet. Try again in a moment.');
}
const stop = () => { sky.next = null; const now = working(); if (now) api('POST', `/api/tasks/${now.id}/cancel`).catch((e) => toast(e.message, true)); };
function clear() {
  sky.text = '';
  voice.before = '';
  const area = $('.sky textarea');
  if (area) area.value = '';
}
/** Esc twice stops it, as it does anywhere on the Mac while an agent has the screen. */
let escaped = 0;
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape' || !working()) return;
  if (e.timeStamp - escaped < 700) { escaped = 0; stop(); } else escaped = e.timeStamp;
});

// --- Listening ---

/** The app does the listening. A browser cannot, and neither can an app from before it learned to. */
async function findVoice() {
  if (voice.can !== null) return;
  const answer = inApp ? await tell('listen', { on: false }) : null;
  voice.can = Boolean(answer);
  paintSkydive();
}
async function listenTo(on) {
  voice.trouble = '';
  voice.before = sky.text.trim();
  if (!on) { voice.on = false; void tell('listen', { on: false }); paintSkydive(); return; }
  const answer = await tell('listen', { on: true });
  voice.on = answer?.ok === true;
  if (!voice.on) voice.trouble = answer?.error || 'The microphone could not be used.';
  // The page may have been left while macOS asked for the microphone.
  if (voice.on && !here()) { voice.on = false; void tell('listen', { on: false }); }
  paintSkydive();
}
/** Words show as they are heard. They are sent only by the button, or at the end of a sentence once the user chose that. */
window.addEventListener('rinforzo-voice', ({ detail }) => {
  if (!voice.on || !here()) return;
  const { text = '', final = false, error, stopped } = detail ?? {};
  if (stopped) { voice.on = false; paintSkydive(); return; }
  if (error) { voice.on = false; voice.trouble = String(error); paintSkydive(); return; }
  sky.text = [voice.before, String(text).trim()].filter(Boolean).join(' ');
  const area = $('.sky textarea');
  if (area) { area.value = sky.text; area.scrollTop = area.scrollHeight; }
  if (final) {
    voice.before = sky.text;
    if (voice.free && text) void send();
  }
  paintSkydive();
});

// --- The page ---

/** A run that has the screen, or is about to. */
const drives = (r) => !isOver(r) && r.role === 'solo' && Boolean(r.permissions?.screen);
/** The other window, or a conversation, has begun to use the screen. Show that here too, so that Stop and a new instruction reach it. */
export function joinSkydive(task) { if (here() && !sky.busy && drives(task) && task.threadId !== state.thread?.id) void openSkydive(); }
/** Show the conversation this page is about: the one begun here, or a run that is using the screen right now. */
export async function openSkydive() {
  void findVoice();
  void loadMac().then(paintSkydive).catch(() => {});
  // One that is at work comes first, also when another window began it: there is one screen. Then the one this window was opened with.
  const given = state.view.part;
  if (given) { state.view.part = undefined; history.replaceState(null, '', '#/skydive'); }
  const id = state.runs.find(drives)?.threadId ?? given ?? sky.thread;
  if (!id) return;
  try {
    const { id: threadId, runs } = await api('GET', `/api/threads/${id}`);
    if (!here()) return;
    sky.thread = threadId;
    state.thread = { id: threadId, runs: runs.map(({ id: run, tasks, events }) => ({ id: run, tasks: new Map(tasks.map((t) => [t.id, t])), events })) };
  } catch { if (sky.thread === id) sky.thread = null; }
  paintSkydive();
}
export function leaveSkydive() { if (voice.on) void listenTo(false); }
/** Begin again, with nothing said before. */
export function newSkydive() { sky.thread = null; state.thread = null; paintSkydive(); $('.sky textarea')?.focus(); }

export function skydivePage() {
  const area = h('textarea', { rows: 2, 'aria-label': 'What the computer should do', value: sky.text,
    oninput: () => { if (voice.on) void listenTo(false); sky.text = area.value; paintSkydive(); },
    onkeydown: (e) => { if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); void send(); } } });
  queueMicrotask(() => { paintSkydive(); if (document.activeElement === document.body) area.focus(); });
  return h('div', { class: 'sky' }, h('div', { class: 'sky-shot', hidden: true }), h('div', { class: 'sky-live' }), h('div', { class: 'asks' }), h('div', { class: 'sky-stop' }),
    h('div', { class: 'sky-foot' }, h('div', { class: 'trouble' }), h('div', { class: 'box' }, area, h('div', { class: 'sky-bar' })), h('div', { class: 'pills sky-who' }), h('p', { class: 'hint sky-note', role: 'status' })));
}
export function paintSkydive() {
  if (!here() || !$('.sky')) return;
  settle();
  const { d } = sky;
  const now = working();
  const t = last();
  const area = $('.sky textarea');
  area.placeholder = now ? 'Change direction. It stops what it is doing and does this.' : t ? 'What next?' : 'What should the computer do?';
  $('.sky').classList.toggle('is-working', Boolean(now));
  part($('.sky-top'), JSON.stringify([t?.id, t?.state]), () => [
    t && h('button', { class: 'plain', type: 'button', title: 'Start over', 'aria-label': 'Start over', disabled: Boolean(now), onclick: newSkydive }, icon('plus')),
    t && h('button', { class: 'plain', type: 'button', title: 'Open the whole conversation', 'aria-label': 'Open the whole conversation', onclick: () => go(`#/thread/${t.threadId}`) }, icon('chat')),
    inApp && !isSmall && innerWidth > 560 && h('button', { class: 'plain', type: 'button', title: 'Open in a small window that stays on top', 'aria-label': 'Open in a small window', onclick: async () => { const id = state.thread?.id; if (!(await tell('skydive', { at: id ? `#/skydive/${id}` : '#/skydive' }))) toast('This version of the app has no small window yet.'); } }, icon('window'))]);
  paintShot();
  paintLive();
  paintAsks($('.sky > .asks'), t);
  part($('.sky-stop'), String(now?.id), () => now && h('button', { class: 'stop-big', type: 'button', onclick: stop }, icon('stop'), 'Stop', h('small', {}, 'or Esc twice')));
  paintBar();
  part($('.sky-who'), JSON.stringify([d, state.agents && AGENTS.map((a) => [state.agents[a]?.ok, Boolean(spent(a))]), modelLabel(d.agent ?? 'claude', d), activeLocal()?.id]), () => d.agent && [
    h('div', { class: 'segment', role: 'radiogroup', 'aria-label': 'Who drives' }, AGENTS.map((a) => {
      const why = state.agents?.[a]?.ok === false ? `Not ready. ${state.agents[a].detail}` : spent(a) ? `Its plan’s limit is used up.${resetText(spent(a))}` : '';
      return h('button', { type: 'button', role: 'radio', class: `agent-${a} ${why ? 'unused' : ''}`, 'aria-checked': String(d.agent === a), 'aria-label': SHORT[a], title: why || `${AGENT[a].name} drives`, onclick: () => choose({ agent: a }) }, h('i', { class: 'swatch' }), h('span', { class: 'word' }, SHORT[a]));
    })),
    d.agent === 'local' ? state.local && modelPicker(false) : pill('sky-model', null, modelLabel(d.agent, d), (menu) => [h('div', { class: 'menu-title' }, 'A quick model feels best here'), modelChoices(d.agent, sky.d, (id) => { choose({ models: { ...sky.d.models, [d.agent]: id } }); menu.close(); }, menu)], 'Which model drives'),
    effortsOf(d.agent, d).length > 0 && pill('sky-effort', icon('speed'), effortLabel(d.agent, d), ({ close }) => effortChoices(d.agent, sky.d, (key) => { choose({ efforts: { ...sky.d.efforts, [d.agent]: key } }); close(); }), 'How hard it thinks')]);
  paintProblem(t);
  const note = voice.trouble || (voice.can === false ? (inApp ? 'This version of the app cannot listen yet, so there is no microphone.' : 'To talk instead of typing, open this in the Rinforzo app.') : voice.on ? (voice.free ? 'Listening. It sends when you stop talking.' : 'Listening. Press send when it is right.') : '');
  if ($('.sky-note').textContent !== note) $('.sky-note').textContent = note;
  $('.sky-note').classList.toggle('bad', Boolean(voice.trouble));
}
function paintBar() {
  part($('.sky-bar'), JSON.stringify([voice.can, voice.on, voice.free]), () => [
    voice.can && h('button', { class: `mic ${voice.on ? 'live' : ''}`, type: 'button', 'aria-pressed': String(voice.on), title: voice.on ? 'Stop listening' : 'Talk', 'aria-label': voice.on ? 'Stop listening' : 'Talk', onclick: () => void listenTo(!voice.on) }, icon('mic'), voice.on && h('span', {}, 'Listening')),
    voice.can && h('label', { class: 'switch', title: 'Sends each instruction when you stop talking, without pressing anything' }, h('input', { type: 'checkbox', checked: voice.free, onchange: (e) => { voice.free = e.target.checked; paintSkydive(); } }), 'Hands-free'),
    h('button', { class: 'round', type: 'button', title: 'Send (Return)', 'aria-label': 'Send', onclick: () => { if (voice.on && !voice.free) void listenTo(false); void send(); } }, icon('send'))]);
  $('.sky-bar .round').disabled = !sky.text.trim();
}
/** The newest picture of the screen. The same image element stays, so that it does not flash with each new one. */
function paintShot() {
  const box = $('.sky-shot');
  const shot = state.thread?.runs.flatMap((r) => r.events).findLast((e) => e.kind === 'screenshot' && e.data.id);
  if (box.dataset.id === (shot?.data.id ?? '')) return;
  box.dataset.id = shot?.data.id ?? '';
  box.hidden = !shot;
  if (!shot) { box.replaceChildren(); return; }
  if (!box.firstChild) box.append(h('img', { onerror: () => { box.hidden = true; }, onload: () => { box.hidden = false; } }));
  Object.assign(box.firstChild, { src: `/api/pictures/${shot.data.id}`, alt: `Picture of ${shot.data.label ?? 'the screen'}` });
}
const EXAMPLES = ['Open Calendar and tell me what is on today', 'Turn on dark mode', 'Find the largest files in Downloads'];
const ENDS = ['completed', 'failed', 'timed_out', 'cancelled', 'artifact'];
function paintLive() {
  const box = $('.sky-live');
  const { runs = [] } = state.thread ?? {};
  const pinned = box.scrollHeight - box.scrollTop - box.clientHeight < 50;
  const ready = screenReady();
  const key = JSON.stringify(runs.length ? runs.map((r) => { const t = rootOf(r); return [r.id, r.events.length, t.state, t.output_text.length, t.using?.name]; }) : [Boolean(state.mac), ready, state.mac?.stale]);
  part(box, key, () => (runs.length ? runs.slice(-8).map((run, i, list) => {
    const t = rootOf(run);
    const over = isOver(t);
    const calls = toolCalls(run.events);
    // What came before the newest instruction is over. It shows what was asked, and how that ended.
    const steps = i < list.length - 1 ? [] : run.events.filter((e) => !ENDS.includes(e.kind)).map((e) => [e, describe(e, calls)]).filter(([, x]) => x).slice(over ? -6 : -12);
    return h('article', { class: `dive agent-${t.agent}` }, h('p', { class: 'told' }, t.contentKept ? t.prompt : 'This instruction was not saved.'),
      steps.length > 0 && h('ol', { class: 'steps' }, steps.map(([e, [text, glyph, tone = '']]) => h('li', { class: tone }, h('span', { class: 'glyph' }, icon(glyph)), h('div', {}, text), h('time', {}, since(e.ts, t.createdAt))))),
      t.output_text && (i === list.length - 1 || t.state === 'completed') && h('div', { class: `prose ${over ? '' : 'typing'}`, style: beat() }, markdown(t.output_text)),
      t.result?.error && h('div', { class: 'notice bad' }, icon('warn'), h('span', {}, t.result.error)),
      h('p', { class: 'row soft now' }, !over && spinner(), h('span', { class: 'clock' }, clock(t))));
  }) : h('div', { class: 'sky-intro' }, h('h2', {}, 'Tell the computer what to do'), h('p', { class: 'soft' }, 'It uses your mouse and keyboard while you watch. Stop it at any moment, or tell it something else and it changes direction.'),
    state.mac && !ready && h('div', { class: `notice ${state.mac.stale ? 'warn' : ''}` }, icon('lock'), h('div', {}, state.mac.stale || state.mac.helper === false ? macHint() : 'The first time, you are asked to allow this.')),
    h('div', { class: 'sky-examples' }, EXAMPLES.map((text) => h('button', { class: 'btn', type: 'button', onclick: () => { const area = $('.sky textarea'); area.value = text; area.dispatchEvent(new Event('input')); area.focus(); } }, text))))));
  if (pinned) box.scrollTop = box.scrollHeight;
}
/** When the one who drives cannot go on: who else could. */
function paintProblem(t) {
  const { d } = sky;
  const failed = limitOf(t);
  const out = failed ?? (d.agent && spent(d.agent));
  const absent = !out && d.agent && state.agents?.[d.agent]?.ok === false;
  const ways = out ? waysOn(out.agent).filter((w) => !w.why) : [];
  part($('.sky .trouble'), JSON.stringify([out, absent, d.agent, ways, Boolean(failed), t?.result?.limit?.resume, t?.contentKept, state.limits.map((l) => [l.agent, l.resets?.count, l.note])]), () => [
    out && h('div', { class: 'notice warn out-of' }, icon('warn'), h('div', {}, h('p', {}, `${AGENT[out.agent].name} is at its plan’s limit.${resetText(out)}`), h('div', { class: 'row ways' }, out && resetButton(out.agent, failed && t), ways.map((w) => h('button', { class: 'btn small', type: 'button', onclick: act(async () => {
      if (w.id && activeLocal()?.id !== w.id) { await useModel(w.id); if (activeLocal()?.id !== w.id) return; }
      choose({ agent: w.agent });
      if (failed && t.contentKept) await send(t.prompt);
    }) }, h('i', { class: `swatch agent-${w.agent}` }), `Continue with ${w.name}`))))),
    absent && h('div', { class: 'notice warn' }, icon('warn'), h('span', {}, state.agents[d.agent].detail), h('button', { class: 'btn small', type: 'button', onclick: () => go(d.agent === 'local' ? '#/settings/models' : '#/settings/agents') }, 'Set up'))]);
}
/** The time goes on while it works. */
export function tickSkydive() { const t = working(); const el = t && $('.dive:last-child .clock'); if (el) el.textContent = clock(t); }
