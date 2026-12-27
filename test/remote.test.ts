import { cleanup, fakeModel, fakes, makeRepo, scratch, type FakeModel } from './helpers.ts';
import assert from 'node:assert/strict';
import { X509Certificate } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import type { IncomingMessage } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { connect as tcp, createServer } from 'node:net';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { connect as tls, type TLSSocket } from 'node:tls';
import { Client } from '../src/client.ts';
import { cleaner } from '../src/projection.ts';
import { place } from '../src/phones.ts';
import type { Running } from '../src/server.ts';
import type { TaskView } from '../src/types.ts';

let model: FakeModel;
let server: Running;
let api: Client;
let port: number;
let pin: string;
let project: string;
const home = process.env.RINFORZO_HOME!;
const freePort = () => new Promise<number>((resolve) => { const s = createServer().listen(0, () => { const { port: p } = s.address() as { port: number }; s.close(() => resolve(p)); }); });

before(async () => {
  model = await fakeModel();
  mkdirSync(home, { recursive: true });
  project = makeRepo('phone-project');
  port = await freePort();
  writeFileSync(join(home, 'config.json'), JSON.stringify({
    saveContent: true, remote: { port }, projects: [project], projectsSeeded: true,
    claude: { bin: join(fakes, 'claude.mjs'), model: 'fake' }, codex: { bin: join(fakes, 'codex.mjs'), model: 'fake' },
    local: { active: 'tiny', models: [{ id: 'tiny', name: 'Tiny', url: model.url }] },
  }));
  const { startServer } = await import('../src/server.ts');
  server = await startServer({ port: 0 });
  api = new Client(`http://127.0.0.1:${server.port}`);
});
after(async () => { await server?.close(); model?.close(); cleanup(); });

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const until = async (check: () => unknown, what: string) => {
  for (let i = 0; i < 600; i++) { if (await check()) return; await wait(20); }
  assert.fail(`waited too long for ${what}`);
};
const setting = (patch: object) => api.call('PATCH', '/api/config', patch);

interface Answer { status: number; body: any; headers: IncomingMessage['headers'] }
/** One request the way the app makes it: any certificate is refused but the one with the pin. */
function ask(method: string, path: string, o: { token?: string | null; body?: unknown; chunked?: boolean; headers?: Record<string, string> } = {}): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const data = o.body === undefined ? undefined : typeof o.body === 'string' ? o.body : JSON.stringify(o.body);
    const req = httpsRequest({ host: '127.0.0.1', port, method, path, agent: false, rejectUnauthorized: false, headers: { ...(o.token ? { authorization: `Bearer ${o.token}` } : {}), ...(data === undefined ? {} : { 'content-type': 'application/json', ...(o.chunked ? { 'transfer-encoding': 'chunked' } : { 'content-length': Buffer.byteLength(data) }) }), ...o.headers } }, async (res) => {
      try {
        assert.equal((res.socket as TLSSocket).getPeerCertificate().fingerprint256.replaceAll(':', '').toLowerCase(), pin);
        let all = '';
        for await (const chunk of res) all += chunk;
        resolve({ status: res.statusCode!, body: JSON.parse(all), headers: res.headers });
      } catch (error) { reject(error); }
    });
    req.on('error', reject);
    req.end(data);
  });
}
/** An open event stream, with what came in and whether it is over. */
async function watch(token: string) {
  const seen = { events: [] as any[], over: false, text: '' };
  await new Promise<void>((resolve, reject) => {
    const req = httpsRequest({ host: '127.0.0.1', port, path: '/remote/events', agent: false, rejectUnauthorized: false, headers: { authorization: `Bearer ${token}` } }, (res) => {
      assert.equal(res.statusCode, 200);
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => { seen.text += chunk; for (const [, line] of chunk.matchAll(/^data: (.*)$/gm)) seen.events.push(JSON.parse(line!)); resolve(); });
      res.on('close', () => { seen.over = true; });
      res.on('error', () => {});
    });
    req.on('error', (error) => { seen.over = true; reject(error); });
    req.end();
  });
  return seen;
}
const codeOf = (link: string) => new URL(link).searchParams.get('code')!;
const newCode = async () => codeOf((await api.post<any>('/api/remote/pair')).link);
async function pair(name = 'Test iPhone'): Promise<{ token: string; id: string }> {
  const { status, body } = await ask('POST', '/remote/pair', { body: { code: await newCode(), name } });
  assert.equal(status, 200, body.error);
  return { token: body.token, id: body.device.id };
}
const calls = (...list: [string, object][]) => `((${JSON.stringify(list)}))`;
const over = (id: string) => server.orch.wait([id], 20_000);

