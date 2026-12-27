import { randomBytes } from 'node:crypto';
import { chat, isBusy, requestOptions, runtimeInfo, toMetric, type RuntimeInfo } from './adapters/local.ts';
import { activeModel, type Lease, type Models } from './models.ts';
import { asJson, clip, type Json } from './adapters/base.ts';
import type { Config } from './config.ts';
import type { Orchestrator } from './orchestrator.ts';
import { capture } from './proc.ts';
import { comparePairs, spread, type Comparison, type Spread } from './stats.ts';
import type { Store } from './store.ts';
import type { Measured, Metric } from './types.ts';

export const PROMPTS = {
  short: { label: 'Short', about: 'about 120 tokens in', words: 80 },
  medium: { label: 'Medium', about: 'about 1,000 tokens in', words: 800 },
  long: { label: 'Long', about: 'about 4,000 tokens in', words: 3200 },
} as const;
export type PromptSize = keyof typeof PROMPTS;

const WORDS = 'river stone copper lantern orchard signal harbor winter thread meadow engine paper violet garden bridge summer mirror anchor forest candle silver window market quiet valley hammer cotton planet marble feather'.split(' ');
/** The same words every time, so runs can be compared across days. */
export function benchPrompt(size: PromptSize): string {
  let x = 7;
  const words = Array.from({ length: PROMPTS[size].words }, () => WORDS[(x = (x * 1103515245 + 12345) % 2147483648) % WORDS.length]);
  return `Here is a list of words:\n${words.join(' ')}\n\nWrite a long story that uses as many of them as you can.`;
}

export interface BenchReport {
  id: string; ts: number; state: 'running' | 'done' | 'failed' | 'cancelled'; compare: boolean; size: PromptSize; runs: number; maxTokens: number;
  thresholdPct: number; model: string; runtime: string; done: number; total: number; error: string | null;
  prefill: Spread | null; decode: Spread | null; ttft: Spread | null; comparisons: Comparison[]; verdict: Comparison['verdict'] | null; notes: string[];
  sources: { prefill: Measured['source'] | null; decode: Measured['source'] | null };
}

/** The baseline: plain curl, with none of Rinforzo in the path. It times itself. */
async function direct(url: string, body: Json, info: RuntimeInfo, signal: AbortSignal): Promise<Metric> {
  if (signal.aborted) throw new Error('Cancelled');
  const { code, stdout, stderr } = await capture('/usr/bin/curl', [
    '-sSN', '--fail-with-body', '--max-time', '600', `${url}/v1/chat/completions`, '-H', 'content-type: application/json',
    '--data-binary', '@-', '-w', '\n@@%{time_starttransfer} %{time_total}',
  ], { input: JSON.stringify({ ...body, stream: true, stream_options: { include_usage: true } }), timeoutMs: 610_000, signal });
  if (code !== 0) throw new Error(`The direct request failed: ${clip(stderr || stdout, 200)}`);
  const cut = stdout.lastIndexOf('\n@@');
  const total = Number(stdout.slice(cut + 3).split(' ')[1]) * 1000;
  let timings: Json | null = null;
  let usage: Json | null = null;
  for (const line of stdout.slice(0, cut).split('\n')) {
    // Only the closing chunks hold totals, so skip parsing the rest.
    if (!line.startsWith('data: {') || !(line.includes('"timings"') || line.includes('"usage"'))) continue;
    const chunk = asJson(JSON.parse(line.slice(6)));
    timings = chunk.timings ?? timings;
    usage = chunk.usage ?? usage;
  }
  const metric = toMetric({ timings, usage, info, contended: false, telemetry: 'minimal', timing: { start: 0, first: null, last: null, end: total } });
  return { ...metric, arm: 'direct' };
}

export class Bench {
  private current: { report: BenchReport; stop: AbortController; done: Promise<void> } | null = null;
  private store: Store;
  private config: () => Config;
  private orch: Orchestrator;
  private models: Models;
  constructor(o: { store: Store; config: () => Config; orch: Orchestrator; models: Models }) {
    this.store = o.store;
    this.config = o.config;
    this.orch = o.orch;
    this.models = o.models;
  }

  active(): BenchReport | null { return this.current?.report ?? null; }
  /** Stop, and wait until the report is saved. False if nothing was running. */
  async cancel(): Promise<boolean> {
    const { current } = this;
    current?.stop.abort();
    await current?.done;
    return current !== null;
  }

