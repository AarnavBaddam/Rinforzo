import { cleanup, makeRepo, scratch } from './helpers.ts';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { DEFAULTS } from '../src/config.ts';
import { Toolbox, type ToolboxOptions } from '../src/tools.ts';
import type { Answer, Ask } from '../src/types.ts';
import { addWorktree, pruneWorktrees } from '../src/worktree.ts';
import { teamTools } from '../src/team.ts';

/** Something on this Mac that agents must not reach, standing in for Secondo itself. */
let forbidden: Server;
let port = 0;
before(async () => {
  forbidden = createServer((_, res) => res.setHeader('access-control-allow-origin', '*').end('REACHED THE SECONDO'));
  await new Promise<void>((r) => forbidden.listen(0, '127.0.0.1', r));
  port = (forbidden.address() as AddressInfo).port;
});
after(() => { forbidden.close(); forbidden.closeAllConnections(); cleanup(); });

let made = 0;
async function box(t: { after(f: () => Promise<void>): void }, files: Record<string, string>, more: Partial<ToolboxOptions> = {}, answer: (a: Omit<Ask, 'id'>) => Answer = () => ({ allowed: false, text: '' })) {
  const repo = makeRepo(`p${++made}`, files);
  const w = await addWorktree(repo, `secondo/t${made}`, `task${String(made).padStart(8, '0')}`);
  const tmp = join(process.env.SECONDO_HOME!, 'tmp', `t${made}`);
  const asked: Omit<Ask, 'id'>[] = [];
  const events: Record<string, unknown>[] = [];
  const pictures: Buffer[] = [];
  const stop = new AbortController();
  const tools = new Toolbox({
    root: w.cwd, shell: { tree: w.workspace.path, gitDir: w.gitDir, write: true, tmp, port }, write: true, app: false, full: false, ledger: null, screen: null, given: '', asks: true, tmp, port, config: () => DEFAULTS, signal: stop.signal, most: 40_000,
    ask: async (a) => { asked.push(a); return answer(a); }, show: (p) => { pictures.push(p); }, report: (kind, data) => { events.push({ kind, ...data }); }, team: null, ...more,
  });
  t.after(() => tools.close());
  const use = async (name: string, args: object = {}) => { const r = await tools.call(name, args); return `${r.ok ? '' : 'FAILED '}${r.text}`; };
  return { repo, tree: w.workspace.path, w, tools, use, asked, events, pictures, tmp, stop };
}

test('run_command describes sandbox escape, while delegation recommends parallel-safe access', async (t) => {
  const { tools } = await box(t, { 'a.txt': 'one' });
  const run = tools.list().find((d) => d.name === 'run_command')!;
  assert.equal((run.inputSchema.properties as any).full_access.description,
    'Run it outside the sandbox, for example to install packages or build an app with Xcode. The user is asked each time, so only when it is really needed.');
  const team = teamTools({} as any, { team: ['codex'], permissions: { full: true } } as any);
  const delegated = team.defs.find((d) => d.name === 'delegate')!;
  assert.match((delegated.inputSchema.properties as any).full_access.description, /Pass full_access: false for reading, review and drafting, since agents with full access run one at a time/);
});

test('files: read, list, search and edit, inside the project only', async (t) => {
  const { tree, repo, use, events } = await box(t, { 'a.txt': 'one\ntwo\ntwo\n', 'b.md': 'TODO: x\n', '.env': 'KEY=hunter2\n', 'crlf.txt': 'x\r\ny\r\n' });
  assert.equal(await use('read_file', { path: 'a.txt', start_line: 2 }), '2\ttwo\n3\ttwo');
  assert.match(await use('read_file', { path: 'a.txt', line_count: 1 }), /^1\tone\n\[lines 1 to 1 of 3; read on with start_line 2\]$/);
  assert.equal(await use('list_files', { pattern: '*.md' }), 'b.md');
  assert.equal(await use('search', { pattern: 'todo', ignore_case: true }), 'b.md:1: TODO: x');
  assert.match(await use('search', { pattern: 'hunter2' }), /Nothing matches/, 'secrets are not searched');
  assert.match(await use('search', { pattern: '(' }), /FAILED Invalid regular expression/);
  for (const path of ['.env', '../../../etc/hosts', '/etc/hosts', '.git']) assert.match(await use('read_file', { path }), /^FAILED .*(secret|outside|not exist)/, path);

  assert.match(await use('edit_file', { path: 'a.txt', old_text: 'two', new_text: '2' }), /FAILED .*2 times/);
  assert.match(await use('edit_file', { path: 'a.txt', old_text: 'three', new_text: '3' }), /FAILED .*not in a\.txt/);
  assert.equal(await use('edit_file', { path: 'a.txt', old_text: '1\tone\n2\ttwo', new_text: '1\tONE\n2\ttwo' }), 'Changed a.txt.', 'copied line numbers are forgiven');
  assert.equal(readFileSync(join(tree, 'a.txt'), 'utf8'), 'ONE\ntwo\ntwo\n');
  await use('edit_file', { path: 'crlf.txt', old_text: 'x\ny', new_text: 'x\nz' });
  assert.equal(readFileSync(join(tree, 'crlf.txt'), 'utf8'), 'x\r\nz\r\n');
  assert.equal(await use('write_file', { path: 'new/c.txt', content: 'hi\n' }), 'Wrote new/c.txt.');
  symlinkSync(scratch, join(tree, 'way-out'));
  for (const path of ['../x.txt', 'way-out/x.txt', '.git', '.git/config']) assert.match(await use('write_file', { path, content: 'x' }), /^FAILED .*(outside|git)/, path);
  assert.equal(await use('delete_file', { path: 'b.md' }), 'Deleted b.md.');
  assert.equal(readFileSync(join(repo, 'a.txt'), 'utf8'), 'one\ntwo\ntwo\n', 'the project itself is untouched');
  assert.match(await use('nonsense'), /FAILED There is no tool called nonsense\. You have: read_file/);
  assert.deepEqual(events.slice(0, 2), [{ kind: 'tool_start', id: 't1', name: 'read_file', detail: 'a.txt from line 2' }, { kind: 'tool_end', id: 't1', ok: true, note: '2 lines' }]);
});

