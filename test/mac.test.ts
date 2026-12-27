import { cleanup, fakes, scratch } from './helpers.ts';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { DEFAULTS, type Config } from '../src/config.ts';
import { holdsHome } from '../src/files.ts';
import { Screen, diskAccess, macStatus } from '../src/screen.ts';
import { Toolbox, type ToolboxOptions } from '../src/tools.ts';
import type { Answer, Ask } from '../src/types.ts';
import { Ledger, readUndo, takeBack } from '../src/undo.ts';
import { isPrivateHost, pageText } from '../src/web.ts';

// Everything here stays inside the test's own temporary folder.
process.env.RINFORZO_SCREEN = join(fakes, 'screen.mjs');
let site: Server;
let own: Server;
const portOf = (s: Server) => (s.address() as AddressInfo).port;
before(async () => {
  own = createServer((_, res) => res.end('REACHED THE RINFORZO'));
  await new Promise<void>((r) => own.listen(0, '127.0.0.1', r));
  site = createServer((req, res) => {
    if (req.url === '/away') return res.writeHead(302, { location: `http://127.0.0.1:${portOf(own)}/` }).end();
    if (req.url === '/moved') return res.writeHead(301, { location: '/page' }).end();
    if (req.url === '/picture') return res.writeHead(200, { 'content-type': 'image/png' }).end('x');
    if (req.url === '/none') return res.writeHead(404).end();
    return res.writeHead(200, { 'content-type': 'text/html' }).end('<title>A &amp; B</title><script>bad()</script><h2>Hello</h2><p>See <a href="/next">the next one</a>.</p>');
  });
  await new Promise<void>((r) => site.listen(0, '127.0.0.1', r));
});
after(() => { for (const s of [site, own]) { s.closeAllConnections(); s.close(); } cleanup(); });

let made = 0;
function box(t: { after(f: () => Promise<void>): void }, more: Partial<ToolboxOptions> = {}, answer: Answer = { allowed: false, text: '' }) {
  const root = join(scratch, `mac${++made}`);
  mkdirSync(root);
  const tmp = join(process.env.RINFORZO_HOME!, 'tmp', `mac${made}`);
  const config: Config = { ...structuredClone(DEFAULTS), allow: { full: true, screen: true }, codex: { bin: join(fakes, 'codex.mjs'), model: null, effort: null, searchModel: 'light' } };
  const asked: Omit<Ask, 'id'>[] = [];
  const events: Record<string, unknown>[] = [];
  const stop = new AbortController();
  const ledger = new Ledger(`mac${made}`, root);
  const tools = new Toolbox({
    root, shell: { tree: root, gitDir: null, write: true, tmp, port: portOf(own) }, write: true, app: false, full: true, ledger, screen: null, given: '', asks: true, tmp, port: portOf(own), config: () => config,
    signal: stop.signal, most: 40_000, ask: async (a) => { asked.push(a); return answer; }, show: () => {}, report: (kind, data) => { events.push({ kind, ...data }); }, team: null, ...more,
  });
  t.after(() => tools.close());
  const use = async (name: string, args: object = {}) => { const r = await tools.call(name, args); return `${r.ok ? '' : 'FAILED '}${r.text}`; };
  return { root, tools, use, asked, events, config, stop, ledger };
}

test('full access: files outside the project, without losing what someone else wrote', async (t) => {
  const { root, use, asked } = box(t);
  const elsewhere = join(scratch, `elsewhere${made}`);
  mkdirSync(elsewhere);
  const path = join(elsewhere, 'note.txt');
  writeFileSync(path, 'mine\n');
  assert.match(await use('write_file', { path, content: 'x' }), /FAILED .*already exists\. Read it first/);
  assert.equal(await use('read_file', { path }), '1\tmine');
  writeFileSync(path, 'mine, and changed since\n');
  assert.match(await use('write_file', { path, content: 'x' }), /FAILED .*has changed since you read it/);
  await use('read_file', { path });
  assert.equal(await use('write_file', { path, content: 'theirs\n' }), `Wrote ${path}.`);
  assert.equal(await use('write_file', { path, content: 'theirs again\n' }), `Wrote ${path}.`, 'its own work it knows');
  assert.equal(await use('list_files', { folder: elsewhere }), `${elsewhere} holds:\nnote.txt`);
  assert.equal(await use('search', { pattern: 'again', folder: elsewhere }), `${path}:1: theirs again`);
  assert.match(await use('run_command', { command: `cat ${path}`, folder: elsewhere }), /Exit code 0\.\ntheirs again/);
  assert.match(await use('read_file', { path: join(root, 'no-such-file') }), /FAILED .*does not exist/);
  assert.deepEqual(asked, [], 'nothing is asked');
});

