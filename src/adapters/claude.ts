import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { claudeKey, dataDir, emptyDir, type Config } from '../config.ts';
import { buildPrompt } from '../prompt.ts';
import { capture, spawnJson } from '../proc.ts';
import { claudeSpent } from '../spent.ts';
import type { Adapter, AdapterContext, AdapterEvent, Health, TaskManifest } from '../types.ts';
import { asJson, clip, door, makeHandle, TOOL_WAIT_S, type Json } from './base.ts';

const detailOf = (input: Json) => clip(input.file_path ?? input.pattern ?? input.path ?? input.description ?? '');

export function normalizeClaudeModel(model: string): string {
  const aliases: Record<string, string> = { opus: 'claude-opus-5-6', sonnet: 'claude-sonnet-5-6', haiku: 'claude-haiku-5-5', fable: 'claude-fable-5-2' };
  if (aliases[model]) return aliases[model]!;
  if (model.startsWith('claude-')) return model;
  const dated = /^(opus|sonnet|haiku|fable|mythos)-(\d+)\.(\d+)(?:-(\d{8}))?$/.exec(model);
  if (dated) return `claude-${dated[1]}-${dated[2]}-${dated[3]}${dated[4] ? `-${dated[4]}` : ''}`;
  const versioned = /^(opus|sonnet|haiku|fable|mythos)-(\d+)$/.exec(model);
  return versioned ? `claude-${versioned[1]}-${versioned[2]}` : model;
}

/** Translate Claude Code's stream-json lines. Thinking blocks are dropped here and go no further. */
export function claudeParser() {
  let block = '';
  let draft = '';
  let started = false;
  let finished = false;
  /** The request being answered. What it used is complete only at its end. */
  let request: Json = {};
  return {
    get finished() { return finished; },
    *read(line: unknown): Generator<AdapterEvent> {
      const e = asJson(line);
      if (e.parent_tool_use_id) return;
      if (e.type === 'stream_event') {
        const s = asJson(e.event);
        if (s.type === 'message_start') { request = asJson(s.message); if (request.model) yield { type: 'model', model: String(request.model) }; }
        else if (s.type === 'message_delta' && s.usage) request.usage = { ...asJson(request.usage), ...Object.fromEntries(Object.entries(asJson(s.usage)).filter(([, v]) => v !== null)) };
        else if (s.type === 'message_stop') {
          const spent = claudeSpent(request, Date.now());
          if (request.model && request.usage) {
            const u = asJson(request.usage);
            const size = CLAUDE_MODELS.find((m) => m.id === request.model)?.contextWindow ?? null;
            yield { type: 'context', used: Number(u.input_tokens ?? 0) + Number(u.cache_creation_input_tokens ?? 0) + Number(u.cache_read_input_tokens ?? 0) + Number(u.output_tokens ?? 0), size, estimated: false };
          }
          request = {};
          if (spent) yield { type: 'spent', spent };
        }
        if (s.type === 'content_block_start') {
          block = asJson(s.content_block).type ?? '';
          if (!started) { started = true; yield { type: 'first_token' }; }
        } else if (s.type === 'content_block_delta' && block === 'text' && s.delta?.type === 'text_delta') {
          draft += s.delta.text;
          yield { type: 'text', delta: s.delta.text };
        } else if (s.type === 'message_delta' && s.delta?.stop_reason === 'tool_use' && draft.trim()) {
          // Text before a tool call is a progress remark, not the answer.
          yield { type: 'message', text: draft.trim() };
          draft = '';
        }
      } else if (e.type === 'assistant') {
        for (const part of asJson(e.message).content ?? []) {
          if (part.type === 'tool_use' && !String(part.name).startsWith('mcp__rinforzo__')) {
            yield { type: 'tool_start', id: String(part.id), name: String(part.name), detail: detailOf(asJson(part.input)) };
          }
        }
      } else if (e.type === 'user') {
        const content = asJson(e.message).content;
        for (const part of Array.isArray(content) ? content : []) {
          if (part.type === 'tool_result') yield { type: 'tool_end', id: String(part.tool_use_id), ok: part.is_error !== true };
        }
      } else if (e.type === 'rate_limit_event') {
        const windows = Object.entries(asJson(asJson(e.rate_limit_info).unifiedWindows)).map(([id, w]) => ({
          id, label: id, used: Number(asJson(w).utilization ?? 0), minutes: null, resetsAt: Number(asJson(w).resetsAt) * 1000 || null,
        }));
        if (windows.length) yield { type: 'limits', windows };
      } else if (e.type === 'result') {
        finished = true;
        const u = asJson(e.usage);
        yield {
          type: 'usage',
          usage: {
            inputTokens: (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0),
            cachedInputTokens: u.cache_read_input_tokens ?? 0, outputTokens: u.output_tokens ?? 0,
            ...(typeof e.total_cost_usd === 'number' ? { costUsd: e.total_cost_usd } : {}),
          },
        };
        if (e.is_error || e.subtype !== 'success') {
          throw new Error(clip(e.result || e.errors?.join('; ') || `Claude stopped early (${e.subtype}).`, 400));
        }
        yield { type: 'final', text: String(e.result ?? '') };
      }
    },
  };
}