test('off until the user turns it on, and gone as soon as it is off again', async () => {
  const off = await api.get<any>('/api/remote');
  assert.deepEqual([off.enabled, off.port, off.running, off.error, off.full, off.devices], [false, port, false, null, false, []]);
  await assert.rejects(ask('GET', '/remote/state'), /ECONNREFUSED/);
  await assert.rejects(api.post('/api/remote/pair'), /Turn on the phone connection first/);
  assert.ok(!existsSync(join(home, 'remote')), 'nothing is made for someone who does not use it');

  await setting({ remote: { enabled: true } });
  const on = await api.get<any>('/api/remote');
  assert.deepEqual([on.enabled, on.running, on.error], [true, true, null]);
  assert.match(on.hosts[0], /\.local$|./);
  const { link, qr, expiresAt } = await api.post<any>('/api/remote/pair');
  const url = new URL(link);
  assert.deepEqual([url.protocol, url.host, url.searchParams.get('v'), url.searchParams.get('port'), url.searchParams.get('hosts')], ['rinforzo:', 'pair', '1', String(port), on.hosts.join(',')]);
  assert.match(url.searchParams.get('code')!, /^[0-9a-f]{32}$/);
  assert.ok(Math.abs(expiresAt - Date.now() - 600_000) < 5000);
  assert.match(qr, /^<svg /);

  const cert = new X509Certificate(readFileSync(join(home, 'remote/cert.pem')));
  pin = cert.fingerprint256.replaceAll(':', '').toLowerCase();
  assert.equal(url.searchParams.get('pin'), pin);
  assert.deepEqual([cert.publicKey.asymmetricKeyDetails!.namedCurve, cert.subject, cert.issuer], ['prime256v1', 'CN=Rinforzo', 'CN=Rinforzo']);
  const years = (Date.parse(cert.validTo) - Date.parse(cert.validFrom)) / (365.25 * 86_400_000);
  assert.ok(Math.abs(years - 10) < 0.01, `${years} years`);
  const mode = (path: string) => (statSync(join(home, path)).mode & 0o777).toString(8);
  assert.deepEqual([mode('remote'), mode('remote/key.pem')], ['700', '600']);
  assert.deepEqual(readdirSync(join(home, 'remote')).sort(), ['cert.pem', 'key.pem']);
  assert.equal((await ask('GET', '/remote/state')).status, 401);

  await setting({ remote: { enabled: false } });
  assert.equal((await api.get<any>('/api/remote')).running, false);
  await assert.rejects(ask('GET', '/remote/state'), /ECONNREFUSED/);
  await setting({ remote: { enabled: true } });
  assert.equal((await ask('GET', '/remote/state')).status, 401, 'the same certificate as before');
  assert.equal((await ask('POST', '/remote/pair', { body: { code: url.searchParams.get('code'), name: 'x' } })).status, 403, 'a code does not outlive the switch');
});

test('TLS 1.2 or later, and nothing without TLS', async () => {
  const shake = (minVersion: any, maxVersion: any) => new Promise<string>((resolve) => { const s = tls({ host: '127.0.0.1', port, rejectUnauthorized: false, minVersion, maxVersion, ciphers: 'DEFAULT:@SECLEVEL=0' }, () => { resolve(s.getProtocol()!); s.destroy(); }); s.on('error', () => resolve('refused')); });
  assert.deepEqual([await shake('TLSv1.3', 'TLSv1.3'), await shake('TLSv1.2', 'TLSv1.2'), await shake('TLSv1.1', 'TLSv1.1'), await shake('TLSv1', 'TLSv1')], ['TLSv1.3', 'TLSv1.2', 'refused', 'refused']);
  const plain = await new Promise<string>((resolve) => { const s = tcp(port, '127.0.0.1', () => s.write('GET /remote/state HTTP/1.1\r\nhost: x\r\n\r\n')); let got = ''; s.on('data', (d) => { got += d.toString('latin1'); }); s.on('error', () => {}); s.on('close', () => resolve(got)); });
  assert.doesNotMatch(plain, /HTTP/);
});

test('a port that is taken is reported, and the rest works on', async () => {
  const taken = createServer().listen(0, '0.0.0.0');
  await new Promise((resolve) => taken.once('listening', resolve));
  const other = (taken.address() as { port: number }).port;
  await setting({ remote: { port: other } });
  const stuck = await api.get<any>('/api/remote');
  assert.deepEqual([stuck.enabled, stuck.running, stuck.port], [true, false, other]);
  assert.match(stuck.error, new RegExp(`Another program uses port ${other}`));
  await assert.rejects(api.post('/api/remote/pair'), /Another program uses/);
  assert.equal((await api.get<any>('/api/ping')).name, 'rinforzo');
  await setting({ remote: { port: server.port } });
  assert.match((await api.get<any>('/api/remote')).error, /Another program/, 'Rinforzo\'s own port is taken as well');
  await new Promise((resolve) => taken.close(resolve));
  await assert.rejects(setting({ remote: { port: 80 } }), /remote\.port must be 1024 to 65535/);
  await setting({ remote: { port } });
  assert.deepEqual([(await api.get<any>('/api/remote')).running, (await ask('GET', '/remote/state')).status], [true, 401]);
});

test('a code works once, for ten minutes, until there is a newer one, and not after five wrong tries', async (t) => {
  const use = (code: unknown) => ask('POST', '/remote/pair', { body: { code, name: '  Anna’s\n iPhone  ' } });
  const code = await newCode();
  const first = await use(code);
  assert.equal(first.status, 200);
  assert.match(first.body.token, /^[0-9a-f]{64}$/);
  assert.equal(first.body.device.name, 'Anna’s iPhone');
  assert.deepEqual(first.body.mac, { name: (await place()).name, version: '0.10.0' });
  assert.equal((await use(code)).status, 403, 'used');
  const file = join(home, 'remote/devices.json');
  const saved = readFileSync(file, 'utf8');
  assert.ok(!saved.includes(first.body.token), 'only its hash is kept');
  assert.equal((statSync(file).mode & 0o777).toString(8), '600');
  assert.deepEqual(Object.keys(JSON.parse(saved)[0]).sort(), ['added', 'id', 'lastSeen', 'name', 'token']);

  const old = await newCode();
  const newer = await newCode();
  assert.equal((await use(old)).status, 403, 'replaced');
  assert.equal((await use(newer)).status, 200);

  const late = await newCode();
  const real = Date.now;
  const clock = t.mock.method(Date, 'now', () => real() + 10 * 60_000 + 1000);
  assert.equal((await use(late)).status, 403, 'expired');
  clock.mock.restore();

  const guessed = await newCode();
  for (const wrong of ['0'.repeat(32), '', 7, null, guessed.slice(1)]) assert.equal((await use(wrong)).status, 403);
  assert.equal((await use(guessed)).status, 403, 'void after five');
  for (const { id } of (await api.get<any>('/api/remote')).devices) await api.call('DELETE', `/api/remote/devices/${id}`);
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), []);
});

