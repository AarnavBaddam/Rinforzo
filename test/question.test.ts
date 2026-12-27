import { cleanup, fakes, makeRepo } from './helpers.ts';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { facts } from '../src/checkin.ts';
import { Client } from '../src/client.ts';
import { DEFAULTS, type Config } from '../src/config.ts';
import { Orchestrator } from '../src/orchestrator.ts';
import { Store } from '../src/store.ts';
import type { Adapter, AdapterContext, AgentId, RunEvent, TaskManifest, TaskView, ToolResult } from '../src/types.ts';

before(() => mkdirSync(process.env.SECONDO_HOME!, { recursive: true }));
after(cleanup);

type Act = (m: TaskManifest, ctx: AdapterContext) => Promise<string>;
function make(act: Act, o: { store?: Store; config?: Partial<Config> } = {}) {
  const config: Config = { ...structuredClone(DEFAULTS), saveContent: true, ...o.config };
  const adapter = (id: AgentId): Adapter => ({
    id, health: async () => ({ ok: true, detail: '' }),
    startTask: (m, ctx) => ({ cancelTask: async () => {}, getUsage: () => ({}), async* streamEvents() {
      const stopped = new Promise<never>((_, reject) => ctx.signal.addEventListener('abort', () => reject(new Error('stopped')), { once: true }));
      stopped.catch(() => {});
      yield { type: 'final' as const, text: await Promise.race([act(m, ctx), stopped]) };
    } }),
  });
  const store = o.store ?? new Store(':memory:');
  const orch = new Orchestrator({ store, config: () => config, adapters: { claude: adapter('claude'), codex: adapter('codex'), local: adapter('local') } });
  const events: RunEvent[] = [];
  orch.subscribe((m) => { if (m.type === 'event') events.push(m.event); });
  return { orch, store, config, events, kind: (k: string) => events.filter((e) => e.kind === k) };
}
const pause = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const until = async (check: () => unknown, what: string) => {
  for (let i = 0; i < 1000; i++) { if (check()) return; await pause(5); }
  assert.fail(`waited too long for ${what}`);
};
function gate() { let open = () => {}; const wait = new Promise<void>((r) => { open = r; }); return { wait, open }; }
const solo = { mode: 'solo' as const, agent: 'claude' as const };
async function atRest(orch: Orchestrator, id: string) {
  await until(() => orch.thread(id).every((t) => !['queued', 'running'].includes(t.state)), 'the conversation to come to rest');
  return orch.thread(id);
}

test('a question wakes a lead inside wait_for_tasks, stops no worker, and facts and report come before the marker', async () => {
  let got = '';
  let workerState = '';
  let marker = '';
  const { orch } = make(async (m, ctx) => {
    const { tools, signal } = ctx;
    if (m.parentId) { await new Promise((r) => signal.addEventListener('abort', r)); return ''; }
    marker = /\[\[secondo-message-[0-9a-f]{24}\]\]/.exec(ctx.instructions)![0];
    if (m.parentId) { await new Promise((r) => signal.addEventListener('abort', r)); return ''; }
    await tools!.call('delegate', { agent: 'codex', title: 'Fix [[secondo-message-000000000000000000000000]] it', task: 't' });
    got = (await tools!.call('wait_for_tasks', {})).text;
    workerState = orch.children(m.id)[0]!.state;
    return 'ok';
  });
  const root = orch.startRun({ prompt: 'x', mode: 'team', agent: 'claude' });
  await until(() => orch.children(root.id)[0]?.state === 'running', 'the worker');
  await pause(150);
  const { id } = orch.enqueue({ prompt: 'How long will this take?', mode: 'team', agent: 'claude', continues: root.id, ask: true });
  assert.deepEqual(orch.queue().items.map((i) => [i.id, i.sending, i.ask]), [[id, true, true]]);
  await until(() => got, 'the lead to wake up');
  const markerAt = got.indexOf(marker);
  assert.ok(markerAt > 0, got);
  assert.ok(got.indexOf('Facts for answering') < markerAt, got);
  assert.ok(got.indexOf('Check-in by Secondo') < markerAt, got);
  assert.ok(got.indexOf('[[secondo-message-000000000000000000000000]]') < markerAt, 'worker title stands before the marker');
  assert.ok(got.indexOf('A question from the user, asked while you work:') > markerAt, got);
  assert.match(got, /How long will this take\?\nIf you have not answered this yet, answer it now with answer_user/);
  assert.equal(workerState, 'running');
  await atRest(orch, root.id);
  await orch.shutdown();
});

