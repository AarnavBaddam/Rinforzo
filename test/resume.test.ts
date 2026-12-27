import { cleanup, scratch } from './helpers.ts';
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { DEFAULTS, dataDir, loadConfig, saveConfig, type Config } from '../src/config.ts';
import { privatePath } from '../src/files.ts';
import { limitIn } from '../src/limits.ts';
import { Orchestrator } from '../src/orchestrator.ts';
import { instructions } from '../src/prompt.ts';
import { Store } from '../src/store.ts';
import type { Adapter, AdapterContext, AgentId, TaskManifest, TaskView } from '../src/types.ts';

before(() => mkdirSync(process.env.RINFORZO_HOME!, { recursive: true }));
after(cleanup);

const MIN = 60_000;
const HIT = 'You\'ve hit your 5-hour limit · resets 11:30pm (America/Chicago)';
type Act = (m: TaskManifest, ctx: AdapterContext) => Promise<string>;
/** An orchestrator whose agents do what `act` says: answer with its text, or fail with its error. */
function make(act: Act, o: { store?: Store; config?: Partial<Config>; resetsAt?: () => number | null } = {}) {
  const config: Config = { ...structuredClone(DEFAULTS), saveContent: true, ...o.config };
  const adapter = (id: AgentId): Adapter => ({
    id, health: async () => ({ ok: true, detail: '' }),
    startTask: (m, ctx) => ({ cancelTask: async () => {}, getUsage: () => ({}), async* streamEvents() { yield { type: 'final' as const, text: await act(m, ctx) }; } }),
  });
  const store = o.store ?? new Store(':memory:');
  const orch = new Orchestrator({ store, config: () => config, adapters: { claude: adapter('claude'), codex: adapter('codex'), local: adapter('local') }, resetsAt: o.resetsAt });
  return { orch, store, config };
}
const settle = async (orch: Orchestrator, view: TaskView) => { await orch.wait([view.id], 5000); return orch.task(view.id)!; };

test('the time in an error about a limit is read, whoever wrote it', () => {
  const now = new Date(2026, 11, 26, 20, 0).getTime();
  const at = (text: string) => limitIn(text, now)?.resetsAt;
  assert.equal(at(HIT), new Date(2026, 11, 26, 23, 30).getTime());
  assert.equal(at('You’ve hit your weekly limit · resets Dec 31 at 4am (America/Chicago)'), new Date(2026, 11, 31, 4).getTime());
  assert.equal(at('You\'ve hit your usage limit. Upgrade to Plus, or try again in 2 days 3 hours 5 minutes.'), now + ((2 * 24 + 3) * 60 + 5) * MIN);
  assert.equal(at('You\'ve hit your usage limit. Try again at Dec 30th, 2026 3:05 PM.'), new Date(2026, 11, 30, 15, 5).getTime());
  assert.equal(at('usage limit reached'), null, 'a limit, at a time nobody told');
  for (const other of ['The local model used its whole token limit before answering.', 'Stopped at its time limit.', 'boom', null]) assert.equal(limitIn(other, now), null, String(other));
});

test('a run that hit a limit goes on after the reset, once, the way it was sent, and knows how far it got', async () => {
  const asked: TaskManifest[] = [];
  const { orch } = make(async (m, { tools }) => {
    asked.push(m);
    if (asked.length > 1) return 'finished';
    await tools!.call('submit_plan', { summary: 's', steps: ['look', 'build'] });
    await tools!.call('finish_step', { step: 1 });
    throw new Error(HIT);
  });
  const first = await settle(orch, orch.startRun({ prompt: 'build the thing', agent: 'claude', mode: 'team', team: ['local'], effort: 'high', efforts: { local: 'low' }, model: 'claude-opus-5-6' }));
  assert.deepEqual(first.plan!.done, [0]);
  const { resetsAt } = first.result!.limit!;
  orch.resumeRested(resetsAt! - MIN);
  assert.equal(orch.thread(first.id).length, 1, 'not before its time');
  orch.resumeRested(resetsAt! + 2 * MIN);
  orch.resumeRested(resetsAt! + 3 * MIN);
  const [, next, more] = orch.thread(first.id);
  assert.equal(more, undefined, 'only once');
  await settle(orch, next!);
  const m = asked[1]!;
  assert.deepEqual([m.auto, m.agent, m.role, m.team, m.effort, m.efforts, m.model], [true, 'claude', 'lead', ['local'], 'high', { local: 'low' }, 'claude-opus-5-6']);
  assert.match(m.context, /User: build the thing/);
  assert.match(m.context, /- \[x\] look\n- \[ \] build/);
  await orch.shutdown();
});

