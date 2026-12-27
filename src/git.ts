import { lstatSync, readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { capture } from './proc.ts';
import type { DiffArtifact } from './types.ts';

/**
 * Agents write the files these commands look at. Hooks and file watchers are the two ways a folder
 * can make git run a program, so both are off, also for any repository nested inside.
 */
const SAFE = { GIT_CONFIG_COUNT: '2', GIT_CONFIG_KEY_0: 'core.hooksPath', GIT_CONFIG_VALUE_0: '/dev/null', GIT_CONFIG_KEY_1: 'core.fsmonitor', GIT_CONFIG_VALUE_1: 'false' };

export async function git(cwd: string, args: string[], opts: { env?: Record<string, string>; input?: string; timeoutMs?: number } = {}): Promise<string> {
  const { code, stdout, stderr } = await capture('git', args, { cwd, ...opts, env: { ...SAFE, ...opts.env } });
  if (code !== 0) throw new Error(stderr || `git ${args[0]} failed (${code})`);
  return stdout;
}

export interface RepoState { root: string; head: string; branch: string | null; dirty: number }

export async function repoState(dir: string): Promise<RepoState> {
  let root: string;
  try { root = (await git(dir, ['rev-parse', '--show-toplevel'])).trim(); }
  catch { throw new Error(`${dir} is not a git repository. Code changes need one, because each agent works in its own worktree.`); }
  let head: string;
  try { head = (await git(root, ['rev-parse', '--verify', 'HEAD'])).trim(); }
  catch { throw new Error(`${root} has no commits yet. Make a first commit so worktrees have something to start from.`); }
  const branch = (await git(root, ['branch', '--show-current'])).trim() || null;
  const dirty = (await git(root, ['status', '--porcelain'])).split('\n').filter(Boolean).length;
  return { root, head, branch, dirty };
}

/**
 * Everything that changed in a worktree since `base`: commits, edits and new files. Uses a
 * throwaway index, so the agent's own staging area is left as it was.
 */
export async function collectDiff(worktree: string, base: string): Promise<{ patch: string; files: DiffArtifact['files'] }> {
  const scratch = await mkdtemp(join(tmpdir(), 'rinforzo-index-'));
  const env = { GIT_INDEX_FILE: join(scratch, 'index') };
  try {
    await git(worktree, ['read-tree', base], { env });
    await git(worktree, ['add', '-A'], { env });
    const patch = await git(worktree, ['diff', '--cached', '--binary', '--no-color', '--no-ext-diff', '--no-renames', '--ignore-submodules=dirty', base], { env });
    const stat = await git(worktree, ['diff', '--cached', '--numstat', '--no-renames', '--ignore-submodules=dirty', '-z', base], { env });
    const files = stat.split('\0').filter(Boolean).map((line) => {
      const [added, removed, ...path] = line.split('\t');
      return { path: path.join('\t'), added: Number(added) || 0, removed: Number(removed) || 0 };
    });
    return { patch, files };
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

/** Which files differ from `base` right now. Quick, and it takes no lock, so it can be asked while an agent works there. */
export async function changedFiles(worktree: string, base: string): Promise<DiffArtifact['files']> {
  const opts = { env: { GIT_OPTIONAL_LOCKS: '0' }, timeoutMs: 3000 };
  const [stat, fresh] = await Promise.all([
    git(worktree, ['diff', '--numstat', '--no-renames', '--no-ext-diff', '--no-textconv', '--ignore-submodules=all', '-z', base], opts),
    git(worktree, ['ls-files', '--others', '--exclude-standard', '-z'], opts),
  ]);
  const files = stat.split('\0').filter(Boolean).map((line) => { const [added, removed, ...path] = line.split('\t'); return { path: path.join('\t'), added: Number(added) || 0, removed: Number(removed) || 0 }; });
  for (const [i, path] of fresh.split('\0').filter(Boolean).entries()) {
    let added = 0;
    try { const at = lstatSync(join(worktree, path)); if (i < 20 && at.isFile() && at.size < 1_000_000) added = readFileSync(join(worktree, path), 'utf8').replace(/\n$/, '').split('\n').length; } catch { /* gone again */ }
    files.push({ path, added, removed: 0 });
  }
  return files;
}

/** Put a patch in the project's working files, all or nothing. It is left uncommitted. */
export async function applyPatch(projectRoot: string, patch: string): Promise<void> {
  const args = ['apply', '--whitespace=nowarn'];
  try {
    await git(projectRoot, [...args, '--check', '-'], { input: patch });
  } catch (error) {
    throw new Error(`The change no longer fits your files, so nothing was touched. ${(error as Error).message.split('\n')[0]}`);
  }
  await git(projectRoot, [...args, '-'], { input: patch });
}
