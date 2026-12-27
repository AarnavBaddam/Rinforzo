import { cleanup, fakes, scratch } from './helpers.ts';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { after, before, test, type TestContext } from 'node:test';
import { atOnce, contextIn, GB, modelBytes, modelPath, needBytes, onPort, plan, readSysctl, readVmStat, usualGpu, type Specs } from '../src/capacity.ts';
import { Client } from '../src/client.ts';
import { DEFAULTS, loadConfig, saveConfig, type Config, type LocalModel } from '../src/config.ts';
import { InTheWay, Models, type LocalStatus, type Seat } from '../src/models.ts';
import { instructions } from '../src/prompt.ts';
import { startServer } from '../src/server.ts';
import type { RunEvent, TaskManifest, TaskView } from '../src/types.ts';

const home = process.env.RINFORZO_HOME!;
before(() => mkdirSync(home, { recursive: true }));
after(cleanup);

const mac = (gb: number, free = gb): Specs => ({ chip: 'Apple M9 Test', totalBytes: gb * GB, gpuBytes: usualGpu(gb * GB), availableBytes: free * GB });
const pause = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const until = async (check: () => unknown, what: string) => {
  for (let i = 0; i < 600; i++) { if (await check()) return; await pause(20); }
  assert.fail(`waited too long for ${what}`);
};
const freePort = () => new Promise<number>((resolve) => { const s = createServer().listen(0, '127.0.0.1', () => { const { port } = s.address() as { port: number }; s.close(() => resolve(port)); }); });

// --- What fits ---

test('what macOS says about its memory is read right, and a missing number falls back to its own rule', () => {
  assert.deepEqual(readSysctl('machdep.cpu.brand_string: Apple M6\niogpu.wired_limit_mb: 0\n', 32 * GB), { chip: 'Apple M6', gpuBytes: Math.floor(32 * GB * 2 / 3) });
  assert.equal(readSysctl('', 512 * GB).gpuBytes, 384 * GB);
  assert.equal(readSysctl('iogpu.wired_limit_mb: 28672\n', 32 * GB).gpuBytes, 28 * GB);
  assert.equal(readVmStat('Mach Virtual Memory Statistics: (page size of 16384 bytes)\nPages free:          10.\nPages active:        99.\nPages inactive:      20.\nPages speculative:    3.\nPages purgeable:      4.\n'), 37 * 16384);
  assert.equal(readVmStat('no such thing'), null);
});

test('the model file is found in a start command, however it is written', () => {
  const found = (start: string) => modelPath(start, '/Users/me');
  for (const [start, path] of [
    ['llama-server -m /m/a.gguf --port 8080', '/m/a.gguf'],
    ['llama-server --model ~/models/a.gguf', '/Users/me/models/a.gguf'],
    ['"/my apps/llama-server" --model="a b.gguf" -c 4096', '/Users/me/a b.gguf'],
    ["llama-server --model='/m/a b.gguf'", '/m/a b.gguf'],
    ['llama-server -m $HOME/a\\ b.gguf', '/Users/me/a b.gguf'],
    ['cd "/my models" && ./serve small.pte --port 1', '/my models/small.pte'],
    ['python3 -m mlx_lm.server --model /m/folder', '/m/folder'],
    ['run --model_path=/m/x.pte', '/m/x.pte'],
    ['llama-server --mmproj /m/eye.gguf -m /m/a.gguf', '/m/a.gguf'],
    ['llama-server -hf someone/model', null], ['ollama serve', null], ['', null],
  ] as const) assert.equal(found(start), path, start);
  assert.deepEqual([contextIn('x -c 4096'), contextIn('x --ctx-size=8192'), contextIn('x -c 0'), contextIn('x')], [4096, 8192, null, null]);
});