test('it stays put when the user says so, goes on another way, or turned it off', async () => {
  let fail = true;
  const { orch, config } = make(async () => { if (fail) throw new Error(HIT); return 'ok'; });
  const late = (t: TaskView) => t.result!.limit!.resetsAt! + 2 * MIN;
  const a = await settle(orch, orch.startRun({ prompt: 'a', mode: 'solo', agent: 'claude' }));
  orch.setResume(a.id, false);
  orch.resumeRested(late(a));
  assert.equal(orch.thread(a.id).length, 1);
  orch.setResume(a.id, true);
  fail = false;
  await settle(orch, orch.startRun({ prompt: 'go on with codex', mode: 'solo', agent: 'codex', continues: a.id }));
  orch.resumeRested(late(a));
  assert.equal(orch.thread(a.id).length, 2, 'the user went on in another way');
  assert.throws(() => orch.setResume(a.id, true), /gone on already/);
  fail = true;
  config.autoContinue = false;
  const b = await settle(orch, orch.startRun({ prompt: 'b', mode: 'solo', agent: 'claude' }));
  assert.equal(b.result!.limit!.resume, undefined);
  orch.resumeRested(late(b));
  assert.equal(orch.thread(b.id).length, 1);
  await orch.shutdown();
});

test('it waits for the plan\'s own time, gives up after hitting limits again and again, and never starts from ordinary failures', async () => {
  let known: number | null = null;
  const { orch } = make(async (m) => { throw new Error(m.prompt === 'plain' ? 'boom' : 'usage limit reached'); }, { resetsAt: () => known });
  const plain = await settle(orch, orch.startRun({ prompt: 'plain', mode: 'solo', agent: 'codex' }));
  assert.equal(plain.result!.limit, null);
  const first = await settle(orch, orch.startRun({ prompt: 'x', mode: 'solo', agent: 'codex' }));
  assert.equal(first.result!.limit!.resetsAt, null);
  known = Date.now() + 100 * MIN;
  orch.resumeRested(Date.now() + 61 * MIN);
  assert.equal(orch.task(first.id)!.result!.limit!.resetsAt, known, 'told by the plan later on');
  assert.equal(orch.thread(first.id).length, 1);
  for (let i = 0; i < 10; i++) {
    orch.resumeRested(Date.now() + 102 * MIN);
    for (const t of orch.thread(first.id)) await settle(orch, t);
  }
  assert.equal(orch.thread(first.id).length, 6);
  await orch.shutdown();
});

test('messages that wait hold on for the reset, and go out after the run that goes on', async () => {
  let n = 0;
  const { orch } = make(async (m) => { n++; if (n === 1) { await new Promise((r) => setTimeout(r, 60)); throw new Error(HIT); } return `did ${m.prompt.slice(0, 4)}`; });
  const first = orch.startRun({ prompt: 'one', mode: 'solo', agent: 'claude' });
  orch.enqueue({ prompt: 'two', mode: 'solo', agent: 'claude', continues: first.id });
  const done = await settle(orch, first);
  assert.deepEqual(orch.queue().paused[first.id], { reason: 'limit' });
  orch.resumeRested(done.result!.limit!.resetsAt! + 2 * MIN);
  for (let i = 0; i < 100 && orch.thread(first.id).length < 3; i++) await new Promise((r) => setTimeout(r, 10));
  const thread = orch.thread(first.id);
  assert.deepEqual(thread.map((t) => [t.auto ?? false, t.prompt.slice(0, 3)]), [[false, 'one'], [true, 'The'], [false, 'two']]);
  assert.deepEqual(orch.queue(), { items: [], paused: {} });
  await orch.shutdown();
});

test('it still goes on after a restart, but not days later, and not without what was said', async () => {
  const path = join(scratch, 'resume.sqlite');
  const one = make(async () => { throw new Error(HIT); }, { store: new Store(path) });
  const kept = await settle(one.orch, one.orch.startRun({ prompt: 'kept', mode: 'solo', agent: 'claude' }));
  const old = await settle(one.orch, one.orch.startRun({ prompt: 'old', mode: 'solo', agent: 'claude' }));
  one.config.saveContent = false;
  const gone = await settle(one.orch, one.orch.startRun({ prompt: 'gone', mode: 'solo', agent: 'claude' }));
  await one.orch.shutdown();
  const at = kept.result!.limit!.resetsAt!;
  old.result!.limit!.resetsAt = at - 48 * 60 * MIN;
  one.store.saveTask(old, true);
  const two = make(async () => 'ok', { store: one.store });
  two.orch.resumeRested(at + 2 * MIN);
  assert.deepEqual([kept, old, gone].map((t) => two.orch.thread(t.id).length), [2, 1, 1]);
  await two.orch.shutdown();
});

