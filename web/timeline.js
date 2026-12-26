import { AGENT, duration, h, icon } from './dom.js';
import { nameOf } from './names.js';
import { $, asksOf, isOver, keyed, ordered, part, rootOf, say, state, ui } from './state.js';
import { statusMark } from './work.js';

/**
 * Who worked when: one row for each agent, on one clock. A minute is always the same number of pixels, so a long run scrolls
 * sideways instead of pressing everything together, with the names standing still at the left and the times at the right.
 * Rows are made once and changed in place. A run of any length has a fixed number of elements for each agent, and only the
 * times in view are drawn on the clock.
 */

/** Pixels for a minute, unless a shorter run fills the width by itself, and the closest one can look. */
const PACE = 12;
const CLOSEST = 480;
/** Room after the last moment for the time beside a bar. */
const SPARE = 64;
const STEPS = [1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200, 14400, 28800];
const ENDED = ['failed', 'timed_out', 'cancelled'];
const OUTCOME = { failed: 'Failed', timed_out: 'Ran out of time', cancelled: 'Stopped' };
const HOUR = new Intl.DateTimeFormat([], { hour: 'numeric', minute: '2-digit', second: '2-digit' });

/** How each run is looked at: `pace` is null until the user zooms, or 'fit'. `follow` goes along with the newest moment. */
const looks = new Map();
export function followTimeline(id) { const v = looks.get(id); if (v) v.follow = true; }

const whole = (ms) => duration(Math.max(Math.floor(ms / 1000) * 1000, 0)).replace(/\.\d s$/, ' s').replace(/^0 ms$/, '<1 s');
const label = (s) => { const [hh, mm, ss] = [Math.floor(s / 3600), Math.floor(s / 60) % 60, s % 60]; return [hh && `${hh}h`, mm && `${mm}m`, ss && `${ss}s`].filter(Boolean).join(' ') || '0'; };
const put = (el, name, value) => { if (el.style[name] !== value) el.style[name] = value; };
const attr = (el, name, value) => { if (el.getAttribute(name) !== value) el.setAttribute(name, value); };

export function paintTracks(box, run) {
  const root = rootOf(run);
  const live = !isOver(root);
  let v = looks.get(run.id);
  if (!v) looks.set(run.id, v = { pace: null, left: 0, follow: live });
  v.run = run;
  const fresh = v.box !== box || !box.contains(v.scroller);
  if (fresh) build(box, v);
  if (!v.scroller.clientWidth) return;
  // What the user did a moment ago counts first, even if the browser has not told of it yet.
  if (!fresh) moved(v);

  const tasks = ordered(run);
  const now = Date.now();
  const start = root.createdAt;
  const end = Math.max(start + 4000, ...tasks.map((t) => t.endedAt ?? now));
  const minutes = (end - start) / 60_000;
  const room = v.scroller.clientWidth - v.corner.offsetWidth - v.total.offsetWidth;
  const spare = room > 200 ? SPARE : 0;
  const fit = (room - spare) / minutes;
  const pace = v.pace === 'fit' ? fit : Math.max(v.pace ?? PACE, fit);
  Object.assign(v, { minutes, room, fit, shown: pace });
  const lane = `${Math.max(room, Math.ceil(minutes * pace) + spare)}px`;
  if (v.lane !== lane || fresh) { v.lane = lane; v.scroller.style.setProperty('--lane', lane); }
  box.classList.toggle('tight', !spare);
  // While a run is minutes old its bars grow by leaps. Later on, a step is less than a pixel.
  box.classList.toggle('gliding', live && minutes < 4 && !v.jump && !fresh);
  v.jump = false;

  const x = (ts) => ((Math.min(Math.max(ts, start), end) - start) / 60_000) * pace;
  const px = (n) => `${Math.round(n * 10) / 10}px`;
  const picked = run.tasks.has(state.work.task) ? state.work.task : root.id;
  keyed(v.rows, tasks, (t) => t.id, (t) => row(run, t), (el, t) => {
    const from = t.startedAt;
    const to = t.endedAt ?? now;
    const { mark, name, title, laneBox, wait, bar, note, time } = el.parts;
    part(mark, `${t.state}/${asksOf(t).length > 0}`, () => statusMark(t, false));
    say(name, nameOf(t));
    say(title, t.parentId ? t.title : t.role);
    attr(el, 'aria-pressed', String(picked === t.id));
    const waited = (from ?? to) - t.createdAt;
    wait.hidden = waited < 1000;
    put(wait, 'left', px(x(t.createdAt)));
    put(wait, 'width', px(x(from ?? to) - x(t.createdAt)));
    bar.hidden = !from;
    if (from) { put(bar, 'left', px(x(from))); put(bar, 'width', px(Math.max(x(to) - x(from), 3))); }
    attr(bar, 'class', `bar ${ENDED.includes(t.state) ? 'halted' : ''}`);
    put(note, 'left', px(Math.max(x(to), from ? x(from) + 3 : 0)));
    // A bar that still grows ends right beside its time at the right, so that one is enough.
    say(note, !isOver(t) ? (from ? '' : 'Waiting') : from ? whole(to - from) : OUTCOME[t.state] ?? '');
    say(time, whole(from ? to - from : waited));
    time.classList.toggle('soft-time', !from);
    const facts = about(t, start, now, waited);
    attr(laneBox, 'title', facts.join('\n'));
    attr(el, 'aria-label', facts.join('. '));
  });

  const most = Math.max(v.scroller.scrollWidth - v.scroller.clientWidth, 0);
  const want = v.follow && live ? most : Math.min(v.left, most);
  if (Math.abs(v.scroller.scrollLeft - want) >= 1) v.scroller.scrollLeft = want;
  if (v.follow && live || fresh) v.left = v.scroller.scrollLeft;
  clock(v);
  tools(v, live);
}

