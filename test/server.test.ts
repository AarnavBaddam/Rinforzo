import { cleanup, fakeModel, fakes, makeRepo, scratch } from './helpers.ts';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { Client } from '../src/client.ts';
import type { RunEvent, Metric, TaskView } from '../src/types.ts';
import type { FakeModel } from './helpers.ts';
import type { Running } from '../src/server.ts';

let model: FakeModel;
let server: Running;
let api: Client;

before(async () => {
  model = await fakeModel();
  mkdirSync(process.env.SYNOLO_HOME!, { recursive: true });
  process.env.SYNOLO_SCREEN = join(fakes, 'screen.mjs');
  writeFileSync(join(process.env.SYNOLO_HOME!, 'config.json'), JSON.stringify({
    claude: { bin: join(fakes, 'claude.mjs'), model: 'fake' }, codex: { bin: join(fakes, 'codex.mjs'), model: 'fake' },
    local: { active: 'tiny', models: [{ id: 'tiny', name: 'Tiny', url: model.url }] }, leadHelps: true,
  }));
  const { startServer } = await import('../src/server.ts');
  server = await startServer({ port: 0 });
  api = new Client(`http://127.0.0.1:${server.port}`);
});
after(async () => { await server?.close(); model?.close(); cleanup(); });

async function run(body: Record<string, unknown>): Promise<{ root: TaskView; tasks: TaskView[]; events: RunEvent[] }> {
  const { id } = await api.post<TaskView>('/api/runs', body);
  await server.orch.wait([id], 20_000);
  const r = await api.get<{ tasks: TaskView[]; events: RunEvent[] }>(`/api/runs/${id}`);
  return { root: r.tasks.find((t) => t.id === id)!, ...r };
}
const lead = (script: object[], extra = '') => `Do it ${extra} <<${JSON.stringify(script)}>>`;
/** A prompt that has a stand-in agent make these tool calls. */
const calls = (...list: [string, object][]) => `((${JSON.stringify(list)}))`;
const write = (path: string, content = 'by an agent\n') => calls(['write_file', { path, content }]);
const until = async (check: () => unknown, what: string) => {
  for (let i = 0; i < 300; i++) { if (check()) return; await new Promise((r) => setTimeout(r, 25)); }
  assert.fail(`waited too long for ${what}`);
};
const kinds = (events: RunEvent[], taskId: string) => events.filter((e) => e.taskId === taskId).map((e) => e.kind);

test('a lead delegates to every agent, in parallel, and gets their results', async () => {
  const { root, tasks, events } = await run({ prompt: lead(['local', 'codex', 'claude'].map((agent) => ({ agent, task: 'Say hi' }))) });
  assert.equal(root.state, 'completed', root.result?.error ?? '');
  assert.equal(tasks.length, 4);
  assert.ok(tasks.every((t) => t.state === 'completed'));
  assert.deepEqual(root.plan, { summary: 'Ask everyone', steps: ['ask', 'combine'] });
  const answer = JSON.parse(root.result!.summary);
  assert.equal(answer.tasks.find((t: any) => t.agent === 'local').result, 'Hello there ünï');
  assert.deepEqual(kinds(events, root.id).filter((k) => k !== 'delegated'), ['queued', 'started', 'first_token', 'message', 'plan', 'completed']);
  assert.ok(!JSON.stringify({ tasks, events }).includes('SECRET-REASONING'), 'hidden reasoning is never exposed');
  const said = (agent: string) => tasks.find((t) => t.agent === agent && t.parentId)!.output_text;
  assert.match(said('codex'), /--ignore-user-config .*--sandbox read-only .*--disable shell_tool --disable unified_exec --disable apps/);
  assert.match(said('claude'), /own tools=""/, 'Claude Code\'s own tools are off');
  assert.equal(root.result!.usage.costUsd, 0.01);
});

test('a saved OpenAI key reaches Codex, and nobody else', async () => {
  await api.call('PUT', '/api/secret/openai', { value: 'sk-not-a-real-key-0000' });
  assert.equal((await api.get<Record<string, any>>('/api/agents')).codex.plan, 'API key');
  assert.match((await run({ mode: 'solo', agent: 'codex', prompt: 'hi' })).root.output_text, /ok with a key/);
  assert.doesNotMatch((await run({ mode: 'solo', agent: 'claude', prompt: 'hi' })).root.output_text, /with a key/);
  assert.match((await api.post<any[]>('/api/limits')).find((l) => l.agent === 'codex').note, /billed by use/);
  await api.call('PUT', '/api/secret/openai', { value: '' });
  assert.doesNotMatch((await run({ mode: 'solo', agent: 'codex', prompt: 'hi' })).root.output_text, /with a key/);
});

test('what is left of each plan, as Claude Code and Codex report it', async () => {
  const [claude, codex] = await api.post<any[]>('/api/limits');
  assert.deepEqual(claude.windows.map((w: any) => [w.label, w.used, w.minutes]), [['5 hours', 0.71, 300], ['Week', 0.4, 10080]]);
  assert.deepEqual([codex.plan, codex.windows], ['ChatGPT Go', [{ id: 'primary', label: '30 days', used: 0.24, minutes: 43200, resetsAt: 1799871620000 }]]);
  await run({ mode: 'solo', agent: 'claude', prompt: 'hi' });
  const after = (await api.get<any[]>('/api/limits'))[0].windows;
  assert.deepEqual(after.map((w: any) => w.label), ['5 hours', 'Week'], 'a run reports only one of them, and the other stays');
});