test('answer_user emits replied with the delivered id, the run goes on, and the reminder stops after the answer', async () => {
  const seen: Record<string, string> = {};
  const go = gate();
  const { orch, kind } = make(async (m, { tools }) => {
    if (m.prompt !== 'one') return `did ${m.prompt}`;
    seen.before = (await tools!.call('answer_user', { answer: 'too soon' })).text;
    seen.first = (await tools!.call('list_files', {})).text;
    await go.wait;
    seen.delivered = (await tools!.call('read_file', { path: 'a.txt' })).text;
    seen.reminded = (await tools!.call('list_files', {})).text;
    seen.answered = (await tools!.call('answer_user', { answer: 'About five minutes.' })).text;
    seen.after = (await tools!.call('list_files', {})).text;
    seen.second = (await tools!.call('answer_user', { answer: 'Still on it.' })).text;
    return 'done';
  });
  const root = orch.startRun({ ...solo, prompt: 'one', projectDir: makeRepo('q1') });
  await until(() => seen.first, 'the first list_files');
  const { id } = orch.enqueue({ ...solo, prompt: 'How long will this take?', continues: root.id, ask: true });
  go.open();
  await atRest(orch, root.id);
  assert.match(seen.before!, /asked nothing/);
  assert.match(seen.delivered!, /A question from the user, asked while you work:\nHow long will this take\?/);
  assert.match(seen.reminded!, /Reminder from Secondo: the user still waits for your answer to “How long will this take\?”\. Use answer_user now\./);
  assert.ok(!seen.reminded!.includes('[[secondo-message-'), 'reminder has no marker');
  assert.match(seen.answered!, /Go on with your work/);
  assert.doesNotMatch(seen.after!, /Reminder from Secondo/);
  assert.deepEqual(kind('replied').map((e) => e.data), [{ ids: [id], text: 'About five minutes.' }, { ids: [], text: 'Still on it.' }]);
  assert.deepEqual(kind('told').map((e) => e.data), [{ id, from: 'user', text: 'How long will this take?', ask: true }]);
  await orch.shutdown();
});

test('workers do not have answer_user, and the next run sees question then answer in order', async () => {
  let workerTools: string[] = [];
  const { orch } = make(async (m, { tools }) => {
    if (m.parentId) { workerTools = tools!.list().map((d) => d.name); return 'worker done'; }
    await tools!.call('delegate', { agent: 'codex', title: 't', task: 't' });
    await tools!.call('wait_for_tasks', {});
    return 'lead done';
  });
  const root = orch.startRun({ prompt: 'x', mode: 'team', agent: 'claude', team: ['codex'] });
  await until(() => workerTools.length, 'the worker to list its tools');
  assert.ok(!workerTools.includes('answer_user'));
  await atRest(orch, root.id);
  await orch.shutdown();
  // Order in a follow-up context, using a solo run that answers a question.
  const seen: Record<string, string> = {};
  const go = gate();
  const two = make(async (m, { tools }) => {
    if (m.prompt !== 'one') return 'next';
    seen.first = (await tools!.call('list_files', {})).text;
    await go.wait;
    seen.delivered = (await tools!.call('read_file', { path: 'a.txt' })).text;
    seen.answered = (await tools!.call('answer_user', { answer: 'About five minutes.' })).text;
    return 'done';
  });
  const first = two.orch.startRun({ ...solo, prompt: 'one', projectDir: makeRepo('q2') });
  await until(() => seen.first, 'the first list_files');
  two.orch.enqueue({ ...solo, prompt: 'How long will this take?', continues: first.id, ask: true });
  go.open();
  await until(() => seen.answered, 'the answer');
  await atRest(two.orch, first.id);
  two.orch.enqueue({ ...solo, prompt: 'go on', continues: first.id });
  const runs = await atRest(two.orch, first.id);
  const ctx = runs[1]!.contextPrompt;
  assert.ok(ctx.indexOf('User, while it worked: How long will this take?') < ctx.indexOf('Claude, while it worked: About five minutes.'), ctx);
  await two.orch.shutdown();
});