  start(o: { compare: boolean; size?: PromptSize; runs?: number; maxTokens?: number }): BenchReport {
    if (this.current) throw new Error('A benchmark is already running.');
    const { bench } = this.config();
    const size = o.size && Object.hasOwn(PROMPTS, o.size) ? o.size : 'medium';
    const whole = (v: unknown, fallback: number, low: number, high: number) =>
      typeof v === 'number' && Number.isFinite(v) ? Math.round(Math.min(Math.max(v, low), high)) : fallback;
    const runs = whole(o.runs, bench.runs, 2, 50);
    const report: BenchReport = {
      id: `b${Date.now().toString(36)}${randomBytes(3).toString('hex')}`, ts: Date.now(), state: 'running', compare: o.compare, size, runs,
      maxTokens: whole(o.maxTokens, bench.maxTokens, 16, 4096), thresholdPct: bench.thresholdPct, model: '', runtime: '', done: 0,
      total: o.compare ? runs * 2 : runs, error: null, prefill: null, decode: null, ttft: null, comparisons: [], verdict: null, notes: [],
      sources: { prefill: null, decode: null },
    };
    const stop = new AbortController();
    this.current = { report, stop, done: Promise.resolve() };
    this.current.done = this.run(report, stop.signal).finally(() => { this.current = null; });
    return report;
  }

  private async run(report: BenchReport, signal: AbortSignal): Promise<void> {
    let release: (() => void) | null = null;
    let lease: Lease | null = null;
    // Nothing else may run on this Mac meanwhile, or the numbers would tell of that too.
    const seat = this.models.sit({ model: activeModel(this.config()), fresh: false, alone: true });
    const push = () => this.orch.broadcast({ type: 'bench', report });
    try {
      push();
      release = await this.orch.pools.acquire('local', signal);
      const { telemetry } = this.config();
      lease = await seat.hold(signal);
      const local = { ...seat.model, url: lease.url };
      const info = await runtimeInfo(local.url, local.model);
      report.model = info.model;
      report.runtime = info.runtime;
      const body: Json = {
        ...(local.model ? { model: local.model } : {}), messages: [{ role: 'user', content: benchPrompt(report.size) }], max_tokens: report.maxTokens,
        ...requestOptions(info, false), temperature: 0, seed: 7,
        // Fixed length and no prompt cache, so every run does the same work.
        ignore_eos: true, cache_prompt: false,
      };
      // llama.cpp obeys cache_prompt: false, so it gets the same request every time. Other servers
      // may keep a prompt cache that cannot be turned off, so there each run has its own first
      // line, and both sides share the same prompts, because the text decides how fast such a
      // model writes.
      const firstLines = Array.from({ length: report.runs + 1 }, () => `Run ${randomBytes(4).toString('hex')}.\n`);
      const bodyFor = (run: number): Json => (info.kind === 'llama.cpp' ? body : { ...body, messages: [{ role: 'user', content: `${firstLines[run]}${benchPrompt(report.size)}` }] });
      const rinforzo = async (run: number): Promise<Metric> => {
        let metric: Metric | null = null;
        for await (const e of chat({ url: local.url, body: bodyFor(run), signal, info: { ...info, sleeping: false }, contended: false, telemetry, timingOnly: true })) {
          // Same work a real task causes: every token goes out to whoever is watching.
          if (e.type === 'text') this.orch.broadcast({ type: 'text', rootId: report.id, taskId: report.id, delta: e.delta });
          if (e.type === 'metric') metric = e.metric;
        }
        if (!metric) throw new Error('The local model gave no answer.');
        return { ...metric, arm: report.compare ? 'rinforzo' : 'bench' };
      };
      if (await isBusy(local.url)) throw new Error('Another program is using the local model. Try again when it is free, so the numbers are fair.');
      await rinforzo(report.runs); // Warm-up: loads the model and is not counted.

      const results: Record<'rinforzo' | 'direct', Metric[]> = { rinforzo: [], direct: [] };
      const once = async (arm: 'rinforzo' | 'direct', run: number) => {
        if (signal.aborted) throw new Error('Cancelled');
        if (await isBusy(local.url)) {
          report.notes.push('Another program used the local model during this benchmark, which can skew it.');
        }
        const metric = arm === 'rinforzo' ? await rinforzo(run) : await direct(local.url, bodyFor(run), { ...info, sleeping: false }, signal);
        const saved = this.store.addMetric({ ...metric, benchId: report.id });
        this.orch.broadcast({ type: 'metric', metric: saved });
        // Store by run number, so both sides of a pair share an index.
        results[arm][run] = saved;
        report.done++;
        this.summarize(report, results);
        push();
      };
      if (!report.compare) {
        for (let run = 0; run < report.runs; run++) await once('rinforzo', run);
      } else if (info.kind === 'llama.cpp') {
        for (let run = 0; run < report.runs; run++) {
          // Swap the order each time, so warming up or heat affects both sides alike.
          const order = run % 2 ? (['direct', 'rinforzo'] as const) : (['rinforzo', 'direct'] as const);
          for (const arm of order) await once(arm, run);
        }
      } else {
        // Going round twice puts the other prompts between the two uses of each one, so neither side finds it cached.
        for (let pass = 0; pass < 2; pass++) {
          for (let run = 0; run < report.runs; run++) {
            // Swap the order each time, so warming up or heat affects both sides alike.
            const order = run % 2 ? (['direct', 'rinforzo'] as const) : (['rinforzo', 'direct'] as const);
            await once(order[pass], run);
          }
        }
      }
      if (report.compare && info.kind !== 'llama.cpp') {
        for (let run = 0; run < report.runs; run++) {
          const h = results.rinforzo[run];
          const d = results.direct[run];
          if (h && d && Math.abs((h.cachedTokens ?? 0) - (d.cachedTokens ?? 0)) > 0.05 * (h.promptTokens ?? 0)) {
            report.notes.push('The model server answered some prompts from its cache, so this comparison is not fair. Use more runs.');
            break;
          }
        }
      }
      report.notes = [...new Set(report.notes)];
      report.state = 'done';
    } catch (error) {
      report.state = signal.aborted ? 'cancelled' : 'failed';
      report.error = signal.aborted ? null : clip(error instanceof Error ? error.message : error, 300);
    } finally {
      lease?.release();
      seat.leave();
      release?.();
      this.store.saveBench(report.id, report.ts, report);
      push();
    }
  }

