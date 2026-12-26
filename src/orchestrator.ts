import { randomBytes } from 'node:crypto';
import { realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { clip } from './adapters/base.ts';
import { dataDir, type Config } from './config.ts';
import { checkedFile, holdsHome, ManifestError } from './files.ts';
import { applyPatch, collectDiff, repoState } from './git.ts';
import { instructions, permissionNote } from './prompt.ts';
import type { LocalStatus } from './models.ts';
import { Screen } from './screen.ts';
import type { SavedQueueItem, SavedQueuePause, Store } from './store.ts';
import { teamTools } from './team.ts';
import { Toolbox } from './tools.ts';
import {
  AGENTS, AGENT_LABEL, TERMINAL,
  type Adapter, type AgentId, type Answer, type Ask, type DiffArtifact, type EventKind, type RunEvent, type Metric, type OutputFormat, type LimitWindow, type Plan, type Spent, type AgentLimits,
  type TaskManifest, type TaskState, type TaskView, type Tools,
} from './types.ts';
import { forgetUndo, Ledger, readUndo, takeBack } from './undo.ts';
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
  | { type: 'queue'; queue: QueueState };

export interface QueueState { items: { id: string; threadId: string; prompt: string }[]; paused: Record<string, SavedQueuePause> }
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
}

export interface DelegateRequest {
  agent: AgentId; title: string; task: string; role?: string; context?: string; success_criteria?: string;
  files?: string[]; output?: OutputFormat; write?: boolean; app_control?: boolean; full_access?: boolean; screen?: boolean; timeout_minutes?: number; effort?: string | null;
}

/** Hands out a fixed number of turns per pool, first come first served. */
export class Pools {
  private busy = new Map<string, number>();
  private queue: { pool: string; go: () => void }[] = [];
  private limit: (pool: string) => number;
  constructor(limit: (pool: string) => number) { this.limit = limit; }

  /** Is anything in this pool working right now? */
  inUse(pool: string): boolean { return (this.busy.get(pool) ?? 0) > 0; }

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

interface Live {
  view: TaskView;
  stop: AbortController;
  reason: 'cancelled' | 'timed_out' | null;
  done: Promise<void>;
  artifacts: DiffArtifact[];
  /** Working time left, in ms. */
  left: number;
  answers: Map<string, (answer: Answer) => void>;
  /** Earlier tasks whose changes were already in its copy. */
  includes?: string[];
  lastActivity: number;
  lastStep: string;
  toolCalls: number;
  activeTools: Set<string>;
  quietNoted: boolean;
}

const MAX_CHILDREN = 12;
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
  private quietAfter: { cloud: number; local: number };
  /** The port this server listens on. Set once it does. */
  port = 0;

  private spent: (spent: Spent) => void;
  private limits: (agent: AgentId, windows: LimitWindow[]) => void;

