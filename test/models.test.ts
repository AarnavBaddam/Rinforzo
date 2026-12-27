import { cleanup, fakes, scratch } from './helpers.ts';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { after, test, type TestContext } from 'node:test';
import { DEFAULTS, loadConfig, saveConfig, type Config, type LocalModel } from '../src/config.ts';
import { findModel, InTheWay, Models } from '../src/models.ts';

after(cleanup);

const freePort = () => new Promise<number>((resolve) => { const s = createServer().listen(0, '127.0.0.1', () => { const { port } = s.address() as { port: number }; s.close(() => resolve(port)); }); });
const command = (port: number, extra = '') => `'${process.execPath}' '${join(fakes, 'model.mjs')}' ${port} ${extra}`.trim();
const up = (m: LocalModel) => fetch(`${m.url}/props`).then(() => true, () => false);
const until = async (what: () => Promise<boolean>) => { for (let i = 0; i < 100; i++) { if (await what()) return; await new Promise((r) => setTimeout(r, 50)); } assert.fail('It did not happen in time.'); };

async function setUp(t: TestContext, starts: ((port: number) => string | null)[]) {
  const list: LocalModel[] = [];
  for (const [i, start] of starts.entries()) { const port = await freePort(); list.push({ id: `m${i}`, name: `Model ${i}`, url: `http://127.0.0.1:${port}`, start: start(port), model: null }); }
  const state = { config: { ...DEFAULTS, local: { ...DEFAULTS.local, models: list, active: 'm0' } } as Config, working: false };
  const models = new Models({ config: () => state.config, activate: (active) => { state.config = { ...state.config, local: { ...state.config.local, active } }; }, changed() {}, working: () => state.working });
  t.after(() => models.close());
  return { list: list as [LocalModel, LocalModel], models, state };
}
const outside = async (t: TestContext, m: LocalModel, extra = '') => {
  const child = spawn('/bin/sh', ['-c', `exec ${command(Number(new URL(m.url).port), extra)}`], { stdio: 'ignore' });
  t.after(() => child.kill());
  await until(() => up(m));
};

test('switching starts the new model and stops the one Rinforzo had loaded', async (t) => {
  const { list: [a, b], models, state } = await setUp(t, [command, command]);
  await models.ready(a, new AbortController());
  assert.ok(await up(a));
  await models.use(b, false);
  assert.equal(state.config.local.active, 'm1');
  assert.equal((await models.status()).models[1]!.state, 'loading');
  await until(() => up(b));
  assert.equal(await up(a), false);
  await until(async () => (await models.status()).models[1]!.state === 'ready');
  const { name, ok, models: seen } = await models.status();
  assert.deepEqual([name, ok, seen.map((m) => [m.state, m.ours])], ['Model 1', true, [['off', false], ['ready', true]]]);
  await models.close();
  assert.equal(await up(b), false);
});

test('a model started by something else is stopped only when the user says so', async (t) => {
  const { list: [a, b], models, state } = await setUp(t, [command, command]);
  await outside(t, a);
  await assert.rejects(models.use(b, false), (e: unknown) => e instanceof InTheWay && e.by.id === 'm0');
  await assert.rejects(models.ready(b, new AbortController()), InTheWay);
  assert.equal(state.config.local.active, 'm0');
  await assert.rejects(models.stop(a, false), /only stops it if you say so/);
  assert.ok(await up(a));
  assert.equal(await up(b), false);
  await models.use(b, true);
  await until(() => up(b));
  assert.equal(await up(a), false);
});

test('a sleeping model is not in the way', async (t) => {
  const { list: [a, b], models } = await setUp(t, [command, command]);
  await outside(t, a, 'asleep');
  await models.ready(b, new AbortController());
  assert.ok(await up(a) && await up(b));
});

test('no switching while the local model works, and clear words when one cannot start', async (t) => {
  const { list: [a, b], models, state } = await setUp(t, [() => 'echo out of memory; exit 3', () => null]);
  state.working = true;
  await assert.rejects(models.use(b, false), /Switch when it is done/);
  state.working = false;
  await assert.rejects(models.ready(a, new AbortController()), /Model 0 did not start\. out of memory/);
  assert.match((await models.status()).models[0]!.error!, /out of memory/);
  await assert.rejects(models.ready(b, new AbortController()), /Start it yourself, or give it a start command/);
});

test('stopping a task stops the loading it asked for', async (t) => {
  const { list: [a], models } = await setUp(t, [() => 'sleep 47']);
  const stop = new AbortController();
  const loading = models.ready(a, stop.signal);
  setTimeout(() => stop.abort(), 300);
  await assert.rejects(loading, { name: 'AbortError' });
  const { state, error, ours } = (await models.status()).models[0]!;
  assert.deepEqual([state, error, ours], ['off', null, false]);
});

test('the list is checked, found by short names, and grows out of the old single address', () => {
  const m = (id: string, name: string, url = 'http://127.0.0.1:1') => ({ id, name, url, start: null, model: null });
  const list = [m('qwen', 'Qwen4 35B'), m('muse', 'Muse Glimmer'), m('muse-small', 'Muse small')];
  assert.equal(findModel(list, 'Q')?.id, 'qwen');
  assert.equal(findModel(list, 'muse')?.id, 'muse');
  assert.equal(findModel(list, 'mus'), null);
  for (const [bad, why] of [[[], /at least one/], [[m('a', 'A'), m('a', 'B')], /two local models/], [[m('stop', 'Stop')], /short name/], [[{ ...m('a', 'A'), start: 'x\ny' }], /one line/]] as const) assert.throws(() => saveConfig(DEFAULTS, { local: { models: bad } }), why);
  mkdirSync(join(scratch, 'home'), { recursive: true });
  // The active model leaving the list must not leave the setting pointing at nothing.
  assert.equal(saveConfig(saveConfig(DEFAULTS, { local: { models: list, active: 'muse' } }), { local: { models: [list[0]] } }).local.active, 'qwen');
  writeFileSync(join(scratch, 'home/config.json'), '{"local":{"url":"http://127.0.0.1:8090"}}');
  assert.equal(loadConfig().local.models[0]!.url, 'http://127.0.0.1:8090');
});
