// Calls Rinforzo's tools over MCP, the way the real agents' own clients do.
export function connect(url, token) {
  let id = 0;
  const rpc = async (method, params) => {
    const res = await fetch(url, { method: 'POST', headers: { accept: 'application/json, text/event-stream', authorization: `Bearer ${token}` }, body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }) });
    const body = await res.text();
    return JSON.parse(res.headers.get('content-type').includes('event-stream') ? /^data: (.*)$/m.exec(body)[1] : body).result;
  };
  return {
    start: () => rpc('initialize', { protocolVersion: '2025-06-18' }),
    list: async () => (await rpc('tools/list')).tools.map((t) => t.name),
    call: async (name, args = {}) => {
      const r = await rpc('tools/call', { name, arguments: args });
      return { error: r.isError === true, text: r.content[0].text, ...(r.content[1] ? { picture: r.content[1].mimeType } : {}) };
    },
  };
}
/** The calls a prompt spells out as ((["name", {...}], ...)), run in order. */
export async function runScript(input, tools) {
  const results = [];
  for (const [name, args] of JSON.parse(/\(\((.*)\)\)/s.exec(input.split('\n\n## Context')[0])?.[1] ?? '[]')) results.push(await tools.call(name, args));
  return results;
}