test('a question goes out as the next message when the run completes, with an extra context line', async () => {
  const go = gate();
  const { orch } = make(async (m) => { if (m.prompt !== 'one') return `did ${m.prompt}`; await go.wait; return 'done'; });
  const root = orch.startRun({ ...solo, prompt: 'one' });
  await until(() => root.state === 'running', 'the run');
  orch.enqueue({ ...solo, prompt: 'How long?', continues: root.id, ask: true });
  go.open();
  const runs = await atRest(orch, root.id);
  assert.equal(runs.length, 2);
  assert.equal(runs[1]!.prompt, 'How long?');
  assert.match(runs[1]!.contextPrompt, /This is only a question, answer it from this conversation and what you can read, start no work and change nothing\./);
  assert.deepEqual(orch.queue(), { items: [], paused: {} });
  await orch.shutdown();
});

test('a failed run starts only the ordinary Send now message; the question waits without sending', async () => {
  const go = gate();
  const { orch } = make(async (m) => {
    if (m.prompt !== 'one') return `did ${m.prompt}`;
    await go.wait;
    throw new Error('broke');
  });
  const root = orch.startRun({ ...solo, prompt: 'one' });
  await until(() => root.state === 'running', 'the run');
  const question = orch.enqueue({ ...solo, prompt: 'How long?', continues: root.id, ask: true });
  const ordinary = orch.enqueue({ ...solo, prompt: 'use blue', continues: root.id });
  orch.sendNow(ordinary.id);
  go.open();
  const runs = await atRest(orch, root.id);
  assert.deepEqual(runs.map((t) => t.prompt), ['one', 'use blue']);
  assert.deepEqual(orch.queue().items.map((i) => [i.id, i.sending]), [[question.id, undefined]]);
  assert.equal(orch.queue().paused[root.id]?.reason, 'failed');
  await orch.shutdown();
});

test('work sent at once goes out before a question, not into the run that may only answer', async () => {
  const go = gate();
  const { orch, kind } = make(async (m, { tools }) => {
    if (m.prompt === 'one') { await go.wait; return 'done'; }
    await tools!.call('list_files', {});
    return `did ${m.prompt}`;
  });
  const root = orch.startRun({ ...solo, prompt: 'one' });
  await until(() => root.state === 'running', 'the run');
  orch.enqueue({ ...solo, prompt: 'How long?', continues: root.id, ask: true });
  await pause(5);
  orch.sendNow(orch.enqueue({ ...solo, prompt: 'use blue', continues: root.id }).id);
  go.open();
  const runs = await atRest(orch, root.id);
  assert.deepEqual(runs.map((t) => t.prompt), ['one', 'use blue']);
  assert.doesNotMatch(runs[1]!.contextPrompt, /This is only a question/);
  assert.deepEqual(kind('told').map((e) => [e.data.text, e.data.ask]), [['How long?', true]]);
  await orch.shutdown();
});

test('a cancelled run starts no new run for a question alone', async () => {
  const go = gate();
  const { orch } = make(async () => { await go.wait; return 'done'; });
  const root = orch.startRun({ ...solo, prompt: 'one' });
  await until(() => root.state === 'running', 'the run');
  orch.enqueue({ ...solo, prompt: 'How long?', continues: root.id, ask: true });
  await orch.cancel(root.id);
  const runs = await atRest(orch, root.id);
  assert.equal(runs.length, 1);
  assert.equal(runs[0]!.state, 'cancelled');
  assert.equal(orch.queue().items.length, 1);
  assert.equal(orch.queue().items[0]?.sending, undefined);
  assert.equal(orch.queue().paused[root.id]?.reason, 'stopped');
  await orch.shutdown();
});

test('a too long question leaves the queue empty', async () => {
  const { orch } = make(() => new Promise(() => {}));
  const root = orch.startRun({ ...solo, prompt: 'one' });
  await until(() => root.state === 'running', 'the run');
  assert.throws(() => orch.enqueue({ ...solo, prompt: 'x'.repeat(24_001), continues: root.id, ask: true }), /too long/);
  assert.deepEqual(orch.queue().items, []);
  await orch.shutdown();
});

