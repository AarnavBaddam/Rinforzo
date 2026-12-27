import { codexKey, emptyDir, type Config } from '../config.ts';
import { codexModels } from '../limits.ts';
import { buildPrompt } from '../prompt.ts';
import { capture, spawnJson } from '../proc.ts';
import { codexSpent } from '../spent.ts';
import type { Adapter, AdapterContext, AdapterEvent, Health, TaskManifest } from '../types.ts';
import { asJson, clip, door, makeHandle, TOOL_WAIT_S } from './base.ts';

/** Translate `codex exec --json` lines. Reasoning items are dropped here and go no further. */
export function codexParser(model = 'codex') {
  let thread = '';
  let started = false;
  let finished = false;
  let last = '';
  let shown = '';
  return {
    get finished() { return finished; },
    *read(line: unknown): Generator<AdapterEvent> {
      const e = asJson(line);
      const item = asJson(e.item);
      if (e.type === 'thread.started') { thread = String(e.thread_id ?? ''); yield { type: 'model', model }; }
      else if (e.type === 'item.started' || e.type === 'item.completed') {
        if (!started && item.type !== 'error') { started = true; yield { type: 'first_token' }; }
        const begin = e.type === 'item.started';
        if (begin && last && item.type !== 'reasoning' && item.type !== 'agent_message') {
          // It goes on working, so what it said was a progress remark, not the answer.
          yield { type: 'message', text: last };
          shown = last;
          last = '';
        }
        const id = String(item.id);
        const tool =
          item.type === 'command_execution' ? { name: 'shell', detail: clip(String(item.command ?? '').replace(/^\/bin\/\w+ -lc /, '')) }
          : item.type === 'mcp_tool_call' && item.server !== 'rinforzo' ? { name: `${item.server}.${item.tool}`, detail: '' }
          : item.type === 'web_search' ? { name: 'web search', detail: clip(item.query) }
          : item.type === 'file_change' ? { name: 'edit', detail: clip((item.changes ?? []).map((c: any) => c.path).join(', ')) }
          : null;
        if (tool) {
          if (begin) yield { type: 'tool_start', id, ...tool };
          else yield { type: 'tool_end', id, ok: item.status !== 'failed' && !item.error && (item.exit_code ?? 0) === 0 };
        } else if (item.type === 'agent_message' && !begin) {
          if (last) yield { type: 'message', text: last };
          last = String(item.text ?? '');
          yield { type: 'text', delta: last };
        } else if (item.type === 'error' && !begin) {
          yield { type: 'note', text: clip(item.message, 300) };
        }
      } else if (e.type === 'turn.completed') {
        finished = true;
        const u = asJson(e.usage);
        yield { type: 'usage', usage: { inputTokens: u.input_tokens ?? 0, cachedInputTokens: u.cached_input_tokens ?? 0, outputTokens: u.output_tokens ?? 0 } };
        yield { type: 'context', used: Number(u.input_tokens ?? 0) + Number(u.output_tokens ?? 0), size: null, estimated: true };
        // It tells only the sum of its requests, and not which model that was.
        yield { type: 'spent', spent: codexSpent(`codex:${thread}:${Date.now()}`, model, u, Date.now()) };
        yield { type: 'final', text: last || shown };
      } else if (e.type === 'turn.failed' || e.type === 'error') {
        const message = asJson(e.error).message ?? e.message ?? 'Codex stopped early.';
        // Codex reports its own reconnects as errors and then carries on.
        if (e.type === 'error' && /^reconnecting/i.test(String(message))) yield { type: 'retry', attempt: 2, reason: clip(message) };
        else throw new Error(clip(message, 400));
      }
    },
  };
}

/** Codex's own tools and add-ons. Off, so that everything it does on this Mac goes through Rinforzo. */
const OWN_TOOLS = [
  'shell_tool', 'unified_exec', 'view_image', 'apps', 'plugins', 'browser_use', 'browser_use_external', 'in_app_browser', 'computer_use',
  'image_generation', 'goals', 'sleep_tool', 'hooks', 'tool_suggest', 'multi_agent', 'skill_mcp_dependency_install',
];
const known = new Map<string, Promise<string[]>>();
/** The ones this version of Codex has: it refuses to start when told to turn off something it does not know. */
function ownTools(bin: string): Promise<string[]> {
  if (!known.has(bin)) {
    known.set(bin, capture(bin, ['features', 'list'], { timeoutMs: 15_000 }).then(({ stdout }) => {
      const names = new Set(stdout.split('\n').map((line) => line.split(/\s/)[0]));
      return OWN_TOOLS.filter((name) => name === 'shell_tool' || name === 'unified_exec' || names.has(name));
    }));
  }
  return known.get(bin)!;
}

