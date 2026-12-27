import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const fakes = join(import.meta.dirname, 'fakes');
export const scratch = realpathSync(mkdtempSync(join(tmpdir(), 'rinforzo-test-')));
process.env.RINFORZO_HOME = join(scratch, 'home');
process.env.RINFORZO_NO_KEYCHAIN = '1';
// Never the real ones.
process.env.CLAUDE_CONFIG_DIR = join(scratch, 'claude');
process.env.CODEX_HOME = join(scratch, 'codex');
process.env.RINFORZO_OPEN = '/usr/bin/true';
export const cleanup = () => rmSync(scratch, { recursive: true, force: true });

export function makeRepo(name: string, files: Record<string, string> = { 'a.txt': 'one\n', 'b.txt': 'two\n' }): string {
  const dir = join(scratch, name);
  mkdirSync(dir, { recursive: true });
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: dir, stdio: 'pipe' });
  git('init', '-qb', 'main');
  for (const [path, text] of Object.entries(files)) writeFileSync(join(dir, path), text);
  git('add', '-A');
  git('commit', '-qm', 'first');
  return dir;
}

const script = (text: string): [string, object][] => JSON.parse(/\(\((.*)\)\)/s.exec(text)?.[1] ?? '[]');
export interface FakeModel { url: string; requests: any[]; mode: { value: 'native' | 'plain' | 'nousage' | 'muse' | 'fail-once' | 'fail' | 'cut' | 'slow' }; server: Server; close(): void }
/** A llama.cpp-style server that streams reasoning, then an answer, then its own timings. */
export async function fakeModel(): Promise<FakeModel> {
  const mode: FakeModel['mode'] = { value: 'native' };
  const requests: any[] = [];
  let failed = false;
  // Muse never lets its prompt cache be turned off, so it serves a repeat as cached.
  const museSeen = new Set<string>();
  const server = createServer(async (req, res) => {
    const json = (o: unknown, status = 200) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(o));
    if (req.url === '/props') return mode.value === 'plain' || mode.value === 'nousage' || mode.value === 'muse' ? json({ error: 'no' }, 404) : json({ build_info: 'b1-x', model_path: '/m/Tiny-Q4-00001-of-00002.gguf', is_sleeping: false });
    if (req.url === '/slots') return mode.value === 'muse' ? json({ error: 'no' }, 404) : json([{ id: 0, is_processing: false }]);
    if (req.url === '/v1/models') return json(mode.value === 'muse' ? { data: [{ id: 'glimmer_1_5', object: 'model', owned_by: 'executorch', context_length: 131072 }] } : { data: [{ id: '/m/Tiny-Q4-00001-of-00002.gguf' }] });
    let text = '';
    for await (const c of req) text += c;
    const body = JSON.parse(text);
    requests.push(body);
    if (mode.value === 'fail' || (mode.value === 'fail-once' && !failed)) { failed = true; return json({ error: { message: 'loading' } }, 503); }
    // Muse runs out of tokens while still thinking when the limit is tiny, so it never answers.
    const outOfTokens = mode.value === 'muse' && body.max_tokens === 16;
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const send = (o: unknown) => res.write(`data: ${JSON.stringify(o)}\n\n`);
    const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
    send({ choices: [{ delta: { role: 'assistant', content: null } }] });
    send({ choices: [{ delta: { reasoning_content: 'SECRET-REASONING' } }] });
    // A prompt can spell out tool calls as ((["name", {...}], ...)). They are asked for one at a time.
    const calls = body.tools ? script(body.messages.findLast((m: any) => m.role === 'user').content) : [];
    const results = body.messages.filter((m: any) => m.role === 'tool');
    if (results.length < calls.length) {
      const [name, args] = calls[results.length]!;
      const json = JSON.stringify(args);
      send({ choices: [{ delta: { tool_calls: [{ index: 0, id: `id${results.length}`, function: { name, arguments: '' } }] } }] });
      for (const part of [json.slice(0, 5), json.slice(5)]) send({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: part } }] } }] });
      send({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] });
      send({ choices: [], usage: { prompt_tokens: 100, completion_tokens: 4 } });
      return res.end('data: [DONE]\n\n');
    }
    if (calls.length) send({ choices: [{ delta: { content: JSON.stringify(results.map((m: any) => m.content)) } }] });
    else if (!outOfTokens) for (const word of ['Hello', ' there', ' ünï']) { await pause(mode.value === 'slow' ? 400 : 4); send({ choices: [{ delta: { content: word } }] }); }
    if (mode.value === 'cut') return res.destroy();
    send({ choices: [{ delta: {}, finish_reason: outOfTokens ? 'length' : 'stop' }] });
    if (mode.value === 'muse') {
      const content = String(body.messages[0].content);
      const cached = museSeen.has(content) ? 99 : 0;
      museSeen.add(content);
      send({ choices: [], usage: { prompt_tokens: 100, completion_tokens: 4, prompt_tokens_details: { cached_tokens: cached } } });
    }
    else if (mode.value !== 'nousage') send({ choices: [], usage: { prompt_tokens: 100, completion_tokens: 4 }, ...(mode.value === 'plain' ? {} : { timings: { cache_n: 20, prompt_n: 80, prompt_per_second: 400, predicted_n: 4, predicted_per_second: 40 } }) });
    res.end('data: [DONE]\n\n');
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, requests, mode, server, close: () => { server.closeAllConnections(); server.close(); } };
}
