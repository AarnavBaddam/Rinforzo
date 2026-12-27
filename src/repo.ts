import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { clip } from './adapters/base.ts';
import { isSecret, ManifestError } from './files.ts';
import { git } from './git.ts';
import { capture } from './proc.ts';

/**
 * The Git page: what the user does with their own repository. Everything here happens because they pressed a button, and nothing
 * is ever forced: no push over other people's commits, no branch deleted that holds work found nowhere else.
 */

export interface RepoFile { path: string; kind: 'new' | 'changed' | 'deleted' | 'conflict'; secret: boolean }
export interface RepoBranch {
  name: string; current: boolean; remote: boolean; upstream: string | null; gone: boolean; ahead: number; behind: number;
  subject: string; at: number; merged: boolean;
  /** An agent's own copy of the project is on it. */
  agent: boolean;
}
export interface RepoCommit { id: string; subject: string; author: string; at: number; pushed: boolean }
export interface RepoView {
  repo: boolean;
  root: string;
  /** Null when no branch is checked out. */
  branch: string | null;
  upstream: string | null;
  ahead: number;
  behind: number;
  /** Where it is pushed to, without any password that may be in the address. */
  remote: { name: string; url: string; site: string | null } | null;
  /** The page where a pull request for this branch is opened. */
  review: string | null;
  /** Something that was begun in a terminal and has to be finished there. */
  unfinished: 'merge' | 'rebase' | null;
  files: RepoFile[];
  fileCount: number;
  branches: RepoBranch[];
  commits: RepoCommit[];
}

const SHOWN = 400;
const LOOK = { GIT_OPTIONAL_LOCKS: '0' };

/**
 * Git as the user would run it, with their hooks: Git LFS and many projects' checks work through those. The commands that only
 * read go through `git()`, which leaves them out. No terminal is there to type a password in, so it must not wait for one.
 */
async function asUser(cwd: string, args: string[], opts: { input?: string } = {}): Promise<string> {
  const { code, stdout, stderr } = await capture('git', args, { cwd, ...opts, env: { GIT_TERMINAL_PROMPT: '0', GIT_EDITOR: 'true', LC_ALL: 'C' }, timeoutMs: 5 * 60_000 });
  if (code !== 0) throw new Error(stderr || stdout.trim() || `git ${args[0]} failed (${code})`);
  return stdout;
}
const look = (cwd: string, args: string[]) => git(cwd, args, { env: LOOK });
const maybe = (cwd: string, args: string[]) => look(cwd, args).then((s) => s.trim() || null, () => null);
const lines = (text: string) => text.split('\n').filter(Boolean);

const CONFLICT = new Set(['DD', 'AU', 'UD', 'UA', 'DU', 'AA', 'UU']);
async function changes(root: string): Promise<RepoFile[]> {
  // Every new file by itself, or a password file in a new folder would not be seen.
  const out = await look(root, ['status', '--porcelain=v1', '-z', '--no-renames', '--untracked-files=all']);
  return out.split('\0').filter(Boolean).map((entry) => {
    const [code, path] = [entry.slice(0, 2), entry.slice(3)];
    const kind = CONFLICT.has(code) ? 'conflict' : code === '??' || code[0] === 'A' ? 'new' : code.includes('D') ? 'deleted' : 'changed';
    return { path, kind, secret: kind === 'new' && isSecret(path) };
  });
}

/** An address as it may be shown, and the web site of the project if it is on one that is known. */
export function readRemote(address: string): { url: string; site: string | null } {
  const url = address.trim().replace(/^(\w+:\/\/)[^/@]*@/, (_, scheme) => (scheme === 'ssh://' ? 'ssh://git@' : scheme));
  const m = /^(?:https?:\/\/|ssh:\/\/git@|git@)([\w.-]+)(?::\d+(?=\/))?[:/](.+?)(?:\.git)?\/?$/.exec(url);
  return { url, site: m && /^(github|gitlab)\.com$/i.test(m[1]!) ? `https://${m[1]!.toLowerCase()}/${m[2]}` : null };
}
const reviewPage = (site: string, branch: string) => {
  const name = branch.split('/').map(encodeURIComponent).join('/');
  return site.startsWith('https://github.com/') ? `${site}/compare/${name}?expand=1` : `${site}/-/merge_requests/new?merge_request%5Bsource_branch%5D=${encodeURIComponent(branch)}`;
};
const counted = (track: string, word: string) => Number(new RegExp(`${word} (\\d+)`).exec(track)?.[1] ?? 0);

