import { randomBytes } from 'node:crypto';
import { realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { clip } from './adapters/base.ts';
import { facts, report, Watch, warnings, type Worker } from './checkin.ts';
import { dataDir, phoneBar, type Config } from './config.ts';
import { checkedFile, holdsHome, ManifestError, within } from './files.ts';
import { applyPatch, changedFiles, collectDiff, repoState } from './git.ts';
import { limitIn } from './limits.ts';
import { instructions, permissionNote } from './prompt.ts';
import { findModel, type LocalRoom, type LocalStatus } from './models.ts';
import type { RemoteStatus } from './remote.ts';
import { Screen } from './screen.ts';
import type { SavedQueueItem, SavedQueuePause, Store } from './store.ts';
import { teamTools } from './team.ts';
import { cut, Toolbox } from './tools.ts';
import {
  AGENTS, AGENT_LABEL, TERMINAL,
  type Adapter, type AgentId, type Answer, type Ask, type DiffArtifact, type EventKind, type RunEvent, type Metric, type OutputFormat, type LimitWindow, type Plan, type Spent, type AgentLimits,
  type TaskManifest, type TaskState, type TaskView, type ToolResult, type Tools,
} from './types.ts';
import { forgetUndo, Ledger, readUndo, readUndoFiles, takeBack, undoDir } from './undo.ts';
import { addWorktree, removeWorktree, type Made } from './worktree.ts';

export type Broadcast =
  | { type: 'event'; event: RunEvent }
  | { type: 'task'; task: TaskView }
  | { type: 'text'; rootId: string; taskId: string; delta: string }
  | { type: 'metric'; metric: Metric }
  | { type: 'limits'; limits: AgentLimits[] }
  | { type: 'usage' }
  | { type: 'bench'; report: unknown }
  | { type: 'local'; local: LocalStatus }
  | { type: 'forgotten'; threadId: string }
  | { type: 'remote'; remote: RemoteStatus }
  | { type: 'queue'; queue: QueueState };

export interface QueueState { items: { id: string; threadId: string; prompt: string; sending?: true; ask?: true }[]; paused: Record<string, SavedQueuePause> }
export interface RunRequest {
  /** Any run of the conversation this one goes on with. */
  continues?: string | null;
  prompt: string;
  agent?: AgentId;
  mode?: 'team' | 'solo';
  team?: AgentId[];
  projectDir?: string | null;
  /** Let agents change code, each in its own worktree. */
  write?: boolean;
  /** Let agents use a browser and simulators. Allowing code changes includes this. */
  app?: boolean;
  /** Give agents the real files anywhere on this Mac, and any command. Includes both of the above. */
  full?: boolean;
  /** Let agents see the screen and use the mouse and keyboard. */
  screen?: boolean;
  model?: string | null;
  effort?: string | null;
  efforts?: Partial<Record<AgentId, string | null>>;
  files?: string[];
  output?: OutputFormat;
  timeoutMin?: number;
  /** A question the user asks while a run works, answered with answer_user. */
  ask?: boolean;
  /** It comes from a phone. That only ever takes something away. */
  phone?: boolean;
}
/** What Secondo itself may add to a run. Never taken from a request. */
interface Own { auto?: boolean; question?: boolean }

export interface DelegateRequest {
  agent: AgentId; title: string; task: string; role?: string; context?: string; success_criteria?: string;
  files?: string[]; output?: OutputFormat; write?: boolean; app_control?: boolean; full_access?: boolean; screen?: boolean; effort?: string | null;
  /** One of the user's local models, for the local agent. */
  local_model?: string;
  /** Why a writing job goes to someone other than the member who should do most of the work. */
  why?: string;
}

/** Hands out a fixed number of turns per pool, first come first served. */
export class Pools {
  private busy = new Map<string, number>();
  private queue: { pool: string; go: () => void }[] = [];
  private limit: (pool: string) => number;
  constructor(limit: (pool: string) => number) { this.limit = limit; }

  /** Is anything in this pool working right now? */
  inUse(pool: string): boolean { return (this.busy.get(pool) ?? 0) > 0; }
  /** A limit may have changed, so whoever waits may go now. */
  look(): void { this.pump(); }

  acquire(pool: string, signal?: AbortSignal): Promise<() => void> {
    return new Promise((resolve, reject) => {
      const entry = { pool, go: () => {
        signal?.removeEventListener('abort', quit);
        this.busy.set(pool, (this.busy.get(pool) ?? 0) + 1);
        let released = false;
        resolve(() => {
          if (released) return;
          released = true;
          this.busy.set(pool, this.busy.get(pool)! - 1);
          this.pump();
        });
      } };
      const quit = () => {
        this.queue = this.queue.filter((e) => e !== entry);
        reject(signal!.reason);
      };
      if (signal?.aborted) return reject(signal.reason);
      signal?.addEventListener('abort', quit, { once: true });
      this.queue.push(entry);
      this.pump();
    });
  }
  private pump(): void {
    for (const entry of [...this.queue]) {
      if ((this.busy.get(entry.pool) ?? 0) >= this.limit(entry.pool)) continue;
      this.queue = this.queue.filter((e) => e !== entry);
      entry.go();
    }
  }
}

/** A message for an agent at work. It waits here until a tool result has taken it along. */
interface Told {
  id: string;
  from: 'user' | 'lead';
  text: string;
  /** Files it comes with that the agent was not sent. */
  files: string[];
  /** A question from the user, answered with answer_user. */
  ask?: boolean;
  /** In a result that is being sent right now. */
  out: boolean;
}

interface Live {
  view: TaskView;
  stop: AbortController;
  reason: 'cancelled' | 'timed_out' | null;
  done: Promise<void>;
  artifacts: DiffArtifact[];
  /** Working time left, in ms. Null when there is no limit. */
  left: number | null;
  /** Working time used so far, in ms. */
  usedMs: number;
  answers: Map<string, (answer: Answer) => void>;
  /** Earlier tasks whose changes were already in its copy. */
  includes?: string[];
  /** It waits for its turn on the local model. */
  waiting: boolean;
  lastActivity: number;
  lastStep: string;
  toolCalls: number;
  activeTools: Set<string>;
  quietNoted: boolean;
  /** Opens a real message in a tool result. Only this agent and Secondo know it. */
  marker: string;
  inbox: Told[];
  /** Nothing can reach it any more, though its end may take a moment. */
  closed: boolean;
  /** Results with a message in them that are being sent. */
  sending: Set<Promise<void>>;
  watch: Watch;
  /** The last report a lead got of its workers, and the last event it covered. */
  checked: { at: number; seq: number };
  /** Questions delivered and still open. */
  openQuestions: { id: string; text: string }[];
  /** Any question has been delivered in this run. */
  everAsked: boolean;
}

/** Enough to keep one local model busy with small jobs through a long run. */
const MAX_CHILDREN = 40;
/** How often to look whether a limit has reset. A timer for the moment itself would be off after the Mac slept. */
const RESUME_EVERY_MS = 20_000;
/** The plan is asked for right at the reset by others too, and clocks differ. */
const RESUME_GRACE_MS = 60_000;
/** Nobody said when: try again after this long. */
const RESUME_GUESS_MS = 60 * 60_000;
/** Limits hit one after the other, with nothing finished in between, before it stops trying. */
const RESUME_MOST = 6;
/** Waiting for longer than this past the reset, with Secondo closed, means that the user has moved on. */
const RESUME_STALE_MS = 24 * 60 * 60_000;
const CONTINUE = 'The plan’s limit that stopped you has reset. Go on with the task from where you stopped. Check first what is already done, and do not do it twice.';
/** The longest message that fits in a tool result, next to the result itself. */
const mostTold = (agent: AgentId) => (agent === 'local' ? 8000 : 24_000);
const mostResult = (agent: AgentId) => (agent === 'local' ? 14_000 : 40_000);
/** Finding out what changed may not hold up the result it goes along with. */
const FILES_MS = 3000;
const MAX_PICTURES = 200;
/** As in the dashboard, for the frame around the screen while an agent uses it. */
const COLOR: Record<AgentId, string> = { claude: 'd9622f', codex: '0d958a', local: '7a3fb0' };
const DRAIN_MS = 8000;
/** How long an agent waits for the user before it carries on without an answer. */
const ASK_MS = 60 * 60_000;
const newId = () => `${Date.now().toString(36)}${randomBytes(5).toString('hex')}`;
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

export class Orchestrator {
  readonly pools: Pools;
  readonly screen = new Screen();
  private live = new Map<string, Live>();
  private tokens = new Map<string, Tools>();
  /** Screenshots agents took. Kept in memory only, and never saved. */
  private pictures = new Map<string, Buffer>();
  private listeners = new Set<(m: Broadcast) => void>();
  private pendingText = new Map<string, { rootId: string; delta: string }>();
  private textTimer: NodeJS.Timeout | null = null;
  private store: Store;
  private config: () => Config;
  private adapters: Record<AgentId, Adapter>;
  private queueItems: SavedQueueItem[] = [];
  private queuePaused: Record<string, SavedQueuePause> = {};
  private advancedRuns = new Set<string>();
  private shuttingDown = false;
  /** Conversations that go on by themselves once a limit has reset, each with the run that hit it. */
  private resting = new Map<string, string>();
  private resumeTimer: NodeJS.Timeout;
  private resetsAt: (agent: AgentId) => number | null;
  private clearedAt: (agent: AgentId) => number | null;
  private localRoom: () => LocalRoom;
  private quietAfter: { cloud: number; local: number };
  /** The port this server listens on. Set once it does. */
  port = 0;

  private spent: (spent: Spent) => void;
  private limits: (agent: AgentId, windows: LimitWindow[]) => void;

  constructor(o: { store: Store; config: () => Config; adapters: Record<AgentId, Adapter>; quietAfterMs?: { cloud: number; local: number }; spent?: (spent: Spent) => void; limits?: (agent: AgentId, windows: LimitWindow[]) => void; resetsAt?: (agent: AgentId) => number | null; clearedAt?: (agent: AgentId) => number | null; localRoom?: () => LocalRoom }) {
    this.spent = o.spent ?? (() => {});
    this.limits = o.limits ?? (() => {});
    this.resetsAt = o.resetsAt ?? (() => null);
    this.clearedAt = o.clearedAt ?? (() => null);
    this.localRoom = o.localRoom ?? (() => ({ atOnce: 1, models: o.config().local.models.map(({ id, name }) => ({ id, name, atOnce: 1 })) }));
    this.store = o.store;
    this.config = o.config;
    this.adapters = o.adapters;
    this.quietAfter = o.quietAfterMs ?? { cloud: 5 * 60_000, local: 10 * 60_000 };
    if (this.config().saveContent) {
      // What was on its way to an agent did not get there. It comes first, and waits like the rest.
      const saved = this.store.queueItems().filter((item) => this.store.thread(item.threadId).length > 0).sort((a, b) => (a.sending ?? Infinity) - (b.sending ?? Infinity) || 0);
      this.queueItems = saved.map(({ sending: _, ...item }) => item);
      const threads = new Set(this.queueItems.map((item) => item.threadId));
      this.queuePaused = Object.fromEntries(Object.entries(this.store.queuePauses()).filter(([threadId]) => threads.has(threadId)));
      for (const item of this.queueItems) this.queuePaused[item.threadId] = { reason: 'restarted' };
      this.persistQueue();
    } else this.store.clearQueue();
    // Leads have their own pool: sharing one with their own delegates could deadlock. Only the local
    // model keeps a limit at all: a cloud model runs on somebody else's computer, so it never waits.
    this.pools = new Pools((pool) => (pool === 'local-lead' ? 4 : pool.startsWith('full:') ? 1 : pool === 'local' ? this.localJobs() : Number.POSITIVE_INFINITY));
    for (const task of this.store.unfinished()) {
      const endedAt = Date.now();
      const error = 'Secondo stopped while this was running.';
      this.store.saveTask({
        ...task, state: 'failed', endedAt, asks: [],
        result: { status: 'failed', summary: '', artifacts: [], usage: {}, limit: null, timing: { queuedMs: 0, firstTokenMs: null, totalMs: endedAt - task.createdAt }, error },
      }, true);
      this.store.appendEvent({ ts: endedAt, rootId: task.rootId, taskId: task.id, agent: task.agent, kind: 'failed', data: { error } }, this.config().saveContent);
    }
    const seen = new Set<string>();
    // Newest first, so the first one of a conversation is its latest.
    for (const task of this.store.roots()) {
      if (seen.has(task.threadId)) continue;
      seen.add(task.threadId);
      if (!task.result?.limit?.resume) continue;
      this.resting.set(task.threadId, task.id);
      if (this.queuePaused[task.threadId]) this.queuePaused[task.threadId] = { reason: 'limit' };
    }
    this.resumeTimer = setInterval(() => this.resumeRested(), RESUME_EVERY_MS).unref();
  }

  /**
   * How many local jobs may go at once, next to the leads. A local lead keeps a model for itself where there is room for
   * more than one. Where there is not, it takes turns with its workers, request by request (src/models.ts).
   */
  private localJobs(): number {
    const { atOnce } = this.localRoom();
    const leads = [...this.live.values()].filter(({ view: v }) => v.agent === 'local' && v.permissions.delegate && v.state === 'running').length;
    return Math.max(atOnce - leads, 1);
  }

  subscribe(listener: (m: Broadcast) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  broadcast(m: Broadcast): void { for (const listener of this.listeners) listener(m); }

  configChanged(): void { this.persistQueue(); }
  private persistQueue(): void {
    if (this.config().saveContent) this.store.saveQueue(this.queueItems, this.queuePaused); else this.store.clearQueue();
    this.broadcast({ type: 'queue', queue: this.queue() });
  }
  queue(): QueueState {
    return { items: this.queueItems.map(({ id, threadId, prompt, sending, request }) => ({ id, threadId, prompt, ...(sending ? { sending: true as const } : {}), ...(request.ask === true ? { ask: true as const } : {}) })), paused: structuredClone(this.queuePaused) };
  }
  enqueue(req: RunRequest): { id: string; threadId: string; prompt: string; sending?: boolean } {
    if (!req.continues) throw new ManifestError('Choose the conversation this message continues.');
    const before = this.thread(req.continues);
    if (!before.length) throw new ManifestError('That conversation is gone.');
    const threadId = before[0]!.threadId;
    const item: SavedQueueItem = { id: newId(), threadId, prompt: String(req.prompt ?? '').trim(), request: { ...req, prompt: String(req.prompt ?? '').trim() } };
    if (!item.prompt) throw new ManifestError('Write a task first.');
    this.queueItems.push(item);
    this.persistQueue();
    const last = before.at(-1)!;
    if (req.ask === true) {
      try { const { sending } = this.sendNow(item.id); return { id: item.id, threadId, prompt: item.prompt, sending }; }
      catch (error) { this.queueItems = this.queueItems.filter((i) => i !== item); this.persistQueue(); throw error; }
    }
    if (TERMINAL.includes(last.state) && !this.queuePaused[threadId]) this.startQueued(threadId, last.id);
    return { id: item.id, threadId, prompt: item.prompt };
  }
  editQueued(id: string, prompt: string): void {
    const item = this.queueItems.find((i) => i.id === id);
    if (!item) throw new ManifestError('That queued message is gone.');
    if (item.sending) throw new ManifestError('It is already on its way to the agent. Remove it to take it back.');
    const clean = String(prompt ?? '').trim();
    if (!clean) throw new ManifestError('Write a task first.');
    item.prompt = clean;
    item.request.prompt = clean;
    this.persistQueue();
  }
  removeQueued(id: string): void {
    const at = this.queueItems.findIndex((i) => i.id === id);
    if (at < 0) throw new ManifestError('That queued message is gone.');
    if (this.queueItems[at]!.sending) {
      for (const { inbox } of this.live.values()) {
        const told = inbox.findIndex((m) => m.id === id);
        if (told < 0) continue;
        if (inbox[told]!.out) throw new ManifestError('It is reaching the agent right now, so it cannot be taken back.');
        inbox.splice(told, 1);
      }
    }
    const [item] = this.queueItems.splice(at, 1);
    if (!this.queueItems.some((i) => i.threadId === item!.threadId)) delete this.queuePaused[item!.threadId];
    this.persistQueue();
  }
  moveQueued(id: string, to: number): void {
    const at = this.queueItems.findIndex((i) => i.id === id);
    if (at < 0) throw new ManifestError('That queued message is gone.');
    const item = this.queueItems[at]!;
    if (item.sending) throw new ManifestError('It is already on its way to the agent, ahead of the others.');
    const same = this.queueItems.filter((i) => i.threadId === item.threadId);
    if (!Number.isInteger(to) || to < 0 || to >= same.length) throw new ManifestError('That place in the conversation does not exist.');
    const reordered = same.filter((i) => i.id !== id);
    reordered.splice(to, 0, item);
    this.queueItems = this.queueItems.filter((i) => i.threadId !== item.threadId);
    this.queueItems.push(...reordered);
    this.persistQueue();
  }
  resumeQueue(threadId: string): void {
    if (!this.queueItems.some((i) => i.threadId === threadId)) throw new ManifestError('There are no messages waiting in that conversation.');
    const latest = this.thread(threadId).at(-1);
    if (latest && !TERMINAL.includes(latest.state)) throw new ManifestError('That conversation is still working.');
    delete this.queuePaused[threadId];
    this.persistQueue();
    this.startQueued(threadId, latest?.id ?? threadId);
  }
  private startQueued(threadId: string, continues: string): void {
    if (this.shuttingDown || this.queuePaused[threadId] || this.advancedRuns.has(continues)) return;
    const item = this.queueItems.find((i) => i.threadId === threadId);
    if (!item) return;
    try { this.sendQueued(item, continues); } catch (error) {
      this.queuePaused[threadId] = { reason: 'blocked', error: message(error) };
      this.persistQueue();
    }
  }
  /** Start a run with this message. It leaves the queue only if that works. */
  private sendQueued(item: SavedQueueItem, continues: string): TaskView {
    this.advancedRuns.add(continues);
    try {
      const view = this.startRun({ ...item.request, continues } as RunRequest, item.request.ask === true ? { question: true } : {});
      this.queueItems = this.queueItems.filter((i) => i !== item);
      this.persistQueue();
      return view;
    } catch (error) { this.advancedRuns.delete(continues); throw error; }
  }

  /**
   * Send a message that waits right now. An agent at work gets it with its next tool result, and goes on working. Until then it
   * stays in the queue, marked, and goes out as the next message if the run ends first. So one place decides at any moment
   * who sends it: `inbox` while the run can take it, and `endedForQueue` after that.
   */
  sendNow(id: string): { sending: boolean } {
    const item = this.queueItems.find((i) => i.id === id);
    if (!item) throw new ManifestError('That queued message is gone.');
    if (item.sending) return { sending: true };
    const { threadId } = item;
    const last = this.thread(threadId).at(-1);
    if (!last) throw new ManifestError('That conversation is gone.');
    if (!TERMINAL.includes(last.state)) {
      if (item.prompt.length > mostTold(last.agent)) throw new ManifestError('That is too long to hand to an agent at work. It can go out once this message is done.');
      item.sending = Date.now();
      this.handOver(item, last.id);
      this.persistQueue();
      return { sending: true };
    }
    this.sendQueued(item, last.id);
    if (!this.queueItems.some((i) => i.threadId === threadId)) delete this.queuePaused[threadId];
    // The conversation goes on without waiting for the limit, so nothing sends the others when it resets.
    else if (this.queuePaused[threadId]?.reason === 'limit') this.queuePaused[threadId] = { reason: 'failed' };
    this.persistQueue();
    return { sending: false };
  }
  private handOver(item: SavedQueueItem, runId: string): void {
    const live = this.live.get(runId);
    if (!live || item.prompt.length > mostTold(live.view.agent)) return;
    const files = ((item.request.files as string[] | undefined) ?? []).filter((f) => !live.view.files.includes(f));
    live.inbox.push({ id: item.id, from: 'user', text: item.prompt, files, out: false, ...(item.request.ask === true ? { ask: true } : {}) });
  }
  /** May a phone steer work with these permissions? Using the screen counts as full access: it reaches as far. */
  phoneMay(p: TaskView['permissions']): boolean { return !(p.full || p.screen) || phoneBar(this.config()) === null; }
  /** The messages that wait, with what each was sent with. */
  waiting(): readonly SavedQueueItem[] { return this.queueItems; }
  private endedForQueue(view: TaskView): void {
    if (view.parentId || this.shuttingDown) return;
    if (view.result?.limit?.resume) this.resting.set(view.threadId, view.id);
    const mine = this.queueItems.filter((i) => i.threadId === view.threadId);
    // A question the run did not live to see does not start a new run on its own; the others still do, as before.
    if (view.state !== 'completed') for (const item of mine) if (item.sending && item.request.ask === true) delete item.sending;
    // What the user sent at once, but the run did not live to see. It goes out whatever became of the run.
    // Work goes before questions: a run started by a question is told to change nothing, so it is no place to hand work to.
    const [now, ...later] = mine.filter((i) => i.sending).sort((a, b) => Number(a.request.ask === true) - Number(b.request.ask === true) || a.sending! - b.sending!);
    if (mine.length === (now ? 1 + later.length : 0)) delete this.queuePaused[view.threadId];
    else if (view.state !== 'completed') this.queuePaused[view.threadId] = { reason: view.state === 'cancelled' ? 'stopped' : view.result?.limit?.resume && !now ? 'limit' : 'failed' };
    if (!now) {
      if (mine.length && view.state === 'completed') this.startQueued(view.threadId, view.id); else this.persistQueue();
      return;
    }
    if (this.advancedRuns.has(view.id)) return;
    try {
      const next = this.sendQueued(now, view.id);
      // The next one may have full access, which a message from a phone reaches only with a yes. Without, it goes out after it.
      for (const item of later) if (!item.request.phone || this.phoneMay(next.permissions)) this.handOver(item, next.id);
    } catch (error) {
      for (const item of [now, ...later]) delete item.sending;
      this.queueItems = [now, ...later, ...this.queueItems.filter((i) => i !== now && !later.includes(i))];
      this.queuePaused[view.threadId] = { reason: 'blocked', error: message(error) };
      this.persistQueue();
    }
  }

  // --- Messages to an agent at work ---

  /** Give an agent at work a message. It comes with the result of whatever tool it uses next, also when that tool failed. */
  tell(taskId: string, from: Told['from'], words: string): void {
    const live = this.live.get(taskId);
    const text = String(words ?? '').trim();
    if (!text) throw new ManifestError('Write a message first.');
    if (!live || live.closed || TERMINAL.includes(live.view.state)) throw new ManifestError('That task is over, so a message cannot reach it any more.');
    if (text.length > mostTold(live.view.agent)) throw new ManifestError(`That is too long. Keep it under ${mostTold(live.view.agent).toLocaleString('en-US')} characters.`);
    live.inbox.push({ id: newId(), from, text, files: [], out: false });
  }
  /** What its lead told a worker that ended before it could hear it. */
  unheard(taskId: string): string[] {
    const live = this.live.get(taskId);
    return live && TERMINAL.includes(live.view.state) ? live.inbox.filter((m) => m.from === 'lead').map((m) => m.text) : [];
  }

  /** What Secondo puts after a tool result: a report for a lead whose workers need a look, then the messages that wait. */
  private async withNews(live: Live, name: string, result: ToolResult, sent?: Promise<boolean>): Promise<ToolResult> {
    const { view, marker } = live;
    const asked = live.inbox.some((m) => !m.out && m.ask);
    const news = await this.checkIn(live, result.ok && (name === 'check_tasks' || name === 'wait_for_tasks') || asked).catch(() => '');
    // From here on nothing waits, so a message is either in this result or still in the inbox.
    const told = live.closed || live.stop.signal.aborted || view.state !== 'running' ? [] : live.inbox.filter((m) => !m.out);
    const clean = (text: string) => text.replaceAll(marker, '[left out]');
    const reminder = name !== 'answer_user' ? [...live.openQuestions] : [];
    const questionBlock = (m: Told) => `\n\n${marker}\nA question from the user, asked while you work:\n${clean([m.text, m.files.length && `Files that go with it:\n${m.files.map((f) => `- ${f}`).join('\n')}`].filter(Boolean).join('\n\n'))}\nIf you have not answered this yet, answer it now with answer_user, then go on with your work. It does not change your task.`;
    const messageBlock = (m: Told) => `\n\n${marker}\nA message from ${m.from === 'lead' ? 'your lead' : 'the user'}, sent while you work:\n${clean([m.text, m.files.length && `Files that go with it:\n${m.files.map((f) => `- ${f}`).join('\n')}`].filter(Boolean).join('\n\n'))}`;
    const blocks = told.map((m) => m.ask && m.from === 'user' ? questionBlock(m) : messageBlock(m)).join('');
    const reminderLine = reminder.length ? `\n\nReminder from Secondo: the user still waits for ${reminder.length === 1 ? 'your answer to' : 'answers to'} ${reminder.map((q) => `\u201c${q.text.slice(0, 300)}\u201d`).join(' ')}. Use answer_user now.` : '';
    let beforeMarker = news;
    if (told.some((m) => m.ask)) beforeMarker = [news, facts({ usedMs: live.usedMs, leftMs: live.left === null ? null : Math.max(live.left, 0), plan: view.plan, waiting: this.children(view.id).filter((c) => c.state === 'queued').length, solo: !view.permissions.delegate, team: view.team, usual: this.store.usualJobTimes() })].filter(Boolean).join('\n\n');
    const tail = `${beforeMarker ? `\n\n${clean(beforeMarker)}` : ''}${reminderLine}${blocks}`;
    if (told.length) {
      for (const m of told) m.out = true;
      if (sent) {
        const settled: Promise<void> = sent.then((ok) => { this.arrived(live, told, ok); live.sending.delete(settled); });
        live.sending.add(settled);
      } else this.arrived(live, told, true);
    }
    // The message has to get through whole, so it is the result that makes room.
    return { ...result, text: (blocks ? cut(clean(result.text), Math.max(mostResult(view.agent) - tail.length, 2000)) : clean(result.text)) + tail };
  }
  private arrived(live: Live, told: Told[], ok: boolean): void {
    // The run may have ended without waiting for this. Then its end has decided already.
    const mine = told.filter((m) => m.out && live.inbox.includes(m));
    if (!ok) { for (const m of mine) m.out = false; return; }
    live.inbox = live.inbox.filter((m) => !mine.includes(m));
    for (const m of mine) {
      this.emit(live.view, 'told', { id: m.id, from: m.from, text: m.text, ...(m.files.length ? { files: m.files } : {}), ...(m.ask ? { ask: true } : {}) });
      if (m.ask) { live.everAsked = true; if (!live.openQuestions.some((q) => q.id === m.id)) live.openQuestions.push({ id: m.id, text: m.text }); }
    }
    const gone = new Set(mine.map((m) => m.id));
    if (!this.queueItems.some((i) => gone.has(i.id))) return;
    this.queueItems = this.queueItems.filter((i) => !gone.has(i.id));
    if (!this.queueItems.some((i) => i.threadId === live.view.threadId)) delete this.queuePaused[live.view.threadId];
    this.persistQueue();
  }
  /** From here on nothing reaches this agent, and what did not is known for certain. */
  private async closeInbox(live: Live): Promise<void> {
    live.closed = true;
    if (live.sending.size) {
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([Promise.all(live.sending), new Promise((resolve) => { timer = setTimeout(resolve, 1000); })]);
      clearTimeout(timer);
    }
    for (const m of live.inbox) m.out = false;
  }

  // --- A lead looks at its workers ---

  private checkEvery(): number { return this.config().checkEveryMin * 60_000; }
  /** When a lead last looked, or its first worker at work now began. Null when none is at work. */
  private lookedAt(lead: Live): number | null {
    const began = this.children(lead.view.id).filter((c) => c.state === 'running').map((c) => c.startedAt ?? Date.now());
    return began.length ? Math.max(lead.checked.at, Math.min(...began)) : null;
  }
  /** How long a lead may still wait before it has to look again, in ms. */
  untilCheckIn(leadId: string): number {
    const lead = this.live.get(leadId);
    const every = this.checkEvery();
    return Math.min(Math.max(((lead && this.lookedAt(lead)) ?? Date.now()) + every - Date.now(), 0), every);
  }
  /** The report, when a lead asked for it or it is time. Else nothing. */
  private async checkIn(lead: Live, asked: boolean): Promise<string> {
    if (!lead.view.permissions.delegate || lead.closed) return '';
    const now = Date.now();
    const looked = this.lookedAt(lead);
    if (looked === null || (!asked && now - looked < this.checkEvery())) return '';
    const last = lead.checked;
    const events = this.events.get(lead.view.rootId) ?? [];
    // Noted before anything is waited for, so that two results at once do not both bring one.
    lead.checked = { at: now, seq: events.at(-1)?.seq ?? last.seq };
    const seen = events.slice();
    const all = this.children(lead.view.id);
    const workers = await Promise.all(all.filter((c) => c.state === 'running').map(async (view): Promise<Worker> => {
      const live = this.live.get(view.id)!;
      const { write, full } = view.permissions;
      return {
        id: view.id, agent: view.agent, role: view.role, title: view.title, writes: write, usedMs: live.usedMs, limitMs: view.limits.timeoutMs,
        calls: live.toolCalls, quietMs: now - live.lastActivity, asking: view.asks.length > 0, waiting: live.waiting, saying: view.output_text, watch: live.watch,
        files: write ? await this.changedSoFar(view, full) : null,
      };
    }));
    const text = report(workers, seen, last, { waiting: all.filter((c) => c.state === 'queued').length, local: lead.view.agent === 'local', now });
    if (!lead.closed) this.emit(lead.view, 'checked_in', { workers: workers.length, warnings: workers.reduce((n, w) => n + warnings(w, last.at).length, 0) });
    return text;
  }
  private async changedSoFar(view: TaskView, full: boolean): Promise<DiffArtifact['files'] | null> {
    let timer: NodeJS.Timeout | undefined;
    const found = full ? readUndo(undoDir(view.id)).then((c) => c?.files ?? []) : view.workspace ? changedFiles(view.workspace.path, view.workspace.base) : Promise.resolve(null);
    const files = await Promise.race([found.catch(() => null), new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), FILES_MS); })]);
    clearTimeout(timer);
    return files;
  }

  // --- Going on after a limit ---

  /** The run as it is now, whether or not it is still in memory. */
  private current(id: string): TaskView | null { return this.task(id) ?? this.store.find(id); }

  /** Start every conversation whose limit has reset. */
  resumeRested(now = Date.now()): void {
    if (this.shuttingDown) return;
    for (const [threadId, runId] of [...this.resting]) {
      const view = this.current(runId);
      const limit = view?.result?.limit;
      // The user has gone on in some other way, or does not want this.
      if (!view || !limit?.resume || this.store.thread(threadId).at(-1)?.id !== runId) { this.resting.delete(threadId); continue; }
      // Without the message there is nothing to go on with.
      if (!view.contentKept) { this.setResume(view.id, false); continue; }
      // The plan's own word counts for more than what the error said, and it may have come in since.
      const known = this.resetsAt(limit.agent);
      if (known && known !== limit.resetsAt && (limit.resetsAt === null || known > now)) { limit.resetsAt = known; this.changed(view); }
      let due = limit.resetsAt === null ? (view.endedAt ?? view.createdAt) + RESUME_GUESS_MS : limit.resetsAt + RESUME_GRACE_MS;
      const cleared = this.clearedAt(limit.agent);
      if (cleared && cleared > (view.endedAt ?? view.createdAt)) due = now; // A limit that cleared early is due at once.
      if (now < due) continue;
      if (now - due > RESUME_STALE_MS) { this.setResume(view.id, false); continue; }
      this.resume(view);
    }
  }
  private resume(view: TaskView): void {
    const { threadId, permissions: p } = view;
    this.resting.delete(threadId);
    try {
      this.startRun({
        continues: view.id, prompt: CONTINUE, agent: view.agent, mode: view.role === 'lead' ? 'team' : 'solo', team: view.team, projectDir: view.projectDir, files: view.files,
        write: p.write, app: p.app, full: p.full, screen: p.screen, model: view.model, effort: view.effort, efforts: view.efforts, timeoutMin: view.limits.timeoutMs === null ? 0 : view.limits.timeoutMs / 60_000, phone: view.phone,
      }, { auto: true });
      if (this.queuePaused[threadId]?.reason === 'limit') { delete this.queuePaused[threadId]; this.persistQueue(); }
    } catch (error) {
      this.setResume(view.id, false);
      this.emit(view, 'note', { text: `The limit reset, but this could not continue automatically. ${message(error)}` });
    }
  }
  /** Nothing goes on by itself any more. */
  dropResting(): void { for (const id of [...this.resting.values()]) if (this.current(id)) this.setResume(id, false); }
  /** Whether a run that hit a limit goes on by itself. */
  setResume(id: string, on: boolean): TaskView {
    const view = this.current(id);
    if (!view?.result?.limit || view.parentId) throw new ManifestError('No limit stopped that message.');
    if (on && this.thread(view.threadId).at(-1)?.id !== view.id) throw new ManifestError('That conversation has gone on already.');
    if (on && !view.contentKept) throw new ManifestError('That message was not saved, so it cannot go on.');
    view.result.limit.resume = on;
    if (on) this.resting.set(view.threadId, view.id); else this.resting.delete(view.threadId);
    if (this.queuePaused[view.threadId]) { this.queuePaused[view.threadId] = { reason: on ? 'limit' : 'failed' }; this.persistQueue(); }
    this.changed(view);
    return view;
  }
  /** What a plan's limit has to do with how this run ended. */
  private limitOf(view: TaskView, error: string | null): NonNullable<TaskView['result']>['limit'] {
    const found = limitIn(error, Date.now());
    if (!found) return null;
    const limit = { agent: view.agent, resetsAt: found.resetsAt ?? this.resetsAt(view.agent) };
    if (view.parentId || !this.config().autoContinue) return limit;
    let hits = 1;
    for (const t of this.thread(view.threadId).toReversed()) { if (t.id === view.id) continue; if (!t.result?.limit) break; hits++; }
    return { ...limit, resume: hits < RESUME_MOST };
  }

  // --- Reading ---

  task(id: string): TaskView | null { return this.live.get(id)?.view ?? null; }
  /** Find a task by its full id or by the short ending the CLI prints. */
  find(id: string): TaskView | null {
    const saved = this.store.find(id);
    return saved && (this.task(saved.id) ?? saved);
  }
  runs(): TaskView[] {
    const stored = this.store.roots().map((t) => this.live.get(t.id)?.view ?? t);
    return stored.map((t) => ({ ...t, output_text: '', result: t.result && { ...t.result, artifacts: [] } }));
  }
  async run(rootId: string): Promise<{ tasks: TaskView[]; events: RunEvent[] } | null> {
    const tasks = await Promise.all(this.store.tasks(rootId).map((t) => this.live.get(t.id)?.view ?? this.restore(t)));
    if (!tasks.length) return null;
    // Live events carry their content; saved ones may have had it removed.
    const live = this.events.get(rootId);
    return { tasks, events: live ?? this.store.events(rootId) };
  }
  /** The runs of a conversation, oldest first, found by any one of them. */
  thread(id: string): TaskView[] {
    const one = this.find(id);
    return one ? this.store.thread(one.threadId).map((t) => this.task(t.id) ?? t) : [];
  }
  /** Changes from earlier in this conversation that the user has neither applied nor discarded, oldest first. */
  private async pending(view: TaskView): Promise<{ taskId: string; patch: string }[]> {
    const found: { taskId: string; patch: string }[] = [];
    for (const root of this.store.thread(view.threadId)) {
      if (root.id === view.rootId) break;
      for (const saved of this.store.tasks(root.id)) {
        const task = this.task(saved.id) ?? await this.restore(saved);
        for (const a of task.result?.artifacts ?? []) if (task.state === 'completed' && a.patch && !a.applied && !a.discarded) found.push({ taskId: task.id, patch: a.patch });
      }
    }
    return found;
  }
  /** Delete a conversation, with any copies of the project its agents left. Only ever called for an explicit user action. */
  async forget(id: string): Promise<void> {
    const runs = this.thread(id);
    if (!runs.length) throw new ManifestError('That conversation is gone.');
    if (runs.some((t) => !TERMINAL.includes(t.state))) throw new ManifestError('It is still working. Stop it first.');
    for (const run of runs) {
      for (const task of this.store.tasks(run.id)) {
        for (const a of task.result?.artifacts ?? []) if (a.live) forgetUndo(a.worktree); else if (!a.discarded) await removeWorktree({ path: a.worktree, branch: a.branch });
        this.live.delete(task.id);
        this.readBack.delete(task.id);
      }
      this.events.delete(run.id);
      this.store.forget(run.id);
    }
    const threadId = runs[0]!.threadId;
    this.queueItems = this.queueItems.filter((i) => i.threadId !== threadId);
    delete this.queuePaused[threadId];
    this.persistQueue();
    this.broadcast({ type: 'forgotten', threadId });
  }
  private events = new Map<string, RunEvent[]>();
  /** Changes read back by restore, kept so that what gets applied is what was shown. */
  private readBack = new Map<string, DiffArtifact[]>();
  /** Unless the user saves content, only the place of a change outlives a restart. Read it from the agent's worktree. */
  async restore(t: TaskView): Promise<TaskView> {
    if (!t.result?.artifacts.some((a) => !a.patch)) return t;
    let artifacts = this.readBack.get(t.id);
    if (!artifacts) {
      artifacts = [];
      for (const a of t.result.artifacts) {
        // If the worktree is gone, the change went with it.
        const change = a.discarded ? null : await (a.live ? readUndo(a.worktree) : collectDiff(a.worktree, a.base)).catch(() => null);
        if (change?.files.length) artifacts.push({ ...a, ...change });
      }
      this.readBack.set(t.id, artifacts);
    }
    return { ...t, result: { ...t.result, artifacts } };
  }
  picture(id: string): Buffer | null { return this.pictures.get(id) ?? null; }
  /** Every task of a conversation, roots and their children, live ones preferred. */
  threadTasks(id: string): TaskView[] {
    return this.thread(id).flatMap((root) => this.store.tasks(root.id).map((t) => this.task(t.id) ?? t));
  }
  /** Is an agent at work on the real files of this project? One in its own copy does not count. */
  worksIn(dir: string): boolean {
    return [...this.live.values()].some(({ view: v }) => {
      if (TERMINAL.includes(v.state) || !v.permissions.full) return false;
      if (v.projectDir && (v.projectDir === dir || within(dir, v.projectDir) || within(v.projectDir, dir))) return true;
      // An agent with full access may have changed a file inside here without a project at all.
      return readUndoFiles(undoDir(v.id)).some((path) => within(dir, path));
    });
  }
  /** How many conversations are at work. */
  busy(): number { return new Set([...this.live.values()].filter(({ view: v }) => !v.parentId && !TERMINAL.includes(v.state)).map(({ view: v }) => v.threadId)).size; }
  children(id: string): TaskView[] { return [...this.live.values()].map((l) => l.view).filter((v) => v.parentId === id); }

  // --- Starting work ---

  /** The team for a lead, in AGENTS order, without duplicates. A claude or codex lead does not hire its own kind unless leadHelps, unless that kind is the only member asked for; an empty asked team gives it only its own kind, since a lead cannot write code itself and would otherwise have nobody. A local lead keeps the team as asked. */
  private teamFor(mode: 'team' | 'solo', agent: AgentId, asked: AgentId[], leadHelps: boolean): AgentId[] {
    if (mode === 'solo') return [];
    const byOrder = (list: AgentId[]) => [...new Set(list)].sort((a, b) => AGENTS.indexOf(a) - AGENTS.indexOf(b));
    const team = byOrder(asked.filter((a) => AGENTS.includes(a)));
    if (agent === 'local') return team;
    if (!team.length) return [agent];
    if (!team.includes(agent)) return leadHelps && team.length ? byOrder([...team, agent]) : team;
    if (team.length === 1) return team;
    return leadHelps ? team : team.filter((a) => a !== agent);
  }

  startRun(req: RunRequest, own: Own = {}): TaskView {
    const config = this.config();
    const prompt = String(req.prompt ?? '').trim();
    if (!prompt) throw new ManifestError('Write a task first.');
    const mode = req.mode ?? 'team';
    const validEffort = (value: unknown) => value === null || value === undefined || ['low', 'medium', 'high', 'xhigh', 'max'].includes(String(value));
    if (!validEffort(req.effort) || (req.efforts && Object.entries(req.efforts).some(([a, level]) => !AGENTS.includes(a as AgentId) || !validEffort(level)))) throw new ManifestError('Choose a valid effort: low, medium, high, xhigh or max.');
    const agent = req.agent ?? config.lead;
    if (!AGENTS.includes(agent)) throw new ManifestError(`Unknown agent: ${agent}`);
    const before = req.continues ? this.thread(req.continues) : [];
    if (req.continues && !before.length) throw new ManifestError('That conversation is gone.');
    if (before.some((t) => !TERMINAL.includes(t.state))) throw new ManifestError('It is still working on your last message. Wait for it, or stop it first.');
    // A conversation stays in one project.
    const project = before.find((t) => t.projectDir)?.projectDir ?? req.projectDir;
    const projectDir = project ? checkProject(project) : null;
    const full = req.full === true;
    const screen = req.screen === true;
    if (full && !config.allow.full) throw new ManifestError('You have not allowed full access yet. Turn it on in Settings, under Your Mac.');
    if (screen && !config.allow.screen) throw new ManifestError('You have not allowed screen control yet. Turn it on in Settings, under Your Mac.');
    const phone = req.phone === true;
    if (phone && screen) throw new ManifestError('Screen control cannot be used from a phone.');
    const bar = phone && full ? phoneBar(config) : null;
    if (bar) throw new ManifestError(bar);
    const write = full || req.write === true;
    const app = write || req.app === true;
    if (app && !full && !projectDir) throw new ManifestError(`Choose a project folder before allowing ${write ? 'code changes' : 'app control'}.`);
    const minutes = clampMinutes(req.timeoutMin, config.runTimeoutMin, 10080);
    const timeoutMs = minutes === 0 ? null : minutes * 60_000;
    const id = newId();
    const history = conversation(before, agent === 'local' ? 10_000 : 40_000, full, (t) => this.soFar(t, agent === 'local' ? 2500 : 8000), (t) => this.toldIn(t));
    return this.start({
      id, rootId: id, parentId: null, threadId: before[0]?.threadId ?? id, agent, role: mode === 'team' ? 'lead' : 'solo', title: clip(prompt.split('\n')[0], 90), prompt,
      successCriteria: '', context: [mode === 'team' ? permissionNote({ write, app, full, screen }) : '', history, own.question ? 'This is only a question, answer it from this conversation and what you can read, start no work and change nothing.' : ''].filter(Boolean).join('\n\n'),
      files: checkFiles(projectDir, req.files), output: req.output ?? 'answer', model: req.model || null, effort: req.effort ?? null, efforts: req.efforts, projectDir,
      limits: { timeoutMs, maxTokens: maxTokens(agent, config) }, deadline: timeoutMs === null ? null : Date.now() + timeoutMs,
      permissions: { tools: true, write, app, delegate: mode === 'team', full, screen },
      team: this.teamFor(mode, agent, req.team ?? [...AGENTS], config.leadHelps), createdAt: Date.now(), ...(phone ? { phone } : {}), ...own,
    });
  }

  delegate(parentId: string, req: DelegateRequest): TaskView {
    const parent = this.live.get(parentId);
    if (!parent || parent.view.state !== 'running') throw new ManifestError('The task that asked for this is no longer running.');
    const p = parent.view;
    if (!p.permissions.delegate) throw new ManifestError('This agent may not delegate.');
    if (!p.team.includes(req.agent)) throw new ManifestError(`${req.agent} is not on this team. Available: ${p.team.join(', ')}.`);
    if (!String(req.task ?? '').trim()) throw new ManifestError('The delegated task is empty.');
    if (this.children(parentId).filter((c) => !TERMINAL.includes(c.state)).length >= MAX_CHILDREN) throw new ManifestError(`This run already has ${MAX_CHILDREN} delegated tasks still open, the most allowed.`);
    // Full access inherits from the lead unless the lead says otherwise, so delegates
    // do not silently lose the write tools the user granted for the run.
    const full = req.full_access ?? p.permissions.full;
    const screen = req.screen === true;
    const write = full || req.write === true;
    const app = write || req.app_control === true;
    if (full && !p.permissions.full) throw new ManifestError('The user has not allowed full access on this run.');
    if (screen && !p.permissions.screen) throw new ManifestError('The user has not allowed screen control on this run.');
    if (app && !full && !p.projectDir) throw new ManifestError('There is no project in this conversation to make a copy of. Use full_access or screen, if the user allowed them.');
    if (write && !p.permissions.write) throw new ManifestError('The user has not allowed code changes on this run. Ask for a patch instead.');
    if (app && !p.permissions.app) throw new ManifestError('The user has not allowed app control on this run.');
    const config = this.config();
    const why = String(req.why ?? '').trim();
    if (write && config.workload[req.agent] !== 'more' && !why) {
      const jobs = this.children(parentId);
      const more = p.team.filter((a) => a !== req.agent && config.workload[a] === 'more' && !['failed', 'timed_out'].includes(jobs.findLast((j) => j.agent === a)?.state ?? ''));
      if (more.length) throw new ManifestError(`Give this writing job to ${AGENT_LABEL[more[0]!]} instead, in smaller pieces if it is hard, or call again with why saying in one sentence why ${AGENT_LABEL[more[0]!]} cannot do it.`);
    }
    const { models } = config.local;
    // Only the local agent has a choice. Some models fill in every field they are shown.
    const wanted = req.agent === 'local' && req.local_model ? String(req.local_model) : null;
    const chosen = wanted ? findModel(models, wanted) : null;
    if (wanted && !chosen) throw new ManifestError(`There is no local model called ${wanted}. You have: ${models.map((m) => m.name).join(', ')}.`);
    // The limit is the user's own setting, never the lead's. A child of a lead with a limit may not outlive it.
    const ownMs = config.taskTimeoutMin === 0 ? null : config.taskTimeoutMin * 60_000;
    const timeoutMs = parent.left === null ? ownMs : ownMs === null ? parent.left : Math.min(ownMs, parent.left);
    const view = this.start({
      id: newId(), rootId: p.rootId, parentId, threadId: p.threadId, agent: req.agent, role: clip(req.role || (write ? 'implementer' : app ? 'tester' : screen ? 'operator' : 'helper'), 40),
      title: clip(req.title || req.task, 90), prompt: req.task, successCriteria: req.success_criteria ?? '', context: req.context ?? '',
      files: checkFiles(p.projectDir, req.files), output: req.output ?? 'answer', model: chosen?.id ?? null, effort: req.effort ?? p.efforts?.[req.agent] ?? config[req.agent === 'claude' ? 'claude' : req.agent === 'codex' ? 'codex' : 'local'].effort, projectDir: p.projectDir,
      limits: { timeoutMs, maxTokens: maxTokens(req.agent, config) }, deadline: timeoutMs === null ? null : Date.now() + timeoutMs,
      permissions: { tools: true, write, app, delegate: false, full, screen }, team: [], createdAt: Date.now(), ...(p.phone ? { phone: true } : {}),
    });
    this.emit(p, 'delegated', { childId: view.id, to: view.agent, role: view.role, title: view.title, write, app, full, screen, ...(why ? { why: clip(why, 200) } : {}) });
    return view;
  }

  setPlan(taskId: string, plan: Plan): void {
    const live = this.live.get(taskId);
    if (!live) return;
    live.view.plan = plan;
    this.emit(live.view, 'plan', { ...plan });
    this.changed(live.view);
  }

  /** Cross a step of the plan off. `step` counts from 1. */
  finishStep(taskId: string, step: number): string {
    const view = this.live.get(taskId)?.view;
    if (!view?.plan) throw new ManifestError('There is no plan yet. Call submit_plan first.');
    const { steps, done = [] } = view.plan;
    if (!Number.isInteger(step) || step < 1 || step > steps.length) throw new ManifestError(`Your plan has steps 1 to ${steps.length}.`);
    if (!done.includes(step - 1)) {
      view.plan = { ...view.plan, done: [...done, step - 1].sort((a, b) => a - b) };
      this.emit(view, 'step_done', { step, text: steps[step - 1] });
      this.changed(view);
    }
    const left = steps.length - (view.plan.done?.length ?? 0);
    return left ? `Crossed off. ${left} to go.` : 'Crossed off. That was the last step.';
  }
  /** Whether the user wants most of the work to go to this agent. */
  isMore(agent: AgentId): boolean { return this.config().workload[agent] === 'more'; }
  /** Helpers that should get most of the work, but have none. One whose last job failed is left out: the lead knows, and decides. */
  idleHelpers(leadId: string): AgentId[] {
    const lead = this.live.get(leadId)?.view;
    if (!lead) return [];
    const { workload } = this.config();
    const jobs = this.children(leadId);
    if (jobs.filter((j) => !TERMINAL.includes(j.state)).length >= MAX_CHILDREN) return [];
    return lead.team.filter((a) => workload[a] === 'more' && jobs.every((j) => j.agent !== a || TERMINAL.includes(j.state)) && !['failed', 'timed_out'].includes(jobs.findLast((j) => j.agent === a)?.state ?? ''));
  }
  /** How far a run got that did not finish, for whoever goes on with it. */
  private soFar(t: TaskView, most: number): string {
    const parts: string[] = [];
    if (t.plan?.steps.length) parts.push(`Its plan:\n${t.plan.steps.map((s, i) => `- [${t.plan!.done?.includes(i) ? 'x' : ' '}] ${s}`).join('\n')}`);
    for (const x of this.store.tasks(t.rootId).map((saved) => this.task(saved.id) ?? saved)) {
      const files = (x.result?.artifacts ?? []).filter((a) => !a.discarded).flatMap((a) => a.files.map((f) => f.path));
      const said = x.parentId ? clip(x.output_text || x.result?.summary || '', 800) : '';
      if (x.parentId) parts.push(`${AGENT_LABEL[x.agent]} was asked: ${x.title} (${x.state.replace('_', ' ')})${files.length ? `. Changed ${files.join(', ')}` : ''}${said ? `\nIt answered: ${said}` : ''}`);
      else if (files.length) parts.push(`Files it changed: ${files.join(', ')}`);
    }
    const remarks = this.eventsOf(t.rootId).filter((e) => e.taskId === t.id && e.kind === 'message' && e.data.text).slice(-5).map((e) => `- ${clip(String(e.data.text), 400)}`);
    if (remarks.length) parts.push(`The last things it said while working:\n${remarks.join('\n')}`);
    const text = parts.join('\n');
    return text.length > most ? `${text.slice(0, most)}\n(cut short)` : text;
  }

  eventsOf(rootId: string): RunEvent[] { return this.events.get(rootId) ?? this.store.events(rootId); }
  /** What the user said to a run while it worked. */
  private toldIn(t: TaskView): string[] {
    return this.eventsOf(t.rootId).filter((e) => e.taskId === t.id && ((e.kind === 'told' && e.data.from === 'user' && e.data.text) || (e.kind === 'replied' && e.data.text)))
      .map((e) => e.kind === 'told' ? `User, while it worked: ${String(e.data.text)}` : `${AGENT_LABEL[t.agent]}, while it worked: ${String(e.data.text)}`);
  }

  /** Answer a question the user asked while this run works. Returns the ids it answered. */
  answerUser(live: Live, answer: string): string[] {
    const text = String(answer ?? '').trim();
    if (!text) throw new ManifestError('The answer is empty. Write a few plain sentences, or say that you cannot tell.');
    if (!live.everAsked) throw new ManifestError('The user has asked nothing in this run yet. Only answer a question marked as one from the user.');
    const ids = live.openQuestions.map((q) => q.id);
    live.openQuestions = [];
    this.emit(live.view, 'replied', { ids, text: text.slice(0, 4000) });
    return ids;
  }
  toolsForToken(token: string): Tools | null { return this.tokens.get(token) ?? null; }

  private start(manifest: TaskManifest): TaskView {
    const view: TaskView = {
      ...manifest, contextPrompt: manifest.context, context: null, state: 'queued', startedAt: null, endedAt: null, firstTokenAt: null, output_text: '', plan: null,
      workspace: null, asks: [], result: null, contentKept: true, using: null, usedMs: 0, waitsFor: null,
    };
    const live: Live = { view, stop: new AbortController(), reason: null, done: Promise.resolve(), artifacts: [], left: manifest.limits.timeoutMs, usedMs: 0, answers: new Map(), waiting: false, lastActivity: Date.now(), lastStep: 'Queued', toolCalls: 0, activeTools: new Set(), quietNoted: false,
      marker: `[[secondo-message-${randomBytes(12).toString('hex')}]]`, inbox: [], closed: false, sending: new Set(), watch: new Watch(), checked: { at: 0, seq: 0 }, openQuestions: [], everAsked: false };
    this.live.set(view.id, live);
    this.emit(view, 'queued', { role: view.role });
    this.changed(view);
    live.done = this.execute(live, manifest).catch((error) => { console.error('secondo: task crashed', error); });
    this.evict();
    return view;
  }

  private async execute(live: Live, manifest: TaskManifest): Promise<void> {
    const { view, stop } = live;
    const { write, app, delegate, full, screen, tools: mayLook } = manifest.permissions;
    /** It works on the real files itself, so no copy is made. */
    const ledger = full && !delegate ? new Ledger(view.id, manifest.projectDir ?? homedir()) : null;
    const pool = delegate && view.agent === 'local' ? 'local-lead' : view.agent;
    let release: (() => void) | null = null;
    let releaseFiles: (() => void) | null = null;
    let made: Made | null = null;
    let box: Toolbox | null = null;
    let tools: Tools | null = null;
    let token: string | null = null;
    let final: string | null = null;
    /** Text already in the feed, shown ahead of the message it belongs to. */
    let early = '';
    let error: string | null = null;
    // On the live record, so another writer finishing at the same moment still sees the clash.
    const { artifacts } = live;
    let usage = {};
    // The limit is on an agent's own working time. Waiting for the user, or a Mac that is asleep, does not use it up.
    let last = Date.now();
    const clock = setInterval(() => {
      const now = Date.now();
      if (view.state === 'running' && !live.waiting && !this.waitsForUser(view)) {
        const step = Math.min(now - last, 2000);
        live.usedMs += step;
        view.usedMs = live.usedMs;
        if (live.left !== null) live.left -= step;
      }
      last = now;
      if (live.left !== null && live.left <= 0) { live.reason ??= 'timed_out'; stop.abort(); }
    }, 250);
    try {
      view.waitsFor = pool === 'local' || pool === 'local-lead' ? 'local' : null;
      this.changed(view);
      release = await this.pools.acquire(pool, stop.signal);
      // Two agents of one team on the same real files would overwrite each other.
      if (ledger) { view.waitsFor = 'full'; this.changed(view); releaseFiles = await this.pools.acquire(`full:${view.rootId}`, stop.signal); }
      view.waitsFor = null;
      view.state = 'running';
      view.startedAt = Date.now();
      this.emit(view, 'started', {});
      this.changed(view);
      if ((write || app) && !delegate && !full) {
        const earlier = await this.pending(view);
        made = await addWorktree(manifest.projectDir!, `${this.config().worktree.branchPrefix}/${view.agent}-${view.id.slice(-8)}`, view.id, earlier.map((e) => e.patch));
        live.includes = made.included.map((i) => earlier[i]!.taskId);
        if (made.included.length < earlier.length) this.emit(view, 'note', { text: 'An earlier change in this conversation no longer fits your project, so this copy does not have it.' });
        view.workspace = made.workspace;
        this.emit(view, 'worktree', { ...made.workspace });
        if (made.dirty) this.emit(view, 'note', { text: `Your project has ${made.dirty} uncommitted ${made.dirty === 1 ? 'change' : 'changes'}. This agent works from your last commit, so it does not see ${made.dirty === 1 ? 'it' : 'them'}.` });
        this.changed(view);
        stop.signal.throwIfAborted();
      }
      if (mayLook) {
        const tmp = join(dataDir(), 'tmp', view.id);
        box = new Toolbox({
          root: made?.cwd ?? (full ? homedir() : manifest.projectDir ?? homedir()), write: write && !delegate, app: app && !delegate, full, ledger, asks: !view.parentId || write || app || screen,
          shell: ledger ? { tree: manifest.projectDir ?? homedir(), gitDir: null, write: true, tmp, port: this.port } : made && { tree: made.workspace.path, gitDir: made.gitDir, write: true, tmp, port: this.port, phonePort: this.config().remote.port },
          screen: screen && !delegate ? { on: this.screen, id: view.id, name: AGENT_LABEL[view.agent], color: COLOR[view.agent], stopped: () => this.escaped(view) } : null,
          given: `${manifest.prompt}\n${manifest.context}`,
          tmp, port: this.port, config: manifest.phone ? () => forPhone(this.config()) : this.config, signal: stop.signal, most: mostResult(view.agent),
          spent: this.spent, ask: (request) => this.ask(live, request),
          show: (picture, label) => this.show(view, picture, label),
          report: (kind, data, call) => {
            const id = String(data.id);
            if (kind === 'tool_start') { live.activeTools.add(id); live.toolCalls++; live.watch.begin(id, String(data.name), String(data.detail ?? ''), call ?? ''); } else { live.activeTools.delete(id); live.watch.end(id, data.ok === true); }
            // What an agent says before a tool call can reach us complete only after the call has begun. Keep them in order.
            if (kind === 'tool_start' && view.output_text.trim()) { early = view.output_text; this.said(view, early); }
            this.emit(view, kind, data);
          },
          team: delegate ? teamTools(this, view, this.config().checkEveryMin, this.localRoom().models) : null,
          answerUser: view.parentId === null ? (answer) => this.answerUser(live, answer) : null,
        });
        const own = box;
        tools = {
          list: () => own.list(),
          call: async (name, args, sent) => this.withNews(live, name, await own.call(name, args), sent),
          refuse: async (name, args, why) => this.withNews(live, name, await own.refuse(name, args, why)),
        };
        token = randomBytes(24).toString('hex');
        this.tokens.set(token, tools);
      }
      const handle = this.adapters[view.agent].startTask(manifest, {
        signal: stop.signal, tools, mcpUrl: token && `http://127.0.0.1:${this.port}/mcp/${token}`, instructions: tools ? instructions(manifest, this.config(), live.marker, this.localRoom()) : '', marker: live.marker,
      });

      const read = (async () => {
        for await (const e of handle.streamEvents()) {
          // These tokens are gone, even if the task was stopped meanwhile.
          if (e.type === 'spent') { this.spent(e.spent); continue; }
          if (view.state !== 'running') return;
          switch (e.type) {
            case 'first_token':
              view.firstTokenAt = Date.now();
              this.emit(view, 'first_token', { afterMs: view.firstTokenAt - view.startedAt! });
              break;
            case 'text':
              view.output_text += e.delta;
              this.queueText(view, e.delta);
              break;
            case 'message': {
              const rest = early && e.text.trim().startsWith(early.trim()) ? e.text.trim().slice(early.trim().length) : e.text;
              early = '';
              this.said(view, rest);
              break;
            }
            case 'tool_start': live.activeTools.add(e.id); live.toolCalls++; this.emit(view, 'tool_start', { id: e.id, name: e.name, detail: e.detail ?? '' }); break;
            case 'tool_end': live.activeTools.delete(e.id); this.emit(view, 'tool_end', { id: e.id, ok: e.ok }); break;
            case 'usage': break;
            case 'model': { const name = view.agent === 'claude' ? (await import('./adapters/claude.ts')).CLAUDE_MODELS.find((m) => m.id === e.model)?.name ?? e.model : e.model; view.using = { id: e.model, name }; this.changed(view); break; }
            case 'context': view.context = { used: e.used, size: e.size, estimated: e.estimated }; this.changed(view); break;
            case 'metric': {
              const metric = this.store.addMetric({ ...e.metric, taskId: view.id });
              this.emit(view, 'metric', { prefillTps: metric.prefillTps, decodeTps: metric.decodeTps, ttftMs: metric.ttftMs });
              this.broadcast({ type: 'metric', metric });
              break;
            }
            case 'limits': this.limits(view.agent, e.windows); break;
            case 'retry': this.emit(view, 'retry', { attempt: e.attempt, reason: e.reason }); break;
            case 'note': this.emit(view, 'note', { text: e.text }); break;
            case 'waiting': live.waiting = e.on; live.lastActivity = Date.now(); break;
            case 'final': final = e.text; live.closed = true; break;
          }
        }
      })();
      // A provider that ignores cancellation must not hold up the rest of the run.
      const abandoned = new Promise<never>((_, reject) => {
        stop.signal.addEventListener('abort', () => setTimeout(() => reject(new Error('The agent did not stop in time.')), DRAIN_MS).unref(), { once: true });
      });
      read.catch(() => {});
      try { await Promise.race([read, abandoned]); } finally { usage = handle.getUsage(); }
      if (final === null && !live.reason) error = 'The agent finished without an answer.';
    } catch (cause) {
      error = message(cause);
    }
    clearInterval(clock);
    if (token) this.tokens.delete(token);
    await this.closeInbox(live);
    // Its commands stop before its change is read, so that the files hold still.
    await box?.close().catch(() => {});
    if (made) await this.collect(live, made, write).catch((cause) => { error ??= message(cause); });
    if (ledger) {
      const change = await readUndo(ledger.dir).catch((cause) => { error ??= message(cause); return null; });
      if (change?.files.length) this.took(live, { kind: 'diff', author: view.agent, branch: '', worktree: ledger.dir, base: '', ...change, applied: true, live: true });
      else forgetUndo(ledger.dir);
    }
    releaseFiles?.();
    release?.();

    this.flushText();
    view.waitsFor = null;
    const state: TaskState = live.reason ?? (error ? 'failed' : 'completed');
    if (state === 'timed_out') error = `Stopped at its time limit.`;
    if (state === 'cancelled') error = null;
    view.endedAt = Date.now();
    if (final !== null) view.output_text = final;
    view.result = {
      status: state, summary: view.output_text, artifacts, usage, error, limit: state === 'failed' ? this.limitOf(view, error) : null,
      timing: {
        queuedMs: (view.startedAt ?? view.endedAt) - view.createdAt,
        firstTokenMs: view.firstTokenAt && view.startedAt ? view.firstTokenAt - view.startedAt : null,
        totalMs: view.endedAt - (view.startedAt ?? view.endedAt),
      },
    };
    view.state = state;
    this.emit(view, state as EventKind, { usage, totalMs: view.result.timing.totalMs, ...(error ? { error } : {}) });
    this.changed(view);
    this.endedForQueue(view);
    // Nothing keeps running, or costing money, once the task it served is over.
    for (const child of this.children(view.id)) if (!TERMINAL.includes(child.state)) void this.cancel(child.id);
  }

  /** Move what an agent said from its answer so far to the feed. */
  private said(view: TaskView, text: string): void {
    this.flushText();
    view.output_text = '';
    if (text.trim()) this.emit(view, 'message', { text });
    this.changed(view);
  }

  /** Take over what an agent changed. Its worktree stays only if there is something in it. */
  private async collect(live: Live, made: Made, write: boolean): Promise<void> {
    const { view } = live;
    const { path, branch, base } = made.workspace;
    const change = write ? await collectDiff(path, base) : null;
    if (!change?.files.length) {
      view.workspace = null;
      await removeWorktree(made.workspace);
      return;
    }
    this.took(live, { kind: 'diff', author: view.agent, branch, worktree: path, base, ...change, applied: false, ...(live.includes?.length ? { includes: live.includes } : {}) });
  }
  private took(live: Live, change: DiffArtifact): void {
    const { files, branch } = change;
    live.artifacts.push(change);
    this.emit(live.view, 'artifact', {
      kind: 'diff', ...(change.live ? { live: true } : { branch }), files: files.map((f) => f.path), fileCount: files.length,
      added: files.reduce((n, f) => n + f.added, 0), removed: files.reduce((n, f) => n + f.removed, 0),
    });
    // One after the other on the same files is no clash.
    if (!change.live) this.reportConflicts(live.view, files.map((f) => f.path));
  }
  /** The user pressed Esc twice while an agent had the screen. */
  private escaped(view: TaskView): void {
    this.emit(view, 'note', { text: 'You pressed Esc twice, so everything was stopped.' });
    void this.cancel(view.rootId);
  }

  // --- Asking the user ---

  private waitsForUser(view: TaskView): boolean { return view.asks.length > 0 || this.children(view.id).some((c) => c.asks.length > 0); }

  /** Everything agents are waiting to hear. */
  asks(): (Ask & { taskId: string; rootId: string; agent: AgentId })[] {
    return [...this.live.values()].flatMap(({ view }) => view.asks.map((a) => ({ ...a, taskId: view.id, rootId: view.rootId, agent: view.agent })));
  }

  /** Put something to the user, and wait for the answer. */
  private ask(live: Live, request: Omit<Ask, 'id'>): Promise<Answer> {
    const { view, stop } = live;
    const ask: Ask = { id: randomBytes(5).toString('hex'), ...request };
    return new Promise((resolve) => {
      const settle = (answer: Answer) => {
        if (!live.answers.delete(ask.id)) return;
        clearTimeout(timer);
        stop.signal.removeEventListener('abort', none);
        view.asks = view.asks.filter((a) => a.id !== ask.id);
        resolve(answer);
        this.changed(view);
      };
      const none = () => settle({ allowed: false, text: '' });
      const timer = setTimeout(() => {
        this.emit(view, 'note', { text: 'Nobody answered for an hour, so the agent carries on without it.' });
        none();
      }, ASK_MS);
      live.answers.set(ask.id, settle);
      if (stop.signal.aborted) return none();
      stop.signal.addEventListener('abort', none, { once: true });
      view.asks = [...view.asks, ask];
      this.emit(view, 'ask', { ...ask });
      this.changed(view);
    });
  }

  /** The user's answer. Named by the question itself, so that it can never land on a different one. */
  reply(askId: string, answer: { allowed?: unknown; text?: unknown }): void {
    for (const { view, answers } of this.live.values()) {
      const ask = view.asks.find((a) => a.id === askId);
      if (!ask) continue;
      let text = String(answer.text ?? '').trim().slice(0, 8000);
      // A plain yes or no to a request is the decision itself, not a message to pass on.
      if (ask.kind !== 'question' && /^(y|yes|n|no)$/i.test(text)) text = '';
      // A plain no to a question leaves it unanswered, and the agent goes on by its own judgement.
      const skipped = ask.kind === 'question' && !text && answer.allowed === false;
      if (ask.kind === 'question' && !text && !skipped) throw new ManifestError('Write an answer first.');
      const allowed = ask.kind === 'question' ? !skipped : answer.allowed === true;
      this.emit(view, 'answered', { id: ask.id, kind: ask.kind, allowed, text });
      answers.get(ask.id)!({ allowed, text });
      return;
    }
    throw new ManifestError('That question is no longer open.');
  }

  private show(view: TaskView, picture: Buffer, label: string): void {
    const id = randomBytes(12).toString('hex');
    this.pictures.set(id, picture);
    for (const old of [...this.pictures.keys()].slice(0, -MAX_PICTURES)) this.pictures.delete(old);
    this.emit(view, 'screenshot', { id, label: clip(label, 120) });
  }

  // --- Changing work ---

  async cancel(id: string): Promise<boolean> {
    let live = this.live.get(id);
    // If Stop crossed the instant a queued continuation began, stop that new run as the user's current turn.
    if (live && TERMINAL.includes(live.view.state) && !live.view.parentId) {
      const current = this.thread(live.view.threadId).findLast((t) => !TERMINAL.includes(t.state));
      if (current) live = this.live.get(current.id);
    }
    if (!live || TERMINAL.includes(live.view.state)) return false;
    live.reason ??= 'cancelled';
    live.stop.abort();
    await Promise.all(this.children(id).map((c) => this.cancel(c.id)));
    await live.done;
    return true;
  }

  taskProgress(parentId: string, ids?: string[]): { task_id: string; agent: AgentId; state: TaskState; seconds_running: number; seconds_since_activity: number; last_step: string; tool_calls: number; waiting: string | null }[] {
    const wanted = ids?.length ? new Set(ids) : null;
    return this.children(parentId).filter((v) => !wanted || wanted.has(v.id)).map((view) => {
      const live = this.live.get(view.id)!;
      const now = Date.now();
      const waiting = view.asks.length ? 'for the user'
        : live.waiting ? 'for its turn on the local model'
        : live.activeTools.size ? 'for a command still running'
        : view.state === 'queued' ? (view.waitsFor === 'local' ? 'for its turn on the local model' : view.waitsFor === 'full' ? 'behind another agent for the real files' : 'behind another agent')
        : null;
      return { task_id: view.id, agent: view.agent, state: view.state, seconds_running: Math.max(0, Math.floor((now - (view.startedAt ?? now)) / 1000)), seconds_since_activity: Math.max(0, Math.floor((now - live.lastActivity) / 1000)), last_step: live.lastStep, tool_calls: live.toolCalls, waiting };
    });
  }
  async waitForTasks(parentId: string, ids: string[], ms: number): Promise<{ quiet: boolean; tasks: ReturnType<Orchestrator['taskProgress']> }> {
    const until = Date.now() + ms;
    let quiet = false;
    while (Date.now() < until) {
      const workers = this.children(parentId).filter((v) => ids.includes(v.id));
      const now = Date.now();
      const silent = workers.find((v) => {
        if (v.state !== 'running' || v.asks.length) return false;
        const live = this.live.get(v.id)!;
        if (live.activeTools.size || live.waiting) return false;
        const threshold = v.agent === 'local' ? this.quietAfter.local : this.quietAfter.cloud;
        return !live.quietNoted && now - live.lastActivity >= threshold;
      });
      if (silent) {
        this.live.get(silent.id)!.quietNoted = true;
        const parent = this.live.get(parentId);
        if (parent) this.emit(parent.view, 'note', { text: `${AGENT_LABEL[silent.agent]} has shown no activity for a while. It is still running.` });
        quiet = true;
        break;
      }
      if (workers.every((v) => TERMINAL.includes(v.state))) break;
      // The user has something to say, and it comes along with this result.
      if (this.live.get(parentId)?.inbox.some((m) => !m.out)) break;
      await new Promise((resolve) => setTimeout(resolve, Math.min(100, Math.max(1, until - now))));
    }
    return { quiet, tasks: this.taskProgress(parentId, ids).filter((t) => t.state === 'running') };
  }

  /** Wait until all the given tasks finish, or until `ms` pass. */
  async wait(ids: string[], ms: number): Promise<void> {
    const pending = ids.map((id) => this.live.get(id)).filter((l) => l && !TERMINAL.includes(l.view.state)).map((l) => l!.done);
    if (!pending.length) return;
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([Promise.all(pending), new Promise((resolve) => { timer = setTimeout(resolve, ms); })]);
    clearTimeout(timer);
  }

  /** Copy an agent's change into the user's project. Only ever called for an explicit user action. */
  async apply(id: string): Promise<void> {
    const found = this.find(id);
    const view = found && (await this.restore(found));
    const diff = view?.result?.artifacts.find((a) => a.kind === 'diff');
    if (!view || !diff) throw new ManifestError('There is no change here to apply.');
    if (diff.applied || !view.projectDir) throw new ManifestError('This change is already applied.');
    if (diff.discarded) throw new ManifestError('This change was discarded.');
    if (view.state !== 'completed') throw new ManifestError('Only finished work can be applied.');
    // It was built on these, so they go in first.
    for (const earlier of diff.includes ?? []) {
      const theirs = this.find(earlier)?.result?.artifacts.find((a) => a.kind === 'diff');
      if (theirs && !theirs.applied && !theirs.discarded) await this.apply(earlier);
    }
    const { root } = await repoState(view.projectDir);
    await applyPatch(root, diff.patch);
    diff.applied = true;
    this.emit(view, 'applied', { files: diff.files.map((f) => f.path), fileCount: diff.files.length });
    this.changed(view);
  }

  /**
   * Remove an agent's worktree and branch, and its change with them. For work done with full access, put
   * the user's files back as they were. Only ever called for an explicit user action.
   */
  async discard(id: string): Promise<void> {
    const view = this.find(id);
    const diff = view?.result?.artifacts.find((a) => a.kind === 'diff' && !a.discarded);
    if (!view || !diff) throw new ManifestError('There is no change here to discard.');
    if (diff.live) takeBack(diff.worktree); else await removeWorktree({ path: diff.worktree, branch: diff.branch });
    diff.discarded = true;
    view.workspace = null;
    this.readBack.delete(view.id);
    this.emit(view, 'discarded', diff.live ? { live: true } : {});
    this.changed(view);
  }

  private reportConflicts(view: TaskView, paths: string[]): void {
    for (const other of this.live.values()) {
      if (other.view.rootId !== view.rootId || other.view.id === view.id) continue;
      const theirs = new Set(other.artifacts.filter((a) => !a.live).flatMap((a) => a.files.map((f) => f.path)));
      const shared = paths.filter((p) => theirs.has(p));
      if (shared.length) this.emit(view, 'conflict', { otherTaskId: other.view.id, otherAgent: AGENT_LABEL[other.view.agent], files: shared, fileCount: shared.length });
    }
  }

  // --- Bookkeeping ---

  private emit(view: TaskView, kind: EventKind, data: Record<string, unknown>): void {
    const live = this.live.get(view.id);
    if (live) {
      live.lastActivity = Date.now();
      if (kind === 'tool_start') live.lastStep = `Using ${String(data.name ?? 'a tool')}${data.detail ? `: ${String(data.detail).slice(0, 120)}` : ''}`;
      else if (kind === 'tool_end') live.lastStep = data.ok ? 'Finished a tool call' : 'A tool call did not work';
      else if (kind === 'message') live.lastStep = String(data.text ?? '').split(/\s+/).slice(0, 12).join(' ').slice(0, 120) || 'Sent a progress update';
      else if (kind === 'note') live.lastStep = String(data.text ?? 'Added a note').slice(0, 120);
      else live.lastStep = kind.replaceAll('_', ' ');
    }
    const event = this.store.appendEvent({ ts: Date.now(), rootId: view.rootId, taskId: view.id, agent: view.agent, kind, data }, this.config().saveContent);
    const list = this.events.get(view.rootId);
    if (list) list.push(event);
    else if (this.live.has(view.rootId)) this.events.set(view.rootId, [event]);
    this.broadcast({ type: 'event', event });
  }
  private changed(view: TaskView): void {
    const live = this.live.get(view.id); if (live) live.lastActivity = Date.now();
    this.store.saveTask(view, this.config().saveContent);
    this.broadcast({ type: 'task', task: view });
  }
  /** Gather streamed text and send it at most 20 times a second, so watching costs next to nothing. */
  private queueText(view: TaskView, delta: string): void {
    const live = this.live.get(view.id); if (live) { live.lastActivity = Date.now(); live.lastStep = 'Writing a response'; }
    const waiting = this.pendingText.get(view.id);
    if (waiting) waiting.delta += delta; else this.pendingText.set(view.id, { rootId: view.rootId, delta });
    this.textTimer ??= setTimeout(() => this.flushText(), 50);
  }
  private flushText(): void {
    if (this.textTimer) clearTimeout(this.textTimer);
    this.textTimer = null;
    for (const [taskId, { rootId, delta }] of this.pendingText) this.broadcast({ type: 'text', rootId, taskId, delta });
    this.pendingText.clear();
  }
  /** Keep the latest 100 runs in memory. */
  private evict(): void {
    const roots = [...this.live.values()].filter((l) => !l.view.parentId && TERMINAL.includes(l.view.state));
    for (const old of roots.slice(0, Math.max(roots.length - 100, 0))) {
      this.events.delete(old.view.rootId);
      for (const [id, l] of this.live) if (l.view.rootId === old.view.rootId) this.live.delete(id);
    }
  }
  async shutdown(): Promise<void> {
    this.shuttingDown = true;
    clearInterval(this.resumeTimer);
    await Promise.all([...this.live.values()].filter((l) => !l.view.parentId).map((l) => this.cancel(l.view.id)));
  }
}

