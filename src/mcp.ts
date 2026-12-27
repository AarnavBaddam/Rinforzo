import { asJson, type Json } from './adapters/base.ts';
import type { Tools } from './types.ts';

/**
 * One agent's tools over MCP's streamable HTTP transport, for the agents that run as a command.
 * Each task has its own unguessable token, valid only while it runs. Handles one JSON-RPC message,
 * and returns null for notifications, which get no reply. `sent` tells whether the reply got through.
 */
export async function handleRpc(tools: Tools, body: unknown, sent?: Promise<boolean>): Promise<Json | null> {
  const m = asJson(body);
  if (m.id === undefined || m.id === null) return null;
  const reply = (result: unknown) => ({ jsonrpc: '2.0', id: m.id, result });
  const params = asJson(m.params);
  switch (m.method) {
    case 'initialize':
      return reply({ protocolVersion: params.protocolVersion ?? '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'rinforzo', version: '0.10.0' } });
    case 'ping': return reply({});
    case 'tools/list': return reply({ tools: tools.list() });
    case 'tools/call': {
      const { ok, text, image } = await tools.call(String(params.name), params.arguments, sent);
      return reply({ content: [{ type: 'text', text }, ...(image ? [{ type: 'image', ...image }] : [])], ...(ok ? {} : { isError: true }) });
    }
    default: return { jsonrpc: '2.0', id: m.id, error: { code: -32601, message: `Unknown method: ${m.method}` } };
  }
}