  private summarize(report: BenchReport, r: Record<'rinforzo' | 'direct', Metric[]>): void {
    const values = (list: Metric[], pick: (m: Metric) => number | undefined) => list.map(pick).filter((v): v is number => v !== undefined);
    report.prefill = spread(values(r.rinforzo, (m) => m.prefillTps?.value));
    report.decode = spread(values(r.rinforzo, (m) => m.decodeTps?.value));
    report.ttft = spread(values(r.rinforzo, (m) => m.ttftMs?.value));
    // Label where the first measured rates came from, so estimated numbers are never mistaken for the server's own.
    report.sources = { prefill: r.rinforzo[0]?.prefillTps?.source ?? null, decode: r.rinforzo[0]?.decodeTps?.source ?? null };
    if (!report.compare) return;
    // Only whole pairs count: while one side is still running, the two lists may not line up.
    const pairs = r.rinforzo.flatMap((rinforzo, i) => (r.direct[i] ? [{ rinforzo, direct: r.direct[i] }] : []));
    const hs = pairs.map((p) => p.rinforzo);
    const ds = pairs.map((p) => p.direct);
    // Rates are only comparable when both sides come from the runtime. Total time always is.
    const native = (list: Metric[], key: 'prefillTps' | 'decodeTps') => list.every((m) => m[key]?.source === 'runtime');
    const pct = report.thresholdPct;
    const rate = (metric: 'prefill' | 'decode', key: 'prefillTps' | 'decodeTps') =>
      native(hs, key) && native(ds, key) ? comparePairs(metric, ds.map((m) => m[key]!.value), hs.map((m) => m[key]!.value), true, pct) : null;
    report.comparisons = [
      rate('decode', 'decodeTps'), rate('prefill', 'prefillTps'),
      comparePairs('total', ds.map((m) => m.totalMs), hs.map((m) => m.totalMs), false, pct),
    ].filter((c): c is Comparison => c !== null);
    const verdicts = report.comparisons.map((c) => c.verdict);
    report.verdict = !verdicts.length ? null : verdicts.includes('fail') ? 'fail' : verdicts.includes('inconclusive') ? 'inconclusive' : 'pass';
  }
}