/** What was said before, newest kept when there is too much. */
function conversation(before: TaskView[], most: number, full: boolean, soFar: (t: TaskView) => string, told: (t: TaskView) => string[]): string {
  if (!before.length) return '';
  const parts: string[] = [];
  let left = most;
  for (const t of before.toReversed()) {
    const said = t.contentKept ? `User: ${t.prompt}\n\n${told(t).map((text) => `${text}\n\n`).join('')}${AGENT_LABEL[t.agent]}: ${[t.result?.summary || `(${t.state.replace('_', ' ')}, no answer)`, t.state !== 'completed' && soFar(t)].filter(Boolean).join('\n')}` : '(An earlier message and its answer, which were not saved.)';
    if (said.length > left) { parts.push(parts.length ? '(Earlier messages left out.)' : `${said.slice(0, left)}\n(cut short)`); break; }
    parts.push(said);
    left -= said.length;
  }
  return `The task above goes on from this conversation. ${full ? 'You work on the real files, which do not have the earlier changes that the user has not applied.' : 'If you can change files, your copy already has its earlier changes that the user has not applied yet.'}\n\n${parts.reverse().join('\n\n---\n\n')}`;
}

/** The settings as they hold for a run that a phone started. Looked up at every tool call, so taking the yes back works at once. */
const forPhone = (config: Config): Config => ({ ...config, allow: { full: phoneBar(config) === null, screen: false } });

