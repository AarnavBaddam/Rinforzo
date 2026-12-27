import { cleanup, scratch } from './helpers.ts';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { DEFAULTS, type Config } from '../src/config.ts';
import { FEATURES, Pulse } from '../src/pulse.ts';
import type { TaskView } from '../src/types.ts';

const got: { path: string; body: any }[] = [];
let status = 200;
const store = createServer(async (req, res) => {
  let text = '';
  for await (const c of req) text += c;
  if (status === 200) got.push({ path: req.url!, body: JSON.parse(text).fields });
  res.writeHead(status).end('{}');
});
before(async () => {
  mkdirSync(process.env.RINFORZO_HOME!, { recursive: true });
  await new Promise<void>((r) => store.listen(0, '127.0.0.1', r));
  process.env.RINFORZO_PULSE = `http://127.0.0.1:${(store.address() as AddressInfo).port}`;
});
after(() => { store.close(); cleanup(); });

const file = () => join(scratch, 'home', 'pulse.json');
const task = (id: string, o: object = {}) => ({ id, rootId: id, parentId: null, agent: 'claude', state: 'completed', title: 'SECRET-TITLE', prompt: 'SECRET-PROMPT', projectDir: '/Users/anna/SECRET', permissions: { tools: true, write: true, app: false, delegate: true, full: false, screen: false }, result: null, ...o }) as unknown as TaskView;
const plain = (f: any): any => ('mapValue' in f ? Object.fromEntries(Object.entries(f.mapValue.fields ?? {}).map(([k, v]) => [k, plain(v)])) : 'integerValue' in f ? Number(f.integerValue) : f.stringValue ?? f.booleanValue);
const day = (i: number) => plain({ mapValue: { fields: got[i]!.body } });

test('without a yes nothing is kept or sent', async () => {
  const pulse = new Pulse({ config: () => DEFAULTS, version: '0.10.0' });
  pulse.run(task('a'), [task('a')]);
  pulse.route('POST', '/api/queue');
  await pulse.send();
  pulse.changed();
  assert.equal(DEFAULTS.share, false);
  assert.equal(got.length, 0);
  assert.ok(!existsSync(file()));
  pulse.close();
});

test('with a yes, a day goes out when it is over, with counts and nothing about the work', async () => {
  const config: Config = { ...structuredClone(DEFAULTS), share: true };
  let now = new Date(2027, 0, 6, 12).getTime(); // a Wednesday
  const pulse = new Pulse({ config: () => config, version: '0.10.0', now: () => now });
  pulse.changed();
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(got.length, 1);
  assert.deepEqual([day(0).first, day(0).runs, day(0).used], [true, 0, {}], 'saying yes tells that somebody new is here');

  const lead = task('b');
  pulse.run(lead, [lead, task('c', { parentId: 'b', rootId: 'b', agent: 'local' })]);
  pulse.run(lead, [lead]); // the same one again
  pulse.run(task('d', { state: 'failed' }), [task('d', { state: 'failed' })]);
  pulse.route('POST', '/api/queue');
  pulse.route('POST', '/api/git/%2FUsers%2Fanna%2FSECRET/push');
  pulse.route('GET', '/api/git/%2FUsers%2Fanna%2FSECRET');
  await pulse.send();
  assert.equal(got.length, 1, 'not before the day is over');
  assert.equal(pulse.preview().runs, 2);

  now += 24 * 3600_000;
  status = 503;
  await pulse.send();
  assert.equal(got.length, 1);
  status = 200;
  await pulse.send();
  assert.equal(got.length, 2, 'kept until the store can be reached');
  const sent = day(1);
  assert.deepEqual(sent.used, { claude: 2, local: 1, team: 1, write: 2, queue: 1, git: 1 });
  assert.deepEqual([sent.day, sent.first, sent.week, sent.month, sent.runs, sent.done, sent.failed], ['2027-01-06', false, true, true, 2, 1, 1]);
  assert.doesNotMatch(JSON.stringify(got) + readFileSync(file(), 'utf8'), /SECRET|anna/);
  assert.ok(Object.keys(sent.used).every((k) => (FEATURES as readonly string[]).includes(k)));

  // The next day is in the same week and month, and a day without work is not sent.
  pulse.route('GET', '/api/usage');
  now += 24 * 3600_000;
  await pulse.send();
  assert.deepEqual([day(2).week, day(2).month], [false, false]);
  now += 24 * 3600_000;
  await pulse.send();
  assert.equal(got.length, 3);

  pulse.route('GET', '/api/usage');
  config.share = false;
  pulse.changed();
  assert.ok(!existsSync(file()), 'a no throws away what was not sent');
  now += 24 * 3600_000;
  await pulse.send();
  assert.equal(got.length, 3);
  pulse.close();
});

test('feedback goes out only with words and a part, and says when it did not arrive', async () => {
  const pulse = new Pulse({ config: () => DEFAULTS, version: '0.10.0' });
  await pulse.feedback({ area: 'code', kind: 'annoying', text: ' Too many clicks ' });
  assert.equal(got.at(-1)!.path, '/feedback');
  assert.deepEqual(Object.keys(got.at(-1)!.body).sort(), ['app', 'area', 'day', 'kind', 'macos', 'text', 'v']);
  assert.equal(got.at(-1)!.body.text.stringValue, 'Too many clicks');
  await assert.rejects(pulse.feedback({ area: 'code', kind: 'annoying', text: ' ' }), /Write something/);
  await assert.rejects(pulse.feedback({ area: 'nonsense', kind: 'idea', text: 'x' }), /Choose/);
  await assert.rejects(pulse.feedback({ area: 'code', kind: 'idea', text: 'x'.repeat(2001) }), /too long/);
  status = 403;
  await assert.rejects(pulse.feedback({ area: 'code', kind: 'idea', text: 'x' }), /could not be sent/);
  status = 200;
  pulse.close();
});