test('its size counts every part of a split model, and one that is not whole has none', () => {
  const dir = join(scratch, 'parts');
  mkdirSync(dir, { recursive: true });
  for (const [n, size] of [[1, 100], [2, 200], [3, 50]]) writeFileSync(join(dir, `big-0000${n}-of-00003.gguf`), Buffer.alloc(size!));
  assert.equal(modelBytes(`serve -m ${dir}/big-00001-of-00003.gguf`), 350);
  rmSync(join(dir, 'big-00002-of-00003.gguf'));
  assert.equal(modelBytes(`serve -m ${dir}/big-00001-of-00003.gguf`), null);
  rmSync(join(dir, 'big-00003-of-00003.gguf'));
  assert.equal(modelBytes(`serve --model "${dir}"`), 100, 'a folder is all that is in it');
  assert.equal(modelBytes('serve -m /nowhere/x.gguf'), null);
  assert.equal(needBytes(10 * GB, 65_536), Math.ceil(11 * GB + 1.5 * GB + 2 * GB));
});

test('a command is only copied to another port when it names its own', () => {
  const at = (start: string) => onPort(start, 'http://127.0.0.1:8080', 9999);
  assert.equal(at('llama-server -c 8080 --port 8080'), 'llama-server -c 8080 --port 9999');
  assert.equal(at('serve --port=8080'), 'serve --port=9999');
  assert.equal(at('PORT=8080 serve'), 'PORT=9999 serve');
  assert.equal(at('serve --listen 127.0.0.1:8080'), 'serve --listen 127.0.0.1:9999');
  assert.equal(at("node model.mjs 8080 'x'"), "node model.mjs 9999 'x'");
  for (const no of ['llama-server -m a.gguf', 'serve 18080', 'serve 8080 8080', 'serve --port 80801']) assert.equal(at(no), null, no);
});

test('the plan: one at a time on 32 GB, several on 512 GB, and a wish only ever lowers it', () => {
  const big = { id: 'big', need: needBytes(19 * GB, 32_768) };
  const small = plan(mac(32), [big]);
  assert.deepEqual([small.most, small.why], [1, 'This Mac has 32 GB. One local model at a time leaves enough for your other apps.']);
  assert.equal(small.budget, usualGpu(32 * GB) - 8 * GB);
  assert.ok(small.fits(['big']), 'one alone may always try');
  assert.ok(!small.fits(['big', 'big']));
  assert.equal(plan(mac(32), [big], 5).most, 1);
  const large = plan(mac(512), [big]);
  assert.equal(large.budget, 384 * GB - 512 * GB * 0.15);
  assert.equal(large.most, 8);
  assert.ok(large.fits(Array(8).fill('big')) && !large.fits(Array(9).fill('big')));
  const wished = plan(mac(512), [big], 2);
  assert.deepEqual([wished.most, wished.possible, wished.fits(['big', 'big', 'big'])], [2, 8, false]);
  assert.match(wished.why, /You chose up to 2 local models at a time, and there is room for 8/);
  const huge = { id: 'huge', need: 150 * GB };
  const mixed = plan(mac(512), [big, huge, { id: 'secret', need: null }]);
  assert.ok(mixed.fits(['huge', 'huge']) && !mixed.fits(['huge', 'huge', 'huge']));
  assert.ok(mixed.fits(['secret']) && !mixed.fits(['secret', 'big']), 'one of unknown size runs alone');
  assert.match(plan(mac(512), [{ id: 'secret', need: null }]).why, /cannot tell how large/);
  const server = (id: string, copies: number, slots = 1) => ({ id, copies, slots });
  assert.deepEqual([atOnce(mixed, [server('huge', 8)]), atOnce(mixed, [server('big', 1)]), atOnce(mixed, [server('big', 1, 4)]), atOnce(mixed, [server('big', 1), server('huge', 1)]), atOnce(mixed, [server('secret', 8)])], [2, 1, 4, 2, 1]);
});