test('every request counts once, with its model and its price', async () => {
  const count = async () => Object.fromEntries((await api.get<any>('/api/usage')).days.map((r: any) => [r.model, r]));
  const old = await count();
  for (const agent of ['claude', 'codex', 'local']) await run({ mode: 'solo', agent, prompt: 'hi' });
  const now = await count();
  const more = (id: string) => ['input', 'cached', 'written', 'output', 'requests'].map((k) => now[id][k] - (old[id]?.[k] ?? 0));
  assert.deepEqual(more('claude-opus-5-6'), [3, 7, 5, 9, 1]);
  assert.deepEqual(more('fake'), [6, 4, 0, 5, 1], 'the model that was asked for');
  assert.deepEqual(more('Tiny-Q4'), [80, 20, 0, 4, 1]);
  assert.equal(now.fake.usd, null, 'no price is made up');
  assert.equal(now['Tiny-Q4'].usd, 0);
  const each = (3 * 4 + 7 * 0.2 + 5 * 5 + 9 * 20) / 1e6;
  assert.ok(Math.abs(now['claude-opus-5-6'].usd - each * now['claude-opus-5-6'].requests) < 1e-9);
});

test('a saved Anthropic key reaches Claude Code, and nobody else', async () => {
  const claude = async () => (await api.get<Record<string, any>>('/api/agents')).claude;
  await api.call('PUT', '/api/secret/anthropic', { value: 'sk-ant-not-a-real-key-0000' });
  assert.match((await claude()).detail, /saved Anthropic key/);
  const config = await api.get<Record<string, unknown>>('/api/config');
  assert.equal(config.hasAnthropicKey, true);
  assert.ok(!JSON.stringify(config).includes('not-a-real-key'), 'the key itself is never sent to the page');
  const { root } = await run({ mode: 'solo', agent: 'claude', prompt: 'hi' });
  assert.match(root.output_text, /with a key/);
  await api.call('PUT', '/api/secret/anthropic', { value: '' });
  assert.doesNotMatch((await run({ mode: 'solo', agent: 'claude', prompt: 'hi' })).root.output_text, /with a key/);
  await assert.rejects(api.call('PUT', '/api/secret/other', { value: 'x'.repeat(20) }), /./);
});

test('one agent failing or timing out does not hold up the rest', async () => {
  // The limit is the user's setting now, not the lead's. The lead still asks for one; it is ignored.
  await api.call('PATCH', '/api/config', { taskTimeoutMin: 0.01 });
  const { root, tasks } = await run({ prompt: lead([
    { agent: 'codex', task: 'CRASH' }, { agent: 'codex', task: 'HANG', timeout_minutes: 0.01 }, { agent: 'codex', task: 'TURNFAIL' }, { agent: 'local', task: 'hi' },
  ]) });
  await api.call('PATCH', '/api/config', { taskTimeoutMin: 0 });
  assert.equal(root.state, 'completed');
  const by = (text: string) => tasks.find((t) => t.prompt === text)!;
  assert.equal(by('CRASH').state, 'failed');
  assert.match(by('CRASH').result!.error!, /boom: it broke/);
  assert.equal(by('HANG').state, 'timed_out');
  assert.match(by('TURNFAIL').result!.error!, /usage limit/);
  assert.equal(by('hi').state, 'completed');
});

test('delegation limits are enforced, whatever the lead asks', async () => {
  const project = makeRepo('limits', { 'a.txt': 'x', '.env': 'KEY=1' });
  const { root } = await run({ team: ['local', 'codex'], projectDir: project, prompt: lead([
    { agent: 'claude', task: 'x' }, { agent: 'codex', task: 'x', write: true }, { agent: 'local', task: 'x', files: ['../../etc/passwd'] },
    { agent: 'local', task: 'x', files: ['.env'] }, { agent: 'local', task: '' },
  ]) });
  const replies = JSON.parse(root.result!.summary).replies;
  assert.equal(replies[0].error, false, 'claude is on the team with leadHelps');
  assert.ok(replies.slice(1).every((r: any) => r.error));
  for (const [i, why] of [/not allowed code changes/, /does not exist|outside/, /secret/, /empty/].entries()) assert.match(replies[i + 1].text, why);
});

test('writers get separate worktrees, clashes are reported, and only the user applies or discards a change', async () => {
  const project = makeRepo('writers');
  const { tasks, events } = await run({ write: true, projectDir: project, prompt: lead([
    { agent: 'codex', task: write('a.txt', 'one\nby codex\n'), write: true, why: 'Local is busy with the third file.' }, { agent: 'claude', task: write('a.txt', 'one\nby claude\n'), write: true, why: 'Local is busy with the third file.' }, { agent: 'local', task: write('c.txt'), write: true },
  ]) });
  const writers = tasks.filter((t) => t.parentId);
  assert.ok(writers.every((t) => t.state === 'completed'), JSON.stringify(writers.map((t) => t.result?.error)));
  assert.equal(new Set(writers.map((t) => t.workspace!.path)).size, 3);
  assert.equal(events.filter((e) => e.kind === 'conflict').length, 1);
  assert.deepEqual(events.find((e) => e.kind === 'conflict')!.data.files, ['a.txt']);
  assert.equal(readFileSync(join(project, 'a.txt'), 'utf8'), 'one\n', 'the project is untouched until the user says so');

  const by = (agent: string) => writers.find((t) => t.agent === agent)!;
  await api.post(`/api/tasks/${by('codex').id}/apply`);
  assert.equal(readFileSync(join(project, 'a.txt'), 'utf8'), 'one\nby codex\n');
  await assert.rejects(api.post(`/api/tasks/${by('codex').id}/apply`), /already applied/);
  await assert.rejects(api.post(`/api/tasks/${by('claude').id}/apply`), /nothing was touched/);
  const { path, branch } = by('claude').workspace!;
  await api.post(`/api/tasks/${by('claude').id}/discard`);
  assert.ok(!existsSync(path));
  assert.equal(execFileSync('git', ['branch', '--list', branch], { cwd: project, encoding: 'utf8' }), '');
  await assert.rejects(api.post(`/api/tasks/${by('claude').id}/apply`), /discarded/);
});

