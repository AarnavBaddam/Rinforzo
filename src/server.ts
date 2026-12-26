import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { asJson, type Json } from './adapters/base.ts';
import { claudeAdapter } from './adapters/claude.ts';
import { codexAdapter } from './adapters/codex.ts';
import { hardware, localAdapter } from './adapters/local.ts';
import { Bench, type PromptSize } from './bench.ts';
import { AGENT_BROWSER } from './browser.ts';
import { dataDir, getSecret, loadConfig, saveConfig, setSecret, type Config, type SecretName } from './config.ts';
import { Limits } from './limits.ts';
import { handleRpc } from './mcp.ts';
import { InTheWay, Models } from './models.ts';
import { checkProject, Orchestrator, type RunRequest } from './orchestrator.ts';
import { capture, killAll } from './proc.ts';
import { macStatus, requestPermission, type MacPermission } from './screen.ts';
import { findModels, findProjects, OPEN, SETUP, setUp } from './setup.ts';
import { Store } from './store.ts';
import { AGENTS, TERMINAL, type AgentId } from './types.ts';
import { pruneUndo } from './undo.ts';
import { Meter } from './usage.ts';
import { pruneWorktrees } from './worktree.ts';

export const VERSION = '0.7.0';
const WEB = join(import.meta.dirname, '../web');
const TYPES: Record<string, string> = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml' };
export const serverFile = () => join(dataDir(), 'server.json');

class HttpFailure extends Error {
  status: number;
  constructor(status: number, text: string) { super(text); this.status = status; }
}

