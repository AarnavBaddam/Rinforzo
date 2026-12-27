#!/usr/bin/env node
// Stands in for `codex`, replaying the event shapes captured from codex-cli 0.180.
import { connect, runScript } from './mcp.mjs';
const args = process.argv.slice(2);
if (args[0] === 'login') { console.log('Logged in using ChatGPT'); process.exit(0); }
if (args[0] === 'features') { console.log('apps  stable  true\nshell_tool  stable  true'); process.exit(0); }
if (args[0] === 'app-server') {
  const fs = await import('node:fs');
  // Driven by CODEX_FAKE_STATE (JSON file). Without it, the answers below stay as they were.
  const stateFile = process.env.CODEX_FAKE_STATE;
  const load = () => { try { return stateFile ? JSON.parse(fs.readFileSync(stateFile, 'utf8')) : {}; } catch { return {}; } };
  const save = (s) => { if (stateFile) fs.writeFileSync(stateFile, JSON.stringify(s)); };
  const rateLimits = (s) => ({ rateLimits: { primary: { usedPercent: s.usedPercent ?? 24, windowDurationMins: 43200, resetsAt: s.resetsAt ?? 1799871620 }, secondary: null, planType: 'go' }, ...(s.rateLimitResetCredits !== undefined ? { rateLimitResetCredits: s.rateLimitResetCredits } : {}) });
  for await (const line of (await import('node:readline')).createInterface({ input: process.stdin })) {
    const { id, method, params } = JSON.parse(line);
    if (id === undefined) continue;
    const s = load();
    if (method === 'account/rateLimits/read') { console.log(JSON.stringify({ id, result: rateLimits(s) })); continue; }
    if (method === 'account/rateLimitResetCredit/consume') {
      const calls = [...(s.calls ?? []), { method, params }];
      if (s.hang) { s.calls = calls; save(s); await new Promise(() => {}); } // never answers: the timeout path
      if (s.unknown) { console.log(JSON.stringify({ id, error: { code: -32601, message: 'unknown variant `account/rateLimitResetCredit/consume`' } })); continue; }
      if (s.usedPercent === 100 && (s.outcome === 'reset' || s.outcome === 'alreadyRedeemed')) s.usedPercent = 0; // the limit clears
      if (s.rateLimitResetCredits) { s.rateLimitResetCredits = { ...s.rateLimitResetCredits, availableCount: Math.max(0, s.rateLimitResetCredits.availableCount - 1), credits: (s.rateLimitResetCredits.credits ?? []).slice(1) }; }
      s.calls = calls; save(s);
      console.log(JSON.stringify({ id, result: { outcome: s.outcome ?? 'reset' } })); continue;
    }
    const answers = { initialize: {}, 'model/list': { data: [{ id: 'gpt-6-luna', displayName: 'GPT-6-Luna', isDefault: true }, { id: 'old', displayName: 'Old', hidden: true }] } };
    console.log(JSON.stringify({ id, result: answers[method] }));
  }
  process.exit(0);
}
let input = '';
for await (const c of process.stdin) input += c;
const out = (o) => console.log(JSON.stringify(o));
out({ type: 'thread.started', thread_id: 't' });
out({ type: 'turn.started' });
// Rinforzo's own web search.
if (input.startsWith('Search the web for:')) {
  out({ type: 'item.completed', item: { id: '0', type: 'agent_message', text: `A page | https://example.com/found | web=${args[args.indexOf('--web-search') + 1]}` } });
  out({ type: 'turn.completed', usage: {} });
  process.exit(0);
}
const url = /^mcp_servers\.rinforzo\.url="(.*)"$/m.exec(args.join('\n'))?.[1];
if (/rinforzo-message-|[0-9a-f]{48}/.test(args.join(' '))) { console.error('a secret is in the arguments'); process.exit(4); }
const results = url ? await runScript(input, connect(url, process.env.RINFORZO_TOOLS)) : [];
if (input.includes('HANG')) await new Promise((r) => setTimeout(r, 60_000));
if (input.includes('SLOWCRASH')) await new Promise((r) => setTimeout(r, 500));
if (input.includes('CRASH')) { console.error('boom: it broke'); process.exit(3); }
if (input.includes('TURNFAIL')) { out({ type: 'turn.failed', error: { message: 'usage limit reached' } }); process.exit(1); }
console.log('this line is not json');
out({ type: 'item.completed', item: { id: 'r', type: 'reasoning', text: 'SECRET-REASONING' } });
out({ type: 'item.completed', item: { id: '0', type: 'agent_message', text: 'Looking now.' } });
out({ type: 'item.started', item: { id: '1', type: 'mcp_tool_call', server: 'rinforzo', tool: 'read_file', status: 'in_progress' } });
out({ type: 'item.completed', item: { id: '1', type: 'mcp_tool_call', server: 'rinforzo', tool: 'read_file', status: 'completed' } });
out({ type: 'item.completed', item: { id: '2', type: 'agent_message', text: results.length ? JSON.stringify(results) : `codex says ok${process.env.CODEX_API_KEY ? ' with a key' : ''}; args=${args.join(' ')}` } });
out({ type: 'turn.completed', usage: { input_tokens: 10, cached_input_tokens: 4, output_tokens: 5 } });
