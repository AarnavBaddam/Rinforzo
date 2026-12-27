import { h } from './dom.js';

export const $ = (s) => document.querySelector(s);

export const state = {
  runs: [], config: null, limits: [], usage: null, setup: null, agents: null, mac: null, asks: [], local: null, metrics: [], bench: null, lastBench: null,
  view: { name: 'new' },
  /** The open conversation: its runs, oldest first, each with its tasks and events. */
  thread: null,
  /** What the workspace beside it shows. `open` is null until the user decides. */
  work: { open: null, tab: null, shot: null, run: null, task: null },
  /** What is in the message box, and who it is for. Each conversation keeps its own, by id. */
  draft: null,
  drafts: new Map([['new', { prompt: '', mode: 'team', agent: 'claude', team: ['claude', 'codex', 'local'], models: {}, efforts: {}, pasted: [], project: '', access: 'look', screen: false }]]),
  /** What the local models would have cost on OpenRouter. Null until it is asked for. */
  savings: null,
  /** Messages that wait their turn. Null when this server cannot queue any (queue.js). */
  queue: null,
  /** The connection for phones, and which are paired. Null until its page asks for it. */
  remote: null,
};

/** The look follows the Mac, unless the user picked one. */
export function theme(name) {
  if (name) kept('theme', name);
  const now = kept('theme') ?? 'system';
  if (now === 'system') delete document.documentElement.dataset.theme; else document.documentElement.dataset.theme = now;
  void tell('theme', { name: now });
  return now;
}

/** The parts of the page other modules may ask to be drawn again. Filled in by app.js. */
export const ui = {};

export async function api(method, path, body) {
  const response = await fetch(path, { method, headers: { 'x-rinforzo': '1', ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw Object.assign(new Error(data.error ?? `Rinforzo answered ${response.status}.`), { data });
  return data;
}
export function toast(text, bad = false) {
  const el = h('div', { class: `toast ${bad ? 'bad' : ''}` }, text);
  $('#toasts').append(el);
  setTimeout(() => el.remove(), bad ? 8000 : 4000);
}
/** What the page remembers from one visit to the next. */
export const kept = (key, value) => { try { if (value === undefined) return localStorage.getItem(key); localStorage.setItem(key, value); } catch { /* private window */ } return null; };
/** Run an action from a button: block double clicks, and show any failure. */
export const act = (fn) => async (event) => {
  const button = event?.currentTarget;
  if (button) button.disabled = true;
  try { await fn(); } catch (error) { toast(error.message, true); } finally { if (button?.isConnected) button.disabled = false; }
};
export function go(hash) { if (location.hash === hash) ui.route(); else location.hash = hash; }

export const isOver = (t) => !['queued', 'running'].includes(t.state);
export const rootOf = (run) => run.tasks.get(run.id);
export const ordered = (run) => [...run.tasks.values()].sort((a, b) => (a.parentId ? 1 : 0) - (b.parentId ? 1 : 0) || a.createdAt - b.createdAt);
export const diffOf = (t) => t.result?.artifacts.find((a) => a.kind === 'diff');
/** Draw a part of the page again only when what it shows has changed, so that selections and open parts survive. */
export function part(el, key, build) {
  if (!el || el.dataset.key === key) return;
  el.dataset.key = key;
  el.replaceChildren(...[build()].flat(Infinity).filter((x) => x || x === 0));
}

const kids = new WeakMap();
/**
 * Keep one element for each item, by key and in order. One that stays is not touched but by `update`, so scroll positions,
 * focus, selections and animations survive. An element is made once, by `make`.
 */
export function keyed(box, items, keyOf, make, update) {
  const have = kids.get(box) ?? new Map();
  const wanted = new Map(items.map((item) => [String(keyOf(item)), item]));
  for (const [key, el] of have) if (!wanted.has(key)) { el.remove(); have.delete(key); }
  let at = box.firstElementChild;
  for (const [key, item] of wanted) {
    let el = have.get(key);
    if (!el) { el = make(item); have.set(key, el); }
    update?.(el, item);
    if (el === at) at = at.nextElementSibling; else box.insertBefore(el, at);
  }
  kids.set(box, have);
}
/** Change a text only when it differs. */
export const say = (el, text) => { if (el.textContent !== text) el.textContent = text; };

/** Conversations, newest first, each with its first title and its latest run. */
export function threadList() {
  const threads = new Map();
  for (const r of state.runs) {
    const t = threads.get(r.threadId);
    // Runs come newest first: the first one seen is the latest, the last one seen began it.
    if (t) { t.title = r.title; t.project ??= r.projectDir; } else threads.set(r.threadId, { id: r.threadId, title: r.title, last: r, project: r.projectDir });
  }
  return [...threads.values()];
}

/** What agents are waiting to hear, in this run or from this one agent. */
export const asksOf = (t) => state.asks.filter((a) => (t.parentId ? a.taskId === t.id : a.rootId === t.id));
export const folder = (path) => path.replace(/\/+$/, '').split('/').at(-1);

// --- The Mac app around this page, when there is one ---

const app = window.webkit?.messageHandlers?.rinforzo;
export const inApp = Boolean(app);
/** Skydive's own small window, which the app keeps on top of the others. */
export const isSmall = window.rinforzoSmall === true;
/** Ask the app to do something. Gives its answer, or null in a browser. */
export const tell = (type, data = {}) => app?.postMessage({ type, ...data }).catch(() => null) ?? Promise.resolve(null);
