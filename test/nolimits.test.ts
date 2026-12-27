import { cleanup, fakeModel, fakes, makeRepo } from './helpers.ts';
import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { DEFAULTS, loadConfig, saveConfig, type Config } from '../src/config.ts';
import { Orchestrator } from '../src/orchestrator.ts';
import { Store } from '../src/store.ts';
import type { Adapter, AdapterContext, AgentId, RunEvent, TaskManifest } from '../src/types.ts';

before(() => mkdirSync(process.env.SECONDO_HOME!, { recursive: true }));
after(cleanup);

type Act = (m: TaskManifest, ctx: AdapterContext) => Promise<string>;
/** An orchestrator whose agents do what `act` says. Stopping one makes it fail at once. */
function make(act: Act, o: { config?: Partial<Config> } = {}) {
  const config: Config = { ...structuredClone(DEFAULTS), saveContent: true, ...o.config };
  const adapter = (id: AgentId): Adapter => ({
    id, health: async () => ({ ok: true, detail: '' }),
    startTask: (m, ctx) => ({ cancelTask: async () => {}, getUsage: () => ({}), async* streamEvents() {
      const stopped = new Promise<never>((_, reject) => ctx.signal.addEventListener('abort', () => reject(new Error('stopped')), { once: true }));
      stopped.catch(() => {});
      yield { type: 'final' as const, text: await Promise.race([act(m, ctx), stopped]) };
    } }),
  });
  const orch = new Orchestrator({ store: new Store(':memory:'), config: () => config, adapters: { claude: adapter('claude'), codex: adapter('codex'), local: adapter('local') } });
  const events: RunEvent[] = [];
  orch.subscribe((m) => { if (m.type === 'event') events.push(m.event); });
  return { orch, config, events };
}
const pause = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const until = async (check: () => unknown, what: string) => {
  for (let i = 0; i < 1000; i++) { if (check()) return; await pause(5); }
  assert.fail(`waited too long for ${what}`);
};
function gate() { let open = () => {}; const wait = new Promise<void>((r) => { open = r; }); return { wait, open }; }
const solo = { mode: 'solo' as const, agent: 'claude' as const };
const rest = async (orch: Orchestrator, id: string) => {
  // thread() is only the runs; children live in live, and a lead can finish before one does.
  const all = () => [...orch.thread(id), ...orch.thread(id).flatMap((t) => orch.children(t.id))];
  await until(() => all().every((t) => !['queued', 'running'].includes(t.state)), 'to come to rest');
  return all();
};

test('six Claude chats and four Claude leads all run at the same moment', async () => {
  const go = gate();
  let running = 0; let most = 0;
  const { orch } = make(async () => { running++; most = Math.max(most, running); await go.wait; running--; return 'done'; });
  const repo = makeRepo('cloud-many');
  const chats = Array.from({ length: 6 }, (_, i) => orch.startRun({ ...solo, prompt: `chat ${i}`, projectDir: repo }));
  const leads = Array.from({ length: 4 }, (_, i) => orch.startRun({ mode: 'team', agent: 'claude', team: ['codex'], prompt: `lead ${i}`, projectDir: repo }));
  await until(() => most === 10, 'all ten to run at once');
  assert.equal(most, 10);
  assert.ok([...chats, ...leads].every((t) => t.state === 'running'));
  go.open();
  for (const t of [...chats, ...leads]) assert.equal((await rest(orch, t.id))[0]!.state, 'completed');
  await orch.shutdown();
});

test('two local jobs still take turns, and the one waiting says why', async () => {
  const go = gate();
  let running = 0; let most = 0;
  const { orch } = make(async (m) => { if (m.prompt === 'first') { running++; most = Math.max(most, running); await go.wait; running--; } return 'done'; }, { config: { local: { ...structuredClone(DEFAULTS.local), parallel: 1 } } });
  const repo = makeRepo('local-turns');
  const first = orch.startRun({ mode: 'solo', agent: 'local', prompt: 'first', projectDir: repo });
  const second = orch.startRun({ mode: 'solo', agent: 'local', prompt: 'second', projectDir: repo });
  await until(() => first.state === 'running' && second.state === 'queued', 'one running and one queued');
  assert.equal(second.waitsFor, 'local');
  go.open();
  assert.deepEqual((await rest(orch, second.id)).map((t) => t.state), ['completed']);
  assert.equal(most, 1);
  await orch.shutdown();
});

test('a run and a delegated task with no limit have none, and keep going', async () => {
  const { orch } = make(async (m, ctx) => {
    if (!m.parentId) { await ctx.tools!.call('delegate', { agent: 'codex', title: 'child', task: 'child work' }); return 'lead done'; }
    await pause(300);
    return 'child done';
  });
  const root = orch.startRun({ mode: 'team', agent: 'claude', team: ['codex'], prompt: 'lead', timeoutMin: 0, projectDir: makeRepo('no-limit') });
  assert.deepEqual([root.limits.timeoutMs, root.deadline], [null, null]);
  const tasks = await rest(orch, root.id);
  assert.equal(tasks[0]!.state, 'completed');
  assert.deepEqual([tasks[1]!.limits.timeoutMs, tasks[1]!.deadline], [null, null]);
  await orch.shutdown();
});

