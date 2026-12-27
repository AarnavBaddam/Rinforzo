import { cleanup, fakes, scratch } from './helpers.ts';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { DEFAULTS, setSecret, type Config } from '../src/config.ts';
import { Limits, resetCredits } from '../src/limits.ts';
import { Orchestrator } from '../src/orchestrator.ts';
import { Store } from '../src/store.ts';
import type { Adapter, AdapterContext, AgentId, TaskManifest, TaskView } from '../src/types.ts';

before(() => { process.env.RINFORZO_HOME ??= join(scratch, 'home'); });
after(cleanup);

const stateFile = join(scratch, 'codex-state.json');
const writeState = (s: object) => { writeFileSync(stateFile, JSON.stringify(s)); process.env.CODEX_FAKE_STATE = stateFile; };
const state = () => JSON.parse(readFileSync(stateFile, 'utf8'));
const future = Math.floor(Date.now() / 1000) + 3600;
const credits = () => ({ availableCount: 2, credits: [
  { id: 'late', resetType: 'x', status: 'available', grantedAt: 1, expiresAt: future + 7200, title: 'Late', description: 'later' },
  { id: 'bad', resetType: 'x', status: 'used', grantedAt: 1, expiresAt: null, title: null, description: null },
  { id: 'soon', resetType: 'x', status: 'available', grantedAt: 1, expiresAt: future, title: null, description: null },
  { id: '', resetType: 'x', status: 'available', grantedAt: 1, expiresAt: null, title: 'No id', description: null },
  { id: 'never', resetType: 'x', status: 'available', grantedAt: 1, expiresAt: null, title: 'No expiry', description: null },
]});
const makeLimits = (o: object = {}) => {
  const config: Config = { ...structuredClone(DEFAULTS), claude: { bin: join(fakes, 'claude.mjs'), model: null, effort: null }, codex: { bin: join(fakes, 'codex.mjs'), model: null, effort: null, searchModel: 'gpt-6-luna' }, ...o } as Config;
  return new Limits({ config: () => config, changed: () => {}, consumeTimeoutMs: 200 });
};

test('resetCredits keeps available credits with an id, soonest first, and tolerates bad data', () => {
  assert.deepEqual(resetCredits(credits()), { count: 2, list: [
    { id: 'soon', title: null, about: null, expiresAt: future * 1000 },
    { id: 'late', title: 'Late', about: 'later', expiresAt: (future + 7200) * 1000 },
    { id: 'never', title: 'No expiry', about: null, expiresAt: null },
  ] });
  assert.equal(resetCredits(null), null);
  assert.equal(resetCredits({}), null);
  assert.equal(resetCredits({ availableCount: 1.5, credits: [] }), null);
  assert.equal(resetCredits({ availableCount: -1, credits: [] }), null);
  assert.deepEqual(resetCredits({ availableCount: 1, credits: null }), { count: 1, list: [] });
  assert.deepEqual(resetCredits({ availableCount: 1, credits: 'nope' }), { count: 1, list: [] });
});

test('read() reports resets, and a successful reset reads again and empties the window', async () => {
  writeState({ usedPercent: 100, resetsAt: future, rateLimitResetCredits: credits(), outcome: 'reset' });
  const limits = makeLimits();
  await limits.read();
  assert.deepEqual(limits.list().find((l) => l.agent === 'codex')!.resets!.list.map((c) => c.id), ['soon', 'late', 'never']);
  assert.equal(limits.list().find((l) => l.agent === 'codex')!.windows[0]!.used, 1);
  assert.equal(await limits.consumeReset('soon'), 'reset');
  assert.equal(limits.list().find((l) => l.agent === 'codex')!.windows[0]!.used, 0);
  assert.ok(limits.clearedAt('codex')! > 0);
  const call = state().calls[0];
  assert.equal(call.params.creditId, 'soon');
  assert.match(call.params.idempotencyKey, /^[0-9a-f-]{36}$/);
});

test('two presses at the same time send one request', async () => {
  writeState({ usedPercent: 100, resetsAt: future, rateLimitResetCredits: credits(), outcome: 'reset' });
  const limits = makeLimits();
  await limits.read();
  const [a, b] = await Promise.all([limits.consumeReset(), limits.consumeReset()]);
  assert.deepEqual([a, b], ['reset', 'reset']);
  assert.equal(state().calls.length, 1);
  assert.equal(state().calls[0].params.creditId, 'soon', 'first on the list');
});

