import { cleanup, makeRepo, scratch } from './helpers.ts';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { sse } from '../src/adapters/base.ts';
import { claudeParser, CLAUDE_MODELS, normalizeClaudeModel } from '../src/adapters/claude.ts';
import { fit, requestOptions, runtimeInfo, toMetric } from '../src/adapters/local.ts';
import { DEFAULTS, merge, saveConfig } from '../src/config.ts';
import { checkedFile, listFiles, safeFile, writablePath } from '../src/files.ts';
import { applyPatch, collectDiff, repoState } from '../src/git.ts';
import { checkProject, Pools } from '../src/orchestrator.ts';
import { buildPrompt, instructions } from '../src/prompt.ts';
import type { TaskManifest } from '../src/types.ts';
import { comparePairs, median } from '../src/stats.ts';
import { Store } from '../src/store.ts';

after(cleanup);

test('event-stream reader copes with characters and lines split across chunks', async () => {
  const bytes = new TextEncoder().encode('data: {"a":"ünï"}\r\n\r\n: note\ndata: two');
  const body = new ReadableStream<Uint8Array>({ start(c) { for (const b of bytes) c.enqueue(new Uint8Array([b])); c.close(); } });
  const got: string[] = [];
  for await (const p of sse(body)) got.push(p);
  assert.deepEqual(got, ['{"a":"ünï"}', 'two']);
});

const timing = { start: 0, first: 500, last: 1500, end: 1600 };
const info = { kind: 'other' as const, model: 'm', runtime: 'r', sleeping: null, contextSize: null };
test('metrics use the runtime when it reports timings', () => {
  const m = toMetric({ timings: { cache_n: 20, prompt_n: 80, prompt_per_second: 400, predicted_n: 4, predicted_per_second: 40 }, usage: { prompt_tokens: 100, completion_tokens: 4 }, timing, info, contended: false, telemetry: 'standard' });
  assert.equal(m.prefillTps?.source, 'runtime');
  assert.match(m.prefillTps!.note!, /80 tokens read; 20 more/);
  assert.deepEqual([m.decodeTps?.value, m.decodeTps?.source, m.start], [40, 'runtime', 'unknown']);
});
test('metrics fall back to labelled estimates, and to nothing when there are no token counts', () => {
  const m = toMetric({ timings: null, usage: { prompt_tokens: 100, completion_tokens: 11 }, timing, info, contended: false, telemetry: 'standard' });
  assert.deepEqual([m.prefillTps?.value, m.prefillTps?.source], [200, 'estimated']);
  assert.deepEqual([m.decodeTps?.value, m.decodeTps?.source], [10, 'client']);
  const none = toMetric({ timings: null, usage: null, timing, info, contended: false, telemetry: 'standard' });
  assert.deepEqual([none.prefillTps, none.decodeTps], [null, null]);
  const minimal = toMetric({ timings: null, usage: { prompt_tokens: 100, completion_tokens: 11 }, timing, info, contended: false, telemetry: 'minimal' });
  assert.deepEqual([minimal.prefillTps, minimal.decodeTps, minimal.ttftMs], [null, null, null]);
});

test('paired comparison passes, fails, or admits it cannot tell', () => {
  const base = [100, 101, 99, 100, 102, 98, 100, 101];
  assert.equal(comparePairs('decode', base, base.map((v) => v * 0.999), true, 1)?.verdict, 'pass');
  assert.equal(comparePairs('decode', base, base.map((v) => v * 0.95), true, 1)?.verdict, 'fail');
  assert.equal(comparePairs('total', base, base.map((v) => v * 1.05), false, 1)?.verdict, 'fail');
  assert.equal(comparePairs('decode', base, base.map((v, i) => v * (i % 2 ? 1.05 : 0.95)), true, 1)?.verdict, 'inconclusive');
  assert.equal(comparePairs('decode', base.slice(0, 3), base.slice(0, 3), true, 1)?.verdict, 'inconclusive');
  assert.equal(median([3, 1, 2, 4]), 2.5);
});

test('config keeps known keys of the right type and rejects bad values', () => {
  assert.equal((merge(DEFAULTS, { nope: 1, port: 'x', __proto__: { polluted: 1 } }) as any).nope, undefined);
  assert.equal(merge(DEFAULTS, { port: 'x' }).port, DEFAULTS.port);
  assert.equal(saveConfig(DEFAULTS, { claude: { model: 'haiku' } }).claude.model, 'claude-haiku-5-5');
  assert.deepEqual(JSON.parse(readFileSync(join(process.env.SECONDO_HOME!, 'config.json'), 'utf8')), { claude: { model: 'claude-haiku-5-5' }, timeLimitsReset: true }, 'only the change is saved, plus the marker that this version wrote it');
  assert.throws(() => saveConfig(DEFAULTS, { local: { models: [{ id: 'a', name: 'A', url: 'file:///etc' }] } }), /http/);
  assert.throws(() => saveConfig(DEFAULTS, { bench: { thresholdPct: 0 } }), /0.1 to 50/);
  assert.throws(() => saveConfig(DEFAULTS, { worktree: { branchPrefix: null } }), /cannot be empty/);
  assert.throws(() => saveConfig(DEFAULTS, { worktree: { branchPrefix: '../x' } }), /letters/);
  assert.throws(() => saveConfig(DEFAULTS, { commands: 'yolo' }), /sandboxed, ask, off/);
});

