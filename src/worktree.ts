import { existsSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { basename, join, relative, resolve } from 'node:path';
import { dataDir } from './config.ts';
import { git, repoState } from './git.ts';
import { capture } from './proc.ts';
import type { Workspace } from './types.ts';

const home = () => join(dataDir(), 'worktrees');

/** Installed packages are not in git, so a new worktree lacks them, and without them nothing runs. */
const PACKAGES = ['node_modules', '.venv', 'venv', 'Pods'];

export interface Made {
  workspace: Workspace;
  /** The same folder inside the worktree that the user chose inside the project. */
  cwd: string;
  gitDir: string;
  dirty: number;
  /** Which of the earlier patches are in the copy, by their place in the list. */
  included: number[];
}

/** Give an agent its own copy of the project, on its own branch, starting from the last commit plus any earlier `patches`. */
export async function addWorktree(projectDir: string, branch: string, id: string, patches: string[] = []): Promise<Made> {
  const repo = await repoState(projectDir);
  const root = realpathSync(repo.root);
  const path = join(home(), `${basename(root).replace(/[^\w.-]/g, '-')}-${id.slice(-8)}`);
  await git(root, ['worktree', 'add', '-q', '-b', branch, path, repo.head]);
  for (const name of PACKAGES) {
    const from = join(root, name);
    if (!existsSync(from) || existsSync(join(path, name))) continue;
    const ignored = await capture('git', ['check-ignore', '-q', name], { cwd: root });
    // -c makes a copy-on-write clone: instant, no extra space, and the project's own copy stays as it is.
    if (ignored.code === 0) await capture('/bin/cp', ['-cRp', from, join(path, name)], { timeoutMs: 120_000 });
  }
  const included: number[] = [];
  for (const [i, patch] of patches.entries()) {
    // One that no longer fits is left out, and the agent works without it.
    try { await git(path, ['apply', '--index', '--whitespace=nowarn', '-'], { input: patch }); included.push(i); } catch { /* left out */ }
  }
  let base = repo.head;
  if (included.length) {
    // Committed on the agent's own branch, so that its change holds only what it does itself.
    await git(path, ['-c', 'user.name=Rinforzo', '-c', 'user.email=rinforzo@localhost', '-c', 'commit.gpgsign=false', 'commit', '-q', '--no-verify', '-m', 'Earlier changes in this conversation']);
    base = (await git(path, ['rev-parse', 'HEAD'])).trim();
  }
  const gitDir = resolve(root, (await git(root, ['rev-parse', '--git-common-dir'])).trim());
  return { workspace: { path, branch, base }, cwd: join(path, relative(root, realpathSync(projectDir))), gitDir, dirty: repo.dirty, included };
}

/** Remove an agent's worktree and branch. Only ever touches worktrees Rinforzo made. */
export async function removeWorktree(w: { path: string; branch?: string }): Promise<void> {
  if (!resolve(w.path).startsWith(home() + '/')) throw new Error('That is not one of Rinforzo\'s worktrees.');
  if (!existsSync(w.path)) return;
  let main: string | null = null;
  let branch = w.branch;
  try {
    main = resolve(w.path, (await git(w.path, ['rev-parse', '--git-common-dir'])).trim());
    branch ??= (await git(w.path, ['branch', '--show-current'])).trim();
  } catch { /* its project has moved or gone */ }
  if (main) await capture('git', ['--git-dir', main, 'worktree', 'remove', '--force', '--force', w.path]);
  if (existsSync(w.path)) rmSync(w.path, { recursive: true, force: true });
  if (main) {
    await capture('git', ['--git-dir', main, 'worktree', 'prune']);
    if (branch) await capture('git', ['--git-dir', main, 'branch', '-D', branch]);
  }
}

/** Clear out worktrees whose task is no longer on record. */
export async function pruneWorktrees(keep: Set<string>): Promise<void> {
  if (!existsSync(home())) return;
  for (const name of readdirSync(home())) {
    const path = join(home(), name);
    if (!keep.has(path)) await removeWorktree({ path }).catch(() => {});
  }
}