const maxTokens = (agent: AgentId, config: Config) => (agent === 'local' ? config.local.maxTokens : 32_000);

/** Minutes for a limit, or the fallback when none was given. 0 means no limit. */
function clampMinutes(value: unknown, fallback: number, most: number): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value === 0 ? 0 : value > 0 ? Math.min(value, most) : fallback;
  return fallback;
}

export function checkProject(dir: string): string {
  const path = dir === '~' || dir.startsWith('~/') ? join(homedir(), dir.slice(1)) : dir;
  if (!isAbsolute(path)) throw new ManifestError('Give the full path of the project folder.');
  let real: string;
  try { real = realpathSync(path); } catch { throw new ManifestError(`${dir} does not exist.`); }
  if (!statSync(real).isDirectory()) throw new ManifestError(`${dir} is not a folder.`);
  if (holdsHome(real, realpathSync(homedir()))) throw new ManifestError('Choose a project folder, not your whole home folder.');
  return real;
}

function checkFiles(projectDir: string | null, files: unknown): string[] {
  if (files === undefined || files === null) return [];
  if (!Array.isArray(files) || files.some((f) => typeof f !== 'string')) throw new ManifestError('files must be a list of paths.');
  const home = realpathSync(homedir());
  for (const file of files) checkedFile(projectDir ?? home, file, home, !isAbsolute(file) && !file.startsWith('~/'));
  return files;
}