  constructor(o: { store: Store; config: () => Config; adapters: Record<AgentId, Adapter>; quietAfterMs?: { cloud: number; local: number }; spent?: (spent: Spent) => void; limits?: (agent: AgentId, windows: LimitWindow[]) => void }) {
    this.spent = o.spent ?? (() => {});
    this.limits = o.limits ?? (() => {});
    this.store = o.store;
    this.config = o.config;
    this.adapters = o.adapters;
    this.quietAfter = o.quietAfterMs ?? { cloud: 5 * 60_000, local: 10 * 60_000 };
    if (this.config().saveContent) {
      this.queueItems = this.store.queueItems().filter((item) => this.store.thread(item.threadId).length > 0);
      const threads = new Set(this.queueItems.map((item) => item.threadId));
      this.queuePaused = Object.fromEntries(Object.entries(this.store.queuePauses()).filter(([threadId]) => threads.has(threadId)));
      for (const item of this.queueItems) this.queuePaused[item.threadId] = { reason: 'restarted' };
      this.persistQueue();
    } else this.store.clearQueue();
    // Leads have their own pool: sharing one with their own delegates could deadlock.
    this.pools = new Pools((pool) => (pool === 'lead' ? 4 : pool.startsWith('full:') ? 1 : this.config().concurrency[pool as AgentId]));
    for (const task of this.store.unfinished()) {
      const endedAt = Date.now();
      const error = 'Secondo stopped while this was running.';
      this.store.saveTask({
        ...task, state: 'failed', endedAt, asks: [],
        result: { status: 'failed', summary: '', artifacts: [], usage: {}, limit: null, timing: { queuedMs: 0, firstTokenMs: null, totalMs: endedAt - task.createdAt }, error },
      }, true);
      this.store.appendEvent({ ts: endedAt, rootId: task.rootId, taskId: task.id, agent: task.agent, kind: 'failed', data: { error } }, this.config().saveContent);
    }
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
    return { items: this.queueItems.map(({ id, threadId, prompt }) => ({ id, threadId, prompt })), paused: structuredClone(this.queuePaused) };
  }
  enqueue(req: RunRequest): { id: string; threadId: string; prompt: string } {
    if (!req.continues) throw new ManifestError('Choose the conversation this message continues.');
    const before = this.thread(req.continues);
    if (!before.length) throw new ManifestError('That conversation is gone.');
    const threadId = before[0]!.threadId;
    const item: SavedQueueItem = { id: newId(), threadId, prompt: String(req.prompt ?? '').trim(), request: { ...req, prompt: String(req.prompt ?? '').trim() } };
    if (!item.prompt) throw new ManifestError('Write a task first.');
    this.queueItems.push(item);
    this.persistQueue();
    const last = before.at(-1)!;
    if (TERMINAL.includes(last.state) && !this.queuePaused[threadId]) this.startQueued(threadId, last.id);
    return { id: item.id, threadId, prompt: item.prompt };
  }
  editQueued(id: string, prompt: string): void {
    const item = this.queueItems.find((i) => i.id === id);
    if (!item) throw new ManifestError('That queued message is gone.');
    const clean = String(prompt ?? '').trim();
    if (!clean) throw new ManifestError('Write a task first.');
    item.prompt = clean;
    item.request.prompt = clean;
    this.persistQueue();
  }
  removeQueued(id: string): void {
    const at = this.queueItems.findIndex((i) => i.id === id);
    if (at < 0) throw new ManifestError('That queued message is gone.');
    const [item] = this.queueItems.splice(at, 1);
    if (!this.queueItems.some((i) => i.threadId === item!.threadId)) delete this.queuePaused[item!.threadId];
    this.persistQueue();
  }
  moveQueued(id: string, to: number): void {
    const at = this.queueItems.findIndex((i) => i.id === id);
    if (at < 0) throw new ManifestError('That queued message is gone.');
    const item = this.queueItems[at]!;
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
    this.advancedRuns.add(continues);
    try {
      const request = { ...item.request, continues };
      this.startRun(request as RunRequest);
      this.queueItems = this.queueItems.filter((i) => i.id !== item.id);
      this.persistQueue();
    } catch (error) {
      this.advancedRuns.delete(continues);
      this.queuePaused[threadId] = { reason: 'blocked', error: message(error) };
      this.persistQueue();
    }
  }
  private endedForQueue(view: TaskView): void {
    if (view.parentId || this.shuttingDown) return;
    const pending = this.queueItems.some((i) => i.threadId === view.threadId);
    if (!pending) { delete this.queuePaused[view.threadId]; this.persistQueue(); return; }
    if (view.state === 'completed') this.startQueued(view.threadId, view.id);
    else {
      this.queuePaused[view.threadId] = { reason: view.state === 'cancelled' ? 'stopped' : 'failed' };
      this.persistQueue();
    }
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
  children(id: string): TaskView[] { return [...this.live.values()].map((l) => l.view).filter((v) => v.parentId === id); }

  // --- Starting work ---

  startRun(req: RunRequest): TaskView {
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
    const write = full || req.write === true;
    const app = write || req.app === true;
    if (app && !full && !projectDir) throw new ManifestError(`Choose a project folder before allowing ${write ? 'code changes' : 'app control'}.`);
    const minutes = clampMinutes(req.timeoutMin, config.runTimeoutMin, 720);
    const id = newId();
    const history = conversation(before, agent === 'local' ? 10_000 : 40_000, full);
    return this.start({
      id, rootId: id, parentId: null, threadId: before[0]?.threadId ?? id, agent, role: mode === 'team' ? 'lead' : 'solo', title: clip(prompt.split('\n')[0], 90), prompt,
      successCriteria: '', context: [mode === 'team' ? permissionNote({ write, app, full, screen }) : '', history].filter(Boolean).join('\n\n'),
      files: checkFiles(projectDir, req.files), output: req.output ?? 'answer', model: req.model || null, effort: req.effort ?? null, efforts: req.efforts, projectDir,
      limits: { timeoutMs: minutes * 60_000, maxTokens: maxTokens(agent, config) }, deadline: Date.now() + minutes * 60_000,
      permissions: { tools: true, write, app, delegate: mode === 'team', full, screen },
      team: mode === 'team' ? (req.team ?? [...AGENTS]).filter((a) => AGENTS.includes(a)) : [], createdAt: Date.now(),
    });
  }

  delegate(parentId: string, req: DelegateRequest): TaskView {
    const parent = this.live.get(parentId);
    if (!parent || parent.view.state !== 'running') throw new ManifestError('The task that asked for this is no longer running.');
    const p = parent.view;
    if (!p.permissions.delegate) throw new ManifestError('This agent may not delegate.');
    if (!p.team.includes(req.agent)) throw new ManifestError(`${req.agent} is not on this team. Available: ${p.team.join(', ')}.`);
    if (!String(req.task ?? '').trim()) throw new ManifestError('The delegated task is empty.');
    if (this.children(parentId).length >= MAX_CHILDREN) throw new ManifestError(`This run already has ${MAX_CHILDREN} delegated tasks, the most allowed.`);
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
    const timeoutMs = Math.min(clampMinutes(req.timeout_minutes, config.taskTimeoutMin, 240) * 60_000, parent.left);
    const view = this.start({
      id: newId(), rootId: p.rootId, parentId, threadId: p.threadId, agent: req.agent, role: clip(req.role || (write ? 'implementer' : app ? 'tester' : screen ? 'operator' : 'helper'), 40),
      title: clip(req.title || req.task, 90), prompt: req.task, successCriteria: req.success_criteria ?? '', context: req.context ?? '',
      files: checkFiles(p.projectDir, req.files), output: req.output ?? 'answer', model: null, effort: req.effort ?? p.efforts?.[req.agent] ?? config[req.agent === 'claude' ? 'claude' : req.agent === 'codex' ? 'codex' : 'local'].effort, projectDir: p.projectDir,
      limits: { timeoutMs, maxTokens: maxTokens(req.agent, config) }, deadline: Date.now() + timeoutMs,
      permissions: { tools: true, write, app, delegate: false, full, screen }, team: [], createdAt: Date.now(),
    });
    this.emit(p, 'delegated', { childId: view.id, to: view.agent, role: view.role, title: view.title, write, app, full, screen });
    return view;
  }

  setPlan(taskId: string, plan: Plan): void {
    const live = this.live.get(taskId);
    if (!live) return;
    live.view.plan = plan;
    this.emit(live.view, 'plan', { ...plan });
    this.changed(live.view);
  }

  toolsForToken(token: string): Tools | null { return this.tokens.get(token) ?? null; }

  private start(manifest: TaskManifest): TaskView {
    const view: TaskView = {
      ...manifest, contextPrompt: manifest.context, context: null, state: 'queued', startedAt: null, endedAt: null, firstTokenAt: null, output_text: '', plan: null,
      workspace: null, asks: [], result: null, contentKept: true, using: null,
    };
    const live: Live = { view, stop: new AbortController(), reason: null, done: Promise.resolve(), artifacts: [], left: manifest.limits.timeoutMs, answers: new Map(), lastActivity: Date.now(), lastStep: 'Queued', toolCalls: 0, activeTools: new Set(), quietNoted: false };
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
    const pool = delegate ? 'lead' : view.agent;
    let release: (() => void) | null = null;
    let releaseFiles: (() => void) | null = null;
    let made: Made | null = null;
    let tools: Toolbox | null = null;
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
      if (view.state === 'running' && !this.waitsForUser(view)) live.left -= Math.min(now - last, 2000);
      last = now;
      if (live.left <= 0) { live.reason ??= 'timed_out'; stop.abort(); }
    }, 250);
    try {
      release = await this.pools.acquire(pool, stop.signal);
      // Two agents of one team on the same real files would overwrite each other.
      if (ledger) releaseFiles = await this.pools.acquire(`full:${view.rootId}`, stop.signal);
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
        tools = new Toolbox({
          root: made?.cwd ?? (full ? homedir() : manifest.projectDir ?? homedir()), write: write && !delegate, app: app && !delegate, full, ledger, asks: !view.parentId || write || app || screen,
          shell: ledger ? { tree: manifest.projectDir ?? homedir(), gitDir: null, write: true, tmp, port: this.port } : made && { tree: made.workspace.path, gitDir: made.gitDir, write: true, tmp, port: this.port },
          screen: screen && !delegate ? { on: this.screen, id: view.id, name: AGENT_LABEL[view.agent], color: COLOR[view.agent], stopped: () => this.escaped(view) } : null,
          given: `${manifest.prompt}\n${manifest.context}`,
          tmp, port: this.port, config: this.config, signal: stop.signal, most: view.agent === 'local' ? 14_000 : 40_000,
          spent: this.spent, ask: (request) => this.ask(live, request),
          show: (picture, label) => this.show(view, picture, label),
          report: (kind, data) => {
            // What an agent says before a tool call can reach us complete only after the call has begun. Keep them in order.
            if (kind === 'tool_start' && view.output_text.trim()) { early = view.output_text; this.said(view, early); }
            this.emit(view, kind, data);
          },
          team: delegate ? teamTools(this, view) : null,
        });
        token = randomBytes(24).toString('hex');
        this.tokens.set(token, tools);
      }
      const handle = this.adapters[view.agent].startTask(manifest, {
        signal: stop.signal, tools, mcpUrl: token && `http://127.0.0.1:${this.port}/mcp/${token}`, instructions: tools ? instructions(manifest, this.config()) : '',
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
            case 'final': final = e.text; break;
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
    // Its commands stop before its change is read, so that the files hold still.
    await tools?.close().catch(() => {});
    if (made) await this.collect(live, made, write).catch((cause) => { error ??= message(cause); });
    if (ledger) {
      const change = await readUndo(ledger.dir).catch((cause) => { error ??= message(cause); return null; });
      if (change?.files.length) this.took(live, { kind: 'diff', author: view.agent, branch: '', worktree: ledger.dir, base: '', ...change, applied: true, live: true });
      else forgetUndo(ledger.dir);
    }
    releaseFiles?.();
    release?.();

    this.flushText();
    const state: TaskState = live.reason ?? (error ? 'failed' : 'completed');
    if (state === 'timed_out') error = `Stopped at its time limit.`;
    if (state === 'cancelled') error = null;
    view.endedAt = Date.now();
    if (final !== null) view.output_text = final;
    view.result = {
      status: state, summary: view.output_text, artifacts, usage, error, limit: error && /(?:you(?:'|’)ve hit\s+(?:your\s+)?(?:[\w-]+\s+){0,3}limit|plan\s+limit|(?:weekly\s+)?usage\s+limit(?:\s+reached)?|quota\s+exceeded|billing\s+hard\s+limit)/i.test(error) ? { agent: view.agent, resetsAt: null } : null,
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
      if (ask.kind === 'question' && !text) throw new ManifestError('Write an answer first.');
      const allowed = ask.kind === 'question' || answer.allowed === true;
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
        : live.activeTools.size ? 'for a command still running'
        : view.state === 'queued' ? (view.permissions.full && this.pools.inUse(`full:${view.rootId}`) ? 'behind another agent for the real files' : 'behind another agent')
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
        if (live.activeTools.size) return false;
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
    await Promise.all([...this.live.values()].filter((l) => !l.view.parentId).map((l) => this.cancel(l.view.id)));
  }
}

/** What was said before, newest kept when there is too much. */
function conversation(before: TaskView[], most: number, full: boolean): string {
  if (!before.length) return '';
  const parts: string[] = [];
  let left = most;
  for (const t of before.toReversed()) {
    const said = t.contentKept ? `User: ${t.prompt}\n\n${AGENT_LABEL[t.agent]}: ${t.result?.summary || `(${t.state.replace('_', ' ')}, no answer)`}` : '(An earlier message and its answer, which were not saved.)';
    if (said.length > left) { parts.push(parts.length ? '(Earlier messages left out.)' : `${said.slice(0, left)}\n(cut short)`); break; }
    parts.push(said);
    left -= said.length;
  }
  return `The task above goes on from this conversation. ${full ? 'You work on the real files, which do not have the earlier changes that the user has not applied.' : 'If you can change files, your copy already has its earlier changes that the user has not applied yet.'}\n\n${parts.reverse().join('\n\n---\n\n')}`;
}

const maxTokens = (agent: AgentId, config: Config) => (agent === 'local' ? config.local.maxTokens : 32_000);

function clampMinutes(value: unknown, fallback: number, most: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.min(value, most) : fallback;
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