/** Start, end and how long, for a tooltip and for screen readers. To the minute while it works, so that it is not read out all the time. */
function about(t, start, now, waited) {
  const at = (ts) => `${HOUR.format(ts)} (${label(Math.round((ts - start) / 1000))} into the run)`;
  const lasted = (ms) => (t.endedAt || ms < 60_000 ? whole(t.endedAt ? ms : Math.floor(ms / 10_000) * 10_000) : label(Math.floor(ms / 60_000) * 60));
  const { startedAt: from, endedAt: to } = t;
  return [`${nameOf(t)}, ${t.parentId ? t.title : t.role}`,
    from ? `Started ${at(from)}` : to ? 'Never started' : `Waiting since ${at(t.createdAt)}`,
    to ? `${OUTCOME[t.state] ?? 'Ended'} ${at(to)}` : from && 'Still working',
    from && `Worked for ${lasted((to ?? now) - from)}`,
    waited >= 1000 && `Waited ${from || to ? whole(waited) : lasted(waited)}${from ? ' before that' : ''}`].filter(Boolean);
}

function row(run, t) {
  const parts = {
    mark: h('span', { class: 'track-mark' }), name: h('b'), title: h('span'), wait: h('i', { class: 'wait' }), bar: h('i', { class: 'bar' }), note: h('span', { class: 'bar-note' }), time: h('span', { class: 'track-time' }),
  };
  parts.laneBox = h('span', { class: 'lane' }, parts.wait, parts.bar, parts.note);
  const el = h('button', { class: `track-row agent-${t.agent}`, type: 'button', 'data-task': t.id, onclick: () => { Object.assign(state.work, { tab: 'progress', run: run.id, task: t.id }); ui.paint(); } },
    h('span', { class: `track-name ${t.parentId ? 'child' : ''}`, title: `${AGENT[t.agent].name}: ${t.title}` }, parts.mark, h('i', { class: 'swatch' }), h('div', {}, parts.name, parts.title)), parts.laneBox, parts.time);
  return Object.assign(el, { parts });
}

