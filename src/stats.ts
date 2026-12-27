export function quantile(values: number[], q: number): number {
  if (!values.length) return NaN;
  const sorted = [...values].sort((a, b) => a - b);
  const at = (sorted.length - 1) * q;
  const low = Math.floor(at);
  return sorted[low]! + (sorted[Math.ceil(at)]! - sorted[low]!) * (at - low);
}
export const median = (values: number[]) => quantile(values, 0.5);

export interface Spread { n: number; median: number; q1: number; q3: number; min: number; max: number }
export const spread = (values: number[]): Spread | null =>
  values.length
    ? { n: values.length, median: median(values), q1: quantile(values, 0.25), q3: quantile(values, 0.75), min: Math.min(...values), max: Math.max(...values) }
    : null;

/** Small seeded generator, so a report can be recomputed exactly. */
function rng(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** 95% bootstrap interval for the median. */
export function medianInterval(values: number[], rounds = 4000): [number, number] {
  const next = rng(1337);
  const medians = Array.from({ length: rounds }, () =>
    median(values.map(() => values[Math.floor(next() * values.length)]!)));
  return [quantile(medians, 0.025), quantile(medians, 0.975)];
}

export type Verdict = 'pass' | 'fail' | 'inconclusive';
export interface Comparison {
  metric: 'prefill' | 'decode' | 'total';
  direct: Spread;
  rinforzo: Spread;
  /** Median slowdown of Rinforzo, in percent. Positive means slower. */
  slowdownPct: number;
  intervalPct: [number, number];
  verdict: Verdict;
}

/**
 * Compare matched pairs. `higherIsBetter` is true for tokens per second and false for durations.
 * Passes only when the whole interval is under the threshold, and fails only when the whole
 * interval is over it. Anything else is reported as inconclusive, not as a pass.
 */
export function comparePairs(metric: Comparison['metric'], direct: number[], rinforzo: number[], higherIsBetter: boolean, thresholdPct: number): Comparison | null {
  const n = Math.min(direct.length, rinforzo.length);
  if (n < 2) return null;
  const diffs = Array.from({ length: n }, (_, i) => {
    const change = (rinforzo[i]! / direct[i]! - 1) * 100;
    return higherIsBetter ? -change : change;
  });
  const intervalPct = medianInterval(diffs);
  // With under five pairs the interval is too rough to call either way.
  const verdict: Verdict = n < 5 ? 'inconclusive'
    : intervalPct[1] <= thresholdPct ? 'pass'
    : intervalPct[0] > thresholdPct ? 'fail' : 'inconclusive';
  return { metric, direct: spread(direct)!, rinforzo: spread(rinforzo)!, slowdownPct: median(diffs), intervalPct, verdict };
}