test('a time-out keeps the key, a clear outcome drops it', async () => {
  writeState({ usedPercent: 100, resetsAt: future, rateLimitResetCredits: credits(), hang: true });
  const limits = makeLimits();
  await limits.read();
  await assert.rejects(limits.consumeReset(), /Codex did not answer/);
  const firstKey = state().calls[0].params.idempotencyKey;
  writeState({ ...state(), hang: false, outcome: 'reset' });
  assert.equal(await limits.consumeReset(), 'reset');
  assert.equal(state().calls[1].params.idempotencyKey, firstKey, 'same attempt, same key');
  writeState({ ...state(), outcome: 'alreadyRedeemed' });
  assert.equal(await limits.consumeReset(), 'alreadyRedeemed');
  assert.notEqual(state().calls[2].params.idempotencyKey, firstKey, 'new attempt, new key');
});

test('each refusal gives its message, and an unknown Codex and an API key refuse too', async () => {
  writeState({ usedPercent: 100, resetsAt: future, rateLimitResetCredits: credits(), outcome: 'nothingToReset' });
  const limits = makeLimits();
  await limits.read();
  await assert.rejects(limits.consumeReset(), /less than 80% of a limit is left/);
  writeState({ ...state(), outcome: 'noCredit' });
  await assert.rejects(limits.consumeReset(), /no saved reset on this account any more/);
  writeState({ ...state(), unknown: true });
  await assert.rejects(limits.consumeReset(), /This version of Codex cannot use a reset/);
  await assert.rejects(limits.consumeReset('missing'), /no longer saved on this account/);
});

test('an unknown outcome keeps the idempotency key for the next try', async () => {
  writeState({ usedPercent: 100, resetsAt: future, rateLimitResetCredits: credits(), outcome: 'mysterious' });
  const limits = makeLimits();
  await limits.read();
  await assert.rejects(limits.consumeReset(), /not certain that the reset was used/);
  const key = state().calls[0].params.idempotencyKey;
  writeState({ ...state(), outcome: 'reset' });
  assert.equal(await limits.consumeReset(), 'reset');
  assert.equal(state().calls[1].params.idempotencyKey, key);
});

test('clearedAt does not move on later readings, and a batch without a full window does not set it', () => {
  const limits = makeLimits();
  const full = (id: string, minutes: number, used: number) => ({ id, label: id, used, minutes, resetsAt: Date.now() + 3600_000 });
  limits.heard('claude', [full('five_hour', 300, 1), full('seven_day', 10_080, 1)]);
  limits.heard('claude', [full('five_hour', 300, 0.2)]);
  assert.equal(limits.clearedAt('claude'), null, 'the week was full and is not in this batch');
  limits.heard('claude', [full('five_hour', 300, 0.2), full('seven_day', 10_080, 0.2)]);
  const at = limits.clearedAt('claude')!;
  assert.ok(at > 0);
  limits.heard('claude', [full('five_hour', 300, 0.2), full('seven_day', 10_080, 0.2)]);
  assert.equal(limits.clearedAt('claude'), at, 'no new clear');
  const past = makeLimits();
  past.heard('claude', [{ id: 'five_hour', label: '5 hours', used: 1, minutes: 300, resetsAt: Date.now() - 1000 }]);
  past.heard('claude', [{ id: 'five_hour', label: '5 hours', used: 0.2, minutes: 300, resetsAt: Date.now() + 3600_000 }]);
  assert.equal(past.clearedAt('claude'), null, 'its reset time had already passed');
});

test('an OpenAI API key refuses, since saved resets need a ChatGPT sign-in', async () => {
  writeState({ usedPercent: 100, resetsAt: future, rateLimitResetCredits: credits(), outcome: 'reset' });
  const limits = makeLimits();
  await limits.read();
  await setSecret('openai', 'k'.repeat(20));
  try { await assert.rejects(limits.consumeReset(), /OpenAI API key/); } finally { await setSecret('openai', null); }
});