test('every agent makes its own tool calls through Sýnolo', async () => {
  const work = calls(['read_file', { path: 'a.txt' }], ['edit_file', { path: 'a.txt', old_text: 'one', new_text: 'ONE' }], ['run_command', { command: 'cat a.txt' }], ['read_file', { path: '../../x' }]);
  for (const name of ['claude', 'codex', 'local'] as const) {
    const { root, events } = await run({ mode: 'solo', agent: name, write: true, projectDir: makeRepo(`tools-${name}`), prompt: work });
    assert.equal(root.state, 'completed', `${name}: ${root.result?.error}`);
    assert.match(root.output_text, /1\\+tone.*Changed a\.txt.*Exit code 0\.\\+nONE/, name);
    assert.deepEqual(events.filter((e) => e.kind === 'tool_start').map((e) => [e.data.name, e.data.detail]), [['read_file', 'a.txt'], ['edit_file', 'a.txt'], ['run_command', 'cat a.txt'], ['read_file', '../../x']], name);
    assert.deepEqual(events.filter((e) => e.kind === 'tool_end').map((e) => e.data.ok), [true, true, true, false], name);
    assert.deepEqual(root.result!.artifacts[0]!.files, [{ path: 'a.txt', added: 1, removed: 1 }], name);
    assert.equal(events.filter((e) => e.kind === 'first_token').length, 1, name);
  }
});

test('the user is asked before an agent leaves the sandbox, and the wait does not use up its time', async () => {
  const project = makeRepo('asks');
  const wide = (command: string): [string, object] => ['run_command', { command, full_access: true, reason: 'a test' }];
  const { id } = await api.post<TaskView>('/api/runs', { mode: 'solo', agent: 'claude', write: true, projectDir: project, timeoutMin: 0.05, prompt: calls(wide('echo first'), wide('echo second'), ['ask_user', { question: 'Red or blue?' }]) });
  const pending = async () => { await until(() => server.orch.task(id)!.asks.length, 'a question'); return server.orch.task(id)!.asks[0]!; };
  const first = await pending();
  assert.deepEqual([first.kind, first.text], ['command', 'echo first']);
  await new Promise((r) => setTimeout(r, 3300));
  assert.equal(server.orch.task(id)!.state, 'running', 'its three seconds are still there');
  await api.post(`/api/asks/${first.id}`, { allowed: true });
  const second = await pending();
  await assert.rejects(api.post(`/api/asks/${first.id}`, { allowed: true }), /no longer open/, 'an answer never lands on another question');
  await api.post(`/api/asks/${second.id}`, { allowed: 'yes', text: 'not now' });
  const third = await pending();
  await assert.rejects(api.post(`/api/asks/${third.id}`, { allowed: true }), /Write an answer/);
  await api.post(`/api/asks/${third.id}`, { text: 'blue' });
  await server.orch.wait([id], 5000);
  const { state, output_text, asks } = server.orch.task(id)!;
  assert.equal(state, 'completed');
  assert.deepEqual(asks, []);
  const [yes, no, answer] = JSON.parse(output_text);
  assert.match(yes.text, /^Exit code 0\.\nfirst/);
  assert.match(no.text, /did not allow this, and said: "not now"/);
  assert.equal(answer.text, 'The user answered: blue');
});

test('cancelling a run stops everything under it quickly, commands included', async () => {
  const project = makeRepo('cancel');
  const root = await api.post<TaskView>('/api/runs', { write: true, projectDir: project, prompt: lead([
    { agent: 'codex', task: 'HANG' }, { agent: 'codex', task: `HANG ${calls(['run_command', { command: 'sleep 62.41 & sleep 62.42', background: true }])}`, write: true, why: 'Local is not on this team.' }, { agent: 'claude', task: calls(['ask_user', { question: '?' }]), write: true, why: 'Local is not on this team.' },
  ]) });
  const sleeping = () => execFileSync('/bin/sh', ['-c', 'pgrep -f "sleep 62[.]4[12]" | wc -l'], { encoding: 'utf8' }).trim();
  await until(() => sleeping() !== '0' && server.orch.children(root.id).some((c) => c.asks.length), 'the agents to get going');
  const copies = server.orch.children(root.id).flatMap((c) => c.workspace?.path ?? []);
  assert.equal(copies.length, 2);
  const began = Date.now();
  assert.deepEqual(await api.post(`/api/tasks/${root.id}/cancel`), { cancelled: true });
  assert.ok(Date.now() - began < 5000);
  const { tasks } = await api.get(`/api/runs/${root.id}`);
  assert.ok(tasks.every((t: TaskView) => t.state === 'cancelled'), JSON.stringify(tasks.map((t: TaskView) => t.state)));
  assert.equal(sleeping(), '0');
  assert.ok(!copies.some((c) => existsSync(c)), 'worktrees with nothing in them are removed');
});

