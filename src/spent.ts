import { asJson, type Json } from './adapters/base.ts';
import type { Spent } from './types.ts';

const n = (value: unknown): number => (typeof value === 'number' && value > 0 ? value : 0);

/** What one request to Claude used, from the message it came back as. Null for a model that is not Anthropic's. */
export function claudeSpent(message: Json, ts: number): Spent | null {
  const u = asJson(message.usage);
  if (!message.id || !message.usage || !String(message.model).includes('claude')) return null;
  const long = n(asJson(u.cache_creation).ephemeral_1h_input_tokens);
  return {
    key: String(message.id), source: 'claude', ts, model: String(message.model), input: n(u.input_tokens), cached: n(u.cache_read_input_tokens),
    writeShort: Math.max(n(u.cache_creation_input_tokens) - long, 0), writeLong: long, output: n(u.output_tokens), fast: u.speed === 'fast', searches: n(asJson(u.server_tool_use).web_search_requests),
  };
}

/** The same for Codex, whose input count includes what came from the cache. */
export function codexSpent(key: string, model: string, usage: unknown, ts: number): Spent {
  const u = asJson(usage);
  const cached = n(u.cached_input_tokens);
  const written = n(u.cache_write_input_tokens);
  return { key, source: 'codex', ts, model, input: Math.max(n(u.input_tokens) - cached - written, 0), cached, writeShort: written, writeLong: 0, output: n(u.output_tokens) };
}