test('files are only shared from inside the project, and never secrets', async () => {
  const repo = makeRepo('files', { 'a.txt': 'x', '.env': 'KEY=1', '.env.example': 'KEY=', 'server.pem': 'x' });
  writeFileSync(join(scratch, 'outside.txt'), 'x');
  symlinkSync(join(scratch, 'outside.txt'), join(repo, 'link.txt'));
  assert.equal(safeFile(repo, 'a.txt'), join(repo, 'a.txt'));
  assert.throws(() => safeFile(repo, '../outside.txt'), /outside/);
  assert.throws(() => safeFile(repo, 'link.txt'), /outside/);
  assert.throws(() => safeFile(repo, '.env'), /secret/);
  assert.throws(() => safeFile(repo, 'server.pem'), /secret/);
  assert.throws(() => safeFile(repo, '.git/config'), /secret/);
  symlinkSync(join(repo, '.env'), join(repo, 'secret-link'));
  assert.throws(() => checkedFile(repo, 'secret-link'), /secret/);
  const home = join(scratch, 'home');
  mkdirSync(join(home, '.secondo'), { recursive: true });
  writeFileSync(join(home, '.secondo', 'config.json'), 'private');
  assert.throws(() => checkedFile(home, '.secondo/config.json', home), /private app data/);
  assert.deepEqual(await listFiles(repo), ['.env.example', 'a.txt']);
  symlinkSync(scratch, join(repo, 'out'));
  assert.equal(writablePath(repo, 'new/deep/file.txt'), join(repo, 'new/deep/file.txt'));
  for (const name of ['../x', '/etc/x', 'out/x', 'link.txt', '.git/hooks/pre-commit', 'sub/.git/config', '.']) assert.throws(() => writablePath(repo, name), /outside|link|git/, name);
  assert.throws(() => checkProject('~'), /home folder/);
  assert.throws(() => checkProject('/'), /home folder/);
});

test('lead and projectless prompt text matches the tools and file permissions', () => {
  const manifest = {
    agent: 'claude', prompt: 'small task', context: '', files: [], successCriteria: '', output: 'answer',
    projectDir: null, parentId: null, team: ['local', 'codex'],
    permissions: { tools: true, write: false, app: false, delegate: true, full: false, screen: false },
  } as unknown as TaskManifest;
  const prompt = instructions(manifest, { commands: 'sandboxed', web: true });
  assert.match(prompt, /check_tasks/);
  assert.match(prompt, /Share real work across suitable agents/);
  assert.match(prompt, /answer alone only when the task is truly small/i);
  assert.match(prompt, /naming which agent did what/);
  assert.match(prompt, /settle disagreements/);
  assert.match(prompt, /use the local model as often as useful/i);
  assert.match(prompt, /respect any limit the user gives/);
  assert.match(prompt, /read, list and search the user’s home folder/);
  assert.doesNotMatch(prompt, /Delegate only work that benefits from another agent/);
});

test('buildPrompt rechecks named files and refuses a link to a secret', () => {
  const repo = makeRepo('prompt-secret', { 'a.txt': 'safe', '.env': 'KEY=never' });
  symlinkSync(join(repo, '.env'), join(repo, 'secret-link'));
  const manifest = {
    agent: 'local', prompt: 'read this', context: '', files: ['secret-link'], successCriteria: '', output: 'answer',
    projectDir: repo, parentId: null, permissions: { write: false, app: false, screen: false },
  } as unknown as TaskManifest;
  assert.throws(() => buildPrompt(manifest, { inlineFiles: true }), /secret/);
});

test('a diff covers commits, edits, deletions, new and binary files, and applies cleanly', async () => {
  const repo = makeRepo('diff');
  const { head } = await repoState(repo);
  const wt = join(scratch, 'diff-wt');
  const git = (cwd: string, ...a: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...a], { cwd, encoding: 'utf8' });
  git(repo, 'worktree', 'add', '-q', '-b', 'x', wt);
  writeFileSync(join(wt, 'committed.txt'), 'c\n');
  git(wt, 'add', '-A');
  git(wt, 'commit', '-qm', 'c');
  writeFileSync(join(wt, 'a.txt'), 'one\nmore\n');
  writeFileSync(join(wt, 'new file.bin'), Buffer.from([0, 1, 2, 255]));
  execFileSync('rm', [join(wt, 'b.txt')]);
  const before = git(wt, 'status', '--porcelain');
  const { patch, files } = await collectDiff(wt, head);
  assert.equal(git(wt, 'status', '--porcelain'), before, 'the agent\'s staging area is untouched');
  assert.deepEqual(files.map((f) => f.path).sort(), ['a.txt', 'b.txt', 'committed.txt', 'new file.bin']);
  await applyPatch(repo, patch);
  assert.equal(readFileSync(join(repo, 'a.txt'), 'utf8'), 'one\nmore\n');
  assert.deepEqual([...readFileSync(join(repo, 'new file.bin'))], [0, 1, 2, 255]);
  await assert.rejects(applyPatch(repo, patch), /nothing was touched/);
});

