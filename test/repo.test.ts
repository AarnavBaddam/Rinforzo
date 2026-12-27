import { cleanup, makeRepo, scratch } from './helpers.ts';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { readRemote, repoDo, repoSummary, repoView } from '../src/repo.ts';

after(cleanup);
// Whoever runs the tests may have no name set, or sign their commits.
Object.assign(process.env, { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com', GIT_CONFIG_GLOBAL: '/dev/null' });
const sh = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' }).trim();
const see = (dir: string) => repoView(dir, 'rinforzo');
/** A repository with a bare one to push to. The page takes only web and ssh addresses, so this one is set by hand. */
function withRemote(name: string) {
  const dir = makeRepo(name);
  const there = join(scratch, `${name}.git`);
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', there]);
  sh(dir, 'remote', 'add', 'origin', there);
  return { dir, there };
}

test('a commit holds what was chosen, never a secret nobody ticked, and leaves the rest as it was', async () => {
  const dir = makeRepo('git-commit');
  mkdirSync(join(dir, 'new'));
  writeFileSync(join(dir, 'a.txt'), 'changed\n');
  writeFileSync(join(dir, 'new', '.env'), 'KEY=1\n');
  writeFileSync(join(dir, 'new', '*.txt'), 'a star is a name here\n');
  writeFileSync(join(dir, 'staged.txt'), 'not this one\n');
  sh(dir, 'add', 'staged.txt');
  rmSync(join(dir, 'b.txt'));
  const before = await see(dir);
  assert.deepEqual(before.files.map((f) => [f.path, f.kind, f.secret]).sort(), [['a.txt', 'changed', false], ['b.txt', 'deleted', false], ['new/*.txt', 'new', false], ['new/.env', 'new', true], ['staged.txt', 'new', false]]);
  await repoDo(dir, 'commit', { message: '-m "quotes" & $(dashes)', except: ['staged.txt'] });
  assert.deepEqual(sh(dir, 'show', '--name-status', '--format=%s').split('\n').filter(Boolean), ['-m "quotes" & $(dashes)', 'M\ta.txt', 'D\tb.txt', 'A\tnew/*.txt']);
  assert.equal(sh(dir, 'diff', '--cached', '--name-only'), 'staged.txt', 'still staged');
  await assert.rejects(repoDo(dir, 'commit', { message: 'x', except: ['staged.txt'] }), /Select at least one file/);
  await assert.rejects(repoDo(dir, 'commit', { message: '  ' }), /message is missing/);
  await repoDo(dir, 'commit', { message: 'on purpose', secrets: ['new/.env'] });
  assert.match(sh(dir, 'show', '--name-only', '--format='), /new\/\.env/);
});

test('a folder without git, its first commit and its first push', async () => {
  const dir = join(scratch, 'fresh');
  mkdirSync(dir);
  writeFileSync(join(dir, 'x.txt'), 'x\n');
  assert.equal((await see(dir)).repo, false);
  await assert.rejects(repoDo(dir, 'push', {}), /not on in this folder/);
  await repoDo(dir, 'init', {});
  let v = await see(dir);
  assert.deepEqual([v.repo, v.branch, v.commits.length, v.fileCount], [true, 'main', 0, 1]);
  await assert.rejects(repoDo(dir, 'push', {}), /first commit/);
  await repoDo(dir, 'commit', { message: 'first' });
  await assert.rejects(repoDo(dir, 'push', {}), /where to push/);
  const there = join(scratch, 'fresh.git');
  execFileSync('git', ['init', '-q', '--bare', there]);
  sh(dir, 'remote', 'add', 'origin', there);
  v = await see(dir);
  assert.deepEqual([v.ahead, v.upstream, v.commits[0]!.pushed], [1, null, false]);
  await repoDo(dir, 'push', {});
  v = await see(dir);
  assert.deepEqual([v.ahead, v.upstream, v.commits[0]!.pushed], [0, 'origin/main', true]);
});

test('a push never goes over commits of others, and a pull brings them in', async () => {
  const { dir, there } = withRemote('git-push');
  await repoDo(dir, 'push', {});
  const other = join(scratch, 'git-push-other');
  execFileSync('git', ['clone', '-q', there, other], { stdio: 'pipe' });
  writeFileSync(join(other, 'theirs.txt'), 'hi\n');
  await repoDo(other, 'commitpush', { message: 'theirs' });
  await repoDo(dir, 'fetch', {});
  assert.equal((await see(dir)).behind, 1);
  writeFileSync(join(dir, 'mine.txt'), 'hi\n');
  await assert.rejects(repoDo(dir, 'commitpush', { message: 'mine' }), /Pull first/);
  await repoDo(dir, 'pull', {});
  await repoDo(dir, 'push', {});
  await repoDo(other, 'pull', {});
  assert.ok(existsSync(join(other, 'mine.txt')));
});

/** A pushed repository, and a second copy of it where someone else commits and pushes `text` in `file`. */
async function twoSides(name: string, file: string, text: string) {
  const { dir, there } = withRemote(name);
  await repoDo(dir, 'push', {});
  const other = join(scratch, `${name}-other`);
  execFileSync('git', ['clone', '-q', there, other], { stdio: 'pipe' });
  writeFileSync(join(other, file), text);
  await repoDo(other, 'commitpush', { message: 'theirs' });
  return { dir, there, other };
}

test('after a refused push the page knows what there is to pull, and pull and push then arrive', async () => {
  const { dir, there } = await twoSides('git-both', 'theirs.txt', 'theirs\n');
  writeFileSync(join(dir, 'mine.txt'), 'mine\n');
  assert.equal((await see(dir)).behind, 0, 'nobody has looked yet');
  await assert.rejects(repoDo(dir, 'commitpush', { message: 'mine' }), /Pull first, then push again/);
  let v = await see(dir);
  assert.deepEqual([v.ahead, v.behind, v.fileCount], [1, 1, 0]);
  await repoDo(dir, 'pull', {});
  assert.ok(existsSync(join(dir, 'theirs.txt')) && existsSync(join(dir, 'mine.txt')));
  assert.deepEqual(sh(dir, 'log', '--merges', '--format=%s'), "Merge remote-tracking branch 'origin/main'");
  await repoDo(dir, 'push', {});
  v = await see(dir);
  assert.deepEqual([v.ahead, v.behind], [0, 0]);
  assert.deepEqual(sh(there, 'log', '--no-merges', '--format=%s', 'main').split('\n').sort(), ['first', 'mine', 'theirs']);
});

test('a pull looks for new commits itself, and goes on top when there are none here', async () => {
  const { dir, other } = await twoSides('git-on-top', 'theirs.txt', 'theirs\n');
  // Work in another file does not stand in the way of this.
  writeFileSync(join(dir, 'a.txt'), 'not committed\n');
  await repoDo(dir, 'pull', {});
  assert.equal(sh(dir, 'rev-parse', 'HEAD'), sh(other, 'rev-parse', 'HEAD'));
  assert.equal(readFileSync(join(dir, 'a.txt'), 'utf8'), 'not committed\n');
  await repoDo(dir, 'pull', {});
});

test('a pull that clashes says where, and leaves everything as it was', async () => {
  const { dir, there } = await twoSides('git-clash', 'a.txt', 'theirs\n');
  writeFileSync(join(dir, 'a.txt'), 'mine\n');
  await repoDo(dir, 'commit', { message: 'mine' });
  writeFileSync(join(dir, 'note.txt'), 'new, not committed\n');
  const head = sh(dir, 'rev-parse', 'HEAD');
  const over = sh(there, 'rev-parse', 'main');
  await assert.rejects(repoDo(dir, 'pull', {}), /same lines in a\.txt, so nothing was merged\. You can ask an agent to merge origin\/main/);
  assert.deepEqual([sh(dir, 'rev-parse', 'HEAD'), sh(there, 'rev-parse', 'main'), sh(dir, 'status', '--porcelain')], [head, over, '?? note.txt']);
  assert.equal(readFileSync(join(dir, 'a.txt'), 'utf8'), 'mine\n');
  assert.ok(!existsSync(join(dir, '.git/MERGE_HEAD')));
});

test('a pull that needs a merge waits for changes to be committed', async () => {
  const { dir } = await twoSides('git-dirty', 'theirs.txt', 'theirs\n');
  writeFileSync(join(dir, 'mine.txt'), 'mine\n');
  await repoDo(dir, 'commit', { message: 'mine' });
  writeFileSync(join(dir, 'b.txt'), 'halfway\n');
  const head = sh(dir, 'rev-parse', 'HEAD');
  await assert.rejects(repoDo(dir, 'pull', {}), /Commit your changes first/);
  assert.deepEqual([sh(dir, 'rev-parse', 'HEAD'), readFileSync(join(dir, 'b.txt'), 'utf8'), existsSync(join(dir, 'theirs.txt'))], [head, 'halfway\n', false]);
});

test('a first push to a branch that is there already can be pulled from, unless it is another project', async () => {
  const { dir, there } = await twoSides('git-first', 'theirs.txt', 'theirs\n');
  sh(dir, 'branch', '--unset-upstream');
  writeFileSync(join(dir, 'mine.txt'), 'mine\n');
  await assert.rejects(repoDo(dir, 'commitpush', { message: 'mine' }), /Pull first/);
  const v = await see(dir);
  assert.deepEqual([v.upstream, v.ahead, v.behind], ['origin/main', 1, 1]);
  await repoDo(dir, 'pull', {});
  await repoDo(dir, 'push', {});
  assert.equal(sh(there, 'rev-parse', 'main'), sh(dir, 'rev-parse', 'HEAD'));
  const stranger = makeRepo('git-stranger', { 'z.txt': 'z\n' });
  await assert.rejects(repoDo(stranger, 'pull', {}), /has not been pushed yet/);
  sh(stranger, 'remote', 'add', 'origin', there);
  await assert.rejects(repoDo(stranger, 'push', {}), /Pull first/);
  await assert.rejects(repoDo(stranger, 'pull', {}), /began as a different project/);
  assert.deepEqual([sh(stranger, 'status', '--porcelain'), sh(stranger, 'log', '--format=%s')], ['', 'first']);
});

test('the user\'s own hooks run on a commit', async () => {
  const dir = makeRepo('git-hooks');
  writeFileSync(join(dir, '.git/hooks/pre-commit'), '#!/bin/sh\necho "lint says no" >&2\nexit 1\n');
  chmodSync(join(dir, '.git/hooks/pre-commit'), 0o755);
  writeFileSync(join(dir, 'a.txt'), 'x\n');
  await assert.rejects(repoDo(dir, 'commit', { message: 'x' }), /lint says no/);
});

test('repoSummary counts a never-pushed branch the way repoView does', async () => {
  const { dir, there } = withRemote('git-summary');
  writeFileSync(join(dir, 'dirty.txt'), 'dirty\n');
  let sum = await repoSummary(dir);
  assert.deepEqual([sum.repo, sum.branch, sum.changed, sum.ahead, sum.behind, sum.remote], [true, 'main', 1, 1, 0, true]);
  await repoDo(dir, 'commit', { message: 'dirty' });
  await repoDo(dir, 'push', {});
  sum = await repoSummary(dir);
  assert.deepEqual([sum.changed, sum.ahead, sum.remote], [0, 0, true]);
  const fresh = join(scratch, 'summary-fresh'); mkdirSync(fresh);
  assert.deepEqual(await repoSummary(fresh), { root: fresh, repo: false, branch: null, changed: 0, ahead: 0, behind: 0, remote: false });
});

test('repoSummary agrees with repoView when the upstream is gone', async () => {
  const { dir, there } = withRemote('git-gone');
  await repoDo(dir, 'push', {});
  sh(there, 'update-ref', '-d', 'refs/heads/main');
  sh(dir, 'fetch', '--prune');
  writeFileSync(join(dir, 'more.txt'), 'more\n');
  await repoDo(dir, 'commit', { message: 'more' });
  const view = await see(dir);
  const sum = await repoSummary(dir);
  assert.equal(view.upstream, null);
  assert.deepEqual([sum.ahead, sum.behind, sum.remote], [view.ahead, view.behind, true]);
  assert.equal(sum.ahead, 2, 'both commits are now unpushed');
});

test('branches: made, switched, merged and deleted, without losing work', async () => {
  const dir = makeRepo('git-branches');
  await repoDo(dir, 'branch', { name: 'my idea' });
  assert.equal((await see(dir)).branch, 'my-idea');
  for (const name of ['--force', 'a..b', '']) await assert.rejects(repoDo(dir, 'branch', { name }), /cannot be|missing/);
  await assert.rejects(repoDo(dir, 'branch', { name: 'main' }), /taken/);
  writeFileSync(join(dir, 'a.txt'), 'idea\n');
  await assert.rejects(repoDo(dir, 'merge', { name: 'main' }), /Commit your changes first/);
  await repoDo(dir, 'commit', { message: 'idea' });
  await repoDo(dir, 'switch', { name: 'main' });
  await assert.rejects(repoDo(dir, 'delete', { name: 'my-idea' }), /nowhere else/);
  await assert.rejects(repoDo(dir, 'switch', { name: 'nope' }), /no branch called nope/);
  writeFileSync(join(dir, 'a.txt'), 'main\n');
  await repoDo(dir, 'commit', { message: 'clash' });
  await assert.rejects(repoDo(dir, 'merge', { name: 'my-idea' }), /same lines in a\.txt/);
  const v = await see(dir);
  assert.deepEqual([v.unfinished, v.fileCount], [null, 0], 'a merge that does not fit is taken back whole');
  sh(dir, 'merge', '-q', '-X', 'ours', '--no-edit', 'my-idea');
  assert.equal((await see(dir)).branches.find((b) => b.name === 'my-idea')!.merged, true);
  await repoDo(dir, 'delete', { name: 'my-idea' });
  assert.deepEqual((await see(dir)).branches.map((b) => b.name), ['main']);
});

test('addresses are shown without passwords, and lead to the right page', async () => {
  assert.deepEqual(readRemote('https://me:token@github.com/o/r.git'), { url: 'https://github.com/o/r.git', site: 'https://github.com/o/r' });
  assert.deepEqual(readRemote('git@github.com:o/r.git'), { url: 'git@github.com:o/r.git', site: 'https://github.com/o/r' });
  assert.equal(readRemote('ssh://git@gitlab.com:22/a/b/c.git').site, 'https://gitlab.com/a/b/c');
  assert.equal(readRemote('https://git.example.com/o/r.git').site, null);
  const dir = makeRepo('git-remote');
  for (const url of ['ext::sh -c x', '--upload-pack=x', '/etc']) await assert.rejects(repoDo(dir, 'remote', { url }), /starts with https/);
  await assert.rejects(repoDo(dir, 'remote', { url: 'https://x:y@github.com/o/r' }), /password or token/);
  await repoDo(dir, 'remote', { url: 'https://github.com/o/r.git' });
  assert.equal((await see(dir)).remote!.site, 'https://github.com/o/r');
});