function build(box, v) {
  const button = (glyph, name, onclick) => h('button', { class: 'plain', type: 'button', title: name, 'aria-label': name, onclick }, icon(glyph));
  v.box = box;
  v.now = h('button', { class: 'btn small to-now', type: 'button', title: 'Go to the newest moment, and stay with it', hidden: true, onclick: () => { v.follow = true; paintTracks(box, v.run); } }, 'Now', icon('end'));
  v.out = button('minus', 'Zoom out', () => zoom(v, 0.5));
  v.whole = h('button', { class: 'plain fit', type: 'button', title: 'Show the whole run in the width there is', onclick: () => zoom(v, 0) }, 'Fit');
  v.in = button('plus', 'Zoom in', () => zoom(v, 2));
  v.rows = h('div', { class: 'track-rows' });
  v.axis = h('div', { class: 'track-times' });
  v.corner = h('span', { class: 'track-corner' });
  v.total = h('span', { class: 'track-corner end' });
  v.scroller = h('div', { class: 'timeline', role: 'group', 'aria-label': 'Who worked when', onscroll: () => { if (moved(v)) ui.paint(); clock(v); tools(v, !isOver(rootOf(v.run))); } },
    v.rows, h('div', { class: 'track-axis', 'aria-hidden': 'true' }, v.corner, v.axis, v.total));
  box.replaceChildren(h('div', { class: 'tracks-head' }, h('h3', {}, 'Timeline'), h('span', { class: 'track-key' }, h('i', { class: 'bar' }), 'Working', h('i', { class: 'wait' }), 'Waiting'),
    h('div', { class: 'track-tools' }, v.now, h('div', { class: 'zoom', role: 'group', 'aria-label': 'Zoom' }, v.out, v.whole, v.in))), v.scroller);
}

/** Has the user scrolled? At the newest moment it goes along again, and anywhere else it stays. True when the workspace now stays too. */
function moved(v) {
  const { scroller } = v;
  if (!scroller.clientWidth || Math.abs(scroller.scrollLeft - v.left) < 1) return false;
  v.left = scroller.scrollLeft;
  v.follow = scroller.scrollWidth - scroller.clientWidth - v.left < 2;
  if (state.work.tab || !$('.work .tracks')) return false;
  Object.assign(state.work, { tab: 'progress', run: v.run.id });
  return true;
}
/** Closer or further by `times`, around what is in the middle. 0 is the whole run at once. */
function zoom(v, times) {
  const live = !isOver(rootOf(v.run));
  const middle = Math.min((v.left + v.room / 2) / v.shown, v.minutes);
  const next = Math.min(v.shown * times, CLOSEST);
  v.pace = next <= v.fit * 1.01 ? 'fit' : next;
  v.jump = true;
  // Wide enough first: a place cannot be scrolled to before it is there.
  if (!(v.follow && live)) { const to = Math.max(middle * Math.max(next, v.fit) - v.room / 2, 0); v.left = v.scroller.scrollLeft; paintTracks(v.box, v.run); v.scroller.scrollLeft = to; v.left = v.scroller.scrollLeft; }
  paintTracks(v.box, v.run);
}
function tools(v, live) {
  const more = v.scroller.scrollWidth - v.scroller.clientWidth > 2;
  v.now.hidden = !live || v.follow || !more;
  v.out.disabled = v.shown <= v.fit * 1.01;
  v.in.disabled = v.shown >= CLOSEST;
  attr(v.whole, 'aria-pressed', String(v.out.disabled));
}
/** The times under the rows, around what is in view. */
function clock(v) {
  if (!v.shown) return;
  const step = STEPS.find((s) => (s / 60) * v.shown >= 74) ?? STEPS.at(-1);
  const wide = (step / 60) * v.shown;
  const first = Math.max(Math.floor((v.scroller.scrollLeft - v.room) / wide), 0);
  const last = Math.min(Math.ceil((v.scroller.scrollLeft + 2 * v.room) / wide), Math.floor((v.minutes * 60) / step));
  keyed(v.axis, Array.from({ length: Math.max(last - first + 1, 0) }, (_, i) => (first + i) * step), (s) => `${step}/${s}`, (s) => h('span', {}, label(s)), (el, s) => put(el, 'left', `${Math.round((s / 60) * v.shown * 10) / 10}px`));
}
