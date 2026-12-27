import { cpSync, existsSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { dataDir } from './config.ts';

/** Sýnolo was called Secondo up to version 0.11, and kept its data here. Agents may not read this folder either. */
export const oldDir = (home = homedir()): string => join(home, '.secondo');

async function isOpen(dir: string): Promise<boolean> {
  try {
    const { port } = JSON.parse(readFileSync(join(dir, 'server.json'), 'utf8'));
    const response = await fetch(`http://127.0.0.1:${port}/api/ping`, { signal: AbortSignal.timeout(2000) });
    return ((await response.json()) as any).name === 'secondo';
  } catch { return false; }
}

/** A whole copy, also of what is still in the log beside it. */
function copyDatabase(from: string, to: string): void {
  const part = `${to}.part`;
  rmSync(part, { force: true });
  const db = new DatabaseSync(from);
  try { db.prepare('VACUUM INTO ?').run(part); } finally { db.close(); }
  renameSync(part, to);
}

/**
 * The first start brings along what the app kept under its old name: settings, conversations, token counts, the ways to undo,
 * and the certificate that paired phones know. All of it is copied, so the old folder stays as it was. True if it did.
 */
export async function bringOver(from = oldDir(), to = dataDir()): Promise<boolean> {
  const done = join(to, 'synolo.sqlite');
  if (existsSync(done) || !existsSync(join(from, 'secondo.sqlite'))) return false;
  if (await isOpen(from)) throw new Error('Secondo, the old version of this app, is still open. Quit it first, so that your conversations can come along, and try again.');
  for (const name of ['config.json', 'mac.json', 'pulse.json', 'remote', 'undo']) {
    if (existsSync(join(from, name))) cpSync(join(from, name), join(to, name), { recursive: true, preserveTimestamps: true });
  }
  if (existsSync(join(from, 'usage.sqlite'))) copyDatabase(join(from, 'usage.sqlite'), join(to, 'usage.sqlite'));
  // Last: once this file is there, it has all been done.
  copyDatabase(join(from, 'secondo.sqlite'), done);
  return true;
}
