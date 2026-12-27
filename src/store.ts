import { basename, join } from 'node:path';
import { chmodSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { dataDir } from './config.ts';
import { AGENT_LABEL, type RunEvent, type Metric, type TaskView } from './types.ts';

/** Event fields that hold no prompt, output, path or tool argument. Only these are kept by default. */
const SAFE: Record<string, readonly string[]> = {
  queued: [], started: [], first_token: [], plan: [], step_done: ['step'], message: [],
  tool_start: ['id', 'name'], tool_end: ['id', 'ok', 'denied'], delegated: ['childId', 'to', 'write', 'app', 'full', 'screen'],
  worktree: ['branch'], ask: ['id', 'kind'], answered: ['id', 'kind', 'allowed'], screenshot: [], artifact: ['kind', 'fileCount', 'added', 'removed', 'live'],
  conflict: ['otherTaskId', 'fileCount'], applied: ['fileCount'], discarded: ['live'], metric: ['prefillTps', 'decodeTps', 'ttftMs'],
  told: ['id', 'from', 'ask'], replied: ['ids'], checked_in: ['workers', 'warnings'], retry: ['attempt'], note: [], error: [], completed: ['usage', 'totalMs'], failed: ['totalMs'],
  cancelled: ['totalMs'], timed_out: ['totalMs'],
};

export function withoutContent(event: RunEvent): Record<string, unknown> {
  return Object.fromEntries((SAFE[event.kind] ?? []).filter((k) => k in event.data).map((k) => [k, event.data[k]]));
}

export function taskWithoutContent(task: TaskView): TaskView {
  // A lead writes its helpers' roles and titles, so those count as content too.
  const { write, app } = task.permissions;
  const role = !task.parentId ? task.role : write ? 'implementer' : app ? 'tester' : 'helper';
  const project = task.projectDir ? `${basename(task.projectDir)}: ` : '';
  const title = task.parentId ? (write ? 'Code changes' : app ? 'App check' : 'Question') : project + (task.role === 'lead' ? `team led by ${AGENT_LABEL[task.agent]}` : AGENT_LABEL[task.agent]);
  return {
    ...task, role, title, prompt: '', successCriteria: '', contextPrompt: '', context: null, files: [],
    output_text: '', plan: null, asks: [], contentKept: false,
    // Where a change is, but not what it is: Orchestrator.restore reads it from there again.
    result: task.result && { ...task.result, summary: '', artifacts: task.result.artifacts.map((a) => ({ ...a, files: [], patch: '' })), error: task.result.error ? 'Details were not saved.' : null },
  };
}

/** Records from an earlier version may lack what was added since. */
const readTask = (row: Record<string, unknown>): TaskView => {
  const view = JSON.parse(String(row.view));
  // Until 0.6 there was a second OpenAI agent, which is Codex now.
  if (view.agent === 'openai') view.agent = 'codex';
  if (view.team?.includes('openai')) view.team = [...new Set(view.team.map((a: string) => (a === 'openai' ? 'codex' : a)))];
  return { workspace: null, asks: [], usedMs: 0, waitsFor: null, threadId: view.rootId, ...view, context: typeof view.context === 'string' ? null : (view.context ?? null) };
};

export interface SavedQueueItem { id: string; threadId: string; prompt: string; request: Record<string, unknown>;
  /** When the user pressed Send now. It is on its way to the agent at work, and goes ahead of the others if it does not get there. */
  sending?: number; }
export interface SavedQueuePause { reason: 'stopped' | 'failed' | 'restarted' | 'blocked' | 'limit'; error?: string; }

export class Store {
  private db: DatabaseSync;
  /** Told of every new measurement. */
  onMetric: (metric: Metric) => void = () => {};

  constructor(path = join(dataDir(), 'secondo.sqlite')) {
    this.db = new DatabaseSync(path);
    if (path !== ':memory:') chmodSync(path, 0o600);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      CREATE TABLE IF NOT EXISTS events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, root_id TEXT NOT NULL,
        task_id TEXT NOT NULL, agent TEXT NOT NULL, kind TEXT NOT NULL, data TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS events_root ON events(root_id, seq);
      CREATE TABLE IF NOT EXISTS tasks (
        id TEXT PRIMARY KEY, root_id TEXT NOT NULL, created_at INTEGER NOT NULL, view TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS tasks_root ON tasks(root_id);
      CREATE TABLE IF NOT EXISTS metrics (
        id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, task_id TEXT, bench_id TEXT, arm TEXT NOT NULL, metric TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS benches (id TEXT PRIMARY KEY, ts INTEGER NOT NULL, report TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS queue_items (id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, position INTEGER NOT NULL, body TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS queue_thread ON queue_items(thread_id, position);
      CREATE TABLE IF NOT EXISTS queue_paused (thread_id TEXT PRIMARY KEY, body TEXT NOT NULL);
      CREATE TRIGGER IF NOT EXISTS events_no_update BEFORE UPDATE ON events BEGIN SELECT RAISE(ABORT, 'events are append-only'); END;
      CREATE TRIGGER IF NOT EXISTS metrics_no_update BEFORE UPDATE ON metrics BEGIN SELECT RAISE(ABORT, 'metrics are append-only'); END;
    `);
  }

  appendEvent(event: Omit<RunEvent, 'seq'>, keepContent: boolean): RunEvent {
    const full = { seq: 0, ...event };
    const data = JSON.stringify(keepContent ? event.data : withoutContent(full));
    const { lastInsertRowid } = this.db
      .prepare('INSERT INTO events (ts, root_id, task_id, agent, kind, data) VALUES (?, ?, ?, ?, ?, ?)')
      .run(event.ts, event.rootId, event.taskId, event.agent, event.kind, data);
    full.seq = Number(lastInsertRowid);
    return full;
  }

  events(rootId: string): RunEvent[] {
    return this.db.prepare('SELECT * FROM events WHERE root_id = ? ORDER BY seq').all(rootId).map((r) => ({
      seq: Number(r.seq), ts: Number(r.ts), rootId: String(r.root_id), taskId: String(r.task_id),
      agent: (r.agent === 'openai' ? 'codex' : r.agent) as RunEvent['agent'], kind: r.kind as RunEvent['kind'], data: JSON.parse(String(r.data)),
    }));
  }

  saveTask(task: TaskView, keepContent: boolean): void {
    this.db
      .prepare('INSERT INTO tasks (id, root_id, created_at, view) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET view = excluded.view')
      .run(task.id, task.rootId, task.createdAt, JSON.stringify(keepContent ? task : taskWithoutContent(task)));
  }

  /** The runs of one conversation, oldest first. */
  thread(threadId: string): TaskView[] {
    return this.db.prepare(`SELECT view FROM tasks WHERE id = root_id AND (id = ? OR json_extract(view, '$.threadId') = ?) ORDER BY created_at`).all(threadId, threadId).map(readTask);
  }
  forget(rootId: string): void {
    this.db.prepare('DELETE FROM events WHERE root_id = ?').run(rootId);
    this.db.prepare('DELETE FROM tasks WHERE root_id = ?').run(rootId);
  }

  roots(limit = 100): TaskView[] {
    return this.db.prepare('SELECT view FROM tasks WHERE id = root_id ORDER BY created_at DESC LIMIT ?').all(limit).map(readTask);
  }

  /** One task, by its whole id. */
  get(id: string): TaskView | null {
    const row = this.db.prepare('SELECT view FROM tasks WHERE id = ?').get(id);
    return row ? readTask(row) : null;
  }
  /** Which runs belong to which conversation, oldest first, without reading the runs themselves. */
  rootIds(): { id: string; threadId: string; createdAt: number }[] {
    return this.db.prepare(`SELECT id, created_at, json_extract(view, '$.threadId') AS thread FROM tasks WHERE id = root_id ORDER BY created_at`).all()
      .map((r) => ({ id: String(r.id), threadId: String(r.thread ?? r.id), createdAt: Number(r.created_at) }));
  }

  tasks(rootId: string): TaskView[] {
    return this.db.prepare('SELECT view FROM tasks WHERE root_id = ? ORDER BY created_at').all(rootId).map(readTask);
  }

  find(id: string): TaskView | null {
    if (!/^[a-z0-9]{4,40}$/.test(id)) return null;
    const rows = this.db.prepare('SELECT view FROM tasks WHERE id = ? OR id LIKE ? LIMIT 2').all(id, `%${id}`);
    return rows.length === 1 ? readTask(rows[0]!) : null;
  }

  /** Tasks that were still going when an earlier server stopped. */
  unfinished(): TaskView[] {
    return this.db.prepare(`SELECT view FROM tasks WHERE json_extract(view, '$.state') IN ('queued', 'running')`).all().map(readTask);
  }

  /** The worktrees of every task still on record. */
  worktrees(): string[] {
    return this.db.prepare(`SELECT json_extract(view, '$.workspace.path') AS path FROM tasks WHERE json_extract(view, '$.workspace.path') IS NOT NULL`).all().map((r) => String(r.path));
  }


  clearQueue(): void { this.db.exec('DELETE FROM queue_items; DELETE FROM queue_paused;'); }
  queueItems(): SavedQueueItem[] {
    return this.db.prepare('SELECT body FROM queue_items ORDER BY position').all().map((r) => JSON.parse(String(r.body)));
  }
  queuePauses(): Record<string, SavedQueuePause> {
    return Object.fromEntries(this.db.prepare('SELECT thread_id, body FROM queue_paused').all().map((r) => [String(r.thread_id), JSON.parse(String(r.body))]));
  }
  saveQueue(items: SavedQueueItem[], paused: Record<string, SavedQueuePause>): void {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.exec('DELETE FROM queue_items; DELETE FROM queue_paused;');
      const add = this.db.prepare('INSERT INTO queue_items (id, thread_id, position, body) VALUES (?, ?, ?, ?)');
      items.forEach((item, i) => add.run(item.id, item.threadId, i, JSON.stringify(item)));
      const pause = this.db.prepare('INSERT INTO queue_paused (thread_id, body) VALUES (?, ?)');
      for (const [threadId, value] of Object.entries(paused)) pause.run(threadId, JSON.stringify(value));
      this.db.exec('COMMIT');
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }

  /** Recent finished delegated jobs, newest first. Kept even without saveContent: timing survives taskWithoutContent. */
  usualJobTimes(): { agent: TaskView['agent']; writes: boolean; count: number; medianMs: number; p80Ms: number }[] {
    const rows = this.db.prepare(`SELECT json_extract(view, '$.agent') AS agent, json_extract(view, '$.permissions.write') AS writes, json_extract(view, '$.result.timing.totalMs') AS totalMs FROM tasks WHERE json_extract(view, '$.parentId') IS NOT NULL AND json_extract(view, '$.state') = 'completed' AND json_extract(view, '$.result.timing.totalMs') IS NOT NULL ORDER BY created_at DESC LIMIT 200`).all() as unknown as { agent: TaskView['agent']; writes: boolean; totalMs: number }[];
    const groups = new Map<string, { agent: TaskView['agent']; writes: boolean; times: number[] }>();
    for (const r of rows) {
      const key = `${r.agent}|${r.writes}`;
      const g = groups.get(key) ?? { agent: r.agent, writes: !!r.writes, times: [] };
      g.times.push(r.totalMs); groups.set(key, g);
    }
    const at = (sorted: number[], q: number) => sorted[Math.max(0, Math.ceil(q * sorted.length) - 1)]!;
    return [...groups.values()].map((g) => { const sorted = [...g.times].sort((a, b) => a - b); return { agent: g.agent, writes: g.writes, count: sorted.length, medianMs: at(sorted, 0.5), p80Ms: at(sorted, 0.8) }; });
  }

  addMetric(metric: Metric): Metric {
    const { lastInsertRowid } = this.db.prepare('INSERT INTO metrics (ts, task_id, bench_id, arm, metric) VALUES (?, ?, ?, ?, ?)')
      .run(metric.ts, metric.taskId, metric.benchId, metric.arm, JSON.stringify(metric));
    const saved = { ...metric, id: Number(lastInsertRowid) };
    this.onMetric(saved);
    return saved;
  }

  metrics(limit = 200): Metric[] {
    return this.db.prepare('SELECT id, metric FROM metrics ORDER BY id DESC LIMIT ?').all(limit)
      .map((r) => ({ ...JSON.parse(String(r.metric)), id: Number(r.id) })).reverse();
  }

  saveBench(id: string, ts: number, report: unknown): void {
    this.db.prepare('INSERT INTO benches (id, ts, report) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET report = excluded.report')
      .run(id, ts, JSON.stringify(report));
  }

  benches(limit = 20): unknown[] {
    return this.db.prepare('SELECT report FROM benches ORDER BY ts DESC LIMIT ?').all(limit).map((r) => JSON.parse(String(r.report)));
  }

  /** Retention: drop records older than `days`. */
  prune(days: number): void {
    const cutoff = Date.now() - days * 86_400_000;
    this.db.prepare('DELETE FROM events WHERE ts < ?').run(cutoff);
    this.db.prepare('DELETE FROM tasks WHERE created_at < ?').run(cutoff);
    this.db.prepare('DELETE FROM metrics WHERE ts < ?').run(cutoff);
    this.db.prepare('DELETE FROM benches WHERE ts < ?').run(cutoff);
  }

  close(): void {
    this.db.close();
  }
}