test('app control lets an agent look, without producing a change', async () => {
  const project = makeRepo('looks');
  const { root, events } = await run({ mode: 'solo', agent: 'codex', app: true, projectDir: project, prompt: calls(['write_file', { path: 'a.txt', content: 'x' }], ['run_command', { command: 'echo x > b.txt' }], ['browser_look', {}]) });
  assert.equal(root.state, 'completed', root.result?.error ?? '');
  const results = JSON.parse(root.output_text);
  assert.match(results[0].text, /no tool called write_file.*browser_open.*simulator_start/);
  assert.match(results[1].text, /Exit code 0/);
  assert.match(results[2].text, /No page is open/);
  assert.deepEqual([root.result!.artifacts, root.workspace], [[], null]);
  assert.ok(!existsSync(String(events.find((e) => e.kind === 'worktree')!.data.path)), 'its copy is thrown away');
  const { root: lead1 } = await run({ team: ['codex', 'local'], projectDir: project, app: true, prompt: lead([
    { agent: 'codex', task: 'x', write: true }, { agent: 'local', task: 'look', app_control: true },
  ]) });
  const replies = JSON.parse(lead1.result!.summary).replies;
  assert.match(replies[0].text, /not allowed code changes/);
  assert.ok(!replies[1].error, replies[1].text);
  await assert.rejects(api.post('/api/runs', { mode: 'solo', agent: 'codex', app: true, prompt: 'x' }), /project folder/);
});

test('a plain question still has the web, and says how to get further', async () => {
  const { root } = await run({ mode: 'solo', agent: 'local', prompt: calls(['read_file', { path: 'x' }]) });
  assert.match(root.output_text, /does not exist in the project/);
  assert.match(model.requests.at(-1).messages[0].content, /read, list and search files under the user’s home folder/);
  assert.match(model.requests.at(-1).messages[0].content, /the user can allow it under the message box/);
});

test('projectless readers can use a protected, read-only home view', async () => {
  const home = join(scratch, 'reader-home');
  mkdirSync(join(home, '.synolo'), { recursive: true });
  mkdirSync(join(home, 'LIBRARY'), { recursive: true });
  writeFileSync(join(home, 'note.txt'), 'HOME-READABLE');
  writeFileSync(join(home, '.env'), 'HOME-SECRET');
  writeFileSync(join(home, '.synolo', 'config.json'), 'PRIVATE-SECOND0');
  writeFileSync(join(home, 'LIBRARY', 'data.txt'), 'PRIVATE-LIBRARY');
  const { symlinkSync } = await import('node:fs');
  symlinkSync(join(home, '.env'), join(home, 'leak.txt'));
  const before = process.env.HOME;
  process.env.HOME = home;
  try {
    const { root } = await run({ mode: 'solo', agent: 'local', prompt: calls(
      ['read_file', { path: 'note.txt' }], ['list_files', {}], ['search', { pattern: 'HOME-SECRET' }],
      ['read_file', { path: '.env' }], ['read_file', { path: 'leak.txt' }],
      ['read_file', { path: '.synolo/config.json' }], ['read_file', { path: 'LIBRARY/data.txt' }],
      ['write_file', { path: 'note.txt', content: 'changed' }],
    ) });
    const results = JSON.parse(root.output_text);
    const all = JSON.stringify(results);
    assert.match(all, /HOME-READABLE/);
    assert.match(all, /note.txt/);
    assert.doesNotMatch(String(results[1]), /\\.env|leak|LIBRARY|synolo/);
    assert.doesNotMatch(all, /HOME-SECRET|PRIVATE-SECOND0|PRIVATE-LIBRARY/);
    assert.match(all, /Nothing matches/);
    assert.match(all, /secret|private app data/i);
    assert.match(all, /no tool called write_file/);
    assert.equal(readFileSync(join(home, 'note.txt'), 'utf8'), 'HOME-READABLE');
  } finally { process.env.HOME = before; }
});

