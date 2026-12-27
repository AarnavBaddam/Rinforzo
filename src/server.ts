import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { existsSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { dirname, extname, join } from 'node:path';
import { asJson, type Json } from './adapters/base.ts';
import { claudeAdapter } from './adapters/claude.ts';
import { codexAdapter } from './adapters/codex.ts';
import { hardware, localAdapter } from './adapters/local.ts';
import { Bench, type PromptSize } from './bench.ts';
import { AGENT_BROWSER } from './browser.ts';
import type { Specs } from './capacity.ts';
import { homedir } from 'node:os';
import { dataDir, getSecret, loadConfig, saveConfig, setSecret, type Config, type SecretName } from './config.ts';
import { holdsHome, privatePath, within } from './files.ts';
import { Limits } from './limits.ts';
import { handleRpc } from './mcp.ts';
import { InTheWay, Models } from './models.ts';
import { checkProject, Orchestrator, type RunRequest } from './orchestrator.ts';
import { capture, killAll } from './proc.ts';
import { Pulse, pulseUrl } from './pulse.ts';
import { Remote } from './remote.ts';
import { GIT_ACTIONS, repoDo, repoRoot, repoSummary, repoView } from './repo.ts';
import { macStatus, requestPermission, type MacPermission } from './screen.ts';
import { findModels, findProjects, OPEN, SETUP, setUp } from './setup.ts';
import { Store } from './store.ts';
import { AGENTS, TERMINAL, type AgentId, type Health, type TaskView } from './types.ts';
import { pruneUndo, readUndoFiles, undoDir } from './undo.ts';
import { Meter } from './usage.ts';
import { pruneWorktrees } from './worktree.ts';

export const VERSION = '0.10.0';
const WEB = join(import.meta.dirname, '../web');
const TYPES: Record<string, string> = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml' };
export const serverFile = () => join(dataDir(), 'server.json');

class HttpFailure extends Error {
  status: number;
  constructor(status: number, text: string) { super(text); this.status = status; }
}

/** Run `fn` over `items`, at most `limit` at once, keeping their order. */
async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => { while (next < items.length) { const i = next++; out[i] = await fn(items[i]!); } }));
  return out;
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

