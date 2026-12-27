import type { AdapterContext, AdapterEvent, TaskHandle, TaskManifest, ToolResult, Tools, Usage } from '../types.ts';

/** Turn a generator into the adapter contract: stream, cancel, usage. */
export function makeHandle(manifest: TaskManifest, ctx: AdapterContext, run: (m: TaskManifest, ctx: AdapterContext) => AsyncGenerator<AdapterEvent>): TaskHandle {
  const stop = new AbortController();
  const signal = AbortSignal.any([ctx.signal, stop.signal]);
  let usage: Usage = {};
  return {
    async *streamEvents() {
      for await (const event of run(manifest, { ...ctx, signal })) {
        if (event.type === 'usage') usage = { ...usage, ...event.usage };
        yield event;
      }
    },
    async cancelTask() { stop.abort(); },
    getUsage: () => usage,
  };
}

export type Json = Record<string, any>;
export const asJson = (value: unknown): Json => (typeof value === 'object' && value !== null ? (value as Json) : {});
export const clip = (text: unknown, max = 200): string => {
  const line = String(text ?? '').replace(/\s+/g, ' ').trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
};

/** How long an agent that runs as a command may wait for one tool call. Longer than any question stays open. */
/**
 * An agent's address for its tools holds a token that opens them. Every account on a Mac can see the arguments a program was
 * started with, so the token never goes there: Claude Code reads it from a private file, Codex from its environment.
 */
export function door(mcpUrl: string): { url: string; token: string } {
  const at = mcpUrl.lastIndexOf('/');
  return { url: mcpUrl.slice(0, at), token: mcpUrl.slice(at + 1) };
}
export const TOOL_WAIT_S = 7200;
/** The most rounds of tool calls in one task, when Rinforzo holds the conversation itself. */
export const MAX_TURNS = 200;

export const addUsage = (a: Usage, b: Usage): Usage => ({
  inputTokens: (a.inputTokens ?? 0) + (b.inputTokens ?? 0), cachedInputTokens: (a.cachedInputTokens ?? 0) + (b.cachedInputTokens ?? 0), outputTokens: (a.outputTokens ?? 0) + (b.outputTokens ?? 0),
});

/** Runs the tool calls a model asks for, and stops it going round in circles. */
export function toolRunner(tools: Tools): (name: string, args: string) => Promise<ToolResult> {
  const patient = ['check_command', 'wait_for_tasks', 'screen_look', 'screen_do', 'browser_look'];
  let last = '';
  let times = 0;
  const refuse = async (name: string, args: unknown, why: string) => tools.refuse?.(name, args, why) ?? { ok: false, text: why };
  return async (name, args) => {
    let parsed: unknown;
    try { parsed = JSON.parse(args || '{}'); } catch { return refuse(name, {}, 'The arguments were not valid JSON, so nothing was done. Send them again.'); }
    const same = `${name} ${args}`;
    times = same === last ? times + 1 : 1;
    last = same;
    if (times > 3 && !patient.includes(name)) return refuse(name, parsed, 'You have already made this exact call three times. Do something else, or give your final answer.');
    return tools.call(name, parsed);
  };
}

/** Read a server-sent-event body, yielding each data payload. */
export async function* sse(body: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const decoder = new TextDecoder();
  let buffer = '';
  for await (const chunk of body) {
    buffer += decoder.decode(chunk, { stream: true });
    let end: number;
    while ((end = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, end).trimEnd();
      buffer = buffer.slice(end + 1);
      if (line.startsWith('data:')) yield line.slice(5).trimStart();
    }
  }
  const last = (buffer + decoder.decode()).trim();
  if (last.startsWith('data:')) yield last.slice(5).trimStart();
}

export class HttpError extends Error {
  status: number;
  retryAfterMs: number | null;
  constructor(message: string, status: number, retryAfterMs: number | null = null) {
    super(message);
    this.status = status;
    this.retryAfterMs = retryAfterMs;
  }
}

const sleep = (ms: number, signal: AbortSignal) => new Promise<void>((resolve) => {
  const timer = setTimeout(done, ms);
  function done() { clearTimeout(timer); signal.removeEventListener('abort', done); resolve(); }
  signal.addEventListener('abort', done, { once: true });
});

/**
 * Retry a request once when it fails before producing any output. After the first token a retry
 * could repeat work or mix two answers, so the failure stands.
 */
export async function* withRetry(signal: AbortSignal, attempt: () => AsyncGenerator<AdapterEvent>): AsyncGenerator<AdapterEvent> {
  for (let n = 1; ; n++) {
    let produced = false;
    try {
      for await (const event of attempt()) {
        if (event.type === 'first_token' || event.type === 'text') produced = true;
        yield event;
      }
      return;
    } catch (error) {
      const status = error instanceof HttpError ? error.status : 0;
      const transient = error instanceof HttpError ? status === 429 || status >= 500 : error instanceof TypeError;
      if (n >= 2 || produced || !transient || signal.aborted) throw error;
      yield { type: 'retry', attempt: n + 1, reason: clip(error instanceof Error ? error.message : error) };
      await sleep(Math.min((error instanceof HttpError && error.retryAfterMs) || 1000, 20_000), signal);
      if (signal.aborted) throw error;
    }
  }
}

export async function checkResponse(response: Response, who: string): Promise<ReadableStream<Uint8Array>> {
  if (response.ok && response.body) return response.body;
  const text = await response.text().catch(() => '');
  let detail = text;
  try { detail = asJson(asJson(JSON.parse(text)).error).message ?? text; } catch { /* not JSON */ }
  const after = Number(response.headers.get('retry-after'));
  throw new HttpError(`${who} answered ${response.status}: ${clip(detail, 300) || 'no details'}`, response.status, after > 0 ? after * 1000 : null);
}