test('full access and the screen need the user\'s consent, work without a project, and can be undone', async () => {
  const dir = join(scratch, 'real');
  mkdirSync(dir);
  const file = join(dir, 'a.txt');
  await assert.rejects(api.post('/api/runs', { mode: 'solo', agent: 'codex', full: true, prompt: 'x' }), /not allowed full access yet/);
  await assert.rejects(api.post('/api/runs', { mode: 'solo', agent: 'codex', screen: true, prompt: 'x' }), /not allowed screen control yet/);
  await api.call('PATCH', '/api/config', { allow: { full: true, screen: true } });
  const { root, events } = await run({ mode: 'solo', agent: 'codex', full: true, screen: true, prompt: calls(['write_file', { path: file, content: 'one\n' }], ['screen_do', { steps: ['click 1'] }]) });
  assert.equal(root.state, 'completed', root.result?.error ?? '');
  const results = JSON.parse(root.output_text);
  assert.deepEqual([results[0].error, results[1].text, results[1].picture], [false, 'In front: Notes.\n[1] button "Save"', 'image/jpeg']);
  assert.ok(events.some((e) => e.kind === 'screenshot') && !events.some((e) => e.kind === 'worktree'));
  const [diff] = root.result!.artifacts;
  assert.deepEqual([diff!.live, diff!.applied, diff!.files.length], [true, true, 1]);
  await assert.rejects(api.post(`/api/tasks/${root.id}/apply`), /already applied/);
  await api.post(`/api/tasks/${root.id}/discard`);
  assert.ok(!existsSync(file) && !existsSync(diff!.worktree));

  // In a team, helpers get it only when the lead passes it on, and one after the other.
  const slow = calls(['run_command', { command: `echo start >> ${file}; sleep 0.4; echo end >> ${file}` }]);
  const team = await run({ team: ['codex'], full: true, prompt: lead([{ agent: 'codex', task: slow, full_access: true }, { agent: 'codex', task: slow, full_access: true }, { agent: 'codex', task: 'x', screen: true }]) });
  const replies = JSON.parse(team.root.result!.summary).replies;
  assert.match(replies[2].text, /not allowed screen control on this run/);
  assert.equal(readFileSync(file, 'utf8'), 'start\nend\nstart\nend\n');

  // Esc twice stops everything.
  const { root: halted } = await run({ mode: 'solo', agent: 'codex', screen: true, prompt: `${calls(['screen_do', { steps: ['press esc twice'] }])} HANG` });
  assert.equal(halted.state, 'cancelled');
  await api.call('PATCH', '/api/config', { allow: { full: false, screen: false } });
});

test('an unfinished change is kept, but cannot be applied', async () => {
  const project = makeRepo('unfinished');
  const { root } = await run({ mode: 'solo', agent: 'codex', write: true, projectDir: project, prompt: `CRASH ${write('a.txt')}` });
  assert.equal(root.state, 'failed');
  assert.equal(root.result!.artifacts.length, 1);
  assert.ok(existsSync(root.workspace!.path));
  await assert.rejects(api.post(`/api/tasks/${root.id}/apply`), /Only finished work/);
});

test('after a restart a change can still be reviewed and applied, though no text was saved', async () => {
  const project = makeRepo('restart');
  const { root } = await run({ mode: 'solo', agent: 'codex', write: true, projectDir: project, prompt: write('a.txt') });
  const { patch } = root.result!.artifacts[0]!;
  await server.close();
  const { startServer } = await import('../src/server.ts');
  server = await startServer({ port: 0 });
  api = new Client(`http://127.0.0.1:${server.port}`);
  const task = await api.get<TaskView>(`/api/tasks/${root.id}`);
  assert.deepEqual([task.prompt, task.output_text, task.contentKept], ['', '', false]);
  assert.equal(task.result!.artifacts[0]!.patch, patch);
  await api.post(`/api/tasks/${root.id}/apply`);
  assert.equal(readFileSync(join(project, 'a.txt'), 'utf8'), 'by an agent\n');
  await assert.rejects(api.post(`/api/tasks/${root.id}/apply`), /already applied/);
  const { events } = await api.get<{ events: RunEvent[] }>(`/api/runs/${root.id}`);
  assert.deepEqual([events[0]!.kind, events.at(-1)!.kind], ['queued', 'applied'], 'its history is still there');
});

test('delegates still running when the lead finishes are stopped', async () => {
  const { root, tasks } = await run({ prompt: lead([{ agent: 'codex', task: 'HANG' }], 'NOWAIT') });
  assert.equal(root.state, 'completed');
  await server.orch.wait(tasks.map((t) => t.id), 8000);
  assert.equal(server.orch.children(root.id)[0]!.state, 'cancelled');
});

test('a conversation goes on: the next agent knows what was said, starts from earlier changes, and applies them in order', async () => {
  const shop = makeRepo('talk', { 'a.txt': 'one\n' });
  const first = await run({ mode: 'solo', agent: 'codex', projectDir: shop, write: true, prompt: write('a.txt', 'one\ntwo\n') });
  const next = await run({ mode: 'solo', agent: 'codex', continues: first.root.id, write: true, prompt: write('a.txt', 'one\ntwo\nthree\n') });
  assert.equal(next.root.threadId, first.root.id);
  assert.equal(next.root.projectDir, first.root.projectDir);
  assert.match(next.root.contextPrompt, /goes on from this conversation[^]*User: /);
  const diff = next.root.result!.artifacts[0]!;
  assert.deepEqual(diff.files, [{ path: 'a.txt', added: 1, removed: 0 }]);
  assert.deepEqual(diff.includes, [first.root.id]);
  await api.post(`/api/tasks/${next.root.id}/apply`);
  assert.equal(readFileSync(join(shop, 'a.txt'), 'utf8'), 'one\ntwo\nthree\n');
  assert.equal((await api.get(`/api/tasks/${first.root.id}`)).result.artifacts[0].applied, true);
  await assert.rejects(api.post('/api/runs', { prompt: 'x', continues: 'nope' }), /conversation is gone/);
  await api.call('DELETE', `/api/threads/${next.root.id}`);
  assert.ok(!existsSync(diff.worktree));
  assert.ok(!(await api.get('/api/runs')).some((r: any) => r.threadId === first.root.id));
});

test('local models: a name from the list picks that one, any other is passed on, and the list is served', async () => {
  const ask = async (name: string) => { const { root } = await run({ mode: 'solo', agent: 'local', prompt: 'hi', model: name }); assert.equal(root.state, 'completed'); return model.requests.at(-1).model; };
  assert.equal(await ask('Tiny'), undefined);
  assert.equal(await ask('some-other-model'), 'some-other-model');
  const { active, ok, models } = await api.get('/api/local');
  assert.deepEqual([active, ok, models.length, models[0].state, models[0].ours], ['tiny', true, 1, 'ready', false]);
  await assert.rejects(api.post('/api/local/nope/use'), /no local model with that name/);
  await assert.rejects(api.post('/api/local/tiny/stop'), /only stops it if you say so/);
});

