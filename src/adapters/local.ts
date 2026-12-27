import { execFileSync } from 'node:child_process';
import { basename } from 'node:path';
import { answerRoom, askForSummary, charsOf, compacted, cutResults, isFull, isOverflow, limitOf, rebuild, ratioOf, sizesIn, split, toldIn, tokensOf, USUAL_RATIO, withTask, type Talk } from '../compact.ts';
import type { Config } from '../config.ts';
import { activeModel, findModel, type Lease, type Models, type Seat } from '../models.ts';
import { buildPrompt } from '../prompt.ts';
import type { Adapter, AdapterContext, AdapterEvent, Health, Measured, Metric, TaskManifest, Usage } from '../types.ts';
import { addUsage, asJson, checkResponse, HttpError, makeHandle, MAX_TURNS, clip, sse, toolRunner, withRetry, type Json } from './base.ts';

let chip: string | undefined;
export function hardware(): string {
  if (chip === undefined) {
    try { chip = execFileSync('/usr/sbin/sysctl', ['-n', 'machdep.cpu.brand_string'], { encoding: 'utf8' }).trim(); }
    catch { chip = `${process.platform} ${process.arch}`; }
  }
  return chip;
}

export interface RuntimeInfo {
  kind: 'llama.cpp' | 'muse' | 'other'; model: string; runtime: string; sleeping: boolean | null; contextSize: number | null;
  /** How many requests it takes at the same time, when it says so. */
  slots?: number;
  /** Where its model file is. */
  path?: string;
  /** Its server is up, but still reading the model into memory. */
  loading?: true;
}

const get = async (url: string): Promise<unknown> => {
  const response = await fetch(url, { signal: AbortSignal.timeout(4000) });
  if (!response.ok) throw new HttpError(`${response.status} ${clip(await response.text().catch(() => ''), 200)}`, response.status);
  return response.json();
};
const notAnswering = (url: string) => `Nothing is answering at ${url}. Start your model server.`;
export const shortModel = (name: string) => basename(name).replace(/(-\d{5}-of-\d{5})?\.gguf$/i, '');

/** Ask the endpoint what it is. llama.cpp says a lot; other OpenAI-compatible servers only list models. */
export async function runtimeInfo(url: string, wanted: string | null): Promise<RuntimeInfo> {
  try {
    const props = asJson(await get(`${url}/props`));
    if (props.build_info || props.model_path) {
      return {
        kind: 'llama.cpp',
        model: wanted ?? shortModel(String(props.model_alias || props.model_path)),
        runtime: `llama.cpp ${String(props.build_info ?? '').split('-')[0]}`.trim(),
        sleeping: typeof props.is_sleeping === 'boolean' ? props.is_sleeping : null,
        contextSize: Number(asJson(props.default_generation_settings).n_ctx) || null,
        ...(Number(props.total_slots) > 1 ? { slots: Number(props.total_slots) } : {}),
        ...(typeof props.model_path === 'string' ? { path: props.model_path } : {}),
      };
    }
  } catch (error) {
    // While llama.cpp loads, it already lists its model but answers nothing else.
    if (error instanceof HttpError && error.status === 503 && /loading/i.test(error.message)) return { kind: 'llama.cpp', model: wanted ?? 'unknown', runtime: 'llama.cpp', sleeping: null, contextSize: null, loading: true };
    /* else not llama.cpp */
  }
  let list: Json;
  try {
    list = asJson(await get(`${url}/v1/models`));
  } catch (error) {
    // Node only says "fetch failed" when nothing is listening; name the server instead.
    if (error instanceof TypeError) throw new Error(notAnswering(url));
    throw error;
  }
  const first = asJson(list.data?.[0] ?? {});
  if (first.owned_by === 'executorch') {
    // Muse Inference: no /props, but it does say who made it and how big the context is.
    return { kind: 'muse', model: wanted ?? shortModel(String(first.id ?? 'unknown')), runtime: 'Muse Inference', sleeping: null, contextSize: typeof first.context_length === 'number' ? first.context_length : null };
  }
  return { kind: 'other', model: wanted ?? shortModel(String(list.data?.[0]?.id ?? 'unknown')), runtime: 'OpenAI-compatible', sleeping: null, contextSize: null };
}