async function readBody(req: IncomingMessage): Promise<Json> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > 4 * 1024 * 1024) throw new HttpFailure(413, 'That request is too large.');
    chunks.push(chunk as Buffer);
  }
  if (!size) return {};
  try { return asJson(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch { throw new HttpFailure(400, 'The request is not valid JSON.'); }
}

export interface Running { port: number; orch: Orchestrator; close(): Promise<void> }

export async function startServer(o: { port?: number } = {}): Promise<Running> {
  let config: Config = loadConfig();
  const get = () => config;
  const store = new Store();
  store.prune(config.retentionDays);
  // Their tasks have aged out of the record, or never made it there.
  void pruneWorktrees(new Set(store.worktrees())).catch(() => {});
  pruneUndo((id) => store.find(id) !== null);
  rmSync(join(dataDir(), 'tmp'), { recursive: true, force: true });
  const models: Models = new Models({
    config: get, activate: (id) => { config = saveConfig(config, { local: { active: id } }); }, working: () => orch.pools.inUse('local'),
    changed: () => void models.status().then((local) => orch.broadcast({ type: 'local', local })),
  });
  const adapters = { claude: claudeAdapter(get), codex: codexAdapter(get), local: localAdapter(get, models) };
  const limits: Limits = new Limits({ config: get, changed: () => orch.broadcast({ type: 'limits', limits: limits.list() }) });
  const meter = new Meter({ config: get, changed: () => orch.broadcast({ type: 'usage' }) });
  if (!meter.report().since.local) for (const m of store.metrics(100_000)) meter.local(m);
  store.onMetric = (m) => meter.local(m);
  const orch = new Orchestrator({ store, config: get, adapters, spent: (s) => meter.add(s), limits: (agent, windows) => limits.heard(agent, windows) });
  const bench = new Bench({ store, config: get, orch, models });
  const streams = new Set<ServerResponse>();
  let port = 0;

  orch.subscribe((message) => {
    if (message.type === 'task' && !message.task.parentId && TERMINAL.includes(message.task.state)) {
      void limits.read(20_000);
      orch.broadcast({ type: 'usage' });
    }
    if (!streams.size) return;
    const line = `data: ${JSON.stringify(message)}\n\n`;
    for (const stream of streams) {
      // A viewer that cannot keep up is dropped, and its page reconnects and reloads.
      if (stream.writableLength > 8 * 1024 * 1024) stream.destroy(); else stream.write(line);
    }
  });
  const heartbeat = setInterval(() => {
    for (const s of streams) s.write(': still here\n\n');
    // Other programs use the same plans. Nobody looking means no need to know.
    if (streams.size) void limits.read(5 * 60_000);
  }, 15_000);
  // Before the logs are cleaned up by the programs that wrote them.
  const firstScan = setTimeout(() => meter.scan(), 4000);

  const taskOr404 = (id: string) => {
    const task = orch.find(id);
    if (!task) throw new HttpFailure(404, 'No task has that id.');
    return task;
  };
  const publicConfig = async () => ({ ...config, hasOpenaiKey: (await getSecret('openai')) !== null, hasAnthropicKey: (await getSecret('anthropic')) !== null });

  type Handler = (body: Json, params: string[]) => Promise<unknown> | unknown;
  const routes: [string, RegExp, Handler][] = [
    ['GET', /^\/api\/ping$/, () => ({ name: 'secondo', version: VERSION, pid: process.pid })],
    ['GET', /^\/api\/state$/, async () => ({
      version: VERSION, runs: orch.runs(), asks: orch.asks(), queue: orch.queue(), config: await publicConfig(), limits: limits.list(), bench: bench.active(), hardware: hardware(), setup: SETUP,
    })],
    ['GET', /^\/api\/agents$/, async () => {
      const health = await Promise.all(AGENTS.map((a) => adapters[a].health().catch((e: Error) => ({ ok: false, detail: e.message }))));
      return Object.fromEntries(AGENTS.map((a, i) => { const h = health[i]! as import('./types.ts').Health; const models = h.models ?? []; const standard = models.find((m) => m.standard) ?? models[0]; const efforts = [...new Set(models.flatMap((m) => m.efforts ?? []))]; return [a, { ...h, models, defaultModel: a === 'claude' ? (h.model ? { id: h.model, name: models.find((m) => m.id === h.model)?.name ?? h.model } : null) : a === 'local' ? (standard ? { id: standard.id, name: standard.name } : null) : h.model ? { id: h.model, name: models.find((m) => m.id === h.model)?.name ?? h.model } : standard ? { id: standard.id, name: standard.name } : null, efforts }]; }));
    }],
    ['GET', /^\/api\/local$/, async () => { const status = await models.status(); const efforts = status.runtime.toLowerCase().includes('muse') ? ['low', 'medium', 'high'] : ['low', 'high']; return { ...status, efforts }; }],
    // Read again in the background when it has been a while. What is new comes as an event.
    ['GET', /^\/api\/limits$/, async () => { if (limits.list().length) void limits.read(60_000); else await limits.read(); return limits.list(); }],
    ['POST', /^\/api\/limits$/, async () => { await limits.read(); return limits.list(); }],
    ['GET', /^\/api\/usage$/, () => { meter.scan(60_000); return meter.report(); }],
    // What the local models would have cost on OpenRouter, computed by scripts/local-savings.py.
    ['GET', /^\/api\/savings$/, async () => {
      const python = process.env.PYTHON ?? 'python3';
      const script = join(import.meta.dirname, '../scripts/local-savings.py');
      try {
        const { stdout } = await capture(python, [script, join(dataDir(), 'usage.sqlite'), '--json'], { timeoutMs: 15_000 });
        return JSON.parse(stdout);
      } catch { return { models: [], totalUsd: null, source: 'unavailable', at: Date.now() / 1000 }; }
    }],
    ['POST', /^\/api\/usage$/, () => { meter.scan(); return meter.report(); }],
    ['POST', /^\/api\/setup\/(claude|codex)\/(install|signin)$/, async (_b, [who, what]) => { await setUp(who as keyof typeof SETUP, what as 'install' | 'signin'); return { opened: true }; }],
    ['POST', /^\/api\/projects\/find$/, () => findProjects()],
    ['POST', /^\/api\/projects$/, async (b) => {
      const path = checkProject(String(b.path ?? ''));
      config = saveConfig(config, { projects: [...new Set([...config.projects, path])], projectsSeeded: true });
      return publicConfig();
    }],
    ['DELETE', /^\/api\/projects$/, async (b) => {
      // One that is on the list can always be taken off it, also when its folder is gone.
      const given = String(b.path ?? '');
      const path = config.projects.includes(given) ? given : checkProject(given);
      config = saveConfig(config, { projects: config.projects.filter((p) => p !== path), projectsSeeded: true });
      return publicConfig();
    }],
    ['POST', /^\/api\/local\/find$/, () => findModels()],
    ['POST', /^\/api\/local\/([\w.-]+)\/(use|stop)$/, async (b, [id, what]) => {
      const model = config.local.models.find((m) => m.id === id);
      if (!model) throw new HttpFailure(404, 'There is no local model with that name.');
      if (what === 'use') await models.use(model, b.stopOthers === true); else await models.stop(model, b.force === true);
      return models.status();
    }],
    ['GET', /^\/api\/queue$/, () => orch.queue()],
    ['POST', /^\/api\/queue$/, (body) => orch.enqueue(body as RunRequest)],
    ['PATCH', /^\/api\/queue\/([a-z0-9]+)$/, (body, [id]) => { orch.editQueued(id!, String(body.prompt ?? '')); return { updated: true }; }],
    ['DELETE', /^\/api\/queue\/([a-z0-9]+)$/, (_body, [id]) => { orch.removeQueued(id!); return { deleted: true }; }],
    ['POST', /^\/api\/queue\/([a-z0-9]+)\/move$/, (body, [id]) => { orch.moveQueued(id!, Number(body.to)); return { moved: true }; }],
    ['POST', /^\/api\/queue\/resume$/, (body) => { orch.resumeQueue(String(body.threadId ?? '')); return { resumed: true }; }],
    ['GET', /^\/api\/runs$/, () => orch.runs()],
    ['POST', /^\/api\/runs$/, (body) => {
      const task = orch.startRun(body as RunRequest);
      if (task.projectDir && config.recentProjects[0] !== task.projectDir) {
        config = saveConfig(config, { recentProjects: [task.projectDir, ...config.recentProjects.filter((p) => p !== task.projectDir)].slice(0, 8) });
      }
      return task;
    }],
    ['GET', /^\/api\/runs\/(\w+)$/, (_b, [id]) => orch.run(taskOr404(id!).rootId)],
    ['GET', /^\/api\/threads\/(\w+)$/, async (_b, [id]) => {
      const runs = orch.thread(taskOr404(id!).id);
      return { id: runs[0]!.threadId, runs: await Promise.all(runs.map(async (r) => ({ id: r.id, ...(await orch.run(r.id))! }))) };
    }],
    ['DELETE', /^\/api\/threads\/(\w+)$/, async (_b, [id]) => { await orch.forget(taskOr404(id!).id); return { deleted: true }; }],
    ['GET', /^\/api\/tasks\/(\w+)$/, (_b, [id]) => orch.restore(taskOr404(id!))],
    ['POST', /^\/api\/tasks\/(\w+)\/cancel$/, async (_b, [id]) => ({ cancelled: await orch.cancel(taskOr404(id!).id) })],
    ['POST', /^\/api\/tasks\/(\w+)\/apply$/, async (_b, [id]) => { await orch.apply(taskOr404(id!).id); return { applied: true }; }],
    ['POST', /^\/api\/tasks\/(\w+)\/discard$/, async (_b, [id]) => { await orch.discard(taskOr404(id!).id); return { discarded: true }; }],
    ['POST', /^\/api\/tasks\/(\w+)\/open$/, async (_b, [id]) => {
      const folder = taskOr404(id!).workspace?.path;
      if (!folder || !existsSync(folder)) throw new HttpFailure(400, 'That copy of the project is gone.');
      await capture(OPEN, [folder]);
      return { opened: folder };
    }],
    ['POST', /^\/api\/asks\/(\w+)$/, (b, [id]) => { orch.reply(id!, b); return { sent: true }; }],
    ['GET', /^\/api\/metrics$/, () => store.metrics(400)],
    ['GET', /^\/api\/benches$/, () => store.benches()],
    ['POST', /^\/api\/bench$/, (b) => bench.start({ compare: b.compare === true, size: b.size as PromptSize, runs: b.runs, maxTokens: b.maxTokens })],
    ['POST', /^\/api\/bench\/cancel$/, async () => ({ cancelled: await bench.cancel() })],
    ['GET', /^\/api\/config$/, publicConfig],
    ['PATCH', /^\/api\/config$/, async (b) => {
      const counted = config.countHistory;
      const savedContent = config.saveContent;
      config = saveConfig(config, b);
      if (savedContent !== config.saveContent) orch.configChanged();
      if (asJson(b.local).models) await models.sync();
      if (config.countHistory !== counted) if (counted) meter.forgetHistory(); else meter.scan();
      return publicConfig();
    }],
    ['PUT', /^\/api\/secret\/(openai|anthropic)$/, async (b, [name]) => {
      const value = typeof b.value === 'string' ? b.value.trim() : '';
      if (value && !/^[\x21-\x7e]{16,400}$/.test(value)) throw new HttpFailure(400, 'That does not look like an API key.');
      await setSecret(name as SecretName, value || null);
      return { saved: Boolean(value) };
    }],
    ['GET', /^\/api\/mac$/, () => macStatus()],
    ['POST', /^\/api\/mac\/(accessibility|screen|disk)$/, async (_b, [what]) => { await requestPermission(what as MacPermission); return macStatus(); }],
    ['POST', /^\/api\/shutdown$/, () => { setTimeout(() => void close().then(() => process.exit(0)), 50); return { stopping: true }; }],
  ];

  const send = (res: ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
    res.end(JSON.stringify(body));
  };

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const { pathname } = url;
    // This server can start agents, so only this machine's own pages and tools may talk to it. The
    // Host check stops DNS rebinding. The Origin and header checks stop other websites.
    const own = [`127.0.0.1:${port}`, `localhost:${port}`];
    if (!own.includes(req.headers.host ?? '')) throw new HttpFailure(403, 'Wrong host.');
    const { origin } = req.headers;
    if (origin && !own.some((h) => origin === `http://${h}`)) throw new HttpFailure(403, 'Wrong origin.');

    const mcp = /^\/mcp\/([0-9a-f]{48})$/.exec(pathname);
    if (mcp) {
      const tools = orch.toolsForToken(mcp[1]!);
      if (!tools) throw new HttpFailure(404, 'This run is over.');
      if (req.method !== 'POST') { res.writeHead(405, { allow: 'POST' }).end(); return; }
      const body = await readBody(req);
      if (body.method !== 'tools/call' || !String(req.headers.accept).includes('text/event-stream')) {
        const reply = await handleRpc(tools, body);
        if (reply) send(res, 200, reply); else res.writeHead(202).end();
        return;
      }
      // A tool may wait a long time, for a command or for the user. Signs of life keep the connection open.
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' });
      const beat = setInterval(() => res.write(': still working\n\n'), 10_000);
      try { res.end(`event: message\ndata: ${JSON.stringify(await handleRpc(tools, body))}\n\n`); } finally { clearInterval(beat); }
      return;
    }
    // An agent's own browser must not reach the buttons that answer for the user.
    if (String(req.headers['user-agent']).includes(AGENT_BROWSER)) throw new HttpFailure(403, 'Agents may not use Secondo itself.');
    const shot = /^\/api\/pictures\/([0-9a-f]{24})$/.exec(pathname);
    if (shot && req.method === 'GET') {
      const picture = orch.picture(shot[1]!);
      if (!picture) throw new HttpFailure(404, 'That picture is no longer kept.');
      res.writeHead(200, { 'content-type': 'image/jpeg', 'cache-control': 'private, max-age=3600', 'x-content-type-options': 'nosniff', 'cross-origin-resource-policy': 'same-origin' });
      res.end(picture);
      return;
    }
    if (pathname === '/api/events' && req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
      res.write(': hello\n\n');
      streams.add(res);
      res.once('close', () => streams.delete(res));
      return;
    }
    if (pathname.startsWith('/api/')) {
      if (req.method !== 'GET' && req.headers['x-secondo'] !== '1') throw new HttpFailure(403, 'Missing the x-secondo header.');
      const route = routes.find(([method, path]) => method === req.method && path.test(pathname));
      if (!route) throw new HttpFailure(404, 'There is nothing at that address.');
      send(res, 200, await route[2](await readBody(req), route[1].exec(pathname)!.slice(1)));
      return;
    }
    if (req.method !== 'GET') throw new HttpFailure(405, 'Not allowed.');
    const name = pathname === '/' ? 'index.html' : pathname.slice(1);
    if (!/^[\w-]+\.(html|js|css|svg)$/.test(name) || !existsSync(join(WEB, name))) throw new HttpFailure(404, 'Not found.');
    res.writeHead(200, {
      'content-type': `${TYPES[extname(name)]}; charset=utf-8`, 'cache-control': 'no-cache', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer',
      'content-security-policy': "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
    });
    res.end(await readFile(join(WEB, name)));
  }

  const server = createServer((req, res) => {
    handle(req, res).catch((error: Error) => {
      if (res.headersSent) { res.destroy(); return; }
      if (error instanceof InTheWay) send(res, 409, { error: error.message, inTheWay: error.by });
      else send(res, error instanceof HttpFailure ? error.status : 400, { error: error.message });
    });
  });
  server.requestTimeout = 0;
  await new Promise<void>((resolve, reject) => {
    server.once('error', (e: NodeJS.ErrnoException) =>
      reject(e.code === 'EADDRINUSE' ? new Error(`Port ${o.port ?? config.port} is taken. Choose another with: secondo config port <number>`) : e));
    server.listen(o.port ?? config.port, '127.0.0.1', resolve);
  });
  const address = server.address();
  port = typeof address === 'object' && address ? address.port : config.port;
  orch.port = port;
  writeFileSync(serverFile(), JSON.stringify({ pid: process.pid, port, version: VERSION }), { mode: 0o600 });

  let closing: Promise<void> | null = null;
  function close(): Promise<void> {
    closing ??= (async () => {
      clearInterval(heartbeat);
      clearTimeout(firstScan);
      await Promise.all([bench.cancel(), orch.shutdown()]);
      await models.close();
      killAll();
      for (const s of streams) s.end();
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
      try { if (JSON.parse(readFileSync(serverFile(), 'utf8')).pid === process.pid) rmSync(serverFile()); } catch { /* already replaced */ }
      await meter.close();
      store.close();
    })();
    return closing;
  }
  return { port, orch, close };
}

export type { AgentId };