test('without the right token there is nothing to find, and with it only what is on the list', async (t) => {
  const logged = [t.mock.method(console, 'log'), t.mock.method(console, 'error'), t.mock.method(console, 'warn')];
  const { token } = await pair();
  assert.equal((await ask('GET', '/remote/state', { token })).status, 200);
  for (const wrong of [null, 'f'.repeat(64), token.slice(1), `${token}0`]) {
    const { status, body } = await ask('GET', '/remote/state', { token: wrong });
    assert.deepEqual([status, Object.keys(body)], [401, ['error']]);
  }
  await ask('GET', '/remote/state', { token });
  assert.equal((await ask('GET', `/remote/state?token=${token}`)).status, 401, 'an address may end up in a log, so it does not count there');
  const id = (await api.post<TaskView>('/api/runs', { mode: 'solo', agent: 'local', prompt: 'hi' })).id;
  await over(id);
  const local: [string, string][] = [
    ['GET', '/'], ['GET', '/index.html'], ['GET', '/app.js'], ['GET', '/api/ping'], ['GET', '/api/state'], ['GET', '/api/agents'], ['GET', '/api/config'], ['PATCH', '/api/config'], ['PUT', '/api/secret/openai'],
    ['POST', '/api/setup/claude/install'], ['POST', '/api/projects'], ['DELETE', '/api/projects'], ['GET', `/api/git/${encodeURIComponent(project)}`], ['POST', '/api/git'], ['DELETE', '/api/git'], ['GET', `/api/threads/${id}/git`], ['POST', `/api/git/${encodeURIComponent(project)}/push`], ['POST', '/api/shutdown'],
    ['GET', '/api/local'], ['POST', '/api/local/tiny/use'], ['POST', '/api/local/tiny/stop'], ['POST', '/api/limits/codex/reset'], ['POST', '/api/runs'], ['GET', `/api/runs/${id}`], ['GET', '/api/events'], ['POST', '/api/mac/screen'], ['POST', '/api/bench'],
    ['GET', '/api/remote'], ['POST', '/api/remote/pair'], ['DELETE', '/api/remote/devices/aa'], ['POST', `/mcp/${'a'.repeat(48)}`], ['GET', '/remote'], ['GET', '/remote/'], ['GET', '/remote/../api/config'], ['GET', '/remote/%2e%2e/api/config'], ['GET', '//api/state'],
    ['DELETE', `/remote/threads/${id}`], ['GET', '/remote/runs'], ['GET', '/remote/pair'], ['PATCH', '/remote/queue/abcd'], ['OPTIONS', '/remote/state'], ['GET', '/remote/state/'],
  ];
  for (const [method, path] of local) {
    const { status, body } = await ask(method, path, { token, headers: { 'x-rinforzo': '1' } });
    assert.deepEqual([status, Object.keys(body)], [404, ['error']], `${method} ${path}`);
    await ask('GET', '/remote/state', { token });
  }
  assert.equal((await api.get<any>('/api/ping')).name, 'rinforzo');
  for (const origin of ['https://example.com', `https://127.0.0.1:${port}`, 'null']) assert.equal((await ask('GET', '/remote/state', { token, headers: { origin } })).status, 403);
  assert.equal((await ask('POST', '/remote/pair', { body: { code: await newCode() }, headers: { origin: 'https://example.com' } })).status, 403);
  assert.equal((await ask('GET', '/remote/state', { token, headers: { 'user-agent': 'Mozilla RinforzoAgentBrowser' } })).status, 403);
  assert.equal((await ask('POST', '/remote/runs', { token, body: { prompt: 'x'.repeat(1024 * 1024) } })).status, 413);
  assert.equal((await ask('POST', '/remote/runs', { token, body: { prompt: 'x'.repeat(3 * 1024 * 1024) }, chunked: true })).status, 413, 'also when it does not say how large it is');
  for (const body of ['{', '[]', '"x"', '{"prompt":5}', '{"prompt":" "}', '{"prompt":"x","agent":"other"}', '{"prompt":"x","access":"root"}', '{"prompt":"x","team":["other"]}', '{"prompt":"x","projectPath":"/"}', '{"prompt":"x","access":"code"}']) {
    const { status, body: said } = await ask('POST', '/remote/runs', { token, body });
    assert.deepEqual([status, typeof said.error], [400, 'string'], body);
  }
  assert.deepEqual(logged.map((l) => l.mock.callCount()), [0, 0, 0], 'none of this is logged');
});

