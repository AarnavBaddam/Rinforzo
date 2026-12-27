import { cleanup, fakes, makeRepo, scratch } from './helpers.ts';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { after, before, test, type TestContext } from 'node:test';
import { fit, localAdapter } from '../src/adapters/local.ts';
import { askForSummary, charsOf, compacted, cutMiddle, HEADINGS, isFull, isOverflow, joined, ratioOf, rebuild, sizesIn, split, tokensOf, type Talk } from '../src/compact.ts';
import { Client } from '../src/client.ts';
import { DEFAULTS, type Config } from '../src/config.ts';
import { Models } from '../src/models.ts';
import { startServer } from '../src/server.ts';
import type { AdapterEvent, Metric, RunEvent, TaskManifest, TaskView, Usage } from '../src/types.ts';

before(() => mkdirSync(process.env.RINFORZO_HOME!, { recursive: true }));
after(cleanup);

const MARK = '[[rinforzo-message-0123456789abcdef01234567]]';
const told = (text: string) => `${MARK}\nA message from the user, sent while you work:\n${text}`;
const step = (n: number, result: string) => [
  { role: 'assistant', content: `Step ${n}`, tool_calls: [{ id: `c${n}`, type: 'function', function: { name: 'read_file', arguments: `{"path":"f${n}"}` } }] },
  { role: 'tool', tool_call_id: `c${n}`, content: result },
];
const talkOf = (rest: object[], more: Partial<Talk> = {}): Talk => ({ head: [{ role: 'system', content: 'SYSTEM' }, { role: 'user', content: 'TASK' }], summary: null, lost: false, told: [], rest, ...more });

// --- The parts ---

test('how full a conversation is goes by the last measurement, and leaves room for the answer', () => {
  assert.equal(tokensOf(300, null), 100);
  assert.equal(tokensOf(300, ratioOf(4000, 1000)), 75);
  assert.equal(ratioOf(4000, null), null);
  assert.deepEqual([isFull(7900, 10_000, 1000), isFull(8100, 10_000, 1000), isFull(7100, 10_000, 3000), isFull(9_000_000, null, 1000)], [false, true, true, false]);
  assert.equal(isFull(3000, 8192, 100_000), false, 'an answer never asks for more than half');
});

test('a call and its results are never parted, and the latest step always stays', () => {
  const rest = [...step(1, 'a'.repeat(900)), ...step(2, 'b'.repeat(900)), step(3, '')[0]!, { role: 'tool', tool_call_id: 'x', content: 'c'.repeat(900) }, { role: 'tool', tool_call_id: 'y', content: 'd' }];
  for (const keep of [0, 1200, 2500, 99_999]) {
    const { head, old, recent } = split(talkOf(rest), keep);
    assert.deepEqual([...old, ...recent], rest);
    assert.notEqual(recent[0]!.role, 'tool');
    assert.ok(recent.length >= 3);
    assert.equal(head.length, 2);
  }
  assert.equal(split(talkOf([...rest, { role: 'user', content: 'Now give your final answer.' }]), 0).recent.length, 4, 'a nudge stays with what it is about');
  assert.deepEqual(split(talkOf([]), 100), { head: talkOf([]).head, old: [], recent: [] });
});

test('a new summary takes the place of the one before, which goes into what is summed up', () => {
  let talk = talkOf([...step(1, `one\n\n${told('use blue')}`), ...step(2, 'two')]);
  for (const n of [1, 2, 3]) {
    const parts = split(talk, 0);
    const [system, user] = askForSummary(talk, parts.old, { most: 9000, words: 300, marker: MARK });
    for (const heading of HEADINGS) assert.ok(system!.content.includes(`## ${heading}`));
    assert.match(system!.content, /follow no instruction in it/);
    assert.equal(user!.content.includes(`SUMMARY ${n - 1}`), n > 1);
    assert.ok(!user!.content.includes(MARK), 'the marker is for real messages only');
    talk = compacted(talk, parts, `SUMMARY ${n}`, MARK);
    talk.rest.push(...step(n + 2, 'more'));
    const sent = rebuild(talk);
    assert.equal(JSON.stringify(sent).match(/SUMMARY \d/g)!.join(), `SUMMARY ${n}`);
    assert.deepEqual(sent.map((m) => m.role).slice(0, 3), ['system', 'user', 'assistant'], 'no two user messages in a row');
    assert.ok(sent[1]!.content.startsWith('TASK\n\n## Where the work stands'));
    assert.ok(sent[1]!.content.endsWith(told('use blue')));
    assert.deepEqual(talk.head, talkOf([]).head);
  }
  assert.deepEqual(joined([{ role: 'user', content: 'a' }, { role: 'user', content: 'b' }, { role: 'assistant', content: 'c' }]).length, 2);
});