/**
 * Muse Inference always thinks, at the highest level unless told, and never samples unless told,
 * so it needs its own request fields; llama.cpp and friends only need the thinking switch.
 */
export function requestOptions(info: RuntimeInfo, thinking: boolean, effort: string | null = null): Json {
  const level = effort === 'low' ? 'low' : effort === 'medium' ? 'medium' : effort === 'max' ? 'max' : effort === 'high' || effort === 'xhigh' ? 'high' : thinking ? 'high' : 'low';
  if (info.kind === 'muse') return { reasoning_effort: level, temperature: 1, top_p: 0.95, top_k: 64 };
  // llama.cpp and friends only take a thinking switch: high and above think, the rest do not.
  return { chat_template_kwargs: { enable_thinking: level !== 'low' } };
}

export async function listModels(url: string): Promise<{ id: string; name: string }[]> {
  const list = asJson(await get(`${url}/v1/models`));
  return (Array.isArray(list.data) ? list.data : []).map((m: Json) => ({ id: String(m.id), name: shortModel(String(m.id)) }));
}

/** How many requests a server is working on, and how many it can. Null when it cannot say. */
export async function slotsOf(url: string): Promise<{ used: number; all: number } | null> {
  try {
    const slots = await get(`${url}/slots`);
    return Array.isArray(slots) ? { used: slots.filter((s) => asJson(s).is_processing === true).length, all: slots.length } : null;
  } catch { return null; }
}
/** Has the server no room for another request right now? Null when it cannot say. */
export async function isBusy(url: string): Promise<boolean | null> {
  const slots = await slotsOf(url);
  return slots && slots.used >= slots.all;
}

/** `pieces` is how many parts the answer arrived in. */
export interface Timing { start: number; first: number | null; last: number | null; end: number; pieces?: number }

/** Build the metric for one request, taking the most trustworthy source for each number. */
export function toMetric(input: {
  timings: Json | null; usage: Json | null; timing: Timing; info: RuntimeInfo; contended: boolean;
  telemetry: Config['telemetry']; gaps?: number[];
}): Metric {
  const { timings, usage, timing, info, telemetry } = input;
  const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  const cached = num(timings?.cache_n) ?? num(asJson(usage?.prompt_tokens_details).cached_tokens);
  const processed = num(timings?.prompt_n);
  const promptTokens = num(usage?.prompt_tokens) ?? (processed !== null ? processed + (cached ?? 0) : null);
  const outputTokens = num(usage?.completion_tokens) ?? num(timings?.predicted_n);
  const ttft = timing.first === null ? null : timing.first - timing.start;
  // Some servers hold back a whole answer that may contain a tool call. Then arrival times say nothing about speed.
  const streamed = !(timing.pieces && outputTokens) || timing.pieces * 8 >= outputTokens;
  const client = telemetry !== 'minimal' && streamed;

  let prefillTps: Measured | null = null;
  const nativePrefill = num(timings?.prompt_per_second);
  if (nativePrefill && processed) {
    prefillTps = { value: nativePrefill, source: 'runtime' };
    if (cached) prefillTps.note = `${processed} tokens read; ${cached} more came from the cache`;
  } else if (!timings && client && ttft && promptTokens && promptTokens > (cached ?? 0)) {
    prefillTps = {
      value: (promptTokens - (cached ?? 0)) / (ttft / 1000), source: 'estimated',
      note: 'Prompt tokens over time to first token, which includes connection and queueing time. The real rate is higher.',
    };
  }

  let decodeTps: Measured | null = null;
  const nativeDecode = num(timings?.predicted_per_second);
  if (nativeDecode && num(timings?.predicted_n)) decodeTps = { value: nativeDecode, source: 'runtime' };
  else if (!timings && client && outputTokens && outputTokens > 1 && timing.first !== null && timing.last !== null && timing.last > timing.first) {
    decodeTps = { value: (outputTokens - 1) / ((timing.last - timing.first) / 1000), source: 'client', note: 'Server token count over stream timestamps.' };
  }

  return {
    taskId: null, benchId: null, arm: 'task', ts: Date.now(), model: info.model, runtime: info.runtime, hardware: hardware(),
    start: info.sleeping === null ? 'unknown' : info.sleeping ? 'cold' : 'warm', contended: input.contended,
    prefillTps, decodeTps, ttftMs: client && ttft !== null ? { value: ttft, source: 'client' } : null,
    totalMs: timing.end - timing.start, promptTokens, cachedTokens: cached, outputTokens,
    ...(telemetry === 'detailed' && input.gaps ? { tokenGapsMs: input.gaps } : {}),
  };
}

