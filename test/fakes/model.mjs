// A model server in a process of its own, as llama.cpp runs one:
//   model.mjs <port> [asleep] [--model file] [--slots n] [--ctx n] [--ms n] [--log file] [--only port]
// It answers after `ms`, and calls the tools a prompt spells out as ((["name", {...}], ...)), one at a time.
// The log says when it came up, went down, and when each request began and ended.
import { appendFileSync } from 'node:fs';
import { createServer } from 'node:http';
const [port, ...rest] = process.argv.slice(2);
const option = (name, usual) => { const at = rest.indexOf(`--${name}`); return at < 0 ? usual : rest[at + 1]; };
const [slots, ms, log] = [Number(option('slots', 1)), Number(option('ms', 30)), option('log')];
const note = (what, more = {}) => { if (log) appendFileSync(log, `${JSON.stringify({ what, port: Number(port), pid: process.pid, at: Date.now(), ...more })}\n`); };
let busy = 0;
if (option('only') && option('only') !== port) { console.log('this one runs on its own port only'); process.exit(4); }
console.log('loading');
for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => { note('down', { busy }); process.exit(0); });
setTimeout(() => createServer(async (req, res) => {
  const json = (body) => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(body));
  if (req.url === '/props') return json({ build_info: 'b1-x', model_path: option('model', `/m/Fake-${port}.gguf`), is_sleeping: rest.includes('asleep'), total_slots: slots, default_generation_settings: { n_ctx: Number(option('ctx', 100_000)) } });
  if (req.url === '/slots') return json(Array.from({ length: slots }, (_, i) => ({ is_processing: i < busy })));
  if (req.url !== '/v1/chat/completions') return json({ data: [] });
  let text = '';
  for await (const chunk of req) text += chunk;
  const { messages, tools } = JSON.parse(text);
  const asked = messages.findLast((m) => m.role === 'user').content;
  const who = /job \w+/.exec(asked)?.[0] ?? 'job';
  busy++;
  note('begin', { who, busy });
  let open = true;
  const done = () => { if (open) { open = false; busy--; note('end', { who }); } };
  res.once('close', done);
  await new Promise((resolve) => setTimeout(resolve, ms));
  const calls = tools ? JSON.parse(/\(\((.*)\)\)/s.exec(asked)?.[1] ?? '[]') : [];
  const results = messages.filter((m) => m.role === 'tool');
  const send = (o) => res.write(`data: ${JSON.stringify(o)}\n\n`);
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const next = calls[results.length];
  if (next) send({ choices: [{ delta: { tool_calls: [{ index: 0, id: `id${results.length}`, function: { name: next[0], arguments: JSON.stringify(next[1]) } }] } }] });
  else send({ choices: [{ delta: { content: calls.length ? JSON.stringify(results.map((m) => m.content)) : `${who} done` } }] });
  send({ choices: [{ delta: {}, finish_reason: next ? 'tool_calls' : 'stop' }] });
  send({ choices: [], usage: { prompt_tokens: Math.ceil(text.length / 4), completion_tokens: 20 } });
  res.end('data: [DONE]\n\n');
  done();
}).listen(Number(port), '127.0.0.1', () => note('up')), 150);