test('commands work in the worktree, and are locked in there', async (t) => {
  const { tree, use, asked } = await box(t, { 'a.txt': 'one\n' });
  const sh = (command: string, more = {}) => use('run_command', { command, ...more });
  const [worked, node, status, socket] = await Promise.all([
    sh('cat a.txt && echo two > b.txt && mkdir -p d && cat b.txt'), sh('node -e "console.log(6*7)"'), sh('git status --short && git log --oneline | wc -l'),
    sh(`node -e 'const n=require("net"),p=process.env.TMPDIR+"/s";n.createServer(c=>c.end("socket ok")).listen(p,()=>n.connect(p).on("data",d=>{console.log(String(d));process.exit()}))'`),
  ]);
  assert.match(worked, /^Exit code 0\.\none\ntwo$/);
  assert.match(node, /42/);
  assert.match(status, /1$/);
  assert.match(socket, /socket ok/);
  assert.match(await sh('pwd', { folder: 'd' }), /\/d$/);

  const refused = await Promise.all([
    sh(`echo x > ${join(scratch, 'escape.txt')}`), sh('ls "$HOME"'), sh('echo bad > .git'), sh('git commit --allow-empty -m x'), sh('curl -sS -m 5 https://example.com'), sh(`curl -sS -m 5 http://127.0.0.1:${port}/`),
    sh('open -a Calculator'), sh('launchctl submit -l secondo-test -- /usr/bin/true'), sh('osascript -e "tell application \\"Finder\\" to count windows"'),
  ]);
  for (const r of refused) assert.match(r, /^FAILED Exit code/);
  assert.ok(!refused.join().includes('REACHED THE SECONDO'));
  assert.ok(!existsSync(join(scratch, 'escape.txt')));
  assert.match(refused[0]!, /sandbox may have blocked/);
  assert.match(readFileSync(join(tree, '.git'), 'utf8'), /^gitdir: /);
  assert.match(await sh('echo "[$OPENAI_API_KEY$SECRET_TEST]"'), /\[\]/, 'no secrets from Secondo\'s own environment');
  assert.equal(asked.length, 0, 'none of this needed the user');
});

test('a command that runs too long is stopped, and one in the background can be watched', async (t) => {
  const { use, tools } = await box(t, { 'a.txt': 'x' });
  const began = Date.now();
  assert.match(await use('run_command', { command: 'echo start; sleep 30', timeout_seconds: 1 }), /^FAILED Stopped after 1 seconds.*\nstart$/);
  assert.ok(Date.now() - began < 4000);
  const started = await use('run_command', { command: 'echo up; sleep 3.2; echo later; sleep 61.37', background: true });
  assert.match(started, /in the background as c2\.\nup$/);
  assert.match(await use('check_command', { id: 'c2', wait_seconds: 1 }), /^Still running\.\nlater$/);
  const pid = /\d+/.exec(await use('run_command', { command: 'sleep 61.38 & echo $!', background: true }))![0];
  assert.ok(pid);
  await tools.close();
  assert.equal(execFileSync('/bin/sh', ['-c', 'pgrep -f "sleep 61[.]3[78]" | wc -l'], { encoding: 'utf8' }).trim(), '0', 'nothing is left running');
});

test('leaving the sandbox takes the user\'s permission, once for each command', async (t) => {
  const target = join(scratch, 'outside.txt');
  const { use, asked } = await box(t, { 'a.txt': 'x' }, {}, (a) => ({ allowed: !a.text.includes('rm'), text: a.text.includes('rm') ? 'too risky' : '' }));
  const out = { command: `echo x >> ${target}; echo done`, full_access: true, reason: 'to test it' };
  assert.match(await use('run_command', out), /^Exit code 0\.\ndone/);
  await use('run_command', out);
  assert.equal(readFileSync(target, 'utf8'), 'x\nx\n');
  assert.equal(asked.length, 1);
  assert.match(asked[0]!.reason, /^Its reason: to test it\. This runs outside the sandbox/);
  assert.match(await use('run_command', { command: 'rm x', full_access: true }), /^FAILED The user did not allow this, and said: "too risky"/);
});