test('an old number of local jobs becomes the wish, and Automatic takes it away for good', () => {
  const file = join(home, 'config.json');
  writeFileSync(file, '{"concurrency":{"claude":4,"local":3}}');
  assert.deepEqual([loadConfig().local.parallel, loadConfig().concurrency], [3, { claude: 4, codex: 3 }]);
  saveConfig(loadConfig(), { local: { parallel: 0 } });
  assert.equal(loadConfig().local.parallel, 0);
  writeFileSync(file, '{"concurrency":{"local":1}}');
  assert.equal(loadConfig().local.parallel, 0);
  assert.throws(() => saveConfig(DEFAULTS, { local: { parallel: 9 } }), /0 to 8/);
  assert.throws(() => saveConfig(DEFAULTS, { local: { parallel: 1.5 } }), /whole number/);
});

// --- Servers of their own, in a Mac that is made up ---

interface Line { what: 'up' | 'down' | 'begin' | 'end'; port: number; pid: number; at: number; who?: string; busy?: number }
/** What the model servers wrote down, and what follows from it. */
class Log {
  path: string;
  constructor(name: string) { this.path = join(scratch, `${name}.log`); }
  lines(what?: Line['what']): Line[] { return existsSync(this.path) ? readFileSync(this.path, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l) as Line).filter((l) => !what || l.what === what) : []; }
  private peak(more: Line['what'], less: Line['what']): number { let now = 0; let most = 0; for (const l of this.lines()) { if (l.what === more) most = Math.max(most, ++now); else if (l.what === less) now--; } return most; }
  /** The most requests, and the most servers, at any one moment. */
  get requests(): number { return this.peak('begin', 'end'); }
  get servers(): number { return this.peak('up', 'down'); }
  /** Did requests of these two ever run at the same moment? */
  together(a: string, b: string): boolean {
    const open = new Map<string, number>();
    return this.lines().some((l) => {
      if (l.what === 'begin') open.set(l.who!, (open.get(l.who!) ?? 0) + 1); else if (l.what === 'end') open.set(l.who!, open.get(l.who!)! - 1);
      return Boolean(open.get(a) && open.get(b));
    });
  }
  /** No server went down while it worked. */
  get gentle(): boolean { return this.lines('down').every((l) => l.busy === 0); }
}
let files = 0;
/** A model that is as large as it says, without taking room on the disk. */
function weights(gb: number): string {
  const path = join(scratch, `weights-${files++}.gguf`);
  writeFileSync(path, '');
  truncateSync(path, gb * GB);
  return path;
}
async function local(id: string, gb: number, log: Log, extra = ''): Promise<LocalModel> {
  const port = await freePort();
  return { id, name: id.toUpperCase(), url: `http://127.0.0.1:${port}`, model: null, start: `'${process.execPath}' '${join(fakes, 'model.mjs')}' ${port} --model ${weights(gb)} -c 32768 --log ${log.path} ${extra}`.trim() };
}
const outside = async (t: TestContext, m: LocalModel) => {
  const child = spawn('/bin/sh', ['-c', `exec ${m.start}`], { stdio: 'ignore' });
  t.after(() => { child.kill(); });
  await until(() => fetch(`${m.url}/props`).then(() => true, () => false), 'the server from outside');
  return child;
};

/** The whole of Rinforzo, with these models on this Mac. */
async function rinforzo(t: TestContext, specs: { now: Specs }, models: LocalModel[], more: Record<string, unknown> = {}) {
  writeFileSync(join(home, 'config.json'), JSON.stringify({
    claude: { bin: join(fakes, 'claude.mjs'), model: 'fake' }, codex: { bin: join(fakes, 'codex.mjs'), model: 'fake' }, allow: { full: false, screen: false }, web: false,
    ...more, local: { active: models[0]!.id, models, ...(more.local as object) },
  }));
  const server = await startServer({ port: 0, specs: async () => specs.now });
  let closed = false;
  const close = async () => { if (!closed) { closed = true; await server.close(); } };
  t.after(close);
  const api = new Client(`http://127.0.0.1:${server.port}`);
  const run = async (body: Record<string, unknown>) => {
    const { id } = await api.post<TaskView>('/api/runs', body);
    await server.orch.wait([id], 40_000);
    const { tasks, events } = await api.get<{ tasks: TaskView[]; events: RunEvent[] }>(`/api/runs/${id}`);
    return { root: tasks.find((x) => x.id === id)!, jobs: tasks.filter((x) => x.parentId), events };
  };
  return { ...server, close, api, run };
}
const byClaude = (jobs: object[]) => ({ prompt: `Do it <<${JSON.stringify(jobs)}>>` });
const byLocal = (...calls: [string, object][]) => ({ agent: 'local', prompt: `job lead ((${JSON.stringify(calls)}))` });
const job = (name: string, more = {}): [string, object] => ['delegate', { agent: 'local', title: name, task: `job ${name}`, ...more }];
const allDone = (r: { root: TaskView; jobs: TaskView[] }) => assert.deepEqual([r.root, ...r.jobs].map((x) => [x.title.slice(0, 20), x.state, x.result?.error ?? null]).filter(([, state]) => state !== 'completed'), []);

