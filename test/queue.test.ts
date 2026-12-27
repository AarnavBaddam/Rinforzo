import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Client } from '../src/client.ts';
import type { TaskView } from '../src/types.ts';
import type { Running } from '../src/server.ts';
import { cleanup, fakeModel, fakes, scratch, type FakeModel } from './helpers.ts';

let model: FakeModel;
let server: Running;
let api: Client;

before(async () => {
  model = await fakeModel();
  mkdirSync(process.env.RINFORZO_HOME!, { recursive: true });
  writeFileSync(join(process.env.RINFORZO_HOME!, 'config.json'), JSON.stringify({
    saveContent: true,
    claude: { bin: join(fakes, 'claude.mjs'), model: 'fake' },
    codex: { bin: join(fakes, 'codex.mjs'), model: 'fake' },
    local: { active: 'tiny', models: [{ id: 'tiny', name: 'Tiny', url: model.url }] },
  }));
  const { startServer } = await import('../src/server.ts');
  server = await startServer({ port: 0 });
  api = new Client(`http://127.0.0.1:${server.port}`);
});
after(async () => { await server?.close(); model?.close(); cleanup(); });

const until = async (check: () => unknown, what: string) => {
  for (let i = 0; i < 400; i++) { if (check()) return; await new Promise((r) => setTimeout(r, 10)); }
  assert.fail(`waited too long for ${what}`);
};
async function begin(prompt = 'root', agent: 'local' | 'codex' = 'local') {
  const root = await api.post<TaskView>('/api/runs', { mode: 'solo', agent, prompt });
  await until(() => ['running', 'completed'].includes(server.orch.task(root.id)!.state), 'root start');
  return root;
}
const queue = (continues: string, prompt: string, extra = {}) => api.post<any>('/api/queue', { mode: 'solo', agent: 'local', continues, prompt, ...extra });
async function finish(id: string) { await server.orch.wait([id], 20_000); }

test('queue API edits and reorders per conversation, then starts each message once in order', async () => {
  model.mode.value = 'slow';
  const root = await begin('slow root');
  const first = await queue(root.id, 'first');
  const second = await queue(root.id, 'second');
  const third = await queue(root.id, 'third joins at the end');
  await api.post(`/api/queue/${first.id}/move`, { to: 1 });
  await api.call('PATCH', `/api/queue/${first.id}`, { prompt: 'edited first' });
  assert.deepEqual((await api.get<any>('/api/state')).queue.items.map((i: any) => i.prompt), ['second', 'edited first', 'third joins at the end']);
  await finish(root.id);
  const run1 = server.orch.thread(root.id).at(-1)!;
  await finish(run1.id);
  const run2 = server.orch.thread(root.id).at(-1)!;
  await finish(run2.id);
  const run3 = server.orch.thread(root.id).at(-1)!;
  await finish(run3.id);
  const thread = server.orch.thread(root.id);
  assert.deepEqual(thread.map((r) => r.prompt), ['slow root', 'second', 'edited first', 'third joins at the end']);
  assert.deepEqual((await api.get<any>('/api/state')).queue.items, []);
  (server.orch as any).endedForQueue(thread[0]);
  assert.equal(server.orch.thread(root.id).length, 4, 'duplicate end notifications do not start another copy');
  model.mode.value = 'native';
});

test('a queued message is removed before completion, and a message arriving after completion starts immediately', async () => {
  model.mode.value = 'slow';
  const root = await begin('slow and removable');
  const item = await queue(root.id, 'remove me');
  await api.call('DELETE', `/api/queue/${item.id}`);
  await finish(root.id);
  assert.equal(server.orch.thread(root.id).length, 1);
  const immediate = await queue(root.id, 'starts immediately');
  assert.equal(immediate.prompt, 'starts immediately');
  await until(() => server.orch.thread(root.id).length === 2, 'immediate run');
  await finish(server.orch.thread(root.id).at(-1)!.id);
  assert.deepEqual(server.orch.thread(root.id).map((r) => r.prompt), ['slow and removable', 'starts immediately']);
  model.mode.value = 'native';
});