test('wrong tries from one address take longer and longer, and the right token does not wait', async () => {
  const { token } = await pair();
  const time = async (use: string) => { const began = Date.now(); await ask('GET', '/remote/state', { token: use }); return Date.now() - began; };
  for (let i = 0; i < 5; i++) await time('0'.repeat(64));
  const slow = [await time('0'.repeat(64)), await time('0'.repeat(64)), await time('0'.repeat(64))];
  assert.ok(slow[0]! >= 240 && slow[1]! >= 490 && slow[2]! >= 990, slow.join(', '));
  assert.ok(await time(token) < 240);
});

test('a run is started and followed from the phone', async () => {
  const { token } = await pair();
  const events = await watch(token);
  assert.match(events.text, /^: /);
  const state = (await ask('GET', '/remote/state', { token })).body;
  assert.deepEqual(state.projects, [{ path: project, name: 'phone-project' }]);
  assert.deepEqual([state.version, state.allow, state.defaults], ['0.10.0', { full: false, app: true }, { mode: 'team', agent: 'claude', team: ['claude', 'codex', 'local'] }]);
  await until(async () => (await ask('GET', '/remote/state', { token })).body.agents.local.ok, 'the agents');
  const { agents } = (await ask('GET', '/remote/state', { token })).body;
  assert.deepEqual(Object.keys(agents.codex).sort(), ['detail', 'model', 'name', 'ok']);
  assert.equal(agents.local.name, 'Local model');

  const team = [{ agent: 'codex', title: 'Look at a.txt', task: calls(['read_file', { path: 'a.txt' }], ['read_file', { path: 'nope.txt' }]) }];
  const began = await ask('POST', '/remote/runs', { token, body: { prompt: `Do it <<${JSON.stringify(team)}>>`, projectPath: project } });
  assert.equal(began.status, 200, began.body.error);
  const { threadId, runId, queued } = began.body;
  assert.deepEqual([queued, threadId], [false, runId]);
  assert.equal(server.orch.task(runId)!.phone, true);
  await over(runId);
  await until(() => events.events.some((e) => e.type === 'changed' && e.threadId === threadId), 'news of it');
  await wait(1100);
  const { status, body } = await ask('GET', `/remote/threads/${threadId}`, { token });
  assert.equal(status, 200);
  assert.deepEqual([body.id, body.project, body.access, body.mode, body.agent, body.team, body.queue, body.paused, body.asks], [threadId, 'phone-project', 'look', 'team', 'claude', ['codex', 'local'], [], null, []]);
  const [run] = body.runs;
  assert.deepEqual([run.state, run.error, run.limit, run.plan], ['completed', null, null, { summary: 'Ask everyone', steps: [{ text: 'ask', done: false }, { text: 'combine', done: false }] }]);
  assert.match(run.answer, /still_running|tasks/);
  const [worker] = run.workers;
  assert.deepEqual([worker.agent, worker.title, worker.state, worker.lastStep], ['codex', 'Look at a.txt', 'completed', null]);
  const feed = run.feed.map((f: any) => [f.kind, f.worker, f.text]);
  assert.deepEqual(feed.slice(0, 3), [['message', null, 'Splitting this up.'], ['step', null, 'Plan: Ask everyone'], ['note', null, 'Asked Codex: Look at a.txt']]);
  assert.ok(feed.some(([kind, w, text]: string[]) => kind === 'tool' && w === worker.id && text.startsWith('Read a.txt')), JSON.stringify(feed));
  assert.ok(feed.some(([kind, , text]: string[]) => kind === 'tool' && text.startsWith('Could not read nope.txt: ')));
  const row = (await ask('GET', '/remote/state', { token })).body.threads.find((x: any) => x.id === threadId);
  assert.deepEqual([row.state, row.step, row.workers, row.asks, row.queued, row.project], ['completed', { done: 0, total: 2, now: 'ask' }, 0, 0, 0, 'phone-project']);
  assert.ok(row.preview.length > 0 && row.preview.length <= 200);

  // What follows takes over the rest from the run before.
  const talk = await ask('POST', '/remote/runs', { token, body: { prompt: 'hello', mode: 'solo', agent: 'local', projectPath: project } });
  await over(talk.body.runId);
  const second = await ask('POST', '/remote/runs', { token, body: { prompt: 'once more', threadId: talk.body.threadId, access: 'code' } });
  await over(second.body.runId);
  const third = await ask('POST', '/remote/runs', { token, body: { prompt: 'and again', threadId: talk.body.threadId } });
  assert.equal(third.body.threadId, talk.body.threadId);
  await over(third.body.runId);
  const now = (await ask('GET', `/remote/threads/${talk.body.threadId}`, { token })).body;
  assert.deepEqual([now.runs.length, now.mode, now.agent, now.access, now.project, now.title], [3, 'solo', 'local', 'code', 'phone-project', 'hello']);
  assert.equal(now.runs[2].answer, 'Hello there ünï');
  const gaps = events.events.length;
  assert.ok(gaps < 40, `${gaps} events: held to one a second`);
  assert.equal((await ask('GET', '/remote/threads/zzzz', { token })).status, 404);
  assert.equal((await ask('GET', `/remote/threads/${threadId.slice(-8)}`, { token })).status, 404, 'only whole ids');
  const elsewhere = makeRepo('phone-other');
  await setting({ projects: [project, elsewhere] });
  assert.match((await ask('POST', '/remote/runs', { token, body: { prompt: 'x', threadId, projectPath: elsewhere } })).body.error, /stays in its project/);
});

