import { chmodSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import { Worker } from 'node:worker_threads';
import { dataDir, type Config } from './config.ts';
import { modelName, price, PRICES, sizeOf } from './prices.ts';
import type { AgentId, Metric, Spent } from './types.ts';

const DAY = 86_400_000;
/** Longer than any range on the page. Claude Code itself deletes its logs after a month, unless told not to. */
const KEEP_DAYS = 400;

/** Only counts, times and model names. `own`: 1 for Rinforzo's work, 0 for what was read from the logs of other programs. */
export function openUsage(path: string): { db: DatabaseSync; insert: StatementSync } {
  const db = new DatabaseSync(path);
  chmodSync(path, 0o600);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA busy_timeout = 10000;
    CREATE TABLE IF NOT EXISTS spent (
      key TEXT PRIMARY KEY, own INTEGER NOT NULL, ts INTEGER NOT NULL, source TEXT NOT NULL, model TEXT NOT NULL, size INTEGER NOT NULL, fast INTEGER NOT NULL,
      input INTEGER NOT NULL, cached INTEGER NOT NULL, write_short INTEGER NOT NULL, write_long INTEGER NOT NULL, output INTEGER NOT NULL, searches INTEGER NOT NULL) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS spent_ts ON spent(ts);
    CREATE TABLE IF NOT EXISTS logs (id TEXT PRIMARY KEY, size INTEGER NOT NULL, mtime REAL NOT NULL, done INTEGER NOT NULL, state TEXT NOT NULL) WITHOUT ROWID;
  `);
  // One request is on several lines of a log, and again in a session that was resumed. Its last line has the full output.
  const insert = db.prepare(`INSERT INTO spent VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET output = max(output, excluded.output), searches = max(searches, excluded.searches)`);
  return { db, insert };
}
export const row = (s: Spent, own: boolean): (string | number)[] => [
  s.key, own ? 1 : 0, s.ts, s.source, s.model, sizeOf(s.input + s.cached + s.writeShort + s.writeLong), s.fast ? 1 : 0, s.input, s.cached, s.writeShort, s.writeLong, s.output, s.searches ?? 0,
];

/** Where the other programs keep their logs on this Mac. */
export function logFolders(): { claude: string[]; codex: string[] } {
  const claude = process.env.CLAUDE_CONFIG_DIR?.split(',').map((d) => d.trim()).filter(Boolean) ?? [join(homedir(), '.claude'), join(homedir(), '.config/claude')];
  const codex = process.env.CODEX_HOME ?? join(homedir(), '.codex');
  return { claude: claude.map((d) => join(d, 'projects')).filter(existsSync), codex: [join(codex, 'sessions'), join(codex, 'archived_sessions')].filter(existsSync) };
}

export interface UsageRow {
  /** A day such as 2026-12-25, or the start of an hour. */
  at: string | number;
  source: AgentId; model: string; name: string;
  input: number; cached: number; written: number; output: number; requests: number;
  /** At API prices. Null when the price of this model is not listed. */
  usd: number | null;
  saved: number;
}
export interface UsageReport {
  days: UsageRow[]; hours: UsageRow[];
  /** The first day on record, for each AI. */
  since: Partial<Record<AgentId, number>>;
  history: boolean; scanning: boolean; scannedAt: number | null; error: string | null;
  prices: typeof PRICES;
}

export class Meter {
  private db: DatabaseSync;
  private insert: StatementSync;
  private path: string;
  private config: () => Config;
  private changed: () => void;
  private worker: Worker | null = null;
  private scannedAt: number | null = null;
  private error: string | null = null;

  constructor(o: { config: () => Config; changed: () => void; path?: string }) {
    this.config = o.config;
    this.changed = o.changed;
    this.path = o.path ?? join(dataDir(), 'usage.sqlite');
    ({ db: this.db, insert: this.insert } = openUsage(this.path));
    this.db.prepare('DELETE FROM spent WHERE ts < ?').run(Date.now() - KEEP_DAYS * DAY);
  }

  add(spent: Spent): void { this.insert.run(...row(spent, true)); }
  /** What a model on this Mac read and wrote, from its measurement. */
  local(m: Metric): void {
    if (m.promptTokens === null && m.outputTokens === null) return;
    const cached = m.cachedTokens ?? 0;
    this.add({ key: `local:${m.id}`, source: 'local', ts: m.ts, model: m.model, input: Math.max((m.promptTokens ?? 0) - cached, 0), cached, writeShort: 0, writeLong: 0, output: m.outputTokens ?? 0 });
  }

  /** Read what is new in the logs, in a thread of its own. Does nothing without the user's yes. */
  scan(olderThanMs = 0): void {
    if (this.worker || !this.config().countHistory || Date.now() - (this.scannedAt ?? 0) < olderThanMs) return;
    const worker = new Worker(new URL('./scan.ts', import.meta.url), { workerData: { path: this.path, folders: logFolders(), since: Date.now() - KEEP_DAYS * DAY } });
    this.worker = worker;
    this.error = null;
    worker.on('message', () => this.changed());
    worker.on('error', (error) => { this.error = error.message; });
    worker.on('exit', () => {
      if (this.worker !== worker) return;
      this.worker = null;
      this.scannedAt = Date.now();
      if (!this.config().countHistory) this.forgetHistory(); else this.changed();
    });
  }
  /** The user no longer wants their other sessions counted. */
  forgetHistory(): void {
    if (this.worker) return;
    this.db.exec('DELETE FROM spent WHERE own = 0; DELETE FROM logs;');
    this.scannedAt = null;
    this.changed();
  }

  private rows(at: string, from: number): UsageRow[] {
    const found = this.db.prepare(`SELECT ${at} AS at, source, model, size, fast, SUM(input) AS input, SUM(cached) AS cached, SUM(write_short) AS writeShort, SUM(write_long) AS writeLong,
      SUM(output) AS output, SUM(searches) AS searches, COUNT(*) AS requests FROM spent WHERE ts >= ? GROUP BY 1, 2, 3, 4, 5 ORDER BY 1`).all(from) as Record<string, any>[];
    const out = new Map<string, UsageRow>();
    for (const r of found) {
      const key = `${r.at} ${r.source} ${r.model}`;
      const sum = out.get(key) ?? { at: r.at, source: r.source, model: r.model, name: r.source === 'local' ? r.model : modelName(r.model), input: 0, cached: 0, written: 0, output: 0, requests: 0, usd: 0, saved: 0 };
      const cost = r.source === 'local' ? { usd: 0, saved: 0 } : price(r.model, r.size, r.fast === 1, r as any);
      sum.input += r.input; sum.cached += r.cached; sum.written += r.writeShort + r.writeLong; sum.output += r.output; sum.requests += r.requests;
      sum.usd = cost && sum.usd !== null ? sum.usd + cost.usd : null;
      sum.saved += cost?.saved ?? 0;
      out.set(key, sum);
    }
    return [...out.values()];
  }

  report(now = Date.now()): UsageReport {
    const first = new Date(now);
    first.setHours(0, 0, 0, 0);
    first.setDate(first.getDate() - 89);
    const since = this.db.prepare('SELECT source, MIN(ts) AS ts FROM spent GROUP BY source').all() as { source: AgentId; ts: number }[];
    return {
      days: this.rows(`date(ts / 1000, 'unixepoch', 'localtime')`, first.getTime()), hours: this.rows('ts / 3600000 * 3600000', now - DAY), since: Object.fromEntries(since.map((s) => [s.source, s.ts])),
      history: this.config().countHistory, scanning: this.worker !== null, scannedAt: this.scannedAt, error: this.error, prices: PRICES,
    };
  }

  async close(): Promise<void> {
    const { worker } = this;
    this.worker = null;
    await worker?.terminate();
    this.db.close();
  }
}
