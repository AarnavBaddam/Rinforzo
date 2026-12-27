import { closeSync, constants, existsSync, lstatSync, openSync, readSync, realpathSync, statSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join, matchesGlob, relative, resolve, sep } from 'node:path';
import { oldDir } from './carry.ts';
import { dataDir } from './config.ts';
import { git } from './git.ts';

/** Files whose contents never reach an agent, whatever it asks for. */
const SECRET_FILE = /^(\.env(\..*)?|\.netrc|\.npmrc|\.pypirc|id_(rsa|dsa|ecdsa|ed25519).*|credentials.*|auth\.json|.*\.(pem|p12|pfx|key|keychain(-db)?|kdbx))$/i;
const TEMPLATE = /^\.env\.(example|sample|template|dist)$/i;
const SECRET_DIR = /(^|\/)(\.ssh|\.aws|\.gnupg|\.git)(\/|$)/i;

/** A request that breaks a rule. The text says which one, to the user or to the agent that asked. */
export class ManifestError extends Error {}

export const isSecret = (rel: string): boolean => SECRET_DIR.test(rel) || (SECRET_FILE.test(basename(rel)) && !TEMPLATE.test(basename(rel)));
export const within = (root: string, path: string) => path === root || path.startsWith(root === sep ? sep : root + sep);
/** Inside Sýnolo's data folder, but the agents' own: their copies of a project, and what their commands put in TMPDIR. */
const AGENTS_OWN = ['worktrees', 'tmp'];
/** Disks here do not tell capitals from small letters. */
const folded = (path: string) => resolve(path).toLowerCase();
const linked = (path: string) => { try { return realpathSync(path); } catch { return path; } };
/**
 * Data no agent may read: what Sýnolo keeps, both in the usual place and where SYNOLO_HOME puts it, what is left
 * from when it had another name, and the Library, which holds other apps' data.
 */
export function privatePath(path: string, home = homedir()): boolean {
  const at = folded(path);
  const inside = (folder: string) => within(folder, at);
  if (inside(folded(join(home, 'Library')))) return true;
  const kept = [join(home, '.synolo'), oldDir(home), dataDir()].flatMap((folder) => [folder, linked(folder)]).map(folded);
  return kept.some((folder) => inside(folder) && !AGENTS_OWN.some((name) => inside(join(folder, name))));
}

/** Check a path is something inside the project, following links. Returns its real path. */
export function safePath(root: string, name: string): string {
  const base = realpathSync(root);
  let real: string;
  try { real = realpathSync(resolve(base, name)); } catch { throw new ManifestError(`${name} does not exist in the project.`); }
  if (!within(base, real)) throw new ManifestError(`${name} is outside the project.`);
  if (privatePath(real) || privatePath(resolve(base, name))) throw new ManifestError(`${name} is private app data, so it is not shared with agents.`);
  if (isSecret(relative(base, real))) throw new ManifestError(`${name} looks like a secret, so it is not shared with agents.`);
  return real;
}
export function safeFile(root: string, name: string): string {
  const real = safePath(root, name);
  if (!statSync(real).isFile()) throw new ManifestError(`${name} is not a file.`);
  return real;
}

/** Check a path may be created or replaced: inside the project, not through a link, and not git's own files. */
export function writablePath(root: string, name: string): string {
  const base = realpathSync(root);
  const path = resolve(base, name);
  if (!within(base, path) || path === base) throw new ManifestError(`${name} is outside the project.`);
  if (/(^|\/)\.git(\/|$)/.test(relative(base, path))) throw new ManifestError(`${name} belongs to git, so agents cannot change it.`);
  // The folder that exists already decides where a new file would really land.
  let folder = dirname(path);
  while (!existsSync(folder)) folder = dirname(folder);
  if (!within(base, realpathSync(folder))) throw new ManifestError(`${name} is outside the project.`);
  const there = lstatSync(path, { throwIfNoEntry: false });
  if (there?.isSymbolicLink()) throw new ManifestError(`${name} is a link. Change the file it points to instead.`);
  if (there?.isDirectory()) throw new ManifestError(`${name} is a folder.`);
  return path;
}

