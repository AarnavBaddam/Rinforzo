#!/usr/bin/env node
// Stands in for `claude -p`, and really calls Rinforzo's tools over HTTP.
import { connect, runScript } from './mcp.mjs';
const args = process.argv.slice(2);
if (args.includes('/usage')) { console.log(JSON.stringify({ result: 'You are using your subscription\n\nCurrent session: 71% used · 3h 3m of 5h · resets 6:30pm (America/Chicago)\nCurrent week (all models): 40% used · day 2 of 7 · resets Dec 31 at 4am (America/Chicago)\n\nWhat uses your limits' })); process.exit(0); }
if (args[0] === 'auth') { console.log(JSON.stringify({ loggedIn: true, subscriptionType: 'pro' })); process.exit(0); }
let input = '';
for await (const c of process.stdin) input += c;
const out = (o) => console.log(JSON.stringify(o));
const ev = (event) => out({ type: 'stream_event', event });
const { readFileSync } = await import('node:fs');
const { url, headers } = JSON.parse(readFileSync(args[args.indexOf('--mcp-config') + 1], 'utf8')).mcpServers.rinforzo ?? {};
if (/rinforzo-message-|[0-9a-f]{48}/.test(args.join(' '))) { console.error('a secret is in the arguments'); process.exit(4); }
out({ type: 'system', subtype: 'init' });
ev({ type: 'message_start', message: { id: `msg_${process.pid}`, model: 'claude-opus-5-6', usage: { input_tokens: 3, cache_read_input_tokens: 7, cache_creation_input_tokens: 5, output_tokens: 1 } } });
ev({ type: 'content_block_start', content_block: { type: 'thinking' } });
ev({ type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: 'SECRET-REASONING' } });
let answer = `claude says ok; own tools=${JSON.stringify(args[args.indexOf('--tools') + 1])}; effort=${args[args.indexOf('--effort') + 1] ?? ''}${process.env.ANTHROPIC_API_KEY ? '; with a key' : ''}`;
if (url) {
  const tools = connect(url, headers.Authorization.slice(7));
  await tools.start();
  if ((await tools.list()).includes('delegate')) {
    ev({ type: 'content_block_start', content_block: { type: 'text' } });
    ev({ type: 'content_block_delta', delta: { type: 'text_delta', text: 'Splitting this up.' } });
    ev({ type: 'message_delta', delta: { stop_reason: 'tool_use' } });
    await tools.call('submit_plan', { summary: 'Ask everyone', steps: ['ask', 'combine'] });
    const replies = [];
    for (const d of JSON.parse(/<<(.*)>>/s.exec(input)?.[1] ?? '[]')) replies.push(await tools.call('delegate', { title: 'sub', ...d }));
    let result = { still_running: 1, tasks: [] };
    if (!input.includes('NOWAIT')) while (result.still_running) result = JSON.parse((await tools.call('wait_for_tasks')).text.split('\n')[0]);
    answer = JSON.stringify({ replies, tasks: result.tasks });
  } else {
    const results = await runScript(input, tools);
    if (results.length) answer = JSON.stringify(results);
  }
}
ev({ type: 'content_block_start', content_block: { type: 'text' } });
ev({ type: 'content_block_delta', delta: { type: 'text_delta', text: answer } });
ev({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 9 } });
ev({ type: 'message_stop' });
out({ type: 'rate_limit_event', rate_limit_info: { unifiedWindows: { five_hour: { utilization: 0.5, resetsAt: 1798189200 } } } });
out({ type: 'result', subtype: 'success', is_error: false, result: answer, total_cost_usd: 0.01, usage: { input_tokens: 3, cache_read_input_tokens: 7, output_tokens: 9 } });