export async function* runCodex(o: { bin: string; model: string | null; effort: string | null; input: string; ctx: AdapterContext; name: string }): AsyncGenerator<AdapterEvent> {
  const { signal, mcpUrl, instructions, web } = o.ctx;
  // Wait for everything before starting the process, so its lines are read from the first one:
  // if it ends while a lookup is still outstanding, nobody would be reading yet and it would hang.
  const [tools, key, models] = await Promise.all([
    ownTools(o.bin),
    codexKey(),
    o.model ? Promise.resolve([]) : codexModels(o.bin),
  ]);
  const to = mcpUrl ? door(mcpUrl) : null;
  const args = [
    'exec', '--json', '--ephemeral', '--skip-git-repo-check', '--ignore-user-config', '--ignore-rules', '--no-subagents', '--web-search', web ? 'live' : 'disabled',
    // Its own sandbox stays shut as well, in case a new version brings a tool that is not on the list.
    '--sandbox', 'read-only', '-c', 'approval_policy="never"', ...tools.flatMap((name) => ['--disable', name]),
    ...(o.model ? ['--model', o.model] : []), ...(o.effort ? ['--effort', o.effort] : []),
    ...(to ? ['-c', `mcp_servers.rinforzo.url=${JSON.stringify(to.url)}`, '-c', 'mcp_servers.rinforzo.bearer_token_env_var="RINFORZO_TOOLS"', '-c', 'mcp_servers.rinforzo.default_tools_approval_mode="approve"', '-c', `mcp_servers.rinforzo.tool_timeout_sec=${TOOL_WAIT_S}`] : []),
    '-',
  ];
  if (signal.aborted) return; // spawnJson would also stop it at once (see proc.ts), but do not start it at all.
  const parser = codexParser(o.model ?? models.find((m) => m.standard)?.id);
  const proc = spawnJson(o.bin, args, { cwd: emptyDir(), input: instructions ? `${instructions}\n\n# Task\n\n${o.input}` : o.input, signal, env: { ...key, ...(to ? { RINFORZO_TOOLS: to.token } : {}) } });
  for await (const line of proc.lines) yield* parser.read(line);
  const { code, stderr } = await proc.done;
  if (!parser.finished && !signal.aborted) throw new Error(`${o.name} exited (${code}) without an answer. ${clip(stderr, 300)}`.trim());
}

export async function codexLogin(bin: string): Promise<Health> {
  const { code, stdout, stderr } = await capture(bin, ['login', 'status'], { timeoutMs: 15_000 });
  const text = clip(stdout || stderr);
  if (code === 0 && /logged in/i.test(text)) return { ok: true, installed: true, detail: /chatgpt/i.test(text) ? 'Signed in through Codex' : text };
  return { ok: false, installed: code !== 127, detail: code === 127 ? 'Codex is not installed.' : 'Codex is not signed in.' };
}

export function codexAdapter(config: () => Config): Adapter {
  async function* run(m: TaskManifest, ctx: AdapterContext): AsyncGenerator<AdapterEvent> {
    const c = config().codex;
    yield* runCodex({ bin: c.bin, model: m.model ?? c.model, effort: m.effort ?? c.effort, input: buildPrompt(m, { inlineFiles: false }), ctx, name: 'Codex' });
  }
  return {
    id: 'codex',
    startTask: (m, ctx) => makeHandle(m, ctx, run),
    async health() {
      const { codex } = config();
      const models = await codexModels(codex.bin);
      const model = codex.model ?? models.find((m) => m.standard)?.id ?? 'unknown';
      if ((await codexKey()).CODEX_API_KEY && models.length) return { ok: true, installed: true, detail: 'Uses your saved OpenAI key', plan: 'API key', model, models };
      return { ...(await codexLogin(codex.bin)), model, models };
    },
  };
}
