import assert from 'node:assert/strict';
import { test } from 'node:test';
import { join } from 'node:path';
import { fakes } from './helpers.ts';
import { runCodex } from '../src/adapters/codex.ts';
import type { AdapterContext } from '../src/types.ts';

const ctx = (signal: AbortSignal): AdapterContext => ({ signal, tools: null, mcpUrl: null, instructions: '', web: false });

test('runCodex completes when the model list answers after the exec run has ended', async () => {
  const events: any[] = [];
  const run = (async () => { for await (const e of runCodex({ bin: join(fakes, 'slow-codex.mjs'), model: null, effort: null, input: 'hello', ctx: ctx(new AbortController().signal), name: 'Codex' })) events.push(e); })();
  await Promise.race([run, new Promise((_, reject) => setTimeout(() => reject(new Error('timed out: run stayed on Working')), 3000))]);
  assert.equal(events.find((e) => e.type === 'final')?.text, 'slow-model says ok');
  assert.equal(events.find((e) => e.type === 'model')?.model, 'gpt-slow');
});

test('runCodex with an already-aborted signal does not hang', async () => {
  const controller = new AbortController();
  controller.abort();
  const events: any[] = [];
  await Promise.race([
    (async () => { for await (const e of runCodex({ bin: join(fakes, 'slow-codex.mjs'), model: null, effort: null, input: 'hello', ctx: ctx(controller.signal), name: 'Codex' })) events.push(e); })(),
    new Promise((_, reject) => setTimeout(() => reject(new Error('timed out')), 3000)),
  ]);
  assert.equal(events.some((e) => e.type === 'final'), false);
});