test('512 GB: local workers run truly at the same time, each on a server of its own, and are all unloaded at the end', async (t) => {
  const log = new Log('large');
  const s = await rinforzo(t, { now: mac(512) }, [await local('big', 40, log, '--ms 2000')]);
  const r = await s.run(byClaude(['one', 'two', 'three'].map((x) => ({ agent: 'local', task: `job ${x}` }))));
  allDone(r);
  assert.equal(r.jobs.length, 3);
  assert.equal(log.requests, 3, 'three requests at one moment');
  assert.equal(new Set(log.lines('begin').map((l) => l.port)).size, 3, 'on three servers');
  const status = await s.api.get<LocalStatus>('/api/local');
  assert.deepEqual([status.most, status.possible, status.atOnce, status.running, status.models[0]!.copies, status.specs.totalBytes], [6, 6, 6, 3, 3, 512 * GB]);
  assert.match(status.why, /^This Mac has 512 GB\. Up to 6 local models at once/);
  await s.close();
  assert.equal(log.lines('down').length, log.lines('up').length, 'nothing is left behind');
});

test('32 GB: one job after another, one server at a time, and a fresh one for each job', async (t) => {
  const log = new Log('small');
  const s = await rinforzo(t, { now: mac(32) }, [await local('big', 19, log)], { local: { parallel: 8 } });
  const r = await s.run(byClaude(['one', 'two', 'three'].map((x) => ({ agent: 'local', task: `job ${x}` }))));
  allDone(r);
  assert.deepEqual([log.requests, log.servers, log.lines('up').length, log.gentle], [1, 1, 3, true]);
  assert.equal((await s.api.get<LocalStatus>('/api/local')).most, 1, 'whatever the user wishes');
});

test('32 GB: a local lead and its local workers take turns on one model, and neither waits for ever', async (t) => {
  const log = new Log('turns');
  // llama.cpp offers several slots unless told otherwise. That is no reason to run more at once than before.
  const s = await rinforzo(t, { now: mac(32) }, [await local('big', 19, log, '--slots 4')]);
  const r = await s.run(byLocal(job('one'), job('two'), ['wait_for_tasks', {}], ['check_tasks', {}]));
  allDone(r);
  assert.deepEqual([r.jobs.length, log.requests, log.servers, log.lines('up').length], [2, 1, 1, 1], 'the server is not restarted under the lead');
  assert.match(r.root.output_text, /job one done[^]*job two done/);
});

test('32 GB: a worker on another model than its lead: they swap, and both finish', async (t) => {
  const log = new Log('swap');
  const s = await rinforzo(t, { now: mac(32) }, [await local('big', 19, log), await local('other', 16, log)]);
  const r = await s.run(byLocal(job('one', { local_model: 'OTHER' }), job('two', { local_model: 'OTHER' }), ['wait_for_tasks', {}]));
  allDone(r);
  assert.deepEqual([log.requests, log.servers, log.gentle], [1, 1, true]);
  assert.ok(r.events.some((e) => e.kind === 'note' && /Loading OTHER first/.test(String(e.data.text))));
});