test('heard() notices a limit that cleared by itself, only when none stays full', () => {
  const limits = makeLimits();
  limits.heard('claude', [{ id: 'five_hour', label: '5 hours', used: 1, minutes: 300, resetsAt: Date.now() + 3600_000 }, { id: 'seven_day', label: 'Week', used: 1, minutes: 10_080, resetsAt: Date.now() + 86400_000 }]);
  assert.equal(limits.clearedAt('claude'), null, 'nothing known yet');
  limits.heard('claude', [{ id: 'five_hour', label: '5 hours', used: 0.2, minutes: 300, resetsAt: Date.now() + 3600_000 }, { id: 'seven_day', label: 'Week', used: 1, minutes: 10_080, resetsAt: Date.now() + 86400_000 }]);
  assert.equal(limits.clearedAt('claude'), null, 'the week is still full');
  limits.heard('claude', [{ id: 'five_hour', label: '5 hours', used: 0.2, minutes: 300, resetsAt: Date.now() + 3600_000 }, { id: 'seven_day', label: 'Week', used: 0.95, minutes: 10_080, resetsAt: Date.now() + 86400_000 }]);
  assert.equal(limits.clearedAt('claude'), null, '0.95 is a wobble, not a clear');
  limits.heard('claude', [{ id: 'five_hour', label: '5 hours', used: 0.2, minutes: 300, resetsAt: Date.now() + 3600_000 }, { id: 'seven_day', label: 'Week', used: 0.9, minutes: 10_080, resetsAt: Date.now() + 86400_000 }]);
  assert.ok(limits.clearedAt('claude')! > 0);
});

const HIT = "You've hit your 5-hour limit · resets 11:30pm (America/Chicago)";
function makeOrch(clearedAt: () => number | null) {
  const config: Config = { ...structuredClone(DEFAULTS), saveContent: true };
  const adapter = (id: AgentId): Adapter => ({ id, health: async () => ({ ok: true, detail: '' }), startTask: (_m: TaskManifest, _ctx: AdapterContext) => ({ cancelTask: async () => {}, getUsage: () => ({}), async* streamEvents() { throw new Error(HIT); } }) });
  const orch = new Orchestrator({ store: new Store(':memory:'), config: () => config, adapters: { claude: adapter('claude'), codex: adapter('codex'), local: adapter('local') }, clearedAt });
  return { orch };
}
const settle = async (orch: Orchestrator, view: TaskView) => { await orch.wait([view.id], 5000); return orch.task(view.id)!; };

test('a conversation waiting on a limit goes on at once when clearedAt is later than the run ended', async () => {
  let cleared: number | null = null;
  const { orch } = makeOrch(() => cleared);
  const first = await settle(orch, orch.startRun({ prompt: 'x', mode: 'solo', agent: 'claude' }));
  orch.resumeRested(Date.now());
  assert.equal(orch.thread(first.id).length, 1, 'not cleared yet');
  cleared = first.endedAt! + 1;
  orch.resumeRested(cleared);
  assert.equal(orch.thread(first.id).length, 2, 'cleared by itself, so at once');
  await orch.shutdown();
});

test('it does not go on when nothing cleared', async () => {
  const { orch } = makeOrch(() => null);
  const first = await settle(orch, orch.startRun({ prompt: 'x', mode: 'solo', agent: 'claude' }));
  orch.resumeRested(first.result!.limit!.resetsAt! - 60_000);
  assert.equal(orch.thread(first.id).length, 1);
  await orch.shutdown();
});

test('a window that is new in this batch can clear by itself, and list() carries clearedAt', () => {
  const limits = makeLimits();
  const full = (id: string, minutes: number, used: number) => ({ id, label: id, used, minutes, resetsAt: Date.now() + 3600_000 });
  limits.heard('claude', [full('five_hour', 300, 1)]);
  limits.heard('claude', [full('five_hour', 300, 1), full('seven_day', 10_080, 1)]);
  assert.equal(limits.clearedAt('claude'), null, 'the week was just seen full');
  limits.heard('claude', [full('five_hour', 300, 0.2), full('seven_day', 10_080, 0.2)]);
  const at = limits.clearedAt('claude')!;
  assert.ok(at > 0);
  assert.equal(limits.list().find((l) => l.agent === 'claude')!.clearedAt, at);
});
