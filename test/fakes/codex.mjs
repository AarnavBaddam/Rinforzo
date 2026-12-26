#!/usr/bin/env node
// Stands in for `codex`, replaying the event shapes captured from codex-cli 0.180.
import { connect, runScript } from './mcp.mjs';
const args = process.argv.slice(2);
if (args[0] === 'login') { console.log('Logged in using ChatGPT'); process.exit(0); }
if (args[0] === 'features') { console.log('apps  stable  true\nshell_tool  stable  true'); process.exit(0); }
if (args[0] === 'app-server') {
  const answers = {
    initialize: {}, 'model/list': { data: [{ id: 'gpt-6-luna', displayName: 'GPT-6-Luna', isDefault: true }, { id: 'old', displayName: 'Old', hidden: true }] },
    'account/rateLimits/read': { rateLimits: { primary: { usedPercent: 24, windowDurationMins: 43200, resetsAt: 1799871620 }, secondary: null, planType: 'go' } },
  };
  for await (const line of (await import('node:readline')).createInterface({ input: process.stdin })) { const { id, method } = JSON.parse(line); if (id !== undefined) console.log(JSON.stringify({ id, result: answers[method] })); }
  process.exit(0);
}
let input = '';
for await (const c of process.stdin) input += c;
const out = (o) => console.log(JSON.stringify(o));
out({ type: 'thread.started', thread_id: 't' });
out({ type: 'turn.started' });
// Secondo's own web search.
if (input.startsWith('Search the web for:')) {
  out({ type: 'item.completed', item: { id: '0', type: 'agent_message', text: `A page | https://example.com/found | web=${args[args.indexOf('--web-search') + 1]}` } });
  out({ type: 'turn.completed', usage: {} });
  process.exit(0);
}
const url = /^mcp_servers\.secondo\.url="(.*)"$/m.exec(args.join('\n'))?.[1];
const results = url ? await runScript(input, connect(url)) : [];
if (input.includes('HANG')) await new Promise((r) => setTimeout(r, 60_000));
if (input.includes('SLOWCRASH')) await new Promise((r) => setTimeout(r, 500));
if (input.includes('CRASH')) { console.error('boom: it broke'); process.exit(3); }
if (input.includes('TURNFAIL')) { out({ type: 'turn.failed', error: { message: 'usage limit reached' } }); process.exit(1); }
console.log('this line is not json');
out({ type: 'item.completed', item: { id: 'r', type: 'reasoning', text: 'SECRET-REASONING' } });
out({ type: 'item.completed', item: { id: '0', type: 'agent_message', text: 'Looking now.' } });
out({ type: 'item.started', item: { id: '1', type: 'mcp_tool_call', server: 'secondo', tool: 'read_file', status: 'in_progress' } });
out({ type: 'item.completed', item: { id: '1', type: 'mcp_tool_call', server: 'secondo', tool: 'read_file', status: 'completed' } });
out({ type: 'item.completed', item: { id: '2', type: 'agent_message', text: results.length ? JSON.stringify(results) : `codex says ok${process.env.CODEX_API_KEY ? ' with a key' : ''}; args=${args.join(' ')}` } });
out({ type: 'turn.completed', usage: { input_tokens: 10, cached_input_tokens: 4, output_tokens: 5 } });