test('the command setting is obeyed', async (t) => {
  const ask = await box(t, { 'a.txt': 'x' }, { config: () => ({ ...DEFAULTS, commands: 'ask' }) });
  assert.match(await ask.use('run_command', { command: 'echo hi' }), /did not allow/);
  assert.deepEqual(ask.asked, [{ kind: 'command', text: 'echo hi', reason: '' }]);
  const off = await box(t, { 'a.txt': 'x' }, { config: () => ({ ...DEFAULTS, commands: 'off' }) });
  assert.ok(!off.tools.list().some((d) => /command/.test(d.name)));
  const reader = await box(t, { 'a.txt': 'x' }, { shell: null, write: false, asks: false });
  assert.deepEqual(reader.tools.list().map((d) => d.name), ['read_file', 'list_files', 'search', 'web_search', 'web_fetch']);
  const offline = await box(t, { 'a.txt': 'x' }, { shell: null, write: false, asks: false, config: () => ({ ...DEFAULTS, web: false }) });
  assert.deepEqual(offline.tools.list().map((d) => d.name), ['read_file', 'list_files', 'search']);
});

test('worktrees bring installed packages along, and clear away with their branch', async () => {
  const repo = makeRepo('packages', { '.gitignore': 'node_modules\n', 'a.txt': 'x' });
  execFileSync('/bin/sh', ['-c', 'mkdir -p node_modules/dep && echo "module.exports = 7" > node_modules/dep/index.js && echo changed > a.txt'], { cwd: repo });
  const { workspace, dirty } = await addWorktree(repo, 'secondo/pk', 'taskpackages');
  assert.equal(dirty, 1);
  assert.equal(readFileSync(join(workspace.path, 'node_modules/dep/index.js'), 'utf8'), 'module.exports = 7\n');
  assert.equal(readFileSync(join(workspace.path, 'a.txt'), 'utf8'), 'x', 'it starts from the last commit');
  await pruneWorktrees(new Set([workspace.path]));
  assert.ok(existsSync(workspace.path), 'one that a task still needs is kept');
  await pruneWorktrees(new Set());
  assert.ok(!existsSync(workspace.path));
  assert.equal(execFileSync('git', ['branch', '--list', 'secondo/pk'], { cwd: repo, encoding: 'utf8' }), '');
  assert.ok(existsSync(join(repo, 'node_modules/dep/index.js')));
});

test('the browser works a local page, and goes nowhere else without permission', { skip: !existsSync(DEFAULTS.browser.bin) && 'Chrome is not installed' }, async (t) => {
  const { use, pictures, asked, tools } = await box(t, { 'index.html': `<title>Shop</title><h1>Hats</h1><p hidden>unseen</p><label>Name <input id=n></label><button onclick="o.textContent='Hello '+n.value;console.error('oh no')">Go</button><p id=o></p>
    <script>fetch('http://127.0.0.1:${port}/').then(r=>r.text()).then(t=>document.body.append(t))</script>` }, { app: true });
  const server = await use('run_command', { command: 'python3 -u -m http.server 0 --bind 127.0.0.1', background: true });
  const at = /port (\d+)/.exec(server)?.[1];
  assert.ok(at, server);
  const page = await use('browser_open', { url: `localhost:${at}/index.html` });
  assert.match(page, /^Shop at http:\/\/localhost/);
  assert.match(page, /# Hats\nName \[1\] input "Name" value="" \[2\] button "Go"/);
  assert.ok(!/unseen|REACHED/.test(page));
  assert.match(await use('browser_click', { target: '9' }), /^FAILED There is no "9"/);
  await use('browser_type', { target: '1', text: 'Ada' });
  const { note, text: after } = await tools.call('browser_click', { target: '2' });
  assert.equal(note, 'Go');
  assert.match(after, /error: oh no/);
  assert.match(after, /Hello Ada/);
  const shot = await tools.call('browser_screenshot', {});
  assert.equal(shot.image?.mimeType, 'image/jpeg');
  assert.ok(pictures[0]!.length > 2000);
  assert.match(await use('browser_open', { url: 'https://example.com', reason: 'to look' }), /^FAILED The user did not allow this/);
  assert.deepEqual(asked, [{ kind: 'site', text: 'example.com', reason: 'Its reason: to look.' }]);
  assert.match(await use('browser_open', { url: `http://127.0.0.1:${port}/` }), /^FAILED That is Secondo itself/);
  assert.match(await use('browser_open', { url: 'file:///etc/hosts' }), /^FAILED Only http and https/);
});