test('512 GB: a local lead keeps its own copy while its workers run beside it', async (t) => {
  const log = new Log('beside');
  const s = await rinforzo(t, { now: mac(512) }, [await local('big', 40, log, '--ms 250')]);
  const r = await s.run(byLocal(job('one'), job('two'), ...Array.from({ length: 5 }, () => ['check_tasks', {}] as [string, object]), ['wait_for_tasks', {}]));
  allDone(r);
  const ports = (who: string) => [...new Set(log.lines('begin').filter((l) => l.who === `job ${who}`).map((l) => l.port))];
  assert.equal(ports('lead').length, 1);
  assert.equal(new Set([...ports('lead'), ...ports('one'), ...ports('two')]).size, 3);
  assert.ok(log.together('job lead', 'job one') || log.together('job lead', 'job two'), 'at the same time as its workers');
});

test('free slots of a server that is up come first, and no copy is started for them', async (t) => {
  const log = new Log('slots');
  const s = await rinforzo(t, { now: mac(512) }, [await local('big', 40, log, '--ms 400 --slots 4')]);
  // Its slots are known once it has run.
  allDone(await s.run({ mode: 'solo', agent: 'local', prompt: 'job first' }));
  const r = await s.run(byClaude(['one', 'two', 'three'].map((x) => ({ agent: 'local', task: `job ${x}` }))));
  allDone(r);
  assert.deepEqual([log.requests, log.servers], [3, 1]);
  // One fresh start for the first of them, and none under the others.
  assert.deepEqual([log.lines('up').length, log.gentle], [2, true]);
});

test('a lead that never pauses still makes way for a worker that needs another model', async (t) => {
  const log = new Log('eager');
  const [a, b] = [await local('a', 19, log), await local('b', 19, log)] as const;
  const { models } = await alone(t, { now: mac(32) }, [a, b]);
  const [lead, worker] = [models.sit({ model: a, lead: true }), models.sit({ model: b })];
  let over = false;
  let turns = 0;
  const busy = (async () => {
    let next = lead.hold(never());
    // It asks for its next turn before it gives this one back.
    while (!over) { const lease = await next; turns++; await pause(20); next = lead.hold(never()); lease.release(); }
    (await next).release();
    lead.leave();
  })();
  await until(() => turns > 3, 'the lead');
  const lease = await Promise.race([worker.hold(never()), pause(6000).then(() => null)]);
  assert.ok(lease, 'the worker gets its turn');
  const then = turns;
  await pause(300);
  assert.ok(turns <= then + 1, 'and keeps it');
  over = true;
  lease.release();
  worker.leave();
  await busy;
  assert.deepEqual([log.servers, log.gentle], [1, true]);
});

test('a busy model hands a job to another one that is loaded, unless the job names its model', async (t) => {
  const log = new Log('other');
  const [big, tiny] = [await local('big', 40, log, '--ms 400'), await local('tiny', 5, log, '--ms 400')];
  // Neither can be copied: the command does not say its port.
  for (const m of [big, tiny]) m.start = `P=${m.url.split(':').at(-1)!.replace(/^(\d)/, '$1"')}"; ${m.start!.replace(/ \d+ --model/, ' $P --model')}`;
  const s = await rinforzo(t, { now: mac(512) }, [big, tiny]);
  allDone(await s.run({ mode: 'solo', agent: 'local', prompt: 'job warm', model: 'tiny' }));
  assert.equal((await s.api.get<LocalStatus>('/api/local')).atOnce, 2);
  const r = await s.run(byClaude(['one', 'two'].map((x) => ({ agent: 'local', task: `job ${x}` }))));
  allDone(r);
  assert.deepEqual([log.requests, log.servers], [2, 2]);
  assert.ok(r.events.some((e) => e.kind === 'note' && /BIG is busy, so TINY does this/.test(String(e.data.text))));
});