test('the home folder, and what holds it, is known without touching it', () => {
  for (const path of ['/', '/Users', '/Users/me']) assert.ok(holdsHome(path, '/Users/me'), path);
  for (const path of ['/Users/me/Documents', '/Users/me2', '/Users/m', '/tmp']) assert.ok(!holdsHome(path, '/Users/me'), path);
});

test('full access: what the file tools changed can be seen and taken back, unless it changed again', async (t) => {
  const { root, use, ledger } = box(t);
  const file = (n: string) => join(root, n);
  writeFileSync(file('ünï code.txt'), 'one\ntwo\n');
  writeFileSync(file('same.txt'), 'x\n');
  await use('edit_file', { path: 'ünï code.txt', old_text: 'two', new_text: '2' });
  await use('write_file', { path: 'sub/new.txt', content: 'new\n' });
  await use('run_command', { command: 'echo more >> sub/new.txt' });
  await use('edit_file', { path: 'same.txt', old_text: 'x', new_text: 'y' });
  await use('edit_file', { path: 'same.txt', old_text: 'y', new_text: 'x' });
  const change = (await readUndo(ledger.dir))!;
  assert.deepEqual(change.files, [{ path: 'sub/new.txt', added: 2, removed: 0 }, { path: 'ünï code.txt', added: 1, removed: 1 }]);
  assert.match(change.patch, /^\+more$/m, 'a command changed it further');
  writeFileSync(file('sub/new.txt'), 'the user\n');
  assert.throws(() => takeBack(ledger.dir), /Nothing was undone, because sub\/new\.txt changed again/);
  assert.equal(readFileSync(file('ünï code.txt'), 'utf8'), 'one\n2\n');
  writeFileSync(file('sub/new.txt'), 'new\nmore\n');
  takeBack(ledger.dir);
  assert.equal(readFileSync(file('ünï code.txt'), 'utf8'), 'one\ntwo\n');
  assert.ok(!existsSync(file('sub/new.txt')) && !existsSync(ledger.dir));
});

test('turning a permission off holds from that moment', async (t) => {
  const { use, config, events } = box(t, { screen: { on: new Screen(), id: 's', name: 'Claude', color: 'd9622f', stopped: () => {} } });
  assert.match(await use('run_command', { command: 'echo hi' }), /hi/);
  assert.match(await use('screen_look'), /In front: Notes/);
  config.allow.screen = false;
  assert.match(await use('screen_look'), /FAILED The user has turned this permission off/);
  assert.match(await use('run_command', { command: 'echo hi' }), /hi/);
  config.allow.full = false;
  assert.match(await use('run_command', { command: 'echo hi' }), /FAILED The user has turned this permission off/);
  assert.equal(events.at(-1)!.denied, true);
});

test('the web: found pages open at once, others are asked about, and nothing on the user\'s network is reached', async (t) => {
  const page = `http://127.0.0.1:${portOf(site)}`;
  const plain = box(t, { root: null, shell: null, write: false, full: false, ledger: null, given: `Read ${page}/page, and example.org.` });
  assert.deepEqual(plain.tools.list().map((d) => d.name), ['web_search', 'web_fetch', 'ask_user']);
  assert.match(await plain.use('web_search', { query: 'x' }), /https:\/\/example\.com\/found \| web=live/);
  assert.match(await plain.use('web_fetch', { url: `${page}/page` }), /FAILED .*own network/);
  assert.equal(plain.asked.length, 0);
  assert.match(await plain.use('web_fetch', { url: 'https://example.com/found?secret=1', reason: 'to look' }), /FAILED The user did not allow this/);
  assert.deepEqual(plain.asked, [{ kind: 'site', text: 'example.com', reason: 'Its reason: to look.' }]);
  for (const host of ['localhost', '10.0.0.1', '192.168.1.1', '172.20.0.1', '169.254.169.254', '[::1]', 'printer', 'nas.local', new URL('http://2130706433/').hostname]) assert.ok(isPrivateHost(host), host);
  for (const host of ['example.com', '172.217.0.1', '8.8.8.8']) assert.ok(!isPrivateHost(host), host);

  const full = box(t);
  assert.equal(await full.use('web_fetch', { url: `${page}/moved` }), `A & B at ${page}/page\n\n## Hello\n\nSee the next one (${page}/next).`);
  assert.match(await full.use('web_fetch', { url: `${page}/away` }), /FAILED That is Rinforzo itself/);
  assert.match(await full.use('web_fetch', { url: `${page}/none` }), /FAILED .*answered 404/);
  assert.match(await full.use('web_fetch', { url: `${page}/picture` }), /FAILED .*not a page of text/);
  assert.equal(pageText('<p>1 &lt; 2 &#x1F600;</p><ul><li>a<li>b</ul>', 'https://x.org/').text, '1 < 2 😀\n\n- a\n- b');
});