test('content is stripped from saved records unless saving is on, and events cannot be edited', () => {
  const store = new Store(':memory:');
  const event = { ts: 1, rootId: 'r', taskId: 't', agent: 'claude' as const, kind: 'tool_start' as const, data: { id: '1', name: 'Read', detail: '/private/path' } };
  assert.equal(store.appendEvent(event, false).data.detail, '/private/path', 'live viewers still see it');
  store.appendEvent(event, true);
  assert.deepEqual(store.events('r').map((e) => e.data.detail), [undefined, '/private/path']);
  assert.throws(() => (store as any).db.exec("UPDATE events SET kind = 'x'"), /append-only/);
});

test('pools respect their limit and drop waiters that give up', async () => {
  const pools = new Pools(() => 1);
  const first = await pools.acquire('local');
  const stop = new AbortController();
  const quitter = pools.acquire('local', stop.signal);
  const third = pools.acquire('local');
  stop.abort(new Error('gone'));
  await assert.rejects(quitter, /gone/);
  first();
  first();
  (await third)();
  (await pools.acquire('local'))();
});

test('Claude model IDs are canonical, aliases remain usable, and retired choices stay out', () => {
  assert.equal(normalizeClaudeModel('opus-5.6'), 'claude-opus-5-6');
  assert.equal(normalizeClaudeModel('claude-opus-5-6'), 'claude-opus-5-6');
  assert.equal(normalizeClaudeModel('sonnet'), 'claude-sonnet-5-6');
  assert.equal(CLAUDE_MODELS[0]!.id, 'claude-opus-5-6');
  assert.equal(CLAUDE_MODELS.filter((m) => m.group === 'featured').length, 4);
  assert.ok(!CLAUDE_MODELS.some((m) => /opus-4-1$|opus-4$|sonnet-4-5|sonnet-4$/.test(m.id)));
  assert.equal(CLAUDE_MODELS.find((m) => m.id.endsWith('opus-4-5-20251101'))?.contextWindow, 200_000);
});

test('Claude records the model and context of the last request', () => {
  const parser = claudeParser();
  const events = [
    { type: 'stream_event', event: { type: 'message_start', message: { id: 'm', model: 'claude-opus-5-6', usage: { input_tokens: 10, cache_read_input_tokens: 2 } } } },
    { type: 'stream_event', event: { type: 'message_delta', usage: { output_tokens: 3 } } },
    { type: 'stream_event', event: { type: 'message_stop' } },
  ].flatMap((line) => [...parser.read(line)]);
  assert.deepEqual(events.find((e) => e.type === 'model'), { type: 'model', model: 'claude-opus-5-6' });
  assert.deepEqual(events.find((e) => e.type === 'context'), { type: 'context', used: 15, size: 1_000_000, estimated: false });
});

test('Claude thinking never leaves the parser', () => {
  const p = claudeParser();
  const events = [
    { type: 'stream_event', event: { type: 'content_block_start', content_block: { type: 'thinking' } } },
    { type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: 'SECRET' } } },
    { type: 'assistant', message: { content: [{ type: 'thinking', thinking: 'SECRET' }] } },
  ].flatMap((l) => [...p.read(l)]);
  assert.deepEqual(events, [{ type: 'first_token' }]);
});

test('an answer that arrives in one piece is not used to measure speed', () => {
  const m = toMetric({ timings: null, usage: { prompt_tokens: 100, completion_tokens: 200 }, timing: { ...timing, pieces: 2 }, info, contended: false, telemetry: 'standard' });
  assert.deepEqual([m.prefillTps, m.decodeTps, m.ttftMs], [null, null, null]);
});

test('a long conversation drops its oldest tool results, and never the latest', () => {
  const talk = () => [{ role: 'user', content: 'q' }, ...['a', 'b', 'c'].map((c) => ({ role: 'tool', content: c.repeat(9000) }))];
  const short = talk();
  fit(short, 100_000, 1000);
  assert.deepEqual(short, talk());
  const long = talk();
  fit(long, 8000, 1000);
  assert.match(long[1]!.content, /left out/);
  assert.equal(long[3]!.content.length, 9000);
});

test('the benchmark and the requests know which server they are talking to', () => {
  assert.deepEqual(requestOptions({ ...info, kind: 'muse' as const }, false), { reasoning_effort: 'low', temperature: 1, top_p: 0.95, top_k: 64 });
  assert.equal(requestOptions({ ...info, kind: 'muse' as const }, true).reasoning_effort, 'high');
  assert.deepEqual(requestOptions({ ...info, kind: 'llama.cpp' as const }, true), { chat_template_kwargs: { enable_thinking: true } });
});

test('a missing model server is named, not reported as fetch failed', async () => {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  const address = `http://127.0.0.1:${port}`;
  // Free the port, then nothing can answer there, the way a stopped server leaves it.
  await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
  await assert.rejects(runtimeInfo(address, null), { message: `Nothing is answering at ${address}. Start your model server.` });
});
