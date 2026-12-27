import { claudeKey, emptyDir, type Config } from './config.ts';
import { asJson, clip } from './adapters/base.ts';
import { runCodex } from './adapters/codex.ts';
import { ManifestError } from './files.ts';
import { capture } from './proc.ts';
import { claudeSpent } from './spent.ts';
import type { Spent } from './types.ts';

/** This Mac, or something else on the user's own network. */
export const isPrivateHost = (host: string): boolean =>
  /^(localhost|.*\.(localhost|local|internal|home\.arpa)|0\.0\.0\.0|127\..*|10\..*|192\.168\..*|169\.254\..*|172\.(1[6-9]|2\d|3[01])\..*|\[.*\])$/i.test(host) || !host.includes('.');

const NAMED: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', mdash: '—', ndash: '–', hellip: '…', rsquo: '’', lsquo: '‘', ldquo: '“', rdquo: '”', copy: '©', middot: '·', bull: '•' };
const decode = (text: string) => text.replace(/&(#x[\da-f]+|#\d+|\w+);/gi, (all, code: string) => {
  if (code[0] !== '#') return NAMED[code.toLowerCase()] ?? all;
  const n = /^#x/i.test(code) ? parseInt(code.slice(2), 16) : Number(code.slice(1));
  return n > 0 && n < 0x110000 ? String.fromCodePoint(n) : all;
});

/** A page's words, with its links and headings, and without the rest. */
export function pageText(html: string, base: string): { title: string; text: string } {
  const title = decode(/<title[^>]*>([^<]*)/i.exec(html)?.[1] ?? '').trim();
  const body = html
    .replace(/<!--[^]*?-->/g, '').replace(/<(script|style|noscript|svg|template|head|title|iframe)\b[^]*?<\/\1\s*>/gi, ' ')
    .replace(/<a\b[^>]*?\bhref\s*=\s*(?:"([^"]*)"|'([^']*)')[^>]*>([^]*?)<\/a\s*>/gi, (_, a, b, inner: string) => {
      const words = inner.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
      let href = '';
      try { href = new URL(decode(a ?? b ?? ''), base).href; } catch { /* not an address */ }
      return !words ? ' ' : /^https?:/.test(href) && !href.startsWith(`${base.split('#')[0]}#`) ? ` ${words} (${href}) ` : ` ${words} `;
    })
    .replace(/<h([1-6])\b[^>]*>/gi, (_, n) => `\n\n${'#'.repeat(Number(n))} `).replace(/<li\b[^>]*>/gi, '\n- ').replace(/<(td|th)\b[^>]*>/gi, ' | ')
    .replace(/<\/?(p|div|section|article|header|footer|main|nav|aside|ul|ol|table|tr|h[1-6]|br|hr|pre|blockquote|dl|dt|dd|figure|form)\b[^>]*>/gi, '\n').replace(/<[^>]+>/g, '');
  return { title, text: decode(body).replace(/[ \t\u00a0]+/g, ' ').replace(/ (?=[.,;:!?](\s|$))/g, '').replace(/ ?\n ?/g, '\n').replace(/\n{3,}/g, '\n\n').trim() };
}

const MOST = 4_000_000;
/** Read one page, without running anything on it. `allowed` is asked about every site it leads to. */
export async function readPage(address: string, allowed: (url: URL) => Promise<void> | void, signal: AbortSignal): Promise<string> {
  let url = new URL(address);
  for (let hop = 0; hop < 6; hop++) {
    await allowed(url);
    const response = await fetch(url, {
      redirect: 'manual', signal: AbortSignal.any([signal, AbortSignal.timeout(25_000)]),
      headers: { 'user-agent': 'Mozilla/5.0 (Macintosh) Rinforzo', accept: 'text/html,text/plain,application/json;q=0.9,*/*;q=0.5', 'accept-language': 'en' },
    }).catch((error: Error) => { throw new ManifestError(`${url.host} did not answer: ${clip(asJson(error.cause).code ?? error.message)}.`); });
    const next = response.headers.get('location');
    if (response.status >= 300 && response.status < 400 && next) { url = new URL(next, url); continue; }
    const type = response.headers.get('content-type') ?? '';
    if (!response.ok) throw new ManifestError(`${url.href} answered ${response.status}.${[401, 403, 429, 503].includes(response.status) ? ' It may turn away programs. Try browser_open if you have it, or another source.' : ''}`);
    if (!/text|json|xml|javascript/.test(type)) throw new ManifestError(`${url.href} is not a page of text (${type || 'unknown kind'}).`);
    const parts: Uint8Array[] = [];
    let size = 0;
    for await (const part of response.body ?? []) { parts.push(part); size += part.length; if (size > MOST) break; }
    const raw = Buffer.concat(parts).toString('utf8');
    if (!/html/.test(type)) return `${url.href}\n\n${raw}`;
    const { title, text } = pageText(raw, url.href);
    return `${title || '(no title)'} at ${url.href}\n\n${text || '(The page shows no text without running its scripts. Use browser_open if you have it.)'}`;
  }
  throw new ManifestError(`${address} leads round in circles.`);
}

/**
 * Search the web for an agent that cannot do so itself. There is no search engine that programs may
 * use for free, so this goes through one the user already has: Codex's own search, or else Claude's.
 */
export async function searchWeb(config: Config, query: string, signal: AbortSignal, spent: (spent: Spent) => void = () => {}): Promise<string> {
  const input = `Search the web for: ${query}\n\nThen reply only with the best results, eight at most, one on each line, like this:\ntitle | address | one or two sentences on what it says\nGive full addresses. Add nothing of your own.`;
  const limit = AbortSignal.any([signal, AbortSignal.timeout(90_000)]);
  const why: string[] = [];
  try {
    let found = '';
    for await (const e of runCodex({ bin: config.codex.bin, model: config.codex.searchModel, effort: null, input, ctx: { signal: limit, tools: null, mcpUrl: null, instructions: '', web: true }, name: 'Codex' })) if (e.type === 'final') found = e.text; else if (e.type === 'spent') spent(e.spent);
    if (/https?:\/\//.test(found)) return found;
    why.push('Codex found nothing');
  } catch (error) { why.push(clip((error as Error).message, 160)); }
  signal.throwIfAborted();
  const { stdout, stderr } = await capture(config.claude.bin, ['-p', '--output-format', 'json', '--no-session-persistence', '--tools', 'WebSearch', '--allowedTools', 'WebSearch', '--disable-slash-commands', '--setting-sources', '', '--strict-mcp-config', '--model', 'haiku'], { env: await claudeKey(), cwd: emptyDir(), input, timeoutMs: 90_000, signal });
  try {
    const answer = asJson(JSON.parse(stdout));
    for (const [model, used] of Object.entries(asJson(answer.modelUsage))) {
      const u = asJson(used);
      const s = claudeSpent({ id: `claude:${answer.session_id}:${model}`, model, usage: { input_tokens: u.inputTokens, cache_read_input_tokens: u.cacheReadInputTokens, cache_creation_input_tokens: u.cacheCreationInputTokens, output_tokens: u.outputTokens, server_tool_use: { web_search_requests: u.webSearchRequests } } }, Date.now());
      if (s) spent(s);
    }
    if (answer.is_error !== true && /https?:\/\//.test(String(answer.result))) return String(answer.result);
    why.push(clip(answer.result, 160));
  } catch { why.push(clip(stderr, 160)); }
  throw new ManifestError(`The web could not be searched. ${why.filter(Boolean).join('. ')}`);
}