test('the screen: one agent at a time, and hands off at the end', async (t) => {
  const log = join(scratch, 'screen.log');
  process.env.SCREEN_LOG = log;
  t.after(async () => { delete process.env.SCREEN_LOG; });
  const on = new Screen();
  let stopped = 0;
  const who = (id: string, name: string) => ({ on, id, name, color: 'd9622f', stopped: () => { stopped++; } });
  const a = box(t, { screen: who('a', 'Claude') });
  const b = box(t, { screen: who('b', 'Codex') });
  const seen = await a.tools.call('screen_do', { steps: 'click 1\n\ntype hello' });
  assert.deepEqual([seen.ok, seen.image?.mimeType, Buffer.from(seen.image!.data, 'base64').toString()], [true, 'image/jpeg', 'JPEG']);
  assert.match(await b.use('screen_look'), /FAILED Claude is using the screen, and only one agent can/);
  assert.match(await a.use('screen_do', { steps: ['click nothing'] }), /^FAILED In front/);
  assert.match(await a.use('screen_do', { steps: [] }), /FAILED steps is empty/);
  await a.tools.close();
  assert.match(await b.use('screen_look', { app: 'Notes' }), /In front: Notes/);
  assert.match(await b.use('screen_do', { steps: ['press esc twice'] }), /FAILED The user pressed Esc twice/);
  assert.equal(stopped, 1);
  // Stopping the task does not wait for the step it is in.
  const waiting = b.use('screen_do', { steps: ['wait 30'] });
  setTimeout(() => b.stop.abort(), 50);
  assert.match(await waiting, /FAILED Stopped/);
  await new Promise((r) => setTimeout(r, 300));
  assert.deepEqual(readFileSync(log, 'utf8').trim().split('\n'), ['begin Claude', 'act click 1; type hello', 'act click nothing', 'gone', 'begin Codex', 'look Notes', 'act press esc twice', 'act wait 30', 'gone']);
});

test('Full Disk Access: closed, not there and could not tell are three things', () => {
  const says = (...answers: (string | null)[]) => diskAccess(answers.map((_, i) => String(i)), (path) => answers[Number(path)]!);
  assert.equal(says('ENOENT', null, 'ENOENT'), true, 'no Mail or Messages on this Mac');
  assert.equal(says('ENOENT', 'EPERM'), false);
  assert.equal(says('EACCES', 'ENOENT'), false);
  assert.equal(says('ENOENT', 'ENOENT'), null, 'nothing there to try');
  assert.equal(says('EIO'), null);
  assert.equal(says(null, 'EPERM'), null, 'they do not agree');
  assert.equal(says(), null);
  // The same with real places.
  const open = join(scratch, 'open'), closed = join(scratch, 'closed'), none = join(scratch, 'none');
  for (const dir of [open, closed]) mkdirSync(dir);
  chmodSync(closed, 0);
  assert.deepEqual([diskAccess([none, open]), diskAccess([none, closed]), diskAccess([none])], [true, false, null]);
  chmodSync(closed, 0o700);
});

test('what macOS allows, and what it allowed an earlier version', async (t) => {
  const helper = process.env.RINFORZO_SCREEN;
  const place = join(scratch, 'guarded');
  const say = (accessibility: boolean, screen: boolean) => {
    process.env.RINFORZO_SCREEN = join(scratch, 'status.sh');
    writeFileSync(process.env.RINFORZO_SCREEN, `#!/bin/sh\necho '${JSON.stringify({ accessibility, screen })}'\n`, { mode: 0o755 });
  };
  t.after(() => { process.env.RINFORZO_SCREEN = helper; delete process.env.RINFORZO_SIGNED; });
  mkdirSync(place);
  const now = async () => { const { accessibility, screen, disk, old, stale, lasting } = await macStatus([place]); return [accessibility, screen, disk, old, stale, lasting]; };
  assert.deepEqual(await now(), [true, true, true, [], false, false], 'started from a terminal');
  process.env.RINFORZO_SIGNED = 'cdhash H"aa"';
  assert.deepEqual(await now(), [true, true, true, [], false, false]);
  say(false, false);
  process.env.RINFORZO_SIGNED = 'identifier "dev.rinforzo.app" and certificate leaf = H"bb"';
  assert.deepEqual(await now(), [false, false, true, ['accessibility', 'screen'], true, true], 'on for another signature');
  say(true, false);
  assert.deepEqual(await now(), [true, false, true, ['screen'], true, true]);
  say(false, true);
  assert.deepEqual(await now(), [false, true, true, [], false, true], 'turned off by the user, for this same app');
  process.env.RINFORZO_SCREEN = '/usr/bin/false';
  assert.deepEqual(await now(), [null, null, true, [], false, true], 'the helper said nothing');
});