/** Is this the home folder, or a folder that holds it? Agents may neither work on it as a project nor remove it. */
export const holdsHome = (path: string, home = homedir()): boolean => within(path, home);

/** Any path on this Mac, for an agent with full access. Relative ones start at `root`. */
export function anyPath(root: string, name: string): string {
  const path = resolve(root, /^~(\/|$)/.test(name) ? join(homedir(), name.slice(1)) : name);
  // Work on what a link points to, so that the link itself survives.
  return existsSync(path) ? realpathSync(path) : path;
}
export function anyFile(root: string, name: string): string {
  const path = anyPath(root, name);
  if (!existsSync(path)) throw new ManifestError(`${name} does not exist.`);
  if (!statSync(path).isFile()) throw new ManifestError(`${name} is not a file.`);
  return path;
}

/** Recheck named files immediately before reading, including links swapped after request validation. */
export function checkedFile(root: string, name: string, home = homedir(), relativeOnly = false): string {
  const lexical = anyPath(root, name);
  const path = relativeOnly ? safeFile(root, name) : anyFile(root, name);
  if (isSecret(path) || isSecret(lexical) || privatePath(path, home) || privatePath(lexical, home)) {
    throw new ManifestError(`${name} looks like a secret or private app data, so it is not shared with agents.`);
  }
  return path;
}

export function readHead(path: string, limit: number): { text: string; cut: boolean } {
  // O_NONBLOCK, so a named pipe cannot hang the server.
  const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const buffer = Buffer.alloc(Math.min(limit, statSync(path).size + 4096) + 1);
    let n = 0;
    for (let got; n < buffer.length && (got = readSync(fd, buffer, n, buffer.length - n, null)) > 0;) n += got;
    if (buffer.subarray(0, Math.min(n, 8192)).includes(0)) throw new ManifestError(`${basename(path)} is not a text file.`);
    return { text: buffer.subarray(0, Math.min(n, limit)).toString('utf8'), cut: n > limit };
  } finally {
    closeSync(fd);
  }
}

const SKIP = new Set(['node_modules', '.git', '.venv', 'venv', '__pycache__', '.DS_Store', '.synolo', '.secondo']);
const MOST = 20_000;

/** The project's own files, as paths relative to `root`: what git tracks or would track, or a plain walk without git. */
export async function listFiles(root: string, under = '.', pattern?: string): Promise<string[]> {
  const start = safePath(root, under);
  const base = realpathSync(root);
  if (statSync(start).isFile()) return [relative(base, start)];
  let files: string[];
  try {
    const out = await git(base, ['ls-files', '-coz', '--exclude-standard', '--deduplicate', '--', relative(base, start) || '.']);
    files = out.split('\0').filter((f) => f && existsSync(join(base, f)));
  } catch {
    files = [];
    const queue = [start];
    while (queue.length && files.length < MOST) {
      const dir = queue.shift()!;
      for (const e of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
        // The home folder's Library is other apps' own data: huge, and macOS asks the user about it.
        if (SKIP.has(e.name) || (e.name.toLowerCase() === 'library' && resolve(dir).toLowerCase() === resolve(homedir()).toLowerCase())) continue;
        if (e.isDirectory()) queue.push(join(dir, e.name)); else if (e.isFile()) files.push(relative(base, join(dir, e.name)));
      }
    }
  }
  const wanted = pattern && (pattern.includes('/') ? pattern : `**/${pattern}`);
  return files.filter((f) => {
    if (isSecret(f) || (wanted && !matchesGlob(f, wanted))) return false;
    try {
      const real = realpathSync(join(base, f));
      return within(base, real) && !isSecret(relative(base, real)) && !privatePath(real);
    } catch { return false; }
  }).sort().slice(0, MOST);
}
