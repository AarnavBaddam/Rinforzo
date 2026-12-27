import { cleanup, fakeModel, makeRepo, scratch } from './helpers.ts';
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { DEFAULTS, loadConfig, saveConfig } from '../src/config.ts';
import { readClaudeUsage, resetTime } from '../src/limits.ts';
import { modelName, price, sizeOf } from '../src/prices.ts';
import { findModels, findProjects } from '../src/setup.ts';
import { Meter } from '../src/usage.ts';

after(cleanup);
const M = 1e6;
const tokens = (t: object) => ({ input: 0, cached: 0, writeShort: 0, writeLong: 0, output: 0, searches: 0, ...t });
const usd = (model: string, t: object, size = 0, fast = false) => { const p = price(model, size, fast, tokens(t)); return p && Number(p.usd.toFixed(6)); };

test('API prices follow the lists, long prompts and fast mode included', () => {
  assert.equal(usd('claude-opus-5-6', { input: M, cached: M, writeShort: M, writeLong: M, output: M }), 4 + 0.2 + 5 + 8 + 20);
  assert.equal(usd('claude-opus-5-6', { input: M, cached: M, output: M }, 0, true), 8 + 0.4 + 40);
  assert.equal(usd('claude-haiku-4-5-20251001', { input: M, output: M }), 6);
  assert.equal(usd('claude-opus-4-20250514', { output: M }), 75);
  assert.equal(usd('claude-sonnet-5-6[1m]', { input: M }, 2), 2, 'Claude costs the same at any length');
  assert.deepEqual([99_999, 100_001, 272_001].map((n) => usd('claude-haiku-5-5', { input: M }, sizeOf(n))), [0.1, 0.5, 0.5], 'but not Haiku 5.5');
  assert.deepEqual([usd('gpt-6-luna', { input: M, cached: M, output: M }), usd('gpt-6-luna', { input: M, cached: M, output: M }, 2)], [0.61, 0.97]);
  assert.equal(usd('gpt-5.3-codex', { cached: M }, 2), 0.175, 'no higher price is listed for it');
  assert.equal(usd('claude-opus-5-6', { searches: 100 }), 1);
  assert.equal(price('claude-opus-5-6', 0, false, tokens({ cached: M }))!.saved, 3.8);
  for (const unknown of ['codex-auto-review', 'claude-opus-9-1', 'gpt-9', 'constructor']) assert.equal(price(unknown, 0, false, tokens({ input: M })), null, unknown);
  assert.deepEqual(['claude-opus-5-6', 'claude-haiku-4-5-20251001', 'gpt-6-luna', 'gpt-5.3-codex', 'codex-auto-review'].map(modelName), ['Opus 5.6', 'Haiku 4.5', 'GPT-6 Luna', 'GPT-5.3 Codex', 'codex-auto-review']);
});

test('the limits Claude Code prints are read, with the time each one starts again', () => {
  const now = new Date(2026, 11, 25, 16, 0).getTime();
  const at = (...a: [number, number, number, number, number]) => new Date(...a).getTime();
  assert.deepEqual(readClaudeUsage('Current session: 71% used · 3h 3m of 5h · resets Dec 25 at 6:30pm (America/Chicago)\nCurrent week (all models): 40% used · resets Dec 31 at 4am (X)\nCurrent week (Opus only): 2.5% used\nCurrently: nothing', now), [
    { id: 'five_hour', label: '5 hours', used: 0.71, minutes: 300, resetsAt: at(2026, 11, 25, 18, 30) }, { id: 'seven_day', label: 'Week', used: 0.4, minutes: 10080, resetsAt: at(2026, 11, 31, 4, 0) },
    { id: 'seven_day_opus', label: 'Week, Opus', used: 0.025, minutes: 10080, resetsAt: null },
  ]);
  assert.equal(resetTime('Jan 2, 12am', now), at(2027, 0, 2, 0, 0), 'next year');
  assert.equal(resetTime('3pm (UTC)', now), at(2026, 11, 26, 15, 0), 'tomorrow');
  assert.equal(resetTime('soon', now), null);
});