test('failed and stopped runs pause, preserve order, and resume; deleting a thread clears its queue', async () => {
  const broken = await begin('SLOWCRASH', 'codex');
  const one = await queue(broken.id, 'one');
  const two = await queue(broken.id, 'two');
  await finish(broken.id);
  let state = await api.get<any>('/api/state');
  assert.equal(state.queue.paused[broken.id].reason, 'failed');
  assert.deepEqual(state.queue.items.map((i: any) => i.prompt), ['one', 'two']);
  await api.post('/api/queue/resume', { threadId: broken.id });
  await until(() => server.orch.thread(broken.id).length >= 2, 'resumed first item');
  await finish(server.orch.thread(broken.id).at(-1)!.id);
  await until(() => server.orch.thread(broken.id).length >= 3, 'second item');
  await finish(server.orch.thread(broken.id).at(-1)!.id);
  assert.deepEqual(server.orch.thread(broken.id).map((r) => r.prompt), ['SLOWCRASH', 'one', 'two']);

  const stopping = await begin('HANG', 'codex');
  const pending = await queue(stopping.id, 'kept');
  await api.post(`/api/tasks/${stopping.id}/cancel`);
  state = await api.get<any>('/api/state');
  assert.equal(state.queue.paused[stopping.id].reason, 'stopped');
  await api.call('DELETE', `/api/threads/${stopping.id}`);
  state = await api.get<any>('/api/state');
  assert.ok(!state.queue.items.some((i: any) => i.id === pending.id));
  assert.equal(state.queue.paused[stopping.id], undefined);
  assert.equal(one.threadId, broken.id);
  assert.equal(two.threadId, broken.id);
});

test('permissions are checked again at start and block without dropping the item', async () => {
  await api.call('PATCH', '/api/config', { allow: { full: true } });
  model.mode.value = 'slow';
  const root = await begin('slow before permission change');
  const item = await queue(root.id, 'requires full', { agent: 'codex', full: true });
  await api.call('PATCH', '/api/config', { allow: { full: false } });
  await finish(root.id);
  const state = await api.get<any>('/api/state');
  assert.equal(state.queue.paused[root.id].reason, 'blocked');
  assert.match(state.queue.paused[root.id].error, /not allowed full access/);
  assert.equal(state.queue.items.find((i: any) => i.id === item.id).prompt, 'requires full');
  await api.call('PATCH', '/api/config', { allow: { full: true } });
  await api.post('/api/queue/resume', { threadId: root.id });
  await until(() => server.orch.thread(root.id).length === 2, 'permission-enabled resume');
  await finish(server.orch.thread(root.id).at(-1)!.id);
  await api.call('PATCH', '/api/config', { allow: { full: false } });
  model.mode.value = 'native';
});

test('different conversations advance independently', async () => {
  model.mode.value = 'slow';
  const a = await begin('conversation A');
  const b = await begin('conversation B');
  await queue(a.id, 'A next');
  await queue(b.id, 'B next');
  await finish(a.id);
  await finish(b.id);
  await until(() => server.orch.thread(a.id).length === 2 && server.orch.thread(b.id).length === 2, 'both independent queues');
  await finish(server.orch.thread(a.id).at(-1)!.id);
  await finish(server.orch.thread(b.id).at(-1)!.id);
  assert.deepEqual(server.orch.thread(a.id).map((r) => r.prompt), ['conversation A', 'A next']);
  assert.deepEqual(server.orch.thread(b.id).map((r) => r.prompt), ['conversation B', 'B next']);
  model.mode.value = 'native';
});

