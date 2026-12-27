#!/usr/bin/env node
// Like codex.mjs, but the app-server answers after 300 ms and `exec` answers at once.
// Its own path matters: codexModels caches its answer per path.
import { createInterface } from 'node:readline';
const args = process.argv.slice(2);
if (args[0] === 'features') { console.log('apps  stable  true\nshell_tool  stable  true'); process.exit(0); }
if (args[0] === 'app-server') {
  for await (const line of createInterface({ input: process.stdin })) {
    const { id, method } = JSON.parse(line);
    if (id === undefined) continue;
    await new Promise((r) => setTimeout(r, 300));
    const answers = { initialize: {}, 'model/list': { data: [{ id: 'gpt-slow', displayName: 'GPT Slow', isDefault: true }] } };
    console.log(JSON.stringify({ id, result: answers[method] }));
  }
  process.exit(0);
}
for await (const _ of process.stdin) { /* consume input, then answer at once */ }
console.log(JSON.stringify({ type: 'thread.started', thread_id: 'slow' }));
console.log(JSON.stringify({ type: 'item.completed', item: { id: '0', type: 'agent_message', text: 'slow-model says ok' } }));
console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 1, cached_input_tokens: 0, output_tokens: 1 } }));