export async function startServer(o: { port?: number; /** Another Mac than this one, for tests. */ specs?: () => Promise<Specs> } = {}): Promise<Running> {
  let config: Config = loadConfig();
  const get = () => config;
  /** Every change of the settings goes through here, so that a phone hears of it too. */
  const save = (patch: unknown): void => { config = saveConfig(config, patch); remote.news(); };
  const store = new Store();
  store.prune(config.retentionDays);
  // Their tasks have aged out of the record, or never made it there.
  void pruneWorktrees(new Set(store.worktrees())).catch(() => {});
  pruneUndo((id) => store.find(id) !== null);
  rmSync(join(dataDir(), 'tmp'), { recursive: true, force: true });
  const models: Models = new Models({
    config: get, specs: o.specs, activate: (id) => save({ local: { active: id } }), working: () => orch.pools.inUse('local'),
    changed: () => { orch.pools.look(); void models.status().then((local) => orch.broadcast({ type: 'local', local })); },
  });
  const adapters = { claude: claudeAdapter(get), codex: codexAdapter(get), local: localAdapter(get, models) };
  const limits: Limits = new Limits({ config: get, changed: () => orch.broadcast({ type: 'limits', limits: limits.list() }) });
  const meter = new Meter({ config: get, changed: () => orch.broadcast({ type: 'usage' }) });
  if (!meter.report().since.local) for (const m of store.metrics(100_000)) meter.local(m);
  store.onMetric = (m) => meter.local(m);
  const orch = new Orchestrator({ store, config: get, adapters, spent: (s) => meter.add(s), limits: (agent, windows) => limits.heard(agent, windows), resetsAt: (agent) => limits.resetsAt(agent), clearedAt: (agent) => limits.clearedAt(agent), localRoom: () => models.room() });
  const bench = new Bench({ store, config: get, orch, models });
  const pulse = new Pulse({ config: get, version: VERSION });
  const streams = new Set<ServerResponse>();
  let port = 0;

  orch.subscribe((message) => {
    if (message.type === 'task' && !message.task.parentId && TERMINAL.includes(message.task.state)) {
      void limits.read(20_000);
      orch.broadcast({ type: 'usage' });
      pulse.run(message.task, orch.threadTasks(message.task.id).filter((t) => t.rootId === message.task.id));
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
  const firstPulse = setTimeout(() => void pulse.send(), 20_000);

  const taskOr404 = (id: string) => {
    const task = orch.find(id);
    if (!task) throw new HttpFailure(404, 'No task has that id.');
    return task;
  };
  const publicConfig = async () => ({ ...config, hasOpenaiKey: (await getSecret('openai')) !== null, hasAnthropicKey: (await getSecret('anthropic')) !== null });

  const ownProject = (encoded: string) => {
    const dir = checkProject(decodeURIComponent(encoded));
    if (![...config.projects, ...config.recentProjects, ...config.gitFolders].includes(dir)) throw new HttpFailure(404, 'Open that folder in Git first.');
    return dir;
  };
  const gitView = async (dir: string) => ({ ...await repoView(dir, config.worktree.branchPrefix), project: dir, working: orch.worksIn(dir) });

  const agentsView = async () => {
    const health = await Promise.all(AGENTS.map((a) => adapters[a].health().catch((e: Error) => ({ ok: false, detail: e.message }))));
    return Object.fromEntries(AGENTS.map((a, i) => { const h = health[i]! as Health; const models = h.models ?? []; const standard = models.find((m) => m.standard) ?? models[0]; const efforts = [...new Set(models.flatMap((m) => m.efforts ?? []))]; return [a, { ...h, models, defaultModel: a === 'claude' ? (h.model ? { id: h.model, name: models.find((m) => m.id === h.model)?.name ?? h.model } : null) : a === 'local' ? (standard ? { id: standard.id, name: standard.name } : null) : h.model ? { id: h.model, name: models.find((m) => m.id === h.model)?.name ?? h.model } : standard ? { id: standard.id, name: standard.name } : null, efforts }]; }));
  };
  const begin = (request: RunRequest): TaskView => {
    const task = orch.startRun(request);
    if (task.projectDir && config.recentProjects[0] !== task.projectDir) {
      save({ recentProjects: [task.projectDir, ...config.recentProjects.filter((p) => p !== task.projectDir)].slice(0, 8) });
    }
    return task;
  };
  const remote: Remote = new Remote({ orch, store, config: get, version: VERSION, agents: agentsView, begin });

  type Handler = (body: Json, params: string[]) => Promise<unknown> | unknown;
  const routes: [string, RegExp, Handler][] = [
    ['GET', /^\/api\/ping$/, () => ({ name: 'rinforzo', version: VERSION, pid: process.pid })],
    ['GET', /^\/api\/state$/, async () => ({
      version: VERSION, runs: orch.runs(), asks: orch.asks(), queue: orch.queue(), config: await publicConfig(), limits: limits.list(), bench: bench.active(), hardware: hardware(), setup: SETUP,
    })],
    ['GET', /^\/api\/agents$/, agentsView],
    ['GET', /^\/api\/local$/, async () => { const status = await models.status(); const efforts = status.runtime.toLowerCase().includes('muse') ? ['low', 'medium', 'high'] : ['low', 'high']; return { ...status, efforts }; }],
    // Read again in the background when it has been a while. What is new comes as an event.
    ['GET', /^\/api\/limits$/, async () => { if (limits.list().length) void limits.read(60_000); else await limits.read(); return limits.list(); }],
    ['POST', /^\/api\/limits$/, async () => { await limits.read(); return limits.list(); }],
    ['POST', /^\/api\/limits\/codex\/reset$/, async (b) => { const outcome = await limits.consumeReset(typeof b.credit === 'string' ? b.credit : undefined); orch.resumeRested(); return { outcome, limits: limits.list() }; }],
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
      save({ projects: [...new Set([...config.projects, path])], projectsSeeded: true });
      return publicConfig();
    }],
    ['DELETE', /^\/api\/projects$/, async (b) => {
      // One that is on the list can always be taken off it, also when its folder is gone.
      const given = String(b.path ?? '');
      const path = config.projects.includes(given) ? given : checkProject(given);
      save({ projects: config.projects.filter((p) => p !== path), projectsSeeded: true });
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
    ['POST', /^\/api\/queue\/([a-z0-9]+)\/now$/, (_body, [id]) => orch.sendNow(id!)],
    ['POST', /^\/api\/queue\/resume$/, (body) => { orch.resumeQueue(String(body.threadId ?? '')); return { resumed: true }; }],
    ['GET', /^\/api\/runs$/, () => orch.runs()],
    ['POST', /^\/api\/runs$/, (body) => begin(body as RunRequest)],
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
    ['POST', /^\/api\/tasks\/(\w+)\/resume$/, (b, [id]) => orch.setResume(taskOr404(id!).id, b.on === true)],
    ['POST', /^\/api\/asks\/(\w+)$/, (b, [id]) => { orch.reply(id!, b); return { sent: true }; }],
    ['GET', /^\/api\/metrics$/, () => store.metrics(400)],
    ['GET', /^\/api\/benches$/, () => store.benches()],
    ['POST', /^\/api\/bench$/, (b) => bench.start({ compare: b.compare === true, size: b.size as PromptSize, runs: b.runs, maxTokens: b.maxTokens })],
    ['POST', /^\/api\/bench\/cancel$/, async () => ({ cancelled: await bench.cancel() })],
    ['GET', /^\/api\/config$/, publicConfig],
    ['PATCH', /^\/api\/config$/, async (b) => {
      const counted = config.countHistory;
      const savedContent = config.saveContent;
      save(b);
      if (savedContent !== config.saveContent) orch.configChanged();
      if (asJson(b).remote) await remote.sync();
      if (asJson(b).share !== undefined) pulse.changed();
      if (asJson(b).autoContinue === false) orch.dropResting();
      if (asJson(b.local).models) await models.sync();
      if (asJson(b.local).parallel !== undefined) models.wished();
      if (config.countHistory !== counted) if (counted) meter.forgetHistory(); else meter.scan();
      return publicConfig();
    }],
    ['GET', /^\/api\/pulse$/, () => ({ available: pulseUrl() !== '', sharing: pulse.on, today: pulse.preview() })],
    ['POST', /^\/api\/feedback$/, async (b) => { await pulse.feedback(b); return { sent: true }; }],
    ['PUT', /^\/api\/secret\/(openai|anthropic)$/, async (b, [name]) => {
      const value = typeof b.value === 'string' ? b.value.trim() : '';
      if (value && !/^[\x21-\x7e]{16,400}$/.test(value)) throw new HttpFailure(400, 'That does not look like an API key.');
      await setSecret(name as SecretName, value || null);
      return { saved: Boolean(value) };
    }],
    // Only folders the user has worked in: this page is for their projects, not for every folder there is.
    ['POST', /^\/api\/git$/, async (b) => {
      const home = realpathSync(homedir());
      const given = checkProject(String(b.path ?? ''));
      // Listing every file in the home folder would take for ever.
      if (given === home || holdsHome(given, home)) throw new HttpFailure(400, 'That folder is your whole home folder. Choose a folder inside it.');
      const path = (await repoRoot(given)) ?? given;
      if (path === home || holdsHome(path, home)) throw new HttpFailure(400, 'That repository is your whole home folder. Choose a folder inside it.');
      if (within(realpathSync(dataDir()), path)) throw new HttpFailure(400, 'That folder is inside Rinforzo\'s own data folder. Choose a folder outside it.');
      if (privatePath(path)) throw new HttpFailure(400, 'That folder is private app data, so agents may not read it.');
      if (![...config.projects, ...config.recentProjects].includes(path)) save({ gitFolders: [path, ...config.gitFolders.filter((p) => p !== path)].slice(0, 20) });
      return { path };
    }],
    ['DELETE', /^\/api\/git$/, async (b) => {
      const given = String(b.path ?? '');
      const path = config.gitFolders.includes(given) ? given : checkProject(given);
      save({ gitFolders: config.gitFolders.filter((p) => p !== path) });
      return publicConfig();
    }],
    ['GET', /^\/api\/threads\/(\w+)\/git$/, async (_b, [id]) => {
      const tasks = orch.threadTasks(taskOr404(id!).id);
      const repos: { path: string; branch: string | null; changed: number; ahead: number; behind: number; remote: boolean; from: 'project' | 'files' }[] = [];
      const seen = new Set<string>();
      const project = tasks.find((t) => t.projectDir)?.projectDir ?? null;
      if (project) {
        const sum = await repoSummary(project);
        repos.push({ path: sum.root, branch: sum.repo ? sum.branch : null, changed: sum.changed, ahead: sum.ahead, behind: sum.behind, remote: sum.remote, from: 'project' });
        seen.add(sum.root);
      }
      const home = realpathSync(homedir());
      // One git call per distinct existing folder, not per file.
      const folders = new Map<string, string[]>();
      for (const task of tasks) {
        if (!task.permissions.full) continue;
        for (const path of readUndoFiles(undoDir(task.id))) {
          let folder = dirname(path);
          while (!existsSync(folder)) { const up = dirname(folder); if (up === folder) { folder = ''; break; } folder = up; }
          if (folder) folders.set(folder, [...(folders.get(folder) ?? []), path]);
        }
      }
      const foundRoots = await mapLimit([...folders.keys()], 4, (folder) => repoRoot(folder));
      const data = realpathSync(dataDir());
      const counts = new Map<string, number>();
      [...folders.entries()].forEach(([folder, paths], i) => {
        const root = foundRoots[i];
        if (root && !seen.has(root) && root !== home && !holdsHome(root, home) && !privatePath(root) && !within(data, root)) counts.set(root, (counts.get(root) ?? 0) + paths.length);
      });
      const roots = [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 6).map(([root]) => root).filter((r): r is string => Boolean(r));
      // Ask git in parallel, a few at a time, and only once per folder.
      const found = await mapLimit(roots, 4, async (root) => { const sum = await repoSummary(root); return { path: sum.root, branch: sum.branch, changed: sum.changed, ahead: sum.ahead, behind: sum.behind, remote: sum.remote, from: 'files' as const }; });
      return { repos: [...repos, ...found] };
    }],
    ['GET', /^\/api\/git\/([^/]+)$/, (_b, [path]) => gitView(ownProject(path!))],
    ['POST', new RegExp(`^/api/git/([^/]+)/(${GIT_ACTIONS.join('|')})$`), async (b, [path, action]) => { const dir = ownProject(path!); await repoDo(dir, action!, b); return gitView(dir); }],
    // The connection for the user's phones. What it is itself like is in src/remote.ts.
    ['GET', /^\/api\/remote$/, () => remote.status()],
    ['POST', /^\/api\/remote\/pair$/, () => remote.pair()],
    ['DELETE', /^\/api\/remote\/devices\/([0-9a-f]+)$/, (_b, [id]) => { if (!remote.remove(id!)) throw new HttpFailure(404, 'That phone is not on the list.'); return { deleted: true }; }],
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

    if (pathname === '/mcp') {
      const tools = orch.toolsForToken(/^Bearer ([0-9a-f]{48})$/.exec(req.headers.authorization ?? '')?.[1] ?? '');
      if (!tools) throw new HttpFailure(404, 'This run is over.');
      if (req.method !== 'POST') { res.writeHead(405, { allow: 'POST' }).end(); return; }
      const body = await readBody(req);
      // An agent that was stopped, or gave up waiting, never sees the result.
      const sent = new Promise<boolean>((resolve) => { res.once('finish', () => resolve(true)); res.once('close', () => resolve(false)); });
      if (body.method !== 'tools/call' || !String(req.headers.accept).includes('text/event-stream')) {
        const reply = await handleRpc(tools, body, sent);
        if (reply) send(res, 200, reply); else res.writeHead(202).end();
        return;
      }
      // A tool may wait a long time, for a command or for the user. Signs of life keep the connection open.
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' });
      const beat = setInterval(() => res.write(': still working\n\n'), 10_000);
      try { res.end(`event: message\ndata: ${JSON.stringify(await handleRpc(tools, body, sent))}\n\n`); } finally { clearInterval(beat); }
      return;
    }
    // An agent's own browser must not reach the buttons that answer for the user.
    if (String(req.headers['user-agent']).includes(AGENT_BROWSER)) throw new HttpFailure(403, 'Agents may not use Rinforzo itself.');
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
      if (req.method !== 'GET' && req.headers['x-rinforzo'] !== '1') throw new HttpFailure(403, 'Missing the x-rinforzo header.');
      const route = routes.find(([method, path]) => method === req.method && path.test(pathname));
      if (!route) throw new HttpFailure(404, 'There is nothing at that address.');
      send(res, 200, await route[2](await readBody(req), route[1].exec(pathname)!.slice(1)));
      pulse.route(req.method!, pathname);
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
      reject(e.code === 'EADDRINUSE' ? new Error(`Port ${o.port ?? config.port} is taken. Choose another with: rinforzo config port <number>`) : e));
    server.listen(o.port ?? config.port, '127.0.0.1', resolve);
  });
  const address = server.address();
  port = typeof address === 'object' && address ? address.port : config.port;
  orch.port = port;
  writeFileSync(serverFile(), JSON.stringify({ pid: process.pid, port, version: VERSION }), { mode: 0o600 });
  await remote.sync();

  let closing: Promise<void> | null = null;
  function close(): Promise<void> {
    closing ??= (async () => {
      clearInterval(heartbeat);
      clearTimeout(firstScan);
      clearTimeout(firstPulse);
      pulse.close();
      await remote.close();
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
