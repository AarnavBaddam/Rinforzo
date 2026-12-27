import { closeSync, constants, copyFileSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { homedir } from 'node:os';
import { dataDir } from './config.ts';
import { ManifestError, within } from './files.ts';
import { capture } from './proc.ts';
import type { DiffArtifact } from './types.ts';

const home = () => join(dataDir(), 'undo');
export const undoDir = (taskId: string) => join(home(), taskId);

/** How a path reads best: from the project folder, or else from the home folder. */
export function shownPath(root: string, path: string): string {
  if (root !== homedir() && within(root, path)) return relative(root, path) || '.';
  return root === homedir() && within(homedir(), path) ? join('~', relative(homedir(), path)) : path;
}
/** The same as a place inside a folder, where the path of a system file cannot start at the top. */
const inside = (shown: string) => (shown.startsWith('/') ? `Macintosh HD${shown}` : shown);

/**
 * With full access an agent works on the user's real files. This keeps each one as it was before the
 * first change (in a/) and as the agent left it (in b/), so that the change can be seen and taken back.
 */
export class Ledger {
  readonly dir: string;
  private root: string;
  private files = new Map<string, string>();
  constructor(taskId: string, root: string) { this.dir = undoDir(taskId); this.root = root; }

  private keep(side: 'a' | 'b', name: string, path: string): void {
    const to = join(this.dir, side, name);
    rmSync(to, { force: true });
    if (!existsSync(path)) return;
    mkdirSync(dirname(to), { recursive: true, mode: 0o700 });
    // A copy-on-write clone where the disk can make one: instant, and no extra space.
    copyFileSync(path, to, constants.COPYFILE_FICLONE);
  }
  /** Call this before changing a file. */
  before(path: string): void {
    if (this.files.has(path)) return;
    if (existsSync(path) && statSync(path).size > 200_000_000) throw new ManifestError('That file is too large to change with an undo. Use a command if it really has to change.');
    const name = inside(shownPath(this.root, path));
    this.keep('a', name, path);
    this.files.set(path, name);
    writeFileSync(join(this.ready(), 'files.json'), JSON.stringify([...this.files]), { mode: 0o600 });
  }
  /** And this after it. */
  after(path: string): void { this.keep('b', this.files.get(path)!, path); }
  /** A command, such as a formatter, may have changed the agent's files further. */
  settle(since: number): void {
    for (const path of this.files.keys()) if (existsSync(path) && statSync(path).mtimeMs >= since) this.after(path);
  }
  private ready(): string { mkdirSync(this.dir, { recursive: true, mode: 0o700 }); return this.dir; }
}

/** The real paths a task changed, from its files.json. Never throws: no ledger, no files. */
export function readUndoFiles(dir: string): string[] {
  try { return (JSON.parse(readFileSync(join(dir, 'files.json'), 'utf8')) as [string, string][]).map(([path]) => path); } catch { return []; }
}

/** What an agent with full access changed, or null when nothing is left of it. */
export async function readUndo(dir: string): Promise<{ patch: string; files: DiffArtifact['files'] } | null> {
  if (!existsSync(join(dir, 'files.json'))) return null;
  for (const side of ['a', 'b']) mkdirSync(join(dir, side), { recursive: true });
  const { code, stdout, stderr } = await capture('git', ['-c', 'core.quotePath=false', '-c', 'core.fsmonitor=false', 'diff', '--no-index', '--no-prefix', '--no-color', '--no-ext-diff', '--no-textconv', '--no-renames', 'a', 'b'], { cwd: dir });
  if (code !== 0 && code !== 1) throw new Error(stderr || 'The changes could not be compared.');
  const files = stdout.split(/^(?=diff --git )/m).filter(Boolean).map((part) => {
    const lines = part.split('\n');
    const start = lines.findIndex((l) => l.startsWith('@@'));
    const body = start < 0 ? [] : lines.slice(start);
    const path = lines.find((l) => l.startsWith('+++ b/'))?.slice(6) ?? lines.find((l) => l.startsWith('--- a/'))?.slice(6) ?? / b\/(.*)$/.exec(lines[0]!)?.[1] ?? '';
    return { path: path.trim(), added: body.filter((l) => l.startsWith('+')).length, removed: body.filter((l) => l.startsWith('-')).length };
  });
  return { patch: stdout, files };
}

/** Put every file back as it was. All of them or none: one that has changed since may hold the user's own work. */
export function takeBack(dir: string): void {
  if (!existsSync(join(dir, 'files.json'))) throw new ManifestError('The earlier versions of these files are no longer kept.');
  const files = JSON.parse(readFileSync(join(dir, 'files.json'), 'utf8')) as [string, string][];
  const read = (path: string) => (existsSync(path) ? readFileSync(path) : null);
  const same = (x: Buffer | null, y: Buffer | null) => (x === null || y === null ? x === y : x.equals(y));
  const other = files.filter(([path, name]) => !same(read(path), read(join(dir, 'b', name)))).map(([, name]) => name);
  if (other.length) throw new ManifestError(`Nothing was undone, because ${other.join(', ')} changed again since.`);
  for (const [path, name] of files) {
    const old = read(join(dir, 'a', name));
    if (old === null) { rmSync(path, { force: true }); continue; }
    mkdirSync(dirname(path), { recursive: true });
    // Written in place, so that the file keeps its permissions.
    const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW, 0o644);
    try { writeFileSync(fd, old); } finally { closeSync(fd); }
  }
  forgetUndo(dir);
}
/** Clear out what belongs to tasks no longer on record. */
export function pruneUndo(known: (taskId: string) => boolean): void {
  if (existsSync(home())) for (const id of readdirSync(home())) if (!known(id)) forgetUndo(undoDir(id));
}
export function forgetUndo(dir: string): void {
  if (dirname(dir) !== home()) throw new Error('That is not one of Rinforzo\'s own folders.');
  rmSync(dir, { recursive: true, force: true });
}
