/** What tokens would cost through each company's API, in US dollars per million, at the standard rate. */
export const PRICES = {
  date: '2026-12-25',
  sources: { claude: 'https://platform.claude.com/docs/en/about-claude/pricing', codex: 'https://developers.openai.com/api/docs/pricing' },
};

/** Only what is really on a list: a model may be called anything, "constructor" included. */
const find = <T>(list: Record<string, T>, name: string): T | undefined => (Object.hasOwn(list, name) ? list[name] : undefined);

interface Rate { input: number; cached: number; writeShort: number; writeLong: number; output: number }
/** Input, a short cache write, a long one, a cache read, output. */
const rate = (input: number, writeShort: number, writeLong: number, cached: number, output: number): Rate => ({ input, writeShort, writeLong, cached, output });

/** Prompts above this many tokens cost more with some models. */
const LONG = { haiku: 100_000, openai: 272_000 };

const CLAUDE: Record<string, { rate: Rate; long?: Rate; fast?: [number, number] }> = {
  'fable-5.2': { rate: rate(8, 10, 16, 0.2, 40), fast: [16, 80] },
  'fable-5.1': { rate: rate(10, 12.5, 20, 0.25, 50) },
  'fable-5': { rate: rate(10, 12.5, 20, 1, 50) },
  'opus-5.6': { rate: rate(4, 5, 8, 0.2, 20), fast: [8, 40] },
  'opus-5': { rate: rate(5, 6.25, 10, 0.5, 25), fast: [10, 50] },
  'opus-4.8': { rate: rate(5, 6.25, 10, 0.5, 25) },
  'opus-4.1': { rate: rate(15, 18.75, 30, 1.5, 75) },
  'sonnet-5.6': { rate: rate(2, 2.5, 4, 0.1, 10) },
  'sonnet-5': { rate: rate(2, 2.5, 4, 0.2, 10) },
  'sonnet-4.6': { rate: rate(3, 3.75, 6, 0.3, 15) },
  'haiku-5.5': { rate: rate(0.1, 0.125, 0.2, 0.01, 0.5), long: rate(0.5, 0.625, 1, 0.05, 2.5) },
  'haiku-4.5': { rate: rate(1, 1.25, 2, 0.1, 5) },
};
/** Models with the same price as another. */
const SAME: Record<string, string> = {
  'mythos-5.2': 'fable-5.2', 'mythos-5.1': 'fable-5.1', 'mythos-5': 'fable-5', 'opus-5.5': 'opus-5.6',
  'opus-4.7': 'opus-4.8', 'opus-4.6': 'opus-4.8', 'opus-4.5': 'opus-4.8', 'opus-4': 'opus-4.1', 'sonnet-5.5': 'sonnet-5.6', 'sonnet-4.5': 'sonnet-4.6', 'sonnet-4': 'sonnet-4.6',
};