test('news about one conversation comes at most once a second, and the last of it always comes', async () => {
  const { token } = await pair();
  const events = await watch(token);
  const { body } = await ask('POST', '/remote/runs', { token, body: { prompt: 'HANG', mode: 'solo', agent: 'codex' } });
  await until(() => server.orch.task(body.runId)!.state === 'running', 'the start');
  await wait(1200);
  events.events.length = 0;
  const view = server.orch.task(body.runId)!;
  const began = Date.now();
  while (Date.now() - began < 2500) { server.orch.broadcast({ type: 'task', task: view }); await wait(20); }
  const mine = events.events.filter((e) => e.threadId === body.threadId).length;
  assert.ok(mine >= 2 && mine <= 4, `${mine} in 2.5 seconds`);
  await wait(1100);
  events.events.length = 0;
  await setting({ projects: [project] });
  await until(() => events.events.some((e) => e.type === 'state'), 'news of the settings');
  assert.deepEqual((await ask('POST', `/remote/runs/${body.runId}/stop`, { token })).body, { stopped: true });
  await until(() => events.events.some((e) => e.threadId === body.threadId), 'news of the end');
  assert.deepEqual((await ask('POST', `/remote/runs/${body.runId}/stop`, { token })).body, { stopped: false });
  assert.equal((await ask('POST', '/remote/runs/nothere/stop', { token })).status, 404);
});

test('messages queue behind a run at work, and can be sent now, taken back and resumed', async () => {
  const { token } = await pair();
  const post = (path: string, body: object = {}) => ask('POST', path, { token, body });
  const { body: { threadId, runId } } = await post('/remote/runs', { prompt: `HANG ${calls(['run_command', { command: 'sleep 1.5' }], ['read_file', { path: 'a.txt' }])}`, mode: 'solo', agent: 'codex', projectPath: project, access: 'code' });
  await until(() => server.orch.task(runId)!.state === 'running', 'the start');
  const one = await post('/remote/runs', { prompt: 'first in line', threadId });
  assert.deepEqual(one.body, { threadId, runId: null, queued: true });
  await post('/remote/runs', { prompt: 'second in line', threadId });
  const thread = async () => (await ask('GET', `/remote/threads/${threadId}`, { token })).body;
  const { queue } = await thread();
  assert.deepEqual(queue.map((q: any) => [q.prompt, q.sending]), [['first in line', false], ['second in line', false]]);
  assert.equal((await ask('GET', '/remote/state', { token })).body.threads.find((x: any) => x.id === threadId).queued, 2);
  assert.deepEqual((await post(`/remote/queue/${queue[0].id}/now`)).body, { sending: true });
  await until(async () => (await thread()).runs[0].feed.some((f: any) => f.kind === 'told' && f.text === 'first in line' && f.worker === null), 'the message to arrive');
  assert.deepEqual((await thread()).queue.map((q: any) => q.prompt), ['second in line']);
  await post('/remote/runs', { prompt: 'third in line', threadId });
  const [, third] = (await thread()).queue;
  assert.deepEqual((await ask('DELETE', `/remote/queue/${third.id}`, { token })).body, { deleted: true });
  assert.equal((await ask('DELETE', `/remote/queue/${third.id}`, { token })).status, 404);
  await post(`/remote/runs/${runId}/stop`);
  const stopped = await thread();
  assert.deepEqual([stopped.paused, stopped.queue.length, stopped.runs[0].state], ['stopped', 1, 'cancelled']);
  assert.match(stopped.pausedBecause, /You stopped/);
  assert.deepEqual((await post('/remote/queue/resume', { threadId })).body, { resumed: true });
  await until(async () => (await thread()).runs.length === 2, 'the next run');
  assert.deepEqual([(await thread()).runs[1].prompt, (await thread()).access], ['second in line', 'code']);
  await post(`/remote/runs/${threadId}/stop`);
  assert.equal((await post('/remote/queue/resume', { threadId: 'nothere' })).status, 404);
});