test('a limit the user sets still stops a run, and a child may not outlive its lead', async () => {
  const { orch } = make(async (m, ctx) => {
    if (!m.parentId) { const { task_id } = JSON.parse((await ctx.tools!.call('delegate', { agent: 'codex', title: 'child', task: 'child work' })).text); await orch.cancel(task_id); return 'lead done'; }
    await pause(5000);
    return 'child done';
  });
  const root = orch.startRun({ mode: 'team', agent: 'claude', team: ['codex'], prompt: 'lead', timeoutMin: 0.05, projectDir: makeRepo('user-limit') });
  assert.equal(root.limits.timeoutMs, 3000);
  const tasks = await rest(orch, root.id);
  assert.ok(tasks[1]!.limits.timeoutMs !== null && tasks[1]!.limits.timeoutMs <= 3000, 'child does not outlive the lead');
  await orch.shutdown();

  const slow = make(async () => { await pause(5000); return 'too late'; });
  const timed = slow.orch.startRun({ ...solo, prompt: 'slow', timeoutMin: 0.01, projectDir: makeRepo('user-limit-slow') });
  assert.equal(timed.limits.timeoutMs, 600);
  assert.equal((await rest(slow.orch, timed.id))[0]!.state, 'timed_out');
  await slow.orch.shutdown();
});

test('an old config with runTimeoutMin 720 loads as no limit, and a limit set afterwards stays', () => {
  const file = join(process.env.SECONDO_HOME!, 'config.json');
  writeFileSync(file, '{"runTimeoutMin":720,"taskTimeoutMin":15}');
  const loaded = loadConfig();
  assert.deepEqual([loaded.runTimeoutMin, loaded.taskTimeoutMin, loaded.timeLimitsReset], [0, 0, true]);
  saveConfig(loaded, { runTimeoutMin: 30 });
  assert.equal(loadConfig().runTimeoutMin, 30, 'a limit set after the reset is not wiped');
  // A fresh install has no file at all: saving must still record that the reset is done.
  rmSync(file);
  saveConfig(DEFAULTS, { runTimeoutMin: 30 });
  assert.equal(loadConfig().runTimeoutMin, 30);
});

test('more than 40 jobs in all are fine, more than 40 open ones are refused', async () => {
  const { orch } = make(async (m, ctx) => {
    if (!m.parentId) {
      for (let i = 0; i < 45; i++) await ctx.tools!.call('delegate', { agent: 'codex', title: `job ${i}`, task: `job ${i}` });
      return 'lead done';
    }
    return 'child done';
  });
  const root = orch.startRun({ mode: 'team', agent: 'claude', team: ['codex'], prompt: 'lead', projectDir: makeRepo('many-jobs') });
  const tasks = await rest(orch, root.id);
  assert.equal(tasks.length, 46);
  assert.ok(tasks.every((t) => t.state === 'completed'));
  await orch.shutdown();

  const go = gate();
  const open = make(async (m, ctx) => {
    if (!m.parentId) {
      for (let i = 0; i < 40; i++) await ctx.tools!.call('delegate', { agent: 'codex', title: `job ${i}`, task: `job ${i}` });
      const refused = await ctx.tools!.call('delegate', { agent: 'codex', title: 'one too many', task: 'no room' });
      return refused.ok ? 'went through' : refused.text;
    }
    await go.wait;
    return 'child done';
  });
  const lead = open.orch.startRun({ mode: 'team', agent: 'claude', team: ['codex'], prompt: 'lead', projectDir: makeRepo('too-many-open') });
  await until(() => lead.state === 'completed', 'the lead to answer');
  assert.match(lead.output_text, /40 delegated tasks still open/);
  go.open();
  await rest(open.orch, lead.id);
  await open.orch.shutdown();
});

test('a local model goes past 200 rounds', async (t) => {
  const model = await fakeModel();
  writeFileSync(join(process.env.SECONDO_HOME!, 'config.json'), JSON.stringify({
    saveContent: true, claude: { bin: join(fakes, 'claude.mjs'), model: 'fake' }, codex: { bin: join(fakes, 'codex.mjs'), model: 'fake' },
    local: { active: 'tiny', models: [{ id: 'tiny', name: 'Tiny', url: model.url }] },
  }));
  const { startServer } = await import('../src/server.ts');
  const server = await startServer({ port: 0 });
  t.after(async () => { await server.close(); model.close(); });
  const { Client } = await import('../src/client.ts');
  const api = new Client(`http://127.0.0.1:${server.port}`);
  // A different place each time, so the calls are not the same call repeated.
  const calls = Array.from({ length: 205 }, (_, i) => ['read_file', { path: 'a.txt', start_line: i + 1 }] as [string, object]);
  const root = await api.post<any>('/api/runs', { mode: 'solo', agent: 'local', projectDir: makeRepo('past-200'), prompt: `((${JSON.stringify(calls)}))` });
  await server.orch.wait([root.id], 60_000);
  const { tasks } = await api.get<{ tasks: any[] }>(`/api/runs/${root.id}`);
  const done = tasks.find((t) => t.id === root.id)!;
  assert.equal(done.state, 'completed', done.result?.error ?? '');
  assert.ok(model.requests.length >= 205, `${model.requests.length} requests`);
});