export interface ChatRequest {
  url: string; body: Json; signal: AbortSignal; info: RuntimeInfo; contended: boolean; telemetry: Config['telemetry'];
  /** Only the timing matters, so an answer cut off while still thinking is fine. */
  timingOnly?: boolean;
}
/** What the model said in one turn. Its thinking goes back to it with the next request, and nowhere else. */
export interface Reply { text: string; thinking: string; calls: { id: string; name: string; args: string }[]; finish: string | null }

/**
 * One streamed request straight to the model server: no proxy, no tokenizer, only timestamps and
 * counters while tokens arrive. Reasoning tokens count toward the timing but are never passed on.
 */
export async function* chat(req: ChatRequest): AsyncGenerator<AdapterEvent, Reply> {
  const timing = { start: performance.now(), first: null as number | null, last: null as number | null, end: 0, pieces: 0 };
  const gaps: number[] | undefined = req.telemetry === 'detailed' ? [] : undefined;
  const response = await fetch(`${req.url}/v1/chat/completions`, {
    method: 'POST', signal: req.signal, headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ...req.body, stream: true, stream_options: { include_usage: true } }),
  });
  let timings: Json | null = null;
  let usage: Json | null = null;
  let text = '';
  let thinking = '';
  const calls: Reply['calls'] = [];
  let finish: string | null = null;
  let done = false;
  for await (const payload of sse(await checkResponse(response, 'The local model'))) {
    if (payload === '[DONE]') { done = true; break; }
    const chunk = asJson(JSON.parse(payload));
    if (chunk.error) throw new Error(`The local model failed: ${asJson(chunk.error).message ?? 'unknown error'}`);
    if (chunk.timings) timings = chunk.timings;
    if (chunk.usage) usage = chunk.usage;
    const choice = asJson(chunk.choices?.[0]);
    const delta = asJson(choice.delta);
    if (choice.finish_reason) finish = choice.finish_reason;
    const thought = delta.reasoning_content || delta.reasoning;
    if (delta.content || thought || delta.tool_calls) {
      const now = performance.now();
      timing.pieces++;
      if (timing.first === null) { timing.first = now; yield { type: 'first_token' }; }
      else gaps?.push(+(now - timing.last!).toFixed(2));
      timing.last = now;
      if (thought) thinking += thought;
      if (delta.content) { text += delta.content; yield { type: 'text', delta: delta.content }; }
      for (const part of delta.tool_calls ?? []) {
        const call = (calls[part.index ?? calls.length] ??= { id: '', name: '', args: '' });
        if (part.id) call.id = part.id;
        call.name += part.function?.name ?? '';
        call.args += part.function?.arguments ?? '';
      }
    }
  }
  timing.end = performance.now();
  if (!done && !finish) throw new Error('The local model stopped partway through its answer.');
  const metric = toMetric({ timings, usage, timing, info: req.info, contended: req.contended, telemetry: req.telemetry, ...(gaps ? { gaps } : {}) });
  yield { type: 'metric', metric };
  yield { type: 'context', used: (metric.promptTokens ?? 0) + (metric.outputTokens ?? 0), size: req.info.contextSize, estimated: metric.promptTokens === null || metric.outputTokens === null };
  yield {
    type: 'usage',
    usage: {
      ...(metric.promptTokens !== null ? { inputTokens: metric.promptTokens } : {}),
      ...(metric.cachedTokens !== null ? { cachedInputTokens: metric.cachedTokens } : {}),
      ...(metric.outputTokens !== null ? { outputTokens: metric.outputTokens } : {}),
    },
  };
  if (!text.trim() && !calls.length && finish === 'length' && !req.timingOnly) throw new Error('The local model used its whole token limit before answering. Raise the limit or turn thinking off.');
  return { text, thinking, calls: calls.filter((c) => c?.name).map((c, i) => ({ ...c, id: c.id || `call_${i}` })), finish };
}

