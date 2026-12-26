// A tiny model server in a process of its own: model.mjs <port> [asleep]
import { createServer } from 'node:http';
const [port, asleep] = process.argv.slice(2);
console.log('loading');
setTimeout(() => createServer((req, res) => {
  const body = req.url === '/props' ? { build_info: 'b1-x', model_path: `/m/Fake-${port}.gguf`, is_sleeping: Boolean(asleep) } : req.url === '/slots' ? [{ is_processing: false }] : { data: [] };
  res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(body));
}).listen(Number(port), '127.0.0.1'), 150);
