// Reads the logs of Claude Code and Codex, and keeps the token counts only. Runs in a thread of its own,
// because a year of logs can be gigabytes.
import { createHash } from 'node:crypto';
import { closeSync, openSync, readdirSync, readSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { parentPort, workerData } from 'node:worker_threads';
import { asJson, type Json } from './adapters/base.ts';
import { claudeSpent, codexSpent } from './spent.ts';
import type { Spent } from './types.ts';
import { openUsage, row } from './usage.ts';

type Reader = (line: Buffer, state: Json) => Spent | null;
const parse = (line: Buffer): Json => { try { return asJson(JSON.parse(line.toString('utf8'))); } catch { return {}; } };

const claude: Reader = (line) => {
  // Most lines are large and hold no counts. Looking for the words first saves reading them.
  if (!line.includes('"usage"') || !line.includes('"assistant"')) return null;
  const o = parse(line);
  return o.type === 'assistant' ? claudeSpent(asJson(o.message), Date.parse(o.timestamp)) : null;
};

const codex: Reader = (line, state) => {
  if (!/"(session_meta|turn_context|token_usage_record|token_count)"/.test(line.subarray(0, 400).toString('latin1'))) return null;
  const o = parse(line);
  const p = asJson(o.payload);
  if (o.type === 'session_meta') {
    state.id ??= String(p.id ?? p.session_id ?? '');
    // Codex can also run other companies' models, or one on this Mac.
    if (p.model_provider && p.model_provider !== 'openai') state.skip = true;
  } else if (o.type === 'turn_context') state.model = p.model ?? state.model;
  else if (o.type === 'token_usage_record' && p.response_id) {
    state.exact = true;
    return codexSpent(String(p.response_id), String(p.model), p.usage, Date.parse(o.timestamp));
  } else if (p.type === 'token_count' && !state.exact && p.info) {
    // Before there was a record for each request, there was only a running total.
    const total = asJson(asJson(p.info).total_token_usage);
    const before = asJson(state.total);
    if (total.total_tokens === before.total_tokens) return null;
    state.total = total;
    const since = Object.fromEntries(['input_tokens', 'cached_input_tokens', 'cache_write_input_tokens', 'output_tokens'].map((k) => [k, (total[k] ?? 0) - (before[k] ?? 0)]));
    return codexSpent(`${state.id}:${total.total_tokens}`, state.model ?? 'codex', since, Date.parse(o.timestamp));
  }
  return null;
};

/** Calls `take` with each whole line from `start` on, and returns where the last of them ended. */
function readLines(path: string, start: number, take: (line: Buffer) => void): number {
  const file = openSync(path, 'r');
  let buffer = Buffer.allocUnsafe(4 << 20);
  let kept = 0;
  let at = start;
  let done = start;
  try {
    for (;;) {
      if (kept === buffer.length) buffer = Buffer.concat([buffer, Buffer.allocUnsafe(buffer.length)]);
      const size = readSync(file, buffer, kept, buffer.length - kept, at);
      if (!size) return done;
      at += size;
      const all = buffer.subarray(0, kept + size);
      let from = 0;
      for (let end = all.indexOf(10, kept); end >= 0; end = all.indexOf(10, from)) { take(all.subarray(from, end)); from = end + 1; }
      done += from;
      kept = all.length - from;
      buffer.copyWithin(0, from, all.length);
    }
  } finally { closeSync(file); }
}

const { path, folders, since } = workerData as { path: string; folders: { claude: string[]; codex: string[] }; since: number };
const { db, insert } = openUsage(path);
const known = db.prepare('SELECT size, mtime, done, state FROM logs WHERE id = ?');
const remember = db.prepare('INSERT OR REPLACE INTO logs VALUES (?, ?, ?, ?, ?)');

const files = (['claude', 'codex'] as const).flatMap((kind) => folders[kind].flatMap((folder) =>
  readdirSync(folder, { recursive: true, encoding: 'utf8' }).filter((name) => name.endsWith('.jsonl')).map((name) => ({ kind, file: join(folder, name) }))));
let told = Date.now();
for (const { kind, file } of files) {
  try {
    const { size, mtimeMs } = statSync(file);
    // A name can say what someone works on, so not even that is kept.
    const id = createHash('sha256').update(file).digest('hex').slice(0, 32);
    const old = known.get(id) as { size: number; mtime: number; done: number; state: string } | undefined;
    if (old && old.size === size && old.mtime === mtimeMs) continue;
    if (mtimeMs < since) continue;
    const goesOn = old !== undefined && size >= old.done;
    const state: Json = goesOn ? JSON.parse(old.state) : {};
    const read = kind === 'claude' ? claude : codex;
    db.exec('BEGIN IMMEDIATE');
    const done = readLines(file, goesOn ? old.done : 0, (line) => {
      const spent = read(line, state);
      if (spent && !state.skip && spent.ts >= since) insert.run(...row(spent, false));
    });
    remember.run(id, size, mtimeMs, done, JSON.stringify(state));
    db.exec('COMMIT');
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK');
    // A log that was deleted meanwhile, or that cannot be read, does not stop the rest.
    if (!(error as NodeJS.ErrnoException).code) throw error;
  }
  if (Date.now() - told > 1000) { told = Date.now(); parentPort?.postMessage('more'); }
}
db.close();