const DROPPED = '[left out to save room; use the tool again if you still need this]';
/** Keep a long conversation inside the model's memory without its help, by leaving out the oldest tool results first. Messages that came with them stay. */
export function fit(messages: Json[], contextSize: number | null, reserve: number, marker = ''): void {
  if (!contextSize) return;
  const room = Math.max(contextSize - reserve, contextSize / 2) * 3; // about three characters to a token, to be safe
  let size = JSON.stringify(messages).length;
  if (size <= room) return;
  // Well below the limit, so that the server can keep reusing what it has read for a while.
  for (const m of messages.slice(0, -2)) {
    if (size <= room * 0.7) return;
    if (m.role !== 'tool' || m.content.startsWith(DROPPED)) continue;
    const said = toldIn(m.content, marker);
    const short = said ? `${DROPPED}\n\n${said}` : DROPPED;
    size -= m.content.length - short.length;
    m.content = short;
  }
}

/** Wait for this task's turn on the model, and tell what it waits for meanwhile. */
async function* turnOn(seat: Seat, signal: AbortSignal): AsyncGenerator<AdapterEvent, Lease> {
  const quit = new AbortController();
  const said: AdapterEvent[] = [];
  let heard = () => {};
  let over = false;
  const held = seat.hold(AbortSignal.any([signal, quit.signal]), (e) => { said.push(e); heard(); });
  const end = held.then(() => { over = true; }, () => { over = true; });
  let given = false;
  try {
    for (;;) {
      while (said.length) yield said.shift()!;
      if (over) { const lease = await held; given = true; return lease; }
      await Promise.race([end, new Promise<void>((resolve) => { heard = resolve; })]);
    }
  } finally {
    // Whoever listened has gone. A turn that still comes is given back.
    if (!given) { quit.abort(); void held.then((lease) => lease.release(), () => {}); }
  }
}

/** The most a summary may be, in tokens. */
const SUMMARY_TOKENS = 2048;
/** Muse Inference thinks before it writes, also when asked not to, and that counts as well. */
const MUSE_THINKS = 1024;
/** After this many summaries in a row that came to nothing, a run does without them. */
const SUMMARY_FAILS = 2;
/** How often a turn is tried again after the server found it too long. */
const OVERFLOW_TRIES = 2;
const about = (tokens: number): string => (tokens < 1000 ? tokens : Math.round(tokens / 100) * 100).toLocaleString('en-US');