test('queued prompts persist only with saveContent and restart as paused in order', async () => {
  const root = await begin('HANG', 'codex');
  const one = await queue(root.id, 'persist one');
  const two = await queue(root.id, 'persist two');
  // Stop leaves messages held. Shutdown must not begin either queued message.
  const beforeCloseCount = server.orch.thread(root.id).length;
  await server.close();
  const { DatabaseSync } = await import('node:sqlite');
  const check = new DatabaseSync(join(process.env.RINFORZO_HOME!, 'rinforzo.sqlite'));
  assert.equal(check.prepare("SELECT count(*) AS n FROM tasks WHERE id = root_id AND json_extract(view, '$.threadId') = ?").get(root.id)!.n, beforeCloseCount, 'shutdown starts no queued prompt');
  assert.deepEqual(check.prepare('SELECT id FROM queue_items ORDER BY position').all().map((r: any) => r.id), [one.id, two.id]);
  check.close();
  const { startServer } = await import('../src/server.ts');
  server = await startServer({ port: 0 });
  api = new Client(`http://127.0.0.1:${server.port}`);
  const restarted = await api.get<any>('/api/state');
  assert.equal(restarted.queue.paused[root.id].reason, 'restarted');
  assert.deepEqual(restarted.queue.items.map((i: any) => i.prompt), ['persist one', 'persist two']);
  await api.post('/api/queue/resume', { threadId: root.id });
  await until(() => server.orch.thread(root.id).length >= 2, 'restart resume');
  await finish(server.orch.thread(root.id).at(-1)!.id);
  await until(() => server.orch.thread(root.id).length >= 3, 'restart second item');
  await finish(server.orch.thread(root.id).at(-1)!.id);
  assert.deepEqual(server.orch.thread(root.id).map((r) => r.prompt), ['HANG', 'persist one', 'persist two']);

  await api.call('PATCH', '/api/config', { saveContent: false });
  const idle = await begin('no-save root');
  await queue(idle.id, 'DO-NOT-PERSIST');
  const { DatabaseSync: DB } = await import('node:sqlite');
  const db = new DB(join(process.env.RINFORZO_HOME!, 'rinforzo.sqlite'));
  assert.equal(db.prepare('SELECT count(*) AS n FROM queue_items').get()!.n, 0);
  db.close();
});


test('Stop crossing the instant a continuation starts stops the new turn and pauses later items', async () => {
  model.mode.value = 'slow';
  const root = await begin('slow stop race');
  await queue(root.id, 'next');
  const later = await queue(root.id, 'later');
  await finish(root.id);
  await until(() => server.orch.thread(root.id).length === 2 && server.orch.thread(root.id).at(-1)!.state === 'running', 'automatic continuation');
  await api.post(`/api/tasks/${root.id}/cancel`);
  await finish(server.orch.thread(root.id).at(-1)!.id);
  const state = await api.get<any>('/api/state');
  assert.equal(state.queue.paused[root.id].reason, 'stopped');
  assert.equal(state.queue.items[0].id, later.id);
  model.mode.value = 'native';
});

test('worker progress includes activity and quiet waits return once without stopping the worker', async () => {
  (server.orch as any).quietAfter = { cloud: 25, local: 50 };
  const notes: any[] = [];
  const unsub = server.orch.subscribe((m) => { if (m.type === 'event' && m.event.kind === 'note') notes.push(m); });
  const root = await api.post<TaskView>('/api/runs', {
    mode: 'team', agent: 'claude', team: ['codex'],
    prompt: 'Do it <<[{"agent":"codex","task":"HANG"}]>>',
  });
  await until(() => server.orch.children(root.id).some((t) => t.state === 'running'), 'worker running');
  const worker = server.orch.children(root.id)[0]!;
  const progress = server.orch.taskProgress(root.id)[0]!;
  assert.equal(progress.task_id, worker.id);
  assert.equal(progress.state, 'running');
  assert.equal(typeof progress.seconds_running, 'number');
  assert.equal(typeof progress.seconds_since_activity, 'number');
  assert.equal(typeof progress.last_step, 'string');
  assert.equal(typeof progress.tool_calls, 'number');
  const live = (server.orch as any).live.get(worker.id);
  live.lastActivity = Date.now() - 100;
  const first = await server.orch.waitForTasks(root.id, [worker.id], 1000);
  assert.equal(first.quiet, true);
  assert.equal(worker.state, 'running', 'quiet detection never stops a worker');
  const second = await server.orch.waitForTasks(root.id, [worker.id], 40);
  assert.equal(second.quiet, false, 'the same silence does not trigger repeatedly');
  assert.equal(notes.length, 1);
  unsub();
  await server.orch.cancel(root.id);
});

test('a timeout pauses queued messages as a failure', async () => {
  const root = await api.post<TaskView>('/api/runs', { mode: 'solo', agent: 'codex', timeoutMin: 0.01, prompt: 'HANG' });
  await until(() => server.orch.task(root.id)?.state === 'running', 'timed root');
  const item = await queue(root.id, 'after timeout');
  await finish(root.id);
  const state = await api.get<any>('/api/state');
  assert.equal(server.orch.task(root.id)!.state, 'timed_out');
  assert.equal(state.queue.paused[root.id].reason, 'failed');
  assert.ok(state.queue.items.some((queued: any) => queued.id === item.id));
});