test('a job waits for memory and goes on when it comes free, and a waiting one can be stopped', async (t) => {
  const log = new Log('memory');
  const specs = { now: mac(512) };
  const s = await rinforzo(t, specs, [await local('big', 40, log, '--ms 100'), await local('other', 40, log)]);
  allDone(await s.run({ mode: 'solo', agent: 'local', prompt: 'job first' }));
  // Somebody uses the model, so it cannot be stopped to make room, and other programs took the rest of the memory.
  const holding = await s.api.post<TaskView>('/api/runs', { mode: 'solo', agent: 'local', prompt: 'job holds (([["ask_user", {"question": "Go on?"}]]))' });
  const view = (id: string) => s.orch.task(id)!;
  await until(() => view(holding.id).asks.length, 'the question');
  specs.now = mac(512, 10);
  const start = (prompt: string) => s.api.post<TaskView>('/api/runs', { mode: 'solo', agent: 'local', prompt, model: 'other' });
  const waits = await start('job waits');
  const notes = async (id: string) => (await s.api.get<{ events: RunEvent[] }>(`/api/runs/${id}`)).events.filter((e) => e.kind === 'note').map((e) => String(e.data.text));
  await until(async () => (await notes(waits.id)).some((x) => /Waiting for the other local model to finish, so that OTHER can load/.test(x)), 'the note');
  const stopped = await start('job stopped');
  await until(async () => (await notes(stopped.id)).length, 'the other one to wait');
  const began = Date.now();
  await s.api.post(`/api/tasks/${stopped.id}/cancel`, {});
  assert.ok(Date.now() - began < 1500, 'it stops at once');
  assert.equal(view(stopped.id).state, 'cancelled');
  assert.equal(view(waits.id).state, 'running');
  assert.equal(log.lines('begin').filter((l) => l.who === 'job waits').length, 0);
  specs.now = mac(512);
  await s.orch.wait([waits.id], 20_000);
  assert.equal(view(waits.id).state, 'completed', view(waits.id).result?.error ?? '');
  assert.equal(log.lines('begin').some((l) => l.who === 'job stopped'), false);
  s.orch.reply(view(holding.id).asks[0]!.id, { text: 'yes' });
  await s.orch.wait([holding.id], 20_000);
  assert.equal(view(holding.id).state, 'completed');
  assert.ok(log.gentle);
});

test('the lead is told what this Mac can do, and gets to pick a model', async (t) => {
  const log = new Log('told');
  const [big, tiny] = [await local('big', 100, log), await local('tiny', 5, log)];
  const s = await rinforzo(t, { now: mac(512) }, [big, tiny]);
  const room = { atOnce: 8, models: [{ id: 'big', name: 'BIG', atOnce: 2 }, { id: 'tiny', name: 'TINY', atOnce: 8 }] };
  const manifest = (agent: 'claude' | 'local') => ({ agent, parentId: null, projectDir: null, team: ['claude', 'local'], permissions: { tools: true, write: false, app: false, delegate: true, full: false, screen: false } }) as unknown as TaskManifest;
  const said = (agent: 'claude' | 'local', r = room) => instructions(manifest(agent), DEFAULTS, '', r);
  assert.match(said('claude'), /On this Mac 8 local jobs can really run at the same time\. Any more queue[^]*BIG \(up to 2 at once\), TINY \(up to 8 at once\)/);
  assert.match(said('local'), /7 local jobs can really run at the same time, next to you/);
  assert.match(said('claude', { atOnce: 1, models: [] }), /On this Mac one local job can run at a time\.[^]*the others queue/);
  assert.match(said('local', { atOnce: 1, models: [] }), /You are a local model too and take turns with them/);
  const r = await s.run(byLocal(job('one', { local_model: 'tiny' }), job('two', { local_model: 'nope' }), ['wait_for_tasks', {}]));
  assert.deepEqual(r.jobs.map((x) => [x.model, x.state]), [['tiny', 'completed']]);
  assert.match(r.root.output_text, /There is no local model called nope\. You have: BIG, TINY/);
});