/** The top folder of the repository holding `dir`, or null when there is none. */
export async function repoRoot(dir: string): Promise<string | null> { return maybe(dir, ['rev-parse', '--show-toplevel']); }

export interface RepoSummary { root: string; repo: boolean; branch: string | null; changed: number; ahead: number; behind: number; remote: boolean }
/** Just what a list needs: the branch, how much is changed, and how far it is from the other side. */
export async function repoSummary(dir: string): Promise<RepoSummary> {
  const root = await repoRoot(dir);
  if (!root) return { root: dir, repo: false, branch: null, changed: 0, ahead: 0, behind: 0, remote: false };
  const branch = await maybe(root, ['branch', '--show-current']);
  const [files, hasRemote, head, track] = await Promise.all([
    changes(root).catch(() => [] as RepoFile[]), maybe(root, ['remote']),
    maybe(root, ['rev-parse', '--verify', 'HEAD']),
    branch ? maybe(root, ['for-each-ref', `--format=%(upstream:short)%00%(upstream:track,nobracket)`, `refs/heads/${branch}`]) : Promise.resolve(null),
  ]);
  const [upstreamRaw, trackText] = (track ?? '').split('\0');
  // A deleted upstream is no upstream, as repoView treats it: count what no other branch over there has.
  const upstream = trackText === 'gone' ? '' : upstreamRaw;
  const unpushed = head && hasRemote && !upstream ? Number((await maybe(root, ['rev-list', '--count', 'HEAD', '--not', '--remotes'])) ?? 0) : 0;
  // Never pushed: all that no other branch over there has, as repoView counts it.
  return { root, repo: true, branch, changed: files.length, ahead: upstream ? counted(trackText ?? '', 'ahead') : unpushed, behind: counted(trackText ?? '', 'behind'), remote: Boolean(hasRemote) };
}