test('local model: retry, partial stream and native metrics', async () => {
  const ask = () => run({ mode: 'solo', agent: 'local', prompt: 'hi' });
  const ok = await ask();
  const metric = ok.events.find((e) => e.kind === 'metric')!.data as any;
  assert.deepEqual([metric.prefillTps.value, metric.prefillTps.source, metric.decodeTps.value], [400, 'runtime', 40]);

  model.mode.value = 'fail-once';
  const retried = await ask();
  assert.equal(retried.root.state, 'completed');
  assert.ok(retried.events.some((e) => e.kind === 'retry'));

  model.mode.value = 'fail';
  const failed = await ask();
  assert.equal(failed.root.state, 'failed');
  assert.match(failed.root.result!.error!, /503.*loading/);

  model.mode.value = 'cut';
  const cut = await ask();
  assert.equal(cut.root.state, 'failed', 'half an answer is not reported as success');
  assert.ok(!cut.events.some((e) => e.kind === 'retry'), 'no retry once output has started');

  model.mode.value = 'nousage';
  const bare = await ask();
  assert.equal((bare.events.find((e) => e.kind === 'metric')!.data as any).decodeTps, null);
  model.mode.value = 'native';
});

test('benchmark pairs Sýnolo with curl and sends both the same request', async () => {
  model.requests.length = 0;
  const started = await api.post<any>('/api/bench', { compare: true, runs: 5, size: 'short', maxTokens: 16 });
  await assert.rejects(api.post('/api/bench', {}), /already running/);
  let report: any;
  for (let i = 0; i < 200; i++) {
    report = (await api.get<any[]>('/api/benches')).find((b) => b.id === started.id);
    if (report) break;
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.equal(report.state, 'done', report.error);
  assert.equal(report.done, 10);
  assert.equal(new Set(model.requests.map((r) => JSON.stringify(r))).size, 1);
  assert.equal(model.requests.length, 11, 'one warm-up, then ten measured');
  assert.equal(report.comparisons.find((c: any) => c.metric === 'decode').verdict, 'pass');
  const arms = (await api.get<Metric[]>('/api/metrics')).filter((m) => m.benchId === started.id).map((m) => m.arm);
  assert.deepEqual(arms.slice(0, 4), ['synolo', 'direct', 'direct', 'synolo']);
});

test('a benchmark stops at once, even while curl is waiting for an answer', async (t) => {
  t.after(() => { model.mode.value = 'native'; });
  model.mode.value = 'slow';
  const { id } = await api.post<any>('/api/bench', { compare: true, runs: 2, size: 'short', maxTokens: 16 });
  const active = async () => (await api.get<any>('/api/state')).bench;
  while ((await active()).done < 1) await new Promise((r) => setTimeout(r, 20));
  await new Promise((r) => setTimeout(r, 200));
  const began = Date.now();
  assert.deepEqual(await api.post('/api/bench/cancel'), { cancelled: true });
  assert.ok(Date.now() - began < 700, `took ${Date.now() - began} ms`);
  assert.equal(await active(), null);
  assert.equal((await api.get<any[]>('/api/benches')).find((b) => b.id === id).state, 'cancelled');
  assert.deepEqual(await api.post('/api/bench/cancel'), { cancelled: false });
});

test('Muse Inference gets its own request settings, and its numbers are labelled', async (t) => {
  t.after(() => { model.mode.value = 'native'; });
  model.mode.value = 'muse';
  const { root, events } = await run({ mode: 'solo', agent: 'local', prompt: 'hi' });
  assert.equal(root.state, 'completed', root.result?.error ?? '');
  assert.ok(root.result!.summary.includes('Hello there'));
  const last = model.requests.at(-1);
  assert.deepEqual([last.reasoning_effort, last.temperature, last.top_p, last.top_k], ['low', 1, 0.95, 64]);
  assert.equal(last.chat_template_kwargs, undefined);
  const metric = events.find((e) => e.kind === 'metric')!.data as any;
  assert.equal(metric.decodeTps.source, 'client');
  assert.equal(metric.prefillTps.source, 'estimated');
});

test('a benchmark on Muse Inference gives both sides the same prompts, in two rounds', async (t) => {
  t.after(() => { model.mode.value = 'native'; });
  model.mode.value = 'muse';
  model.requests.length = 0;
  const started = await api.post<any>('/api/bench', { compare: true, runs: 3, size: 'short', maxTokens: 16 });
  let report: any;
  for (let i = 0; i < 200; i++) {
    report = (await api.get<any[]>('/api/benches')).find((b) => b.id === started.id);
    if (report) break;
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.equal(report.state, 'done', report.error);
  assert.equal(report.done, 6);
  assert.equal(model.requests.length, 7, 'one warm-up, then six measured');
  const contents = model.requests.map((r) => r.messages[0].content);
  assert.equal(new Set(contents.slice(0, 4)).size, 4, 'the warm-up and the first round are all different');
  assert.deepEqual(contents.slice(4), contents.slice(1, 4), 'the second round repeats the first, with the other prompts in between');
  const arms = (await api.get<Metric[]>('/api/metrics')).filter((m) => m.benchId === started.id).map((m) => m.arm);
  assert.deepEqual(arms, ['synolo', 'direct', 'synolo', 'direct', 'synolo', 'direct']);
  assert.ok(model.requests.every((r) => r.reasoning_effort === 'low' && r.temperature === 0));
  assert.deepEqual(report.comparisons.map((c: any) => c.metric), ['total'], 'rates from neither side are the runtime\'s, so only total time is compared');
  assert.equal(report.sources.prefill, 'estimated');
  // The fake Muse serves the repeated prompts from its cache, and the two sides report it.
  assert.equal(report.notes.length, 1);
  assert.match(report.notes[0], /cache/);
});

test('other websites and rebound hosts are refused', async () => {
  const raw = (headers: Record<string, string>, method = 'POST', path = '/api/runs') => new Promise<number>((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port: server.port, path, method, headers }, (res) => { res.resume(); resolve(res.statusCode!); });
    req.once('error', reject);
    req.end(method === 'POST' ? '{}' : undefined);
  });
  const host = `127.0.0.1:${server.port}`;
  assert.equal(await raw({ host: 'evil.example' }, 'GET', '/api/state'), 403);
  assert.equal(await raw({ host, origin: 'https://evil.example', 'x-synolo': '1' }), 403);
  assert.equal(await raw({ host }), 403, 'no x-synolo header');
  assert.equal(await raw({ host, 'x-synolo': '1' }), 400, 'allowed through, then refused for having no task');
  assert.equal(await raw({ host, 'x-synolo': '1', 'user-agent': 'Chrome SynoloAgentBrowser' }), 403, 'the browser agents drive');
  assert.equal(await raw({ host, authorization: `Bearer ${'a'.repeat(48)}` }, 'POST', '/mcp'), 404);
  assert.equal(await raw({ host }, 'POST', '/mcp'), 404);
  assert.equal(await raw({ host }, 'GET', '/../package.json'), 404);
});