test('a benchmark has the Mac to itself', async (t) => {
  const log = new Log('bench');
  const s = await rinforzo(t, { now: mac(512) }, [await local('big', 40, log, '--ms 60')]);
  allDone(await s.run({ mode: 'solo', agent: 'local', prompt: 'job first' }));
  await s.api.post('/api/bench', { runs: 4, size: 'short', maxTokens: 16 });
  await until(() => log.lines('begin').some((l) => l.who === 'job'), 'the benchmark');
  const run = s.run({ mode: 'solo', agent: 'local', prompt: 'job during' });
  allDone(await run);
  assert.equal(log.requests, 1);
  assert.equal((await s.api.get<any[]>('/api/benches')).at(-1).state, 'done');
});

// --- The servers by themselves ---

async function alone(t: TestContext, specs: { now: Specs }, list: LocalModel[], wish = 0) {
  const state = { config: { ...DEFAULTS, local: { ...DEFAULTS.local, models: list, active: list[0]!.id, parallel: wish } } as Config, working: false };
  const models = new Models({ config: () => state.config, activate: (active) => { state.config = { ...state.config, local: { ...state.config.local, active } }; }, changed() {}, working: () => state.working, specs: async () => specs.now });
  t.after(() => models.close());
  return { models, state, set: (local: Partial<Config['local']>) => { state.config = { ...state.config, local: { ...state.config.local, ...local } }; } };
}
const never = () => new AbortController().signal;
/** Is this still waiting after a moment? */
const waits = async (what: Promise<unknown>) => await Promise.race([what.then(() => false, () => false), pause(700).then(() => true)]);

test('no server is stopped, restarted or unloaded while a request runs on it, whoever asks', async (t) => {
  const log = new Log('gentle');
  const [a, b] = [await local('a', 19, log), await local('b', 19, log)] as const;
  const { models, state, set } = await alone(t, { now: mac(32) }, [a, b]);
  const first = models.sit({ model: a });
  const lease = await first.hold(never());
  await assert.rejects(models.use(b, false), /working on something\. Switch when it is done/);
  await assert.rejects(models.use(b, true), /working on something/);
  await assert.rejects(models.stop(a, true), /Stop that run first/);
  // Its entry changes while it works, and time for unloading has come.
  set({ models: [{ ...a, start: `${a.start} --ms 31` }, b], idleMin: 1 });
  await models.sync();
  (models as any).spots.get(a.url).used = 0;
  await (models as any).unloadIdle();
  // Another task wants the model, and another one a different model.
  const [same, other] = [models.sit({ model: a }), models.sit({ model: b })];
  const waiting = [same.hold(never()), other.hold(never())] as const;
  assert.ok(await waits(Promise.race(waiting)));
  assert.equal(log.lines('down').length, 0);
  lease.release();
  assert.ok(await waits(Promise.race(waiting)), 'nor between two requests of a task that goes on');
  assert.equal(log.lines('down').length, 0);
  first.leave();
  // First come, first served.
  const order: string[] = [];
  await Promise.all(([[same, waiting[0], 'same'], [other, waiting[1], 'other']] as [Seat, Promise<{ release(): void }>, string][]).map(async ([seat, hold, name]) => { const l = await hold; order.push(name); await pause(50); l.release(); seat.leave(); }));
  assert.deepEqual(order, ['same', 'other']);
  assert.deepEqual([log.servers, log.gentle], [1, true]);
  assert.equal(state.config.local.active, 'a');
  // Now nobody works with anything.
  await until(() => log.lines('up').length === 3, 'the last model');
  for (const spot of (models as any).spots.values()) spot.used = 0;
  await (models as any).unloadIdle();
  assert.equal(log.lines('down').length, 3, 'unused, it is unloaded');
});