export async function repoView(dir: string, agentPrefix: string): Promise<RepoView> {
  const root = await repoRoot(dir);
  const empty: RepoView = { repo: false, root: dir, branch: null, upstream: null, ahead: 0, behind: 0, remote: null, review: null, unfinished: null, files: [], fileCount: 0, branches: [], commits: [] };
  if (!root) return empty;
  const [head, branch, files, remotes, gitDir, trunk] = await Promise.all([
    maybe(root, ['rev-parse', '--verify', 'HEAD']), maybe(root, ['branch', '--show-current']), changes(root), maybe(root, ['remote']), maybe(root, ['rev-parse', '--git-dir']),
    maybe(root, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD']),
  ]);
  const form = ['refname', 'HEAD', 'upstream:short', 'upstream:track,nobracket', 'committerdate:unix', 'worktreepath', 'contents:subject'].map((f) => `%(${f})`).join('%00');
  const [refs, merged, log, unpushed] = head ? await Promise.all([
    look(root, ['for-each-ref', '--sort=-committerdate', `--format=${form}`, 'refs/heads', 'refs/remotes']),
    look(root, ['for-each-ref', '--merged=HEAD', '--format=%(refname)', 'refs/heads']),
    look(root, ['log', '-n', '30', '--format=%H%x00%ct%x00%an%x00%s']),
    look(root, ['rev-list', '-n', '1000', 'HEAD', '--not', '--remotes']),
  ]) : ['', '', '', ''];
  const inHead = new Set(lines(merged));
  const local = new Set(lines(refs).map((l) => l.split('\0')[0]!).filter((r) => r.startsWith('refs/heads/')).map((r) => r.slice(11)));
  const branches = lines(refs).flatMap((line): RepoBranch[] => {
    const [ref = '', mark, upstream = '', track = '', at, place = '', subject = ''] = line.split('\0');
    const remote = ref.startsWith('refs/remotes/');
    const name = ref.replace(/^refs\/(heads|remotes)\//, '');
    // origin/HEAD only points to another one, and a branch that is on this Mac as well is one branch to the user.
    if (remote && (ref.endsWith('/HEAD') || local.has(name.slice(name.indexOf('/') + 1)))) return [];
    return [{ name, current: mark === '*', remote, upstream: upstream || null, gone: track === 'gone', ahead: counted(track, 'ahead'), behind: counted(track, 'behind'), subject: clip(subject, 200), at: Number(at) * 1000, merged: inHead.has(ref), agent: name.startsWith(`${agentPrefix}/`) && Boolean(place) && mark !== '*' }];
  });
  const now = branches.find((b) => b.current);
  const names = lines(remotes ?? '');
  const remoteName = names.includes('origin') ? 'origin' : names[0];
  const address = remoteName && await maybe(root, ['remote', 'get-url', remoteName]);
  const remote = remoteName && address ? { name: remoteName, ...readRemote(address) } : null;
  const waiting = new Set(lines(unpushed));
  const upstream = now?.gone ? null : now?.upstream ?? null;
  const at = gitDir ? resolve(root, gitDir) : null;
  return {
    repo: true, root, branch, upstream, remote,
    // Never pushed: all that no other branch over there has.
    ahead: upstream ? now!.ahead : remote ? waiting.size : 0, behind: now?.behind ?? 0,
    review: remote?.site && branch && upstream && upstream !== (trunk ?? `${remote.name}/main`) && !/\/(main|master)$/.test(upstream) ? reviewPage(remote.site, branch) : null,
    unfinished: at && existsSync(join(at, 'MERGE_HEAD')) ? 'merge' : at && (existsSync(join(at, 'rebase-merge')) || existsSync(join(at, 'rebase-apply'))) ? 'rebase' : null,
    files: files.slice(0, SHOWN), fileCount: files.length, branches,
    commits: lines(log).map((line) => { const [id = '', when, author = '', subject = ''] = line.split('\0'); return { id, at: Number(when) * 1000, author, subject: clip(subject, 200), pushed: Boolean(remote) && !waiting.has(id) }; }),
  };
}

/** Others have pushed since. Not what a server says that refuses for a reason of its own, which is "[remote rejected]". */
const REJECTED = /non-fast-forward|fetch first|\[rejected\]/i;
/** Git's own words, or plainer ones where those say little. */
function plainly(error: unknown): ManifestError {
  const text = (error as Error).message;
  const known: [RegExp, string][] = [
    [REJECTED, 'There are commits over there that this Mac does not have yet. Pull first, then push again.'],
    [/not possible to fast-forward|divergent branches/i, 'Both sides have new commits, and your own git settings refuse to merge them (merge.ff is “only”).'],
    [/refusing to merge unrelated histories/i, 'The other side began as a different project and has no commit in common with this one, so nothing was merged. You can ask an agent to join the two.'],
    [/could not read (Username|Password)|Authentication failed|Permission denied \(publickey|terminal prompts disabled/i, 'Git could not sign in there. Sign in once in Terminal, for example with: gh auth login'],
    [/Repository not found|does not appear to be a git repository/i, 'There is no repository at that address, or you have no access to it.'],
    [/Could not resolve host|Network is unreachable|Connection timed out/i, 'The other side could not be reached. Check your internet connection.'],
    [/Please tell me who you are|unable to auto-detect email|empty ident/i, 'Git does not know your name yet. In Terminal, run: git config --global user.name "Your Name" and git config --global user.email you@example.com'],
    [/would be overwritten by (checkout|merge|switch)/i, 'You have changes in files that differ over there. Commit them first.'],
    [/is not fully merged/i, 'That branch holds commits that are nowhere else, so it was not deleted. Merge or push it first.'],
    [/already exists/i, 'That name is taken already.'],
    [/index\.lock/i, 'Another program is using this repository right now. Try again in a moment.'],
  ];
  return new ManifestError(known.find(([words]) => words.test(text))?.[1] ?? clip(text.replace(/^(hint|warning):.*$/gm, '').replace(/^(fatal|error): /gm, '').trim() || text, 600));
}

const text = (value: unknown, what: string) => { const s = String(value ?? '').trim(); if (!s) throw new ManifestError(`${what} is missing.`); return s; };
const list = (value: unknown): string[] => (Array.isArray(value) ? value.map(String) : []);
async function branchName(root: string, value: unknown): Promise<string> {
  const name = text(value, 'The name of the branch').replace(/\s+/g, '-');
  if (name.startsWith('-') || (await maybe(root, ['check-ref-format', '--branch', name])) === null) throw new ManifestError(`“${name}” cannot be the name of a branch.`);
  return name;
}
async function known(root: string, value: unknown): Promise<{ name: string; ref: string; remote: boolean }> {
  const name = await branchName(root, value);
  for (const kind of ['heads', 'remotes']) if (await maybe(root, ['rev-parse', '--verify', '--quiet', `refs/${kind}/${name}`])) return { name, ref: `refs/${kind}/${name}`, remote: kind === 'remotes' };
  throw new ManifestError(`There is no branch called ${name} any more.`);
}

async function commit(root: string, args: Record<string, unknown>): Promise<void> {
  const message = text(args.message, 'The message');
  const [without, along] = [new Set(list(args.except)), new Set(list(args.secrets))];
  const files = await changes(root);
  if (files.some((f) => f.kind === 'conflict')) throw new ManifestError('Some files still have conflicts. Solve those first.');
  // What looks like a password goes in only when the user ticked that very file.
  const chosen = files.filter((f) => !without.has(f.path) && (!f.secret || along.has(f.path))).map((f) => f.path);
  if (!chosen.length) throw new ManifestError('Select at least one file.');
  const these = ['--pathspec-from-file=-', '--pathspec-file-nul'];
  const input = chosen.join('\0');
  await asUser(root, ['--literal-pathspecs', 'add', '-A', ...these], { input });
  // Only these, also when others were staged before. Git takes a merge only as a whole.
  const whole = Boolean(await maybe(root, ['rev-parse', '--verify', '--quiet', 'MERGE_HEAD']));
  await asUser(root, ['--literal-pathspecs', 'commit', '-m', message, ...(whole ? [] : ['--only', ...these])], whole ? {} : { input });
}

async function push(root: string): Promise<void> {
  const branch = await maybe(root, ['branch', '--show-current']);
  if (!branch) throw new ManifestError('Switch to a branch first.');
  if (!(await maybe(root, ['rev-parse', '--verify', 'HEAD']))) throw new ManifestError('There is nothing to push yet. Make a first commit.');
  const [remote, there] = await Promise.all([maybe(root, ['config', `branch.${branch}.remote`]), maybe(root, ['config', `branch.${branch}.merge`])]);
  if (remote && remote !== '.' && there) { await pushTo(root, remote, `refs/heads/${branch}:${there}`); return; }
  const names = lines((await maybe(root, ['remote'])) ?? '');
  if (!names.length) throw new ManifestError('Say first where to push to.');
  const to = names.includes('origin') ? 'origin' : names[0]!;
  try { await pushTo(root, to, `refs/heads/${branch}:refs/heads/${branch}`, '--set-upstream'); } catch (error) {
    // A branch of that name is there already. This one belongs to it from now on, or there would be nothing to pull from.
    if (REJECTED.test((error as Error).message)) await asUser(root, ['branch', `--set-upstream-to=${to}/${branch}`, branch]).catch(() => {});
    throw error;
  }
}
/** When others were first, their commits are fetched before the error is given back: the page then knows what there is to pull. */
async function pushTo(root: string, remote: string, ref: string, ...options: string[]): Promise<void> {
  try { await asUser(root, ['push', ...options, remote, ref]); } catch (error) {
    if (REJECTED.test((error as Error).message)) await asUser(root, ['fetch', remote]).catch(() => {});
    throw error;
  }
}

/** Get what is new over there. It goes on top when nothing is new here, and else the two are merged. Never a rebase. */
async function pull(root: string): Promise<void> {
  await asUser(root, ['fetch']);
  const name = await maybe(root, ['rev-parse', '--abbrev-ref', '@{upstream}']);
  if (!name) throw new ManifestError('This branch has not been pushed yet, so there is nothing to pull.');
  const [ahead, behind] = (await look(root, ['rev-list', '--left-right', '--count', 'HEAD...@{upstream}'])).trim().split(/\s+/).map(Number);
  if (!behind) return;
  if (ahead) await mergeIn(root, { name, ref: '@{upstream}' });
  else await asUser(root, ['merge', '--ff-only', '@{upstream}']);
}

const merge = async (root: string, value: unknown) => mergeIn(root, await known(root, value));
/** Bring another branch into this one. When the two clash, everything is as it was before. */
async function mergeIn(root: string, other: { name: string; ref: string }): Promise<void> {
  if (await maybe(root, ['rev-parse', '--verify', '--quiet', 'MERGE_HEAD'])) throw new ManifestError('A merge was begun and is not finished. Finish that one first.');
  if ((await changes(root)).some((f) => f.kind !== 'new')) throw new ManifestError('Commit your changes first, so that they cannot get mixed up with the merge.');
  try { await asUser(root, ['merge', '--no-edit', other.ref]); } catch (error) {
    if (!(await maybe(root, ['rev-parse', '--verify', '--quiet', 'MERGE_HEAD']))) throw error;
    const clash = (await changes(root)).filter((f) => f.kind === 'conflict').map((f) => f.path);
    await asUser(root, ['merge', '--abort']);
    // No clash, but a hook that said no, or no name to commit with.
    if (!clash.length) throw error;
    throw new ManifestError(`Both branches changed the same lines in ${clash.slice(0, 6).join(', ')}, so nothing was merged. You can ask an agent to merge ${other.name}.`);
  }
}

const ACTIONS: Record<string, (root: string, args: Record<string, unknown>) => Promise<unknown>> = {
  commit,
  push,
  merge: (root, { name }) => merge(root, name),
  commitpush: async (root, args) => { await commit(root, args); await push(root); },
  fetch: (root) => asUser(root, ['fetch', '--all', '--prune']),
  pull,
  branch: async (root, { name }) => asUser(root, ['switch', '-c', await branchName(root, name)]),
  switch: async (root, { name }) => { const b = await known(root, name); return asUser(root, b.remote ? ['switch', '--track', b.name] : ['switch', b.name]); },
  delete: async (root, { name }) => { const b = await known(root, name); if (b.remote) throw new ManifestError('That branch is not on this Mac.'); return asUser(root, ['branch', '-d', b.name]); },
  remote: async (root, { url }) => {
    const address = text(url, 'The address');
    if (!/^(https:\/\/|ssh:\/\/|git@)[^\s]+$/.test(address)) throw new ManifestError('Give an address that starts with https:// or git@.');
    if (/^https:\/\/[^/]*@/.test(address)) throw new ManifestError('Leave the password or token out of the address. Git keeps those in your Keychain.');
    const has = lines((await maybe(root, ['remote'])) ?? '').includes('origin');
    await asUser(root, ['remote', has ? 'set-url' : 'add', 'origin', address]);
  },
};
export const GIT_ACTIONS = ['init', ...Object.keys(ACTIONS)];

/** One thing at a time in a repository. */
const turns = new Map<string, Promise<unknown>>();
export async function repoDo(dir: string, action: string, args: Record<string, unknown>): Promise<void> {
  const root = await repoRoot(dir);
  if (action === 'init') {
    if (root) throw new ManifestError('Git is on in this folder already.');
    await asUser(dir, ['init', '-b', 'main']).catch((error) => { throw plainly(error); });
    return;
  }
  const run = ACTIONS[action];
  if (!run) throw new ManifestError(`Unknown action: ${action}`);
  if (!root) throw new ManifestError('Git is not on in this folder yet.');
  const turn = (turns.get(root) ?? Promise.resolve()).catch(() => {}).then(() => run(root, args));
  turns.set(root, turn);
  try { await turn; } catch (error) { throw error instanceof ManifestError ? error : plainly(error); } finally { if (turns.get(root) === turn) turns.delete(root); }
}