test('the logs of other programs are counted once each, and only after a yes', async () => {
  const at = new Date().toISOString();
  const claude = join(scratch, 'claude/projects/one');
  const codex = join(scratch, 'codex/sessions/2026');
  for (const dir of [claude, codex]) mkdirSync(dir, { recursive: true });
  const said = (id: string, output: number, model = 'claude-opus-5-6') => `${JSON.stringify({ type: 'assistant', timestamp: at, cwd: '/x', message: { id, model, usage: { input_tokens: 10, cache_read_input_tokens: 100, cache_creation_input_tokens: 50, cache_creation: { ephemeral_1h_input_tokens: 20 }, output_tokens: output } } })}\n`;
  const quoted = `${JSON.stringify({ type: 'user', timestamp: at, message: { content: `a log said ${said('m9', 5)} "assistant" "usage"` } })}\n`;
  // Each message twice, a copy of it in a resumed session, and a last line that is still being written.
  writeFileSync(join(claude, 'a.jsonl'), said('m1', 1) + quoted + said('m1', 30) + said('m2', 5) + said('m3', 5, '<synthetic>') + said('m4', 7).slice(0, 60));
  writeFileSync(join(claude, 'b.jsonl'), said('m1', 30));
  const line = (type: string, payload: object) => `${JSON.stringify({ timestamp: at, type, payload })}\n`;
  const total = (n: number) => line('event_msg', { type: 'token_count', info: { total_token_usage: { input_tokens: n, cached_input_tokens: n / 2, output_tokens: n / 10, total_tokens: n * 1.1 } } });
  const record = line('token_usage_record', { response_id: 'r1', model: 'gpt-6-luna', usage: { input_tokens: 100, cached_input_tokens: 40, output_tokens: 9 } });
  writeFileSync(join(codex, 'new.jsonl'), line('session_meta', { id: 's1', model_provider: 'openai' }) + record + total(100) + record);
  writeFileSync(join(codex, 'old.jsonl'), line('session_meta', { id: 's2' }) + line('turn_context', { model: 'gpt-5.6-luna' }) + total(100) + total(100) + total(300));
  writeFileSync(join(codex, 'other.jsonl'), line('session_meta', { id: 's3', model_provider: 'ollama' }) + line('turn_context', { model: 'x' }) + total(100));

  const config = { ...DEFAULTS, countHistory: false };
  const meter = new Meter({ config: () => config, changed: () => {}, path: join(scratch, 'u.sqlite') });
  const scanned = async () => { meter.scan(); while (meter.report().scanning) await new Promise((r) => setTimeout(r, 10)); assert.equal(meter.report().error, null); return Object.fromEntries(meter.report().days.map((r) => [r.model, [r.input, r.cached, r.written, r.output, r.requests]])); };
  meter.add({ key: 'own', source: 'claude', ts: Date.now(), model: 'claude-fable-5-2', input: 1, cached: 0, writeShort: 0, writeLong: 0, output: 1 });
  assert.deepEqual(Object.keys(await scanned()), ['claude-fable-5-2'], 'nothing is read without a yes');
  config.countHistory = true;
  const first = { 'claude-fable-5-2': [1, 0, 0, 1, 1], 'claude-opus-5-6': [20, 200, 100, 35, 2], 'gpt-6-luna': [60, 40, 0, 9, 1], 'gpt-5.6-luna': [150, 150, 0, 30, 2] };
  assert.deepEqual(await scanned(), first);
  assert.deepEqual(await scanned(), first, 'a second look adds nothing');
  appendFileSync(join(claude, 'a.jsonl'), said('m4', 7).slice(60));
  assert.deepEqual((await scanned())['claude-opus-5-6'], [30, 300, 150, 42, 3], 'the last line, once it is whole');
  assert.equal(meter.report().hours.reduce((n, r) => n + r.requests, 0), 7);
  config.countHistory = false;
  meter.forgetHistory();
  assert.deepEqual(Object.keys(await scanned()), ['claude-fable-5-2'], 'a no takes them out again');
  await meter.close();
});

test('legacy recent projects seed the list once, and a removed project stays removed', () => {
  const home = join(scratch, 'seed-home');
  mkdirSync(home, { recursive: true });
  const project = makeRepo('seed-existing');
  const missing = join(scratch, 'seed-gone');
  const oldHome = process.env.RINFORZO_HOME;
  process.env.RINFORZO_HOME = home;
  try {
    writeFileSync(join(home, 'config.json'), JSON.stringify({ recentProjects: [project, missing] }));
    const seeded = loadConfig();
    assert.deepEqual(seeded.projects, [project]);
    assert.equal(seeded.projectsSeeded, true);
    saveConfig(seeded, { projects: [] });
    assert.deepEqual(loadConfig().projects, []);
  } finally { process.env.RINFORZO_HOME = oldHome; }
});

test('projects are found from where the user has worked before', () => {
  const project = makeRepo('found');
  const gone = join(scratch, 'gone');
  writeFileSync(join(scratch, 'claude/projects/one/c.jsonl'), `{"type":"mode"}\n${JSON.stringify({ type: 'user', cwd: project })}\n`);
  writeFileSync(join(scratch, 'claude/projects/one/d.jsonl'), `${JSON.stringify({ type: 'user', cwd: gone })}\n`);
  // The test folder is a temporary one, which are left out for real users.
  assert.deepEqual(findProjects(), []);
  assert.deepEqual(findProjects(12, []), [project]);
});

test('model servers on this Mac are found, and silent ones do no harm', async () => {
  const model = await fakeModel();
  const port = Number(new URL(model.url).port);
  assert.deepEqual(await findModels([['Mine', port], ['Nobody', 9]]), [{ name: 'Mine', url: `http://127.0.0.1:${port}`, model: '/m/Tiny-Q4-00001-of-00002.gguf' }]);
  model.close();
});