test('with several loaded, only the ones that rest are unloaded, and switching stops none that fit', async (t) => {
  const log = new Log('idle');
  const [a, b] = [await local('a', 40, log), await local('b', 40, log)] as const;
  const { models, state, set } = await alone(t, { now: mac(512) }, [a, b]);
  set({ idleMin: 1 });
  const seats = [models.sit({ model: a }), models.sit({ model: a })];
  const leases = await Promise.all(seats.map((s) => s.hold(never())));
  assert.notEqual(leases[0]!.url, leases[1]!.url);
  state.working = true;
  await models.use(b, false);
  await until(async () => (await models.status()).models[1]!.state === 'ready', 'the other model');
  assert.equal((await models.status()).running, 3);
  leases[1]!.release();
  seats[1]!.leave();
  for (const spot of (models as any).spots.values()) spot.used = 0;
  await (models as any).unloadIdle();
  const { running, models: [x, y] } = await models.status();
  assert.deepEqual([running, x!.copies, y!.copies], [1, 1, 0], 'the one at work stays');
  await assert.rejects(models.stop(a, false), /Stop that run first/);
  leases[0]!.release();
  seats[0]!.leave();
  await models.stop(a, false);
  assert.deepEqual([(await models.status()).running, log.gentle], [0, true]);
});

test('a server from outside counts, and is never stopped or copied', async (t) => {
  const log = new Log('outside');
  const [a, b] = [await local('a', 40, log, '--ms 50'), await local('b', 300, log)] as const;
  await outside(t, a);
  const { models } = await alone(t, { now: mac(512) }, [a, b]);
  const [one, two] = [models.sit({ model: a }), models.sit({ model: a })];
  const lease = await one.hold(never());
  const second = two.hold(never());
  assert.ok(await waits(second), 'the next one waits for it');
  await assert.rejects(models.sit({ model: b }).hold(never()), InTheWay, 'the two do not fit together');
  lease.release();
  one.leave();
  (await second).release();
  two.leave();
  assert.deepEqual([log.lines('up').length, log.lines('down').length], [1, 0]);
  assert.deepEqual([(await models.status()).running, models.room().models[0]!.atOnce], [1, 1]);
});

test('a second copy that does not start is no reason to fail: the job waits its turn', async (t) => {
  const log = new Log('nocopy');
  const a = await local('a', 40, log);
  a.start += ` --only ${new URL(a.url).port}`;
  // The copy gets the new port as its first argument, and does not like it.
  a.start = a.start!.replace(/--only (\d)/, '--only "$1"');
  const { models } = await alone(t, { now: mac(512) }, [a]);
  const [one, two] = [models.sit({ model: a }), models.sit({ model: a })];
  const lease = await one.hold(never());
  const second = two.hold(never());
  assert.ok(await waits(second));
  lease.release();
  one.leave();
  (await second).release();
  assert.equal(log.servers, 1);
});

test('never more loaded than fits, whatever comes together', async (t) => {
  const log = new Log('storm');
  const list = [await local('a', 60, log, '--ms 5'), await local('b', 90, log, '--ms 5'), await local('c', 20, log, '--ms 5')];
  const { models } = await alone(t, { now: mac(512) }, list);
  let most = 0;
  const watch = setInterval(() => {
    const held = [...(models as any).own.values()].reduce((sum: number, o: any) => sum + (models as any).need(o.from), 0);
    most = Math.max(most, held);
  }, 5);
  let done = 0;
  await Promise.all(Array.from({ length: 14 }, async (_, i) => {
    await pause(Math.random() * 400);
    const stop = new AbortController();
    const seat = models.sit({ model: list[i % 3]!, lead: i % 4 === 0, any: i % 5 === 0 });
    const gone = i % 6 === 5;
    if (gone) setTimeout(() => stop.abort(), Math.random() * 600);
    try {
      for (let n = 0; n < 3; n++) { const lease = await seat.hold(stop.signal); await fetch(`${lease.url}/v1/chat/completions`, { method: 'POST', body: '{"messages":[{"role":"user","content":"x"}]}' }).then((r) => r.text()); lease.release(); await pause(Math.random() * 40); }
      done++;
    } catch (error) { assert.ok(gone, String(error)); } finally { seat.leave(); }
  }));
  clearInterval(watch);
  assert.ok(done >= 12, `${done} finished`);
  assert.ok(log.servers >= 3, 'several were loaded');
  assert.ok(most <= plan(mac(512), []).budget, `${most / GB} GB`);
  assert.ok(log.gentle);
  assert.deepEqual([(models as any).requests, (models as any).line.length], [0, 0]);
});