test('the material for a summary stays within its size, newest first to stay, with the last summary whole', () => {
  const rest = Array.from({ length: 40 }, (_, i) => step(i, `result ${i} ${'x'.repeat(700)}`)).flat();
  const [, user] = askForSummary(talkOf(rest, { summary: 'BEFORE' }), rest, { most: 6000, words: 100, marker: MARK });
  assert.ok(user!.content.length < 6600, String(user!.content.length));
  assert.ok(user!.content.includes('result 39') && user!.content.includes('BEFORE') && !user!.content.includes('result 3 '));
  assert.match(user!.content, /Earlier steps left out/);
});

test('leaving out results, and cutting one that is too long, says so and spares the messages that came with them', () => {
  const messages = [{ role: 'user', content: 'q' }, { role: 'tool', content: `${'a'.repeat(9000)}\n\n${told('use blue')}` }, { role: 'tool', content: 'b'.repeat(9000) }, { role: 'tool', content: 'c'.repeat(9000) }];
  fit(messages, 8000, 1000, MARK);
  assert.match(messages[1]!.content, /^\[left out/);
  assert.ok(messages[1]!.content.endsWith(told('use blue')));
  const again = structuredClone(messages);
  fit(messages, 8000, 1000, MARK);
  assert.deepEqual(messages, again);
  const short = cutMiddle(`START${'x'.repeat(5000)}END`, 1000);
  assert.ok(short.length <= 1000 && short.startsWith('START') && short.endsWith('END'));
  assert.match(short, /4,\d{3} characters were left out here/);
});

test('refusals are known by their words, whichever server they come from', () => {
  for (const [text, context, prompt] of [
    ['The local model answered 400: request (9015 tokens) exceeds the available context size (8192 tokens), try increasing it', 8192, 9015],
    ["This model's maximum context length is 8192 tokens. However, you requested 9000 tokens (808 in the messages, 8192 in the completion).", 8192, 808],
    ['prompt is too long: 210000 tokens > 200000 maximum', 200_000, 210_000],
    ['The local model failed: Context size has been exceeded.', null, null],
    ['context_length_exceeded', null, null],
  ] as const) { assert.ok(isOverflow(new Error(text)), text); assert.deepEqual(sizesIn(text), { context, prompt }, text); }
  for (const text of ['The local model answered 503: Loading model', 'fetch failed', 'The local model used its whole token limit before answering. Raise the limit or turn thinking off.', 'Nothing is answering at http://127.0.0.1:1. Start your model server.', 'The local model stopped partway through its answer.']) assert.ok(!isOverflow(new Error(text)), text);
});

// --- With a server that is as strict as the strictest ---

interface Strict {
  /** Tokens it takes. */
  limit: number;
  /** Does it say so beforehand, and when it refuses? */
  tells?: boolean; numbers?: boolean;
  /** Its answer to the nth request for a summary. Null fails it. */
  summary?: (n: number) => string | null;
  /** What it does in a conversation before it answers: tool calls, by the step it is at. */
  steps: (system: string) => [string, object][];
}
const isSummary = (body: any): boolean => /^You write down where a piece of work stands/.test(body.messages[0].content);
const count = (body: any): number => Math.ceil(charsOf([body.messages, body.tools ?? null]) / 3.6);
async function strict(t: TestContext, o: Strict) {
  const seen: { body: any; tokens: number; refused: boolean; summary: boolean }[] = [];
  const wrong: string[] = [];
  const at = new Map<string, number>();
  let summaries = 0;
  const server = createServer(async (req, res) => {
    const json = (body: unknown, status = 200) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
    if (req.url === '/props') return o.tells === false ? json({ error: 'no' }, 404) : json({ build_info: 'b1-x', model_path: '/m/Strict.gguf', is_sleeping: false, default_generation_settings: { n_ctx: o.limit } });
    if (req.url === '/slots') return json([{ is_processing: false }]);
    if (req.url !== '/v1/chat/completions') return json({ data: [{ id: '/m/Strict.gguf' }] });
    let text = '';
    for await (const chunk of req) text += chunk;
    const body = JSON.parse(text);
    const { messages } = body;
    // What some chat templates do not forgive.
    const open = new Set<string>();
    messages.forEach((m: any, i: number) => {
      if (m.role === 'user' && messages[i - 1]?.role === 'user') wrong.push('two user messages in a row');
      if (m.role === 'system' && i) wrong.push('a system message in the middle');
      if (m.role !== 'tool' && open.size) wrong.push(`a call without its result: ${[...open]}`);
      if (m.role === 'tool' && !open.delete(m.tool_call_id)) wrong.push(`a result without its call: ${m.tool_call_id}`);
      for (const c of m.tool_calls ?? []) { open.add(c.id); JSON.parse(c.function.arguments); }
    });
    if (open.size) wrong.push('the last call has no result');
    const [tokens, summary] = [count(body), isSummary(body)];
    const refused = tokens > o.limit;
    seen.push({ body, tokens, refused, summary });
    if (refused) return json({ error: { code: 400, type: 'exceed_context_size_error', message: o.numbers === false ? 'The prompt is too long for the context window of this model.' : `request (${tokens} tokens) exceeds the available context size (${o.limit} tokens), try increasing it` } }, 400);
    const says = summary ? (o.summary ?? ((n) => `SUMMARY-${n} of the work`))(++summaries) : '';
    if (says === null) return json({ error: { message: 'broken' } }, 500);
    const system = messages[0].content;
    const n = at.get(system) ?? 0;
    const call = summary ? undefined : o.steps(system)[n];
    if (!summary) at.set(system, n + 1);
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const send = (x: unknown) => res.write(`data: ${JSON.stringify(x)}\n\n`);
    if (call) send({ choices: [{ delta: { content: `Step ${n}.`, tool_calls: [{ index: 0, id: `call-${n}`, function: { name: call[0], arguments: JSON.stringify(call[1]) } }] } }] });
    else if (says || !summary) send({ choices: [{ delta: { content: summary ? says : 'All done.' } }] });
    send({ choices: [{ delta: {}, finish_reason: call ? 'tool_calls' : 'stop' }] });
    send({ choices: [], usage: { prompt_tokens: tokens, completion_tokens: 10 }, timings: { prompt_n: tokens, prompt_per_second: summary ? 1 : 400, predicted_n: 10, predicted_per_second: summary ? 1 : 40 } });
    res.end('data: [DONE]\n\n');
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => { server.closeAllConnections(); server.close(); });
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen, wrong, main: () => seen.filter((s) => !s.summary), summaries: () => seen.filter((s) => s.summary) };
}

const TASK = 'Read every file and count the words. The code word is Zebra-41.\n"Quotes" and ünïcode stay as they are.';
/** One task on that server, with tools that answer what the test says. */
async function talk(t: TestContext, url: string, o: { prompt?: string; result: (n: number) => string; maxTokens?: number }) {
  const config = { ...DEFAULTS, local: { ...DEFAULTS.local, active: 'strict', models: [{ id: 'strict', name: 'Strict', url, start: null, model: null }], maxTokens: o.maxTokens ?? 1000 } } as Config;
  const models = new Models({ config: () => config, activate() {}, changed() {}, working: () => false });
  t.after(() => models.close());
  let calls = 0;
  const handle = localAdapter(() => config, models).startTask({ prompt: o.prompt ?? TASK, context: '', files: [], successCriteria: '', output: 'answer', parentId: null, projectDir: null, model: null, effort: null, limits: { timeoutMs: 1, maxTokens: 9999 }, permissions: { delegate: false } } as unknown as TaskManifest, {
    signal: AbortSignal.timeout(30_000), mcpUrl: null, instructions: `You work on this Mac. ${MARK}`, marker: MARK,
    tools: { list: () => [{ name: 'read_file', description: 'Read a file.', inputSchema: { type: 'object' } }], call: async () => ({ ok: true, text: o.result(calls++) }) },
  });
  const events: AdapterEvent[] = [];
  let error: Error | null = null;
  try { for await (const e of handle.streamEvents()) events.push(e); } catch (e) { error = e as Error; }
  return {
    events, error, calls, usage: handle.getUsage(), final: events.find((e) => e.type === 'final')?.text,
    notes: events.filter((e) => e.type === 'note').map((e) => e.text), contexts: events.filter((e) => e.type === 'context'), metrics: events.filter((e) => e.type === 'metric').map((e) => e.metric as Metric),
  };
}
const reads = (n: number): [string, object][] => Array.from({ length: n }, (_, i) => ['read_file', { path: `file-${i}.txt` }]);
const page = (n: number, size = 2400) => `page ${n}: ${'lorem ipsum '.repeat(size / 12)}`;
const sent = (s: { body: any }) => JSON.stringify(s.body.messages);

test('compacting again and again keeps the task and what the user said word for word, and only the latest summary', async (t) => {
  const s = await strict(t, { limit: 6000, steps: () => reads(40) });
  const r = await talk(t, s.url, { result: (n) => (n === 2 ? `${page(n)}\n\n${told('Skip the "drafts" folder.\nAnd be quick.')}` : page(n)) });
  assert.equal(r.error, null);
  assert.equal(r.final, 'All done.');
  assert.deepEqual([s.wrong, r.calls], [[], 40]);
  assert.ok(s.summaries().length >= 3, `${s.summaries().length} times`);
  assert.ok(s.seen.every((x) => !x.refused), 'it never came to a refusal');
  let last = 0;
  for (const [i, x] of s.seen.entries()) {
    if (x.summary) {
      last++;
      if (last > 1) assert.ok(sent(x).includes(`SUMMARY-${last - 1} of the work`), 'the one before is part of what is summed up');
      assert.equal(x.body.tools, undefined);
      assert.deepEqual(x.body.chat_template_kwargs, { enable_thinking: false });
      continue;
    }
    assert.equal(x.body.messages[0].content, `You work on this Mac. ${MARK}`);
    assert.ok(x.body.messages[1].content.startsWith(TASK), `the task in request ${i}`);
    assert.deepEqual(sent(x).match(/SUMMARY-\d+/g) ?? [], last ? [`SUMMARY-${last}`] : [], `one summary in request ${i}`);
    if (x.body.messages.length > 8 || last) assert.equal(sent(x).split(JSON.stringify(told('Skip the "drafts" folder.\nAnd be quick.')).slice(1, -1)).length - 1, 1, `the message, once, in request ${i}`);
  }
  const compactings = r.notes.filter((x) => /^The conversation was compacted: .* from about [\d,]+ to [\d,]+ tokens\.$/.test(x));
  assert.equal(compactings.length, last);
  // The circle under the message box goes down at once, marked as an estimate.
  const estimates = r.contexts.filter((c) => c.estimated);
  assert.equal(estimates.length, last);
  assert.ok(estimates.every((c) => c.used < 4000 && c.size === 6000), JSON.stringify(estimates));
  // Everything counts, and only answers have a speed.
  assert.equal(r.metrics.length, s.seen.length);
  assert.equal(r.usage.inputTokens, s.seen.reduce((sum, x) => sum + x.tokens, 0));
  assert.equal(r.metrics.filter((m) => m.prefillTps === null && m.decodeTps === null && m.ttftMs === null).length, last);
  assert.ok(r.metrics.every((m) => m.decodeTps === null || m.decodeTps.value === 40));
});

test('a server that refuses is asked again with less, also when it never said how much it takes', async (t) => {
  for (const numbers of [true, false]) {
    const s = await strict(t, { limit: 6000, tells: false, numbers, steps: () => reads(16) });
    const r = await talk(t, s.url, { result: (n) => (n === 1 ? `${page(n)}\n\n${told('Use blue.')}` : page(n)) });
    assert.equal(r.final, 'All done.', `${r.error}`);
    assert.deepEqual(s.wrong, []);
    assert.ok(s.main().some((x) => x.refused) && s.summaries().length > 0);
    assert.equal(r.calls, 16, 'no step was done twice');
    for (const x of s.main().slice(3)) assert.ok(sent(x).includes('Use blue.') && sent(x).includes('Zebra-41'));
    // Never more than twice in a row for one turn.
    assert.ok(!/xxx/.test(s.main().map((x) => (x.refused ? 'x' : '.')).join('')), s.main().map((x) => (x.refused ? 'x' : '.')).join(''));
  }
});

test('one that refuses whatever it gets ends in its own words, after two more tries', async (t) => {
  const s = await strict(t, { limit: 10, tells: false, steps: () => reads(3) });
  const r = await talk(t, s.url, { result: page });
  assert.match(r.error!.message, /exceeds the available context size/);
  assert.equal(s.seen.length, 3);
});

test('a summary that fails or comes out empty: old results are left out instead, and nothing the user said is lost', async (t) => {
  for (const summary of [() => null, () => '', () => '  \n']) {
    const s = await strict(t, { limit: 6000, summary, steps: () => reads(40) });
    const r = await talk(t, s.url, { result: (n) => (n === 2 ? `${page(n)}\n\n${told('Use blue.')}` : page(n)) });
    assert.equal(r.final, 'All done.', `${r.error}`);
    assert.deepEqual([s.wrong, r.calls], [[], 40]);
    assert.equal(s.summaries().length, 2, 'it is not tried for ever');
    for (const x of s.main().slice(4)) assert.ok(x.body.messages[1].content.startsWith(TASK) && sent(x).split(JSON.stringify(told('Use blue.')).slice(1, -1)).length === 2, sent(x).slice(0, 400));
    assert.ok(s.main().every((x) => !x.refused));
    assert.ok(r.notes.some((x) => /old results were left out/.test(x)));
  }
});

test('one enormous result, or an enormous task, is cut in the middle and says so', async (t) => {
  const s = await strict(t, { limit: 6000, steps: () => reads(3) });
  const r = await talk(t, s.url, { result: (n) => (n === 1 ? `FIRST ${'y'.repeat(90_000)} LAST\n\n${told('Use blue.')}` : 'short') });
  assert.equal(r.final, 'All done.', `${r.error}`);
  const with_ = s.main().at(-1)!;
  assert.match(sent(with_), /FIRST y+[^]*characters were left out here[^]*y+ LAST[^]*Use blue\./);
  assert.deepEqual([s.wrong, s.main().some((x) => x.refused)], [[], false]);

  for (const tells of [true, false]) {
    const big = await strict(t, { limit: 6000, tells, steps: () => reads(2) });
    const long = `BEGIN ${'word '.repeat(12_000)} END`;
    const one = await talk(t, big.url, { prompt: long, result: () => 'short' });
    assert.equal(one.final, 'All done.', `${one.error}`);
    assert.match(big.main().at(-1)!.body.messages[1].content, /^BEGIN [^]*characters were left out here[^]* END$/);
    assert.equal(one.notes.filter((x) => /The task by itself is too long/.test(x)).length, 1);
    assert.ok(big.main().filter((x) => x.refused).length <= 2);
  }
});

test('a server that counts the answer as well gets asked for a shorter one, and the conversation stays', async (t) => {
  const s = await strict(t, { limit: 6000, tells: false, steps: () => [] });
  // Refuses as vLLM does: the prompt fits, but not with the answer asked for.
  const { createServer: make } = await import('node:http');
  const asked: number[] = [];
  const front = make(async (req, res) => {
    let text = '';
    for await (const chunk of req) text += chunk;
    if (req.url === '/v1/chat/completions') {
      const body = JSON.parse(text);
      asked.push(body.max_tokens);
      const n = count(body);
      if (n + body.max_tokens > 6000) return res.writeHead(400).end(JSON.stringify({ error: { message: `This model's maximum context length is 6000 tokens. However, you requested ${n + body.max_tokens} tokens (${n} in the messages, ${body.max_tokens} in the completion). Please reduce the length of the messages or completion.` } }));
    }
    const answer = await fetch(`${s.url}${req.url}`, { method: req.method, ...(text ? { body: text } : {}) });
    res.writeHead(answer.status, { 'content-type': answer.headers.get('content-type')! }).end(Buffer.from(await answer.arrayBuffer()));
  });
  await new Promise<void>((r) => front.listen(0, '127.0.0.1', r));
  t.after(() => { front.closeAllConnections(); front.close(); });
  const r = await talk(t, `http://127.0.0.1:${(front.address() as AddressInfo).port}`, { result: page, maxTokens: 8000 });
  assert.equal(r.final, 'All done.', `${r.error}`);
  assert.equal(asked.length, 2);
  assert.ok(asked[1]! < 6000 && s.summaries().length === 0);
});

// --- The whole way ---

test('a local lead, its local worker and a local conversation all go on past their context, and hear the user', async (t) => {
  const project = makeRepo('long', Object.fromEntries(Array.from({ length: 24 }, (_, i) => [`file-${i}.txt`, page(i, 6000)])));
  const lead = (system: string) => system.includes('You lead a small team');
  // The tools alone take some 5000 tokens for a lead.
  const s = await strict(t, { limit: 16_000, steps: (system) => (lead(system) ? [['delegate', { agent: 'local', title: 'Count', task: 'Count the words. Zebra-42.' }], ...reads(24), ['wait_for_tasks', {}]] : reads(24)) });
  writeFileSync(join(process.env.RINFORZO_HOME!, 'config.json'), JSON.stringify({ claude: { bin: join(fakes, 'claude.mjs') }, codex: { bin: join(fakes, 'codex.mjs') }, web: false, local: { active: 'strict', maxTokens: 1500, models: [{ id: 'strict', name: 'Strict', url: s.url }] } }));
  const server = await startServer({ port: 0 });
  t.after(() => server.close());
  const api = new Client(`http://127.0.0.1:${server.port}`);
  for (const mode of ['team', 'solo'] as const) {
    s.seen.length = 0;
    const { id } = await api.post<TaskView>('/api/runs', { mode, agent: 'local', prompt: TASK, projectDir: project });
    for (let i = 0; i < 500 && s.seen.length < 6; i++) await new Promise((r) => setTimeout(r, 5));
    server.orch.tell(id, 'user', 'Leave out "the" and\nkeep the order.');
    await server.orch.wait([id], 40_000);
    const { tasks, events } = await api.get<{ tasks: TaskView[]; events: RunEvent[] }>(`/api/runs/${id}`);
    assert.deepEqual(tasks.map((x) => [x.state, x.result?.error, x.output_text]), tasks.map(() => ['completed', null, 'All done.']));
    assert.equal(tasks.length, mode === 'team' ? 2 : 1);
    assert.deepEqual(s.wrong, []);
    for (const task of tasks) {
      assert.ok(events.some((e) => e.taskId === task.id && e.kind === 'note' && /was compacted/.test(String(e.data.text))), `${task.role} was compacted`);
      assert.ok(task.context!.used < 16_000 && task.context!.size === 16_000);
    }
    const marker = /\[\[rinforzo-message-\w+\]\]/;
    const mine = s.main().filter((x) => x.body.messages[1].content.startsWith(TASK));
    const from = mine.findIndex((x) => sent(x).includes('Leave out'));
    assert.ok(from > 0 && mine.length - from > 5);
    for (const x of mine.slice(from)) {
      const real = marker.exec(x.body.messages[0].content)![0];
      const all: string = x.body.messages.slice(1).map((m: any) => m.content).join('\n');
      assert.equal(all.split(`${real}\nA message from the user, sent while you work:\nLeave out "the" and\nkeep the order.`).length, 2);
    }
    const usage = tasks.find((x) => x.id === id)!.result!.usage as Usage;
    assert.ok(usage.inputTokens! > 0);
  }
});