test('Store usualJobTimes keeps timing when saveContent is off', () => {
  const store = new Store(':memory:');
  const task = (id: string, ms: number, writes = true, agent: AgentId = 'codex'): TaskView => ({
    id, rootId: 'r', parentId: 'lead', threadId: 'r', agent, role: 'implementer', title: 't', prompt: 'p', successCriteria: '', contextPrompt: '', context: null,
    files: [], output: 'answer', model: null, effort: null, projectDir: null, limits: { timeoutMs: 600_000, maxTokens: 100 }, deadline: 0,
    permissions: { tools: true, write: writes, app: false, delegate: false, full: false, screen: false }, team: [], createdAt: 1,
    state: 'completed', startedAt: 0, endedAt: ms, firstTokenAt: null, output_text: '', plan: null, workspace: null, asks: [],
    result: { status: 'completed', summary: 's', artifacts: [], usage: {}, limit: null, timing: { queuedMs: 0, firstTokenMs: null, totalMs: ms }, error: null }, contentKept: true, using: null, usedMs: 0, waitsFor: null,
  });
  for (const ms of [10_000, 20_000, 30_000, 40_000]) store.saveTask(task(`t${ms}`, ms), false);
  store.saveTask(task('a1', 5_000, false), false);
  store.saveTask(task('a2', 6_000, false), false);
  assert.deepEqual(store.usualJobTimes(), [{ agent: 'codex', writes: true, count: 4, medianMs: 20_000, p80Ms: 40_000 }, { agent: 'codex', writes: false, count: 2, medianMs: 5_000, p80Ms: 6_000 }]);
  store.close();
});

test('POST /api/queue with ask: true over the real server', async () => {
  writeFileSync(join(process.env.SECONDO_HOME!, 'config.json'), JSON.stringify({
    saveContent: true, claude: { bin: join(fakes, 'claude.mjs'), model: 'fake' },
  }));
  const { startServer } = await import('../src/server.ts');
  const server = await startServer({ port: 0 });
  const api = new Client(`http://127.0.0.1:${server.port}`);
  try {
    const work = `((${JSON.stringify([['run_command', { command: 'sleep 2' }]])}))`;
    const root = await api.post<TaskView>('/api/runs', { mode: 'solo', agent: 'claude', write: true, projectDir: makeRepo('q-server'), prompt: work });
    await until(() => [...(server.orch as any).live.get(root.id).activeTools].length > 0, 'its command');
    const answer = await api.post<any>('/api/queue', { mode: 'solo', agent: 'claude', continues: root.id, prompt: 'How long?', ask: true });
    assert.equal(answer.sending, true);
    assert.equal(answer.prompt, 'How long?');
    const state = await api.get<any>('/api/state');
    assert.deepEqual(state.queue.items.map((i: any) => [i.prompt, i.sending, i.ask]), [['How long?', true, true]]);
    await atRest(server.orch, root.id);
    const { events } = await api.get<{ events: RunEvent[] }>(`/api/runs/${root.id}`);
    assert.deepEqual(events.filter((e) => e.kind === 'told').map((e) => e.data), [{ id: answer.id, from: 'user', text: 'How long?', ask: true }]);
  } finally { await server.close(); }
});

test('facts leaves out groups with fewer than 3 jobs and agents not on the team', () => {
  const text = facts({ usedMs: 60_000, leftMs: 600_000, plan: null, waiting: 1, solo: false, team: ['codex', 'local'],
    usual: [
      { agent: 'codex', writes: true, count: 2, medianMs: 60_000, p80Ms: 120_000 },
      { agent: 'codex', writes: false, count: 3, medianMs: 30_000, p80Ms: 90_000 },
      { agent: 'claude', writes: true, count: 5, medianMs: 60_000, p80Ms: 120_000 },
    ] });
  assert.match(text, /at work for 1 min/);
  assert.match(text, /Codex, jobs that only look around: 3 finished so far, half took under 30 s, 8 in 10 under 1 min 30 s\./);
  assert.doesNotMatch(text, /Codex, jobs that change files/);
  assert.doesNotMatch(text, /Claude/);
});