test('a lead crosses steps off, and hears when the one that should do the most has nothing to do', async () => {
  const said: any[] = [];
  const { orch } = make(async (m, { tools }) => {
    if (m.parentId) return 'done';
    const call = async (name: string, args: object = {}) => { const r = await tools!.call(name, args); said.push(r.ok && r.text.startsWith('{') ? JSON.parse(r.text) : r.text); };
    await call('finish_step', { step: 1 });
    await call('submit_plan', { summary: 's', steps: ['one', 'two'] });
    await call('delegate', { agent: 'codex', title: 't', task: 't' });
    await call('delegate', { agent: 'local', title: 't', task: 't' });
    await call('finish_step', { step: 2 });
    await call('finish_step', { step: 3 });
    await call('wait_for_tasks');
    return 'all done';
  });
  const root = await settle(orch, orch.startRun({ prompt: 'x', mode: 'team', agent: 'claude' }));
  assert.match(said[0], /no plan yet/);
  assert.match(said[2].idle, /Local model/);
  assert.equal(said[3].idle, undefined, 'it is at work now');
  assert.deepEqual(said[3].open_steps, ['1. one', '2. two']);
  assert.match(said[4], /1 to go/);
  assert.match(said[5], /steps 1 to 2/);
  assert.deepEqual(said[6].open_steps, ['1. one']);
  assert.deepEqual(root.plan, { summary: 's', steps: ['one', 'two'], done: [1] });
  await orch.shutdown();
});

test('the shares from Settings reach the lead, and only among those on the team', () => {
  const m = { agent: 'claude', prompt: '', files: [], projectDir: null, parentId: null, team: ['local', 'codex'], permissions: { tools: true, write: false, app: false, delegate: true, full: false, screen: false } } as unknown as TaskManifest;
  const told = (workload: Config['workload']) => instructions(m, { commands: 'sandboxed', web: true, workload });
  const text = told({ claude: 'less', codex: 'less', local: 'more' });
  assert.match(text, /Most of it goes to: local\./);
  assert.match(text, /As little as possible goes to: codex\./);
  assert.match(text, /You do not write the code yourself/);
  assert.match(text, /Review every change before you accept it/);
  const even = told({ claude: 'more', codex: 'normal', local: 'normal' });
  assert.doesNotMatch(even, /wants the work shared|SHARES/);
  assert.throws(() => saveConfig(loadConfig(), { workload: { local: 'everything' } }), /workload\.local must be one of/);
});

test('a lead has no way to change a file or run a command, even with full access, and its helper has', async () => {
  const had: Record<string, string[]> = {};
  const { orch } = make(async (m, { tools }) => {
    had[m.role] = tools!.list().map((d) => d.name);
    if (!m.parentId) { await tools!.call('delegate', { agent: 'local', title: 't', task: 't' }); await tools!.call('wait_for_tasks', {}); }
    return 'ok';
  }, { config: { allow: { full: true, screen: false } } });
  await settle(orch, orch.startRun({ prompt: 'x', mode: 'team', agent: 'claude', full: true }));
  const changes = ['write_file', 'edit_file', 'delete_file', 'run_command'];
  assert.deepEqual(changes.filter((n) => had.lead!.includes(n)), []);
  assert.deepEqual(changes.filter((n) => had.implementer!.includes(n)), changes);
  await orch.shutdown();
});