test('no prompt, answer or change reaches the disk while saving content is off', async () => {
  await run({ mode: 'solo', agent: 'local', prompt: 'UNIQUE-PROMPT-WORDS' });
  const { root } = await run({ mode: 'solo', agent: 'codex', write: true, projectDir: makeRepo('private'), prompt: write('unique-file.txt') });
  assert.match(root.result!.artifacts[0]!.patch, /unique-file\.txt[^]*by an agent/);
  const db = new DatabaseSync(join(process.env.SYNOLO_HOME!, 'synolo.sqlite'), { readOnly: true });
  const all = JSON.stringify([db.prepare('SELECT * FROM events').all(), db.prepare('SELECT * FROM tasks').all(), db.prepare('SELECT * FROM metrics').all()]);
  db.close();
  // Where a change is gets saved, so it can be read again after a restart. What it is does not.
  assert.ok(all.includes(root.workspace!.path));
  for (const secret of ['UNIQUE-PROMPT-WORDS', 'Hello there', '((', 'Wrote ', 'unique-file.txt', 'by an agent', 'echo first', 'Red or blue', 'not now']) assert.ok(!all.includes(secret), `found ${secret}`);
});


test('a project whose folder was deleted can still be removed from the saved list', async () => {
  const gone = makeRepo('project-removed');
  await api.post('/api/projects', { path: gone });
  const { renameSync } = await import('node:fs');
  renameSync(gone, join(scratch, 'project-removed-away'));
  const config = await api.call('DELETE', '/api/projects', { path: gone });
  assert.ok(!config.projects.includes(gone));
});


test('the Git page works on projects from the list, and on no other folder', async () => {
  const repo = makeRepo('git-page');
  const at = (path: string, action = '') => `/api/git/${encodeURIComponent(path)}${action && `/${action}`}`;
  await assert.rejects(api.get(at(repo)), /Open that folder in Git first./);
  await assert.rejects(api.post(at(repo, 'branch'), { name: 'x' }), /Open that folder in Git first./);
  await api.post('/api/projects', { path: repo });
  assert.equal((await api.get<any>(at(repo))).branch, 'main');
  assert.equal((await api.post<any>(at(repo, 'branch'), { name: 'from-the-page' })).branch, 'from-the-page');
  await assert.rejects(api.post(at(repo, 'reset'), {}), /nothing at that address/);
  await assert.rejects(fetch(`http://127.0.0.1:${server.port}${at(repo, 'push')}`, { method: 'POST' }).then(async (r) => { if (!r.ok) throw new Error(await r.text()); }), /x-synolo header/);
});

test('opening a folder that is no project puts it in gitFolders, and committing and pushing there works', async () => {
  const repo = makeRepo('git-open');
  const there = join(scratch, 'git-open.git');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', there]);
  const at = (path: string, action = '') => `/api/git/${encodeURIComponent(path)}${action && `/${action}`}`;
  const opened = await api.post<any>('/api/git', { path: repo });
  assert.equal(opened.path, repo);
  let config = await api.get<any>('/api/config');
  assert.deepEqual(config.gitFolders, [repo]);
  assert.ok(!config.projects.includes(repo), 'not in the sidebar');
  writeFileSync(join(repo, 'new.txt'), 'new\n');
  await api.post(at(repo, 'commit'), { message: 'new file' });
  execFileSync('git', ['remote', 'add', 'origin', there], { cwd: repo });
  await api.post(at(repo, 'push'), {});
  assert.equal(execFileSync('git', ['log', '--format=%s', '-1'], { cwd: there, encoding: 'utf8' }).trim(), 'new file');
  // A folder inside the repository opens its top folder.
  mkdirSync(join(repo, 'sub'), { recursive: true });
  assert.equal((await api.post<any>('/api/git', { path: join(repo, 'sub') })).path, repo);
  // DELETE works when the folder is gone.
  rmSync(repo, { recursive: true, force: true });
  config = await api.call('DELETE', '/api/git', { path: repo });
  assert.ok(!config.gitFolders.includes(repo));
});