/** The names Claude Code itself keeps pointed at the newest of each. */
export const CLAUDE_MODELS: { id: string; name: string; note?: string; group: 'featured' | 'more'; standard?: boolean; contextWindow: number; efforts: string[] }[] = [
  { id: 'claude-opus-5-6', name: 'Opus 5.6', group: 'featured', standard: true, contextWindow: 1_000_000, efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
  { id: 'claude-sonnet-5-6', name: 'Sonnet 5.6', group: 'featured', contextWindow: 1_000_000, efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
  { id: 'claude-fable-5-2', name: 'Fable 5.2', group: 'featured', contextWindow: 1_000_000, efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
  { id: 'claude-haiku-5-5', name: 'Haiku 5.5', group: 'featured', contextWindow: 1_000_000, efforts: ['low', 'medium', 'high'] },
  { id: 'claude-opus-5-5', name: 'Opus 5.5', group: 'more', contextWindow: 1_000_000, efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
  { id: 'claude-opus-5', name: 'Opus 5', group: 'more', contextWindow: 1_000_000, efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
  { id: 'claude-opus-4-8', name: 'Opus 4.8', group: 'more', contextWindow: 1_000_000, efforts: ['low', 'medium', 'high', 'xhigh'] },
  { id: 'claude-opus-4-7', name: 'Opus 4.7', group: 'more', contextWindow: 1_000_000, efforts: ['low', 'medium', 'high', 'xhigh'] },
  { id: 'claude-opus-4-6', name: 'Opus 4.6', group: 'more', contextWindow: 1_000_000, efforts: ['low', 'medium', 'high', 'xhigh'] },
  { id: 'claude-opus-4-5-20251101', name: 'Opus 4.5', note: 'Retires Jan 22, 2027', group: 'more', contextWindow: 200_000, efforts: ['low', 'medium', 'high', 'xhigh'] },
  { id: 'claude-sonnet-5-5', name: 'Sonnet 5.5', group: 'more', contextWindow: 1_000_000, efforts: ['low', 'medium', 'high', 'xhigh'] },
  { id: 'claude-sonnet-5', name: 'Sonnet 5', group: 'more', contextWindow: 1_000_000, efforts: ['low', 'medium', 'high', 'xhigh'] },
  { id: 'claude-sonnet-4-6', name: 'Sonnet 4.6', group: 'more', contextWindow: 1_000_000, efforts: ['low', 'medium', 'high', 'xhigh'] },
  { id: 'claude-fable-5-1', name: 'Fable 5.1', group: 'more', contextWindow: 1_000_000, efforts: ['low', 'medium', 'high', 'xhigh'] },
  { id: 'claude-fable-5', name: 'Fable 5', group: 'more', contextWindow: 1_000_000, efforts: ['low', 'medium', 'high', 'xhigh'] },
  { id: 'claude-haiku-4-5-20251001', name: 'Haiku 4.5', group: 'more', contextWindow: 200_000, efforts: ['low', 'medium', 'high'] },
  { id: 'claude-mythos-5-2', name: 'Mythos 5.2', note: 'Special access required', group: 'more', contextWindow: 1_000_000, efforts: ['low', 'medium', 'high', 'xhigh'] },
  { id: 'claude-mythos-5-1', name: 'Mythos 5.1', note: 'Special access required', group: 'more', contextWindow: 1_000_000, efforts: ['low', 'medium', 'high', 'xhigh'] },
  { id: 'claude-mythos-5', name: 'Mythos 5', note: 'Special access required', group: 'more', contextWindow: 1_000_000, efforts: ['low', 'medium', 'high', 'xhigh'] },
];

let lastClaudeModel: string | null = null;

export function claudeAdapter(config: () => Config): Adapter {
  async function* run(m: TaskManifest, ctx: AdapterContext): AsyncGenerator<AdapterEvent> {
    const c = config().claude;
    const rawModel = m.model ?? c.model;
    const model = rawModel ? normalizeClaudeModel(rawModel) : null;
    const effort = m.effort ?? c.effort;
    const to = ctx.mcpUrl ? door(ctx.mcpUrl) : null;
    const servers = to ? { rinforzo: { type: 'http', url: to.url, headers: { Authorization: `Bearer ${to.token}` } } } : {};
    // The instructions hold the marker of real messages, so they are not for other programs to see either.
    mkdirSync(join(dataDir(), 'tmp'), { recursive: true, mode: 0o700 });
    const own = mkdtempSync(join(dataDir(), 'tmp', 'claude-'));
    const hand = (name: string, text: string) => { const path = join(own, name); writeFileSync(path, text, { mode: 0o600 }); return path; };
    const args = [
      '-p', '--output-format', 'stream-json', '--verbose', '--include-partial-messages', '--no-session-persistence',
      // Only the model is used. Claude Code's own tools, commands and settings are off, so that
      // everything it does on this Mac goes through Rinforzo.
      '--tools', '', '--disable-slash-commands', '--setting-sources', '', '--permission-mode', 'default',
      '--strict-mcp-config', '--mcp-config', hand('tools.json', JSON.stringify({ mcpServers: servers })),
      ...(ctx.mcpUrl ? ['--allowedTools', 'mcp__rinforzo'] : []),
      ...(ctx.instructions ? ['--system-prompt-file', hand('instructions.txt', ctx.instructions)] : []),
      ...(model ? ['--model', model] : []), ...(effort ? ['--effort', effort] : []),
    ];
    try {
      const proc = spawnJson(c.bin, args, {
        cwd: emptyDir(), input: buildPrompt(m, { inlineFiles: false }), signal: ctx.signal,
        // A tool call can last as long as the user takes to answer.
        env: { MCP_TOOL_TIMEOUT: String(TOOL_WAIT_S * 1000), CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', ...await claudeKey() },
      });
      const parser = claudeParser();
      for await (const line of proc.lines) for (const event of parser.read(line)) {
        if (event.type === 'model') lastClaudeModel = event.model;
        yield event;
      }
      const { code, stderr } = await proc.done;
      if (!parser.finished && !ctx.signal.aborted) throw new Error(`Claude exited (${code}) without an answer. ${clip(stderr, 300)}`.trim());
    } finally { rmSync(own, { recursive: true, force: true }); }
  }
  return {
    id: 'claude',
    startTask: (m, ctx) => makeHandle(m, ctx, run),
    async health(): Promise<Health> {
      const c = config().claude;
      const { code, stdout } = await capture(c.bin, ['auth', 'status'], { timeoutMs: 15_000 });
      let status: Json = {};
      try { status = asJson(JSON.parse(stdout)); } catch { /* handled below */ }
      const model = c.model ? normalizeClaudeModel(c.model) : lastClaudeModel;
      if (code === 127) return { ok: false, installed: false, detail: 'Claude Code is not installed.', models: CLAUDE_MODELS };
      if ((await claudeKey()).ANTHROPIC_API_KEY) return { ok: true, installed: true, detail: 'Uses your saved Anthropic key', plan: 'API key', ...(model ? { model } : {}), models: CLAUDE_MODELS };
      if (status.loggedIn !== true) return { ok: false, installed: true, detail: 'Claude Code is not signed in.', models: CLAUDE_MODELS };
      const plan = status.subscriptionType ? `Claude ${String(status.subscriptionType).replace(/^./, (l) => l.toUpperCase())}` : 'Claude Code';
      return { ok: true, installed: true, detail: 'Signed in through Claude Code', plan, ...(model ? { model } : {}), models: CLAUDE_MODELS };
    },
  };
}