test('questions are answered from the phone', async () => {
  const { token } = await pair();
  const wide = (command: string): [string, object] => ['run_command', { command, full_access: true, reason: 'a test' }];
  const { body: { threadId, runId } } = await ask('POST', '/remote/runs', { token, body: { prompt: calls(wide('echo yes-please'), wide('echo no-thanks'), ['ask_user', { question: 'Red or blue?' }], ['ask_user', { question: 'Sure?' }]), mode: 'solo', agent: 'claude', projectPath: project, access: 'code' } });
  const next = async (kind: string, words: RegExp) => {
    await until(async () => words.test((await ask('GET', `/remote/threads/${threadId}`, { token })).body.asks[0]?.text ?? ''), `${words}`);
    const [a] = (await ask('GET', `/remote/threads/${threadId}`, { token })).body.asks;
    assert.equal(a.kind, kind);
    return a;
  };
  const answer = (id: string, body: object) => ask('POST', `/remote/asks/${id}`, { token, body });
  const first = await next('command', /yes-please/);
  assert.deepEqual([first.title, first.threadId, first.runId, first.taskId, first.full, first.mayAllow], ['Claude wants to run this', threadId, runId, runId, false, true]);
  assert.match(first.reason, /Its reason: a test\. This runs outside the sandbox/);
  const state = (await ask('GET', '/remote/state', { token })).body;
  assert.deepEqual([state.asks.map((a: any) => a.id), state.threads.find((x: any) => x.id === threadId).asks], [[first.id], 1]);
  const told = async () => (await ask('GET', `/remote/threads/${threadId}`, { token })).body.runs[0].feed.map((f: any) => f.text).filter((words: string) => /echo|allowed|said no/.test(words)).map((words: string) => words.replace(/ \(.*/, ''));
  assert.deepEqual(await told(), ['Asked to run echo yes-please'], 'it does not run yet');
  assert.equal((await answer(first.id, {})).status, 400);
  assert.equal((await answer(first.id, { allowed: 'true' })).status, 400);
  assert.deepEqual((await answer(first.id, { allowed: true })).body, { sent: true, note: null });
  await answer((await next('command', /no-thanks/)).id, { allowed: false, text: 'not now' });
  assert.equal((await answer(first.id, { allowed: true })).status, 404, 'an answer never lands on another question');
  const third = await next('question', /Red or blue/);
  assert.equal((await answer(third.id, { allowed: true })).status, 400, 'a question needs words');
  await answer(third.id, { allowed: true, text: 'blue' });
  await answer((await next('question', /Sure/)).id, { allowed: false });
  await over(runId);
  assert.deepEqual(await told(), ['Asked to run echo yes-please', 'You allowed it', 'Ran echo yes-please', 'Asked to run echo no-thanks', 'You said no: not now']);
  const [yes, no, blue, none] = JSON.parse(server.orch.task(runId)!.output_text);
  assert.match(yes.text, /yes-please/);
  assert.match(no.text, /did not allow this, and said: "not now"/);
  assert.equal(blue.text, 'The user answered: blue');
  assert.match(none.text, /did not answer/);
});

test('full access from a phone takes a yes of its own, in every way there is to it', async () => {
  const { token } = await pair();
  const post = (path: string, body: object = {}) => ask('POST', path, { token, body });
  const refused = async (answer: Promise<Answer>, words: RegExp) => { const { status, body } = await answer; assert.equal(status, 403, JSON.stringify(body)); assert.match(body.error, words); };
  const where = /open Settings in Rinforzo on your Mac and turn on “Phones may use full access” under Phone/;
  await refused(post('/remote/runs', { prompt: 'x', access: 'full' }), /“Full access” under Permissions and “Phones may use full access”/);
  await setting({ allow: { full: true, screen: true } });
  await refused(post('/remote/runs', { prompt: 'x', access: 'full' }), where);
  assert.equal((await ask('GET', '/remote/state', { token })).body.allow.full, false);

  // Taken over from a conversation of the Mac, at rest and at work.
  const asking = calls(['ask_user', { question: 'Go on?' }], ['ask_user', { question: 'And now?' }], ['run_command', { command: 'echo reached' }]);
  const root = await api.post<TaskView>('/api/runs', { mode: 'solo', agent: 'codex', full: true, screen: true, prompt: asking });
  const open = async () => { await until(() => server.orch.task(root.id)!.asks.length, 'a question'); return server.orch.task(root.id)!.asks[0]!; };
  const first = await open();
  await refused(post('/remote/runs', { prompt: 'x', threadId: root.id }), /^This conversation has full access\. .*under Phone.*less access/);
  assert.deepEqual((await post('/remote/runs', { prompt: 'less', threadId: root.id, access: 'look' })).body, { threadId: root.id, runId: null, queued: true });
  const { queue: [waits], asks: [shown] } = (await ask('GET', `/remote/threads/${root.id}`, { token })).body;
  await refused(post(`/remote/queue/${waits.id}/now`), /at work with full access.*wait its turn/);
  assert.deepEqual([shown.full, shown.mayAllow], [true, false]);
  await refused(post(`/remote/asks/${first.id}`, { allowed: true, text: 'yes' }), /still say no/);
  await refused(post(`/remote/asks/${first.id}`, { text: 'rm -rf' }), where);
  const no = await post(`/remote/asks/${first.id}`, { allowed: false, text: 'do something else instead' });
  assert.equal(no.status, 200);
  assert.match(no.body.note, /without your words/);
  assert.notEqual((await open()).id, first.id);
  await setting({ remote: { full: true } });
  assert.equal((await ask('GET', '/remote/state', { token })).body.allow.full, true);
  assert.deepEqual((await post(`/remote/queue/${waits.id}/now`)).body, { sending: true });
  assert.equal((await post(`/remote/asks/${(await open()).id}`, { allowed: true, text: 'yes' })).status, 200);
  await over(root.id);
  const said = JSON.parse(server.orch.task(root.id)!.output_text);
  assert.match(said[0].text, /did not answer/);
  assert.doesNotMatch(JSON.stringify(said), /something else instead/);

  // With the yes it is taken over, but never the screen.
  const next = await post('/remote/runs', { prompt: calls(['run_command', { command: 'echo reached; sleep 1' }], ['run_command', { command: 'echo twice' }]), threadId: root.id });
  assert.equal(next.status, 200, next.body.error);
  const live = server.orch.task(next.body.runId)!;
  assert.deepEqual([live.permissions.full, live.permissions.screen, live.phone], [true, false, true]);
  // Taking the yes back holds at the agent's next step.
  await until(() => server.orch.eventsOf(live.id).some((e) => e.kind === 'tool_start'), 'the first command');
  await setting({ remote: { full: false } });
  await over(live.id);
  const steps = JSON.parse(server.orch.task(live.id)!.output_text);
  assert.match(steps[0].text, /reached/);
  assert.match(steps[1].text, /turned this permission off/);

  // What was queued with full access or the screen, on the Mac or while it was allowed.
  await refused(post('/remote/runs', { prompt: 'x', threadId: root.id }), /has full access/);
  const busy = await post('/remote/runs', { prompt: 'HANG', mode: 'solo', agent: 'codex' });
  await api.post('/api/queue', { continues: busy.body.threadId, prompt: 'with full', mode: 'solo', agent: 'codex', full: true });
  await api.post('/api/queue', { continues: busy.body.threadId, prompt: 'with the screen', mode: 'solo', agent: 'codex', screen: true });
  const items = (await ask('GET', `/remote/threads/${busy.body.threadId}`, { token })).body.queue;
  await refused(post(`/remote/queue/${items[0].id}/now`), /has full access/);
  await refused(post(`/remote/queue/${items[1].id}/now`), /only there/);
  await post(`/remote/runs/${busy.body.runId}/stop`);
  await refused(post('/remote/queue/resume', { threadId: busy.body.threadId }), /has full access/);
  for (const i of items) await ask('DELETE', `/remote/queue/${i.id}`, { token });

  await setting({ remote: { full: true } });
  const hang = await post('/remote/runs', { prompt: 'HANG', mode: 'solo', agent: 'codex' });
  assert.equal((await post('/remote/runs', { prompt: 'later, with full', threadId: hang.body.threadId, access: 'full' })).body.queued, true);
  await setting({ remote: { full: false } });
  await post(`/remote/runs/${hang.body.runId}/stop`);
  await assert.rejects(async () => server.orch.startRun({ ...server.orch.waiting().find((i) => i.prompt === 'later, with full')!.request, continues: hang.body.runId } as any), where, 'a queued one is checked again when it starts');

  // Stopping always works.
  const last = await api.post<TaskView>('/api/runs', { mode: 'solo', agent: 'codex', full: true, prompt: 'HANG' });
  await until(() => server.orch.task(last.id)!.state === 'running', 'the start');
  assert.deepEqual((await post(`/remote/runs/${last.id}/stop`)).body, { stopped: true });
  await setting({ allow: { full: false, screen: false } });
});

test('a message from a phone never slips into the next run when that one has full access', async () => {
  const { token } = await pair();
  await setting({ allow: { full: true } });
  const { body: { threadId, runId } } = await ask('POST', '/remote/runs', { token, body: { prompt: 'HANG', mode: 'solo', agent: 'codex' } });
  await until(() => server.orch.task(runId)!.state === 'running', 'the start');
  const mac = await api.post<any>('/api/queue', { continues: threadId, prompt: 'HANG from the Mac', mode: 'solo', agent: 'codex', full: true });
  await ask('POST', '/remote/runs', { token, body: { prompt: 'from the phone', threadId } });
  const mine = server.orch.waiting().find((i) => i.prompt === 'from the phone')!;
  await api.post(`/api/queue/${mac.id}/now`);
  await wait(5);
  assert.equal((await ask('POST', `/remote/queue/${mine.id}/now`, { token })).status, 200);
  await server.orch.cancel(runId);
  await until(() => server.orch.thread(threadId).length === 2, 'the run with full access');
  const second = server.orch.thread(threadId)[1]!;
  assert.deepEqual([second.prompt, second.permissions.full, (server.orch as any).live.get(second.id).inbox.length], ['HANG from the Mac', true, 0]);
  await server.orch.cancel(second.id);
  await until(() => server.orch.thread(threadId).length === 3, 'the message from the phone');
  const third = server.orch.thread(threadId)[2]!;
  assert.deepEqual([third.prompt, third.permissions.full], ['from the phone', false]);
  await server.orch.cancel(third.id);
  await setting({ allow: { full: false } });
});

test('a removed phone is cut off at once, with what it has open', async () => {
  const { token, id } = await pair('Lost iPhone');
  const other = await pair('Kept iPhone');
  const [lost, kept] = [await watch(token), await watch(other.token)];
  // A message that is still coming in when the phone is removed must not start anything.
  const runs = server.orch.runs().length;
  const half = new Promise<string>((resolve) => {
    const req = httpsRequest({ host: '127.0.0.1', port, method: 'POST', path: '/remote/runs', agent: false, rejectUnauthorized: false, headers: { authorization: `Bearer ${token}`, 'content-length': 30 } }, (res) => { res.resume(); resolve(String(res.statusCode)); });
    req.on('error', () => resolve('cut off'));
    req.write('{"prompt":"too l');
    setTimeout(() => req.end('ate for it"}  '), 400);
  });
  await wait(150);
  await api.call('DELETE', `/api/remote/devices/${id}`);
  await until(() => lost.over, 'the stream to end');
  assert.equal(await half, 'cut off');
  assert.equal(server.orch.runs().length, runs);
  assert.equal((await ask('GET', '/remote/state', { token })).status, 401);
  assert.ok(!kept.over);
  assert.equal((await ask('GET', '/remote/state', { token: other.token })).status, 200);
  assert.ok(!readFileSync(join(home, 'remote/devices.json'), 'utf8').includes('Lost iPhone'));
  await assert.rejects(api.call('DELETE', `/api/remote/devices/${id}`), /not on the list/);
  await setting({ remote: { enabled: false } });
  await until(() => kept.over, 'the other stream to end with the connection');
  await setting({ remote: { enabled: true } });
  assert.equal((await ask('GET', '/remote/state', { token: other.token })).status, 200, 'phones stay paired');
});

test('one phone has only a few streams, and one address only so many connections', async () => {
  const { token } = await pair();
  const streams: Awaited<ReturnType<typeof watch>>[] = [];
  for (let i = 0; i < 5; i++) streams.push(await watch(token));
  await until(() => streams[0]!.over, 'the oldest to go');
  assert.deepEqual(streams.map((s) => s.over), [true, false, false, false, false]);
  const sockets = Array.from({ length: 40 }, () => { const s = tcp(port, '127.0.0.1'); const known = { s, over: false }; s.on('error', () => {}); s.on('close', () => { known.over = true; }); return known; });
  await wait(300);
  const held = sockets.filter((s) => !s.over).length;
  for (const { s } of sockets) s.destroy();
  assert.ok(held <= 24 && held >= 10, `${held} stayed open`);
  await wait(100);
  assert.equal((await ask('GET', '/remote/state', { token })).status, 200);
});

test('what a phone sees holds no places in the data folder and no secrets', async () => {
  const { token } = await pair();
  await api.call('PUT', '/api/secret/openai', { value: 'sk-not-a-real-key-1234' });
  // The stand-in for Codex answers with its arguments. Every account on a Mac can see those, so they hold no token.
  const plain = await ask('POST', '/remote/runs', { token, body: { prompt: 'say it', mode: 'solo', agent: 'codex' } });
  await over(plain.body.runId);
  assert.match(server.orch.task(plain.body.runId)!.output_text, /\/mcp"/);
  assert.doesNotMatch(server.orch.task(plain.body.runId)!.output_text, /[0-9a-f]{48}/);
  const code = await ask('POST', '/remote/runs', { token, body: { prompt: calls(['run_command', { command: `pwd; echo sk-not-a-real-key-1234 Bearer ${'ab'.repeat(24)}` }], ['write_file', { path: 'a.txt', content: 'new\n' }], ['read_file', { path: join(home, 'config.json') }]), mode: 'solo', agent: 'claude', projectPath: project, access: 'code' } });
  await over(code.body.runId);
  const raw = server.orch.task(code.body.runId)!;
  assert.ok(raw.output_text.includes(home), 'its own copy is in there');
  const state = (await ask('GET', '/remote/state', { token })).body;
  const all = JSON.stringify([state, ...await Promise.all(state.threads.map(async (x: any) => (await ask('GET', `/remote/threads/${x.id}`, { token })).body))]);
  assert.ok(all.length > 5000);
  for (const secret of [home, raw.workspace!.path, raw.workspace!.branch, 'sk-not-a-real-key', token, pin, 'devices.json', 'SECRET-REASONING', 'rinforzo-message-']) assert.ok(!all.includes(secret), secret);
  assert.ok(raw.output_text.includes('ab'.repeat(24)), 'there is something to hide');
  assert.doesNotMatch(all, /[0-9a-f]{48}(?![0-9a-f])/);
  await api.call('PUT', '/api/secret/openai', { value: '' });

  const long = await ask('POST', '/remote/runs', { token, body: { prompt: `${'a'.repeat(19_999)}😀${'b'.repeat(500)}`, mode: 'solo', agent: 'local' } });
  await over(long.body.runId);
  const { prompt } = (await ask('GET', `/remote/threads/${long.body.threadId}`, { token })).body.runs[0];
  assert.ok(prompt.isWellFormed() && prompt.length < 20_100);
  assert.match(prompt, /\[cut: \d+ more characters\]$/);
});

test('places in Rinforzo\'s folder are taken out of text, and a file in an agent\'s copy keeps its name', () => {
  const clean = cleaner(['sk-secret-value']);
  assert.equal(clean(`Changed ${home}/worktrees/app-1234/src/a.ts and "${home}/rinforzo.sqlite".`), 'Changed src/a.ts and "[Rinforzo’s own folder]".');
  assert.equal(clean(`${homedir()}/.rinforzo/remote/key.pem, ~/.rinforzo and ~/.rinforzo-notes`), '[Rinforzo’s own folder], [Rinforzo’s own folder] and ~/.rinforzo-notes');
  assert.equal(clean('key sk-secret-value here'), 'key [hidden] here');
});

test('addresses: home networks and private networks, and nothing else', async () => {
  const at = (address: string, internal = false) => [{ address, family: 'IPv4', internal, netmask: '', mac: '', cidr: null }] as any;
  const found = await place({ lo0: at('127.0.0.1', true), en0: at('192.168.1.5'), en1: at('8.8.8.8'), en2: at('172.32.0.1'), en3: at('172.20.10.2'), en4: at('169.254.1.1'), en5: at('100.63.0.1'), utun3: at('100.101.102.103') });
  assert.deepEqual([found.hosts.slice(1), found.away], [['192.168.1.5', '172.20.10.2', '100.101.102.103'], true]);
  assert.equal((await place({ en0: at('10.0.0.2') })).away, false);
});

test('a command in the sandbox cannot reach the port for phones', async () => {
  const run = await api.post<TaskView>('/api/runs', { mode: 'solo', agent: 'codex', write: true, projectDir: project, prompt: calls(['run_command', { command: `curl -sk -m 3 https://127.0.0.1:${port}/remote/state; echo "exit $?"` }]) });
  await over(run.id);
  const { output_text } = server.orch.task(run.id)!;
  assert.match(output_text, /exit 7/);
  assert.doesNotMatch(output_text, /not paired/);
});