test('the home folder and the private places are refused when opening in Git', async () => {
  const fakeHome = join(scratch, 'fake-home');
  mkdirSync(join(fakeHome, '.synolo'), { recursive: true });
  mkdirSync(join(fakeHome, 'Library'), { recursive: true });
  const old = process.env.HOME;
  process.env.HOME = fakeHome;
  try {
    await assert.rejects(api.post('/api/git', { path: fakeHome }), /home folder/);
    await assert.rejects(api.post('/api/git', { path: join(fakeHome, '.synolo') }), /private/);
    await assert.rejects(api.post('/api/git', { path: join(fakeHome, 'Library') }), /private/);
  } finally { process.env.HOME = old; }
});

test('a worktree inside Sýnolo\'s data folder is refused when opening in Git', async () => {
  const worktree = join(process.env.SYNOLO_HOME!, 'worktrees', 'some-copy');
  mkdirSync(worktree, { recursive: true });
  await assert.rejects(api.post('/api/git', { path: worktree }), /data folder/);
});

test('a conversation without a project lists the repositories its full-access agent changed', async () => {
  await api.call('PATCH', '/api/config', { allow: { full: true } });
  const one = makeRepo('thread-git-one');
  const two = makeRepo('thread-git-two');
  const { root } = await run({ mode: 'solo', agent: 'codex', full: true, prompt: calls(['write_file', { path: join(one, 'x.txt'), content: 'x\n' }], ['write_file', { path: join(two, 'y.txt'), content: 'y\n' }]) });
  let listed = await api.get<any>(`/api/threads/${root.threadId}/git`);
  assert.deepEqual(listed.repos.map((r: any) => [r.path, r.from]).sort(), [[one, 'files'], [two, 'files']].sort());
  // A deleted file still leads to its repository.
  rmSync(join(one, 'x.txt'));
  listed = await api.get<any>(`/api/threads/${root.threadId}/git`);
  assert.ok(listed.repos.some((r: any) => r.path === one));
  const empty = await run({ mode: 'solo', agent: 'codex', prompt: 'hi' });
  assert.deepEqual((await api.get<any>(`/api/threads/${empty.root.threadId}/git`)).repos, []);
  await api.call('PATCH', '/api/config', { allow: { full: false } });
});

test('worksIn is true while a full-access agent changes files, and false after', async () => {
  await api.call('PATCH', '/api/config', { allow: { full: true } });
  const repo = makeRepo('works-in');
  const { id } = await api.post<any>('/api/runs', { mode: 'solo', agent: 'codex', full: true, prompt: calls(['write_file', { path: join(repo, 'w.txt'), content: 'w\n' }], ['run_command', { command: 'sleep 2' }]) });
  let seen = false;
  for (let i = 0; i < 100 && !seen; i++) { seen = server.orch.worksIn(repo); if (!seen) await new Promise((r) => setTimeout(r, 50)); }
  assert.ok(seen, 'worksIn during the run');
  await server.orch.wait([id], 20_000);
  assert.equal(server.orch.worksIn(repo), false);
  await api.call('PATCH', '/api/config', { allow: { full: false } });
});

test('delegated effort follows explicit override, per-agent lead effort, then Settings default', async () => {
  await api.call('PATCH', '/api/config', { local: { effort: 'high' } });
  const first = await run({
    effort: 'medium', efforts: { local: 'low' },
    prompt: lead([{ agent: 'local', task: 'inherit' }, { agent: 'local', task: 'override', effort: 'high' }]),
  });
  assert.equal(first.root.effort, 'medium');
  const workers = first.tasks.filter((t) => t.parentId);
  assert.deepEqual(workers.map((t) => t.effort), ['low', 'high']);
  assert.deepEqual(model.requests.slice(-2).map((r) => r.chat_template_kwargs.enable_thinking), [false, true]);
  const settings = await run({ prompt: lead([{ agent: 'local', task: 'settings default' }]) });
  assert.equal(settings.tasks.find((t) => t.parentId)!.effort, 'high');
  assert.equal(model.requests.at(-1).chat_template_kwargs.enable_thinking, true);
});

test('effort overrides reach Claude, Codex, and the local model', async () => {
  const claude = await run({ mode: 'solo', agent: 'claude', effort: 'high', prompt: 'effort check' });
  assert.match(claude.root.output_text, /effort=high/);
  const codex = await run({ mode: 'solo', agent: 'codex', effort: 'medium', prompt: 'effort check' });
  assert.match(codex.root.output_text, /--effort medium/);
  await run({ mode: 'solo', agent: 'local', effort: 'high', prompt: 'effort check' });
  assert.equal(model.requests.at(-1).chat_template_kwargs.enable_thinking, true);
  await assert.rejects(api.post('/api/runs', { mode: 'solo', agent: 'local', effort: 'wild', prompt: 'bad' }), /valid effort/);
});