export function localAdapter(config: () => Config, models: Models): Adapter {
  /** Rinforzo holds the conversation itself here: ask, run the tools the model wants, and ask again. */
  async function* run(m: TaskManifest, ctx: AdapterContext): AsyncGenerator<AdapterEvent> {
    const { local, telemetry } = config();
    // A name from the user's list picks that model for this task. Any other name is passed on to the server.
    const listed = m.model ? findModel(local.models, m.model) : null;
    // Only a helper nobody picked a model for may go to another one, when that is free sooner.
    const seat = models.sit({ model: listed ?? activeModel(config()), any: !m.model && m.parentId !== null, lead: m.permissions.delegate });
    try { yield* work(m, ctx, seat, listed ? null : m.model, { local, telemetry }); } finally { seat.leave(); }
  }

  async function* work(m: TaskManifest, ctx: AdapterContext, seat: Seat, named: string | null, { local, telemetry }: Pick<Config, 'local' | 'telemetry'>): AsyncGenerator<AdapterEvent> {
    const marker = ctx.marker ?? '';
    let talk: Talk = { head: [...(ctx.instructions ? [{ role: 'system', content: ctx.instructions }] : []), { role: 'user', content: buildPrompt(m, { inlineFiles: true }) }], summary: null, lost: false, told: [], rest: [] };
    const tools = (ctx.tools?.list() ?? []).map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.inputSchema } }));
    const use = ctx.tools && toolRunner(ctx.tools);
    const maxTokens = Math.min(m.limits.maxTokens, local.maxTokens);
    let usage: Usage = {};
    let nudged = 0;
    let shown = '';
    let first = true;

    // --- Keeping it inside the model's context ---

    const toolChars = tools.length ? charsOf(tools) : 0;
    /** Characters to a token, as last measured. */
    let ratio: number | null = null;
    /** The context as a refusal told it, or as far as one can tell from being refused. */
    let learned: number | null = null;
    let failures = 0;
    let saidCut = false;
    const chars = (tokens: number) => Math.max(Math.floor(tokens * (ratio ?? USUAL_RATIO)), 0);
    const contextOf = (info: RuntimeInfo) => (learned ? Math.min(learned, info.contextSize ?? Infinity) : info.contextSize);
    /** `tight` is how much of the room to use, less after each refusal. */
    const messages = (context: number | null, tight = 1): Json[] => {
      const whole = rebuild(talk);
      // Without a measurement the size is a guess, and a guess is no reason to cut what the user wrote. The server says if it is too long.
      if (!context || ratio === null) return whole;
      const room = chars((context - answerRoom(context, maxTokens)) * tight) - toolChars;
      const over = charsOf(whole) - room;
      if (over <= 0) return whole;
      const task = String(talk.head.at(-1)!.content);
      const wide = charsOf(task) / Math.max(task.length, 1);
      const most = Math.max(charsOf(task) - over, Math.min(room * 0.3, charsOf(task))) / wide;
      return rebuild({ ...talk, head: withTask(talk.head, Math.floor(most)) });
    };
    const weigh = (context: number | null, tight = 1) => tokensOf(charsOf(messages(context, tight)) + toolChars, ratio);

    /** The model itself writes down where the work stands. Its tokens count, but its speed is not that of an answer. */
    async function* summarize(old: Json[], info: RuntimeInfo, context: number, lease: Lease): AsyncGenerator<AdapterEvent, string> {
      const answer = Math.min(maxTokens, SUMMARY_TOKENS, Math.floor(context / 5));
      const room = answer + (info.kind === 'muse' ? Math.min(MUSE_THINKS, Math.floor(context / 8)) : 0);
      const most = Math.max(chars(context - room) * 0.8 - 2500, 1000);
      for (const share of [1, 0.5]) {
        const asked = chat({
          url: lease.url, signal: ctx.signal, info, contended: lease.shared, telemetry,
          body: { ...(seat.asks(named) ? { model: seat.asks(named) } : {}), messages: askForSummary(talk, old, { most: Math.floor(most * share), words: Math.floor(answer * 0.6), marker }), max_tokens: room, ...requestOptions(info, false, 'low') },
        });
        try {
          for (;;) {
            const { value, done } = await asked.next();
            if (done) {
              const text = (marker ? value.text.replaceAll(marker, '') : value.text).trim();
              if (!text) throw new Error('The summary came out empty.');
              return text;
            }
            if (value.type === 'usage') yield { type: 'usage', usage: (usage = addUsage(usage, value.usage)) };
            else if (value.type === 'metric') yield { type: 'metric', metric: { ...value.metric, prefillTps: null, decodeTps: null, ttftMs: null } };
          }
        } catch (error) {
          if (share < 1 || !isOverflow(error)) throw error;
        }
      }
      throw new Error('The steps to sum up were too long.');
    }

    /** Make room when the conversation is getting full, or at once when the server found it too long. */
    async function* makeRoom(info: RuntimeInfo, lease: Lease, refused: number): AsyncGenerator<AdapterEvent> {
      const context = contextOf(info);
      const tight = 0.7 ** refused;
      if (!context) return;
      const before = weigh(null);
      if (!refused && !isFull(before, context, maxTokens)) return;
      const limit = limitOf(context, maxTokens) * tight;
      const parts = split(talk, chars(limit * 0.3));
      cutResults(parts.recent, Math.max(chars(limit * 0.4), 500), marker);
      let summary: string | null = null;
      // A little is not worth a summary: with a long task it would be due again at every step.
      const worth = refused || tokensOf(charsOf(parts.old), ratio) >= limit * 0.1 || before > context - answerRoom(context, maxTokens);
      if (parts.old.length && failures < SUMMARY_FAILS && worth) {
        try {
          summary = yield* summarize(parts.old, info, context, lease);
          failures = 0;
        } catch (error) {
          ctx.signal.throwIfAborted();
          failures++;
        }
      }
      if (summary !== null) talk = compacted(talk, parts, summary, marker);
      else {
        fit([...talk.head, ...talk.rest], context, answerRoom(context, maxTokens) + tokensOf(toolChars, ratio), marker);
        if (parts.old.length && weigh(null) > limit) talk = compacted(talk, parts, null, marker);
      }
      const after = weigh(context, tight);
      if (weigh(null) < before) yield { type: 'note', text: `${summary !== null ? 'The conversation was compacted: a summary took the place of its older part' : 'The conversation was getting too long, so old results were left out'}. It went from about ${about(before)} to ${about(after)} tokens.` };
      if (!saidCut && after < weigh(null)) { saidCut = true; yield { type: 'note', text: 'The task by itself is too long for this model, so the middle of it was left out.' }; }
      if (after < before) yield { type: 'context', used: after, size: context, estimated: true };
    }
    /** What a refusal says about how much fits. True when it is the conversation that has to get shorter. */
    const learn = (error: unknown, info: RuntimeInfo, sent: number): boolean => {
      const { context, prompt } = sizesIn(error);
      if (prompt) ratio = ratioOf(sent, prompt);
      const known = context ?? contextOf(info);
      // It counted more than was thought here.
      if (known && !prompt && tokensOf(sent, ratio) < known) ratio = ratioOf(sent, known);
      // Without a number, all that is known is that this was too much.
      learned = known ?? Math.max(Math.floor(tokensOf(sent, ratio) * 0.8), 1000);
      return !(prompt && prompt <= limitOf(learned, maxTokens));
    };

    for (let turn = 1; ; turn++) {
      let reply: Reply = { text: '', thinking: '', calls: [], finish: null };
      let refused = 0;
      for (let tries = 0; ; tries++) {
        // The model is this task's own only for as long as one request runs. While it uses tools or waits for others, they can have it.
        const lease = yield* turnOn(seat, ctx.signal);
        let spoke = false;
        let sent = 0;
        let last: RuntimeInfo | null = null;
        try {
          const wanted = seat.asks(named);
          const before = await runtimeInfo(lease.url, wanted);
          last = before;
          if (before.model !== shown) yield { type: 'model', model: (shown = before.model) };
          yield* makeRoom(before, lease, refused);
          const attempt = withRetry(ctx.signal, async function* () {
            // Read before the clock starts, so it adds nothing to the measured request.
            const [now, busy] = await Promise.all([runtimeInfo(lease.url, wanted), isBusy(lease.url)]);
            if (busy) yield { type: 'note', text: 'Another program is using the local model, so this waits its turn and the timing is marked as shared.' };
            const context = contextOf(now);
            const info = { ...now, contextSize: context };
            const content = messages(context, 0.7 ** refused);
            sent = charsOf(content) + toolChars;
            // Some servers count the room for the answer as well, and only say so by refusing.
            const room = learned ? Math.max(Math.min(maxTokens, learned - tokensOf(sent, ratio) - 64), Math.min(maxTokens, 256)) : maxTokens;
            reply = yield* chat({
              url: lease.url, signal: ctx.signal, info, contended: busy === true || lease.shared, telemetry,
              body: {
                ...(wanted ? { model: wanted } : {}),
                messages: content, max_tokens: room, ...requestOptions(info, local.thinking, m.effort ?? local.effort),
                ...(tools.length ? { tools, tool_choice: turn < MAX_TURNS ? 'auto' : 'none' } : {}),
              },
            });
          });
          for await (const e of attempt) {
            if (e.type === 'usage') { ratio = ratioOf(sent, e.usage.inputTokens ?? null) ?? ratio; yield { type: 'usage', usage: (usage = addUsage(usage, e.usage)) }; }
            else if (e.type !== 'first_token') { if (e.type === 'text') spoke = true; yield e; }
            else if (first) { first = false; yield e; }
          }
          break;
        } catch (error) {
          // Once it has spoken, starting over would say things twice.
          if (ctx.signal.aborted || spoke || !last || tries >= OVERFLOW_TRIES || !isOverflow(error)) throw error;
          if (learn(error, last, sent)) refused++;
        } finally { lease.release(); }
      }
      const cutShort = reply.finish === 'length';
      const working = use && turn < MAX_TURNS;
      // Calls from a reply that was cut off are missing their end, so none of them is run.
      if (reply.calls.length && working && !cutShort) {
        if (reply.text.trim()) yield { type: 'message', text: reply.text.trim() };
        talk.rest.push({
          role: 'assistant', content: reply.text, ...(reply.thinking ? { reasoning_content: reply.thinking } : {}),
          tool_calls: reply.calls.map((c) => ({ id: c.id, type: 'function', function: { name: c.name, arguments: c.args } })),
        });
        for (const call of reply.calls) {
          const { text, image } = await use(call.name, call.args);
          const said = image ? toldIn(text, marker) : '';
          talk.rest.push({ role: 'tool', tool_call_id: call.id, content: image ? `${text.slice(0, text.length - said.length).trimEnd()} You cannot see pictures, but the user can.${said && `\n\n${said}`}` : text });
        }
        ctx.signal.throwIfAborted();
        continue;
      }
      if (working && nudged < 2 && (reply.calls.length || !reply.text.trim())) {
        nudged++;
        talk.rest.push({ role: 'user', content: cutShort ? 'That was cut off at the length limit, so nothing in it was done. Take a smaller step: change part of a file instead of writing all of it.' : 'Now give your final answer.' });
        continue;
      }
      if (cutShort) yield { type: 'note', text: 'The answer hit its token limit and may be cut short.' };
      yield { type: 'final', text: reply.text };
      return;
    }
  }
  return {
    id: 'local',
    startTask: (m, ctx) => makeHandle(m, ctx, run),
    async health(): Promise<Health> {
      const status = await models.status();
      const model = status.models.find((x) => x.active)!;
      const about = { ready: 'loaded', asleep: 'asleep, loads when needed', loading: 'loading', off: 'loads when needed' }[model.state];
      if (model.state === 'off' && model.error) return { ok: false, detail: `${model.name}: ${model.error}` };
      if (model.state === 'off' && !model.start) return { ok: false, detail: `${model.name} is not running at ${model.url}.` };
      return { ok: true, detail: `${model.name}, ${about}`, model: status.model, models: [{ id: model.id, name: model.name, standard: true, group: 'featured', contextWindow: status.contextSize ?? undefined, efforts: status.runtime.toLowerCase().includes('muse') ? ['low', 'medium', 'high'] : ['low', 'high'] }] };
    },
  };
}