test('one lead: claude does not hire claude by default, does with leadHelps, keeps a lone claude, and a local lead keeps local', async () => {
  const { orch } = make(async () => 'ok');
  assert.deepEqual(orch.startRun({ prompt: 'x', mode: 'team', agent: 'claude' }).team, ['codex', 'local']);
  assert.deepEqual(orch.startRun({ prompt: 'x', mode: 'team', agent: 'claude', team: ['claude'] }).team, ['claude']);
  assert.deepEqual(orch.startRun({ prompt: 'x', mode: 'team', agent: 'claude', team: [] }).team, ['claude']);
  assert.deepEqual(orch.startRun({ prompt: 'x', mode: 'team', agent: 'codex', team: [] }).team, ['codex']);
  assert.deepEqual(orch.startRun({ prompt: 'x', mode: 'team', agent: 'local' }).team, ['claude', 'codex', 'local']);
  assert.deepEqual(orch.startRun({ prompt: 'x', mode: 'solo', agent: 'claude' }).team, []);
  await orch.shutdown();
  const helps = make(async () => 'ok', { config: { leadHelps: true } });
  assert.deepEqual(helps.orch.startRun({ prompt: 'x', mode: 'team', agent: 'claude' }).team, ['claude', 'codex', 'local']);
  assert.deepEqual(helps.orch.startRun({ prompt: 'x', mode: 'team', agent: 'claude', team: ['codex'] }).team, ['claude', 'codex']);
  await helps.orch.shutdown();
  const byDefault = make(async () => 'ok');
  assert.deepEqual(byDefault.orch.startRun({ prompt: 'x', mode: 'team', agent: 'codex' }).team, ['claude', 'local']);
  await byDefault.orch.shutdown();
});

test('a writing job to codex needs why while local gets most of the work, unless local last failed, and look-only is never refused', async () => {
  const seen: any[] = [];
  const { orch } = make(async (m, { tools }) => {
    if (m.agent === 'local') throw new Error('boom');
    if (!m.parentId) {
      const call = async (name: string, args: object) => { const r = await tools!.call(name, args); seen.push(r.ok ? JSON.parse(r.text) : r.text); };
      await call('delegate', { agent: 'codex', title: 't', task: 't', write: true });
      await call('delegate', { agent: 'codex', title: 't', task: 't', write: true, why: 'Local is busy with another file.' });
      await call('delegate', { agent: 'local', title: 't', task: 't', write: true });
      await call('wait_for_tasks', {});
      await call('delegate', { agent: 'codex', title: 't', task: 't', write: true });
      await call('delegate', { agent: 'codex', title: 't', task: 't' });
      return 'done';
    }
    return 'done';
  });
  const root = await settle(orch, orch.startRun({ prompt: 'x', mode: 'team', agent: 'claude', write: true, projectDir: scratch }));
  assert.match(String(seen[0]), /Local model/);
  assert.match(String(seen[0]), /smaller pieces/);
  assert.ok(seen[1].task_id, 'works with why');
  assert.ok(seen[4].task_id, 'not refused after local failed');
  assert.ok(seen[5].task_id, 'look-only is never refused');
  assert.ok(orch.eventsOf(root.id).some((e) => e.kind === 'delegated' && e.data.why === 'Local is busy with another file.'));
  await orch.shutdown();
});

test('a look-only job for a more member in a writing run says look_only', async () => {
  const seen: any[] = [];
  const { orch } = make(async (m, { tools }) => {
    if (!m.parentId) {
      const r = await tools!.call('delegate', { agent: 'local', title: 't', task: 't' });
      seen.push(r.ok ? JSON.parse(r.text) : r.text);
      return 'done';
    }
    return 'done';
  });
  await settle(orch, orch.startRun({ prompt: 'x', mode: 'team', agent: 'claude', write: true, projectDir: scratch }));
  assert.match(seen[0].look_only, /can only read/);
  assert.match(seen[0].look_only, /make the change itself/);
  await orch.shutdown();
});

test('Rinforzo\'s own data is private, and what agents put in their copies and in TMPDIR is not', () => {
  const home = join(scratch, 'someone');
  for (const base of [join(home, '.rinforzo'), join(home, '.secondo'), dataDir()]) {
    for (const name of ['config.json', 'rinforzo.sqlite', 'undo/x', 'tmpx', 'worktrees-old/x', '']) assert.equal(privatePath(join(base, name), home), true, join(base, name));
    for (const name of ['worktrees/p/a.ts', 'tmp/run/notes.txt']) assert.equal(privatePath(join(base, name), home), false, join(base, name));
  }
  assert.equal(privatePath(join(home, '.RINFORZO/config.json'), home), true, 'capitals do not get round it');
  assert.equal(privatePath(join(home, 'LIBRARY/Mail'), home), true);
  assert.equal(privatePath(join(dataDir(), 'tmp/../config.json'), home), true);
  assert.equal(privatePath(join(home, 'code/a.ts'), home), false);
});