/** Input, cached input, output, a short cache write, a long one. Where no write price is listed, writing costs the same as input. */
const openai = (input: number, cached: number, output: number, writeShort = input, writeLong = writeShort): Rate => ({ input, cached, output, writeShort, writeLong });
const OPENAI: Record<string, Rate> = {
  'gpt-6.3-astra': openai(8, 0.4, 40, 10, 20), 'gpt-6.2-astra': openai(8, 0.4, 40, 10, 20), 'gpt-6-astra': openai(10, 1, 50, 12.5, 25),
  'gpt-6.2-sol': openai(2, 0.1, 10, 2.5, 5), 'gpt-6.1-sol': openai(2, 0.1, 10, 2.5, 5), 'gpt-6-sol': openai(2, 0.2, 10, 2.5, 5),
  'gpt-6.1-terra': openai(1, 0.05, 5, 1.25, 2.5), 'gpt-6-luna': openai(0.1, 0.01, 0.5, 0.125, 0.25),
  'gpt-5.6-sol': openai(5, 0.5, 30, 6.25, 12.5), 'gpt-5.6-terra': openai(2, 0.2, 12, 2.5, 5), 'gpt-5.6-luna': openai(0.2, 0.02, 1.2, 0.25, 0.5),
  'gpt-5.5': openai(5, 0.5, 30), 'gpt-5.5-pro': openai(30, 30, 180), 'gpt-5.4': openai(2.5, 0.25, 15), 'gpt-5.4-pro': openai(30, 30, 180),
  'gpt-5.4-mini': openai(0.75, 0.075, 4.5), 'gpt-5.4-nano': openai(0.2, 0.02, 1.25), 'gpt-5.3-codex': openai(1.75, 0.175, 14),
  'gpt-5.2': openai(1.75, 0.175, 14), 'gpt-5.2-pro': openai(21, 21, 168), 'gpt-5.1': openai(1.25, 0.125, 10),
  'gpt-4.1': openai(2, 0.5, 8), 'gpt-4.1-mini': openai(0.4, 0.1, 1.6), 'gpt-4o': openai(2.5, 1.25, 10), 'gpt-4o-mini': openai(0.15, 0.075, 0.6),
};
/** These cost twice as much to read, and half as much again to write, above LONG.openai. */
const LONGER = /-(astra|sol|terra|luna)$|^gpt-5\.[45](-pro)?$/;
const WEB_SEARCH = 10 / 1000;

/** `claude-opus-4-5-20251101[1m]` is `opus-4.5`. */
function claudeKind(model: string): string | null {
  const m = /^(?:.*[./])?claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?(?:[@:-].*|\[.*)?$/.exec(model);
  return m && `${m[1]}-${m[2]}${m[3] ? `.${m[3]}` : ''}`;
}
const openaiKind = (model: string) => model.replace(/-\d{4}-\d\d-\d\d$/, '');

/** 0: every price applies as listed. 1: a long prompt for Haiku. 2: long for OpenAI as well. */
export const sizeOf = (prompt: number): number => (prompt > LONG.openai ? 2 : prompt > LONG.haiku ? 1 : 0);

export interface Tokens { input: number; cached: number; writeShort: number; writeLong: number; output: number; searches: number }

/** The API price of these tokens, and what the cache saved. Null for a model whose price is not listed: it is never guessed. */
export function price(model: string, size: number, fast: boolean, t: Tokens): { usd: number; saved: number } | null {
  const kind = claudeKind(model);
  let r: Rate | undefined;
  if (kind) {
    const listed = find(CLAUDE, find(SAME, kind) ?? kind);
    r = size > 0 ? listed?.long ?? listed?.rate : listed?.rate;
    // The cache prices keep their distance to the price of input.
    if (r && fast && listed!.fast) { const by = listed!.fast[0] / r.input; r = rate(r.input * by, r.writeShort * by, r.writeLong * by, r.cached * by, listed!.fast[1]); }
  } else {
    const id = openaiKind(model);
    r = find(OPENAI, id);
    if (r && size === 2 && LONGER.test(id)) r = { input: r.input * 2, cached: r.cached * 2, writeShort: r.writeShort * 2, writeLong: r.writeLong * 2, output: r.output * 1.5 };
  }
  if (!r) return null;
  const read = t.input * r.input + t.cached * r.cached + t.writeShort * r.writeShort + t.writeLong * r.writeLong;
  const uncached = (t.input + t.cached + t.writeShort + t.writeLong) * r.input;
  return { usd: (read + t.output * r.output) / 1e6 + t.searches * WEB_SEARCH, saved: (uncached - read) / 1e6 };
}

/** The name people know a model by. */
export function modelName(model: string): string {
  const kind = claudeKind(model);
  if (kind) return kind.replace(/^./, (c) => c.toUpperCase()).replace('-', ' ');
  const gpt = /^gpt-([\w.]+)(.*)$/.exec(openaiKind(model));
  if (gpt) return `GPT-${gpt[1]}${gpt[2]!.replace(/-(.)/g, (_, c: string) => ` ${c.toUpperCase()}`)}`;
  return model;
}
