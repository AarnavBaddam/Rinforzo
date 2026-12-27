import type { IncomingMessage, ServerResponse } from 'node:http';
import { createServer, type Server } from 'node:https';
import type { Socket } from 'node:net';
import { asJson, type Json } from './adapters/base.ts';
import { AGENT_BROWSER } from './browser.ts';
import { getSecret, phoneBar, type Config } from './config.ts';
import { ManifestError } from './files.ts';
import type { Broadcast, Orchestrator, RunRequest } from './orchestrator.ts';
import { identity, Pairing, Phones, place, type Phone, type Place } from './phones.ts';
import { accessOf, cleaner, isWorking, modeOf, Projection, type Access } from './projection.ts';
import { qrSvg } from './qr.ts';
import type { SavedQueueItem, Store } from './store.ts';
import { AGENTS, AGENT_LABEL, type AgentId, type TaskView } from './types.ts';

/**
 * The second server, for the user's phones. It has nothing in common with the one on 127.0.0.1 but the orchestrator behind
 * them: its own port, its own certificate and its own short list of addresses. docs/phone-api.md describes it for the app.
 * It never logs anything: whatever could be said here may hold a token, a code or a prompt.
 */

const MOST_BODY = 1024 * 1024;
/** Pairing takes a code and a name, and anyone on the network can send it. */
const MOST_PAIR_BODY = 8 * 1024;
const MOST_CONNECTIONS = 128;
/** From one address, so that nobody takes them all. An iPhone uses about six and one for the events. */
const MOST_FROM_ONE = 24;
const MOST_STREAMS = 32;
/** For one phone. The oldest goes when there is a new one: a phone that changed networks leaves its last one behind. */
const MOST_STREAMS_EACH = 4;
const EVENT_EVERY_MS = 1000;
const BEAT_MS = 15_000;
/** Wrong tokens and codes from one address before its answers start to take longer, and how long that is remembered. */
const FREE_FAILURES = 5;
const FORGET_MS = 15 * 60_000;
const SLOWEST_MS = 8000;
/** Asking whether the agents are ready starts their programs, so a phone gets what was known a moment ago. */
const AGENTS_FRESH_MS = 60_000;

export interface RemoteStatus extends Place { enabled: boolean; port: number; running: boolean; error: string | null; full: boolean; devices: Phone[] }
export interface AgentInfo { ok: boolean; detail: string; defaultModel?: { id: string; name: string } | null }

/** Said no. The phone shows the text as it is. */
class Refused extends Error {
  status: number;
  constructor(status: number, text: string) { super(text); this.status = status; }
}

const text = (b: Json, key: string): string | undefined => {
  if (b[key] === undefined || b[key] === null) return undefined;
  if (typeof b[key] !== 'string') throw new Refused(400, `${key} has to be text.`);
  return b[key];
};
const oneOf = <T extends string>(b: Json, key: string, options: readonly T[]): T | undefined => {
  const value = text(b, key);
  if (value !== undefined && !options.includes(value as T)) throw new Refused(400, `${key} has to be one of ${options.join(', ')}.`);
  return value as T | undefined;
};

async function readBody(req: IncomingMessage, most: number): Promise<Json> {
  // The rest is read and thrown away first. A phone that is still sending would never see the answer.
  const tooLarge = async () => {
    await new Promise<void>((resolve) => { const timer = setTimeout(resolve, 5000); req.once('close', () => { clearTimeout(timer); resolve(); }).once('end', () => { clearTimeout(timer); resolve(); }).resume(); });
    return new Refused(413, 'That is too large to send.');
  };
  if (Number(req.headers['content-length'] ?? 0) > most) throw await tooLarge();
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += (chunk as Buffer).length;
    if (size > most) { chunks.length = 0; break; }
    chunks.push(chunk as Buffer);
  }
  if (size > most) throw await tooLarge();
  if (!size) return {};
  let body: unknown;
  try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw new Refused(400, 'The request is not valid JSON.'); }
  if (typeof body !== 'object' || body === null || Array.isArray(body)) throw new Refused(400, 'The request has to be a JSON object.');
  return asJson(body);
}

export interface RemoteOptions {
  orch: Orchestrator;
  store: Store;
  config: () => Config;
  version: string;
  agents: () => Promise<Record<string, AgentInfo>>;
  /** Start a run the way the local server does. */
  begin: (request: RunRequest) => TaskView;
}

export class Remote {
  private o: RemoteOptions;
  private phones = new Phones();
  private pairing = new Pairing();
  private server: Server | null = null;
  /** The port it listens on now, or tried to. */
  private at: number | null = null;
  private error: string | null = null;
  private closed = false;
  private turn: Promise<void> = Promise.resolve();
  private view: Projection | null = null;
  private leave: (() => void) | null = null;
  private beat: NodeJS.Timeout | null = null;
  private sockets = new Set<Socket>();
  /** Requests of phones that are let in and not answered yet, their event streams included. */
  private open = new Map<ServerResponse, string>();
  private streams = new Map<ServerResponse, string>();
  private failures = new Map<string, { n: number; at: number }>();
  /** News held back, by conversation, and '' for the state: true when there is more to tell once its second is over. */
  private held = new Map<string, { more: boolean; timer: NodeJS.Timeout }>();
  private queues = new Map<string, string>();
  private known: { at: number; value: Record<string, unknown> } | null = null;
  private asking: Promise<void> | null = null;
  private name = '';
  private hidden: string | null = null;

  constructor(o: RemoteOptions) { this.o = o; }

  // --- For the Mac's own side ---

  async status(): Promise<RemoteStatus> {
    const { enabled, port, full } = this.o.config().remote;
    const where = await place();
    this.name = where.name;
    return { enabled, port, running: this.server !== null, error: this.error, ...where, full, devices: this.phones.phones() };
  }
  /** Start or stop, whatever the settings now say. Never fails: what went wrong is in the status. */
  sync(): Promise<void> {
    this.turn = this.turn.then(() => this.settle()).catch((error: Error) => { this.error = error.message; });
    return this.turn;
  }
  /** Something in the settings changed that a phone sees. */
  news(): void {
    if (this.known) this.known.at = 0;
    this.tell('', { type: 'state' });
  }
  async pair(): Promise<{ link: string; qr: string; expiresAt: number }> {
    await this.turn;
    if (!this.server) throw new ManifestError(this.error ?? 'Turn on the phone connection first.');
    const [{ pin }, { name, hosts }] = await Promise.all([identity(), place()]);
    const { code, expiresAt } = this.pairing.make();
    let short = [...name];
    while (encodeURIComponent(short.join('')).length > 120) short = short.slice(0, -1);
    const link = `rinforzo://pair?v=1&name=${encodeURIComponent(short.join('').trim())}&hosts=${hosts.map(encodeURIComponent).join(',')}&port=${this.at}&pin=${pin}&code=${code}`;
    return { link, qr: qrSvg(link), expiresAt };
  }
  /** Take a phone off the list and hang up on it, in that order, so that nothing it sends in between counts. */
  remove(id: string): boolean {
    try { return this.phones.remove(id); } finally {
      this.hangUp(id);
      this.changed();
    }
  }
  async close(): Promise<void> {
    this.closed = true;
    await this.sync();
    this.phones.flush();
  }
  private changed(): void { if (!this.closed) void this.status().then((remote) => this.o.orch.broadcast({ type: 'remote', remote })).catch(() => {}); }

  // --- On and off ---

  private async settle(): Promise<void> {
    const { enabled, port } = this.o.config().remote;
    const wanted = enabled && !this.closed ? port : null;
    if (this.server && this.at === wanted) return;
    const before = JSON.stringify([this.server !== null, this.at, this.error]);
    if (this.server) await this.stop();
    this.at = wanted;
    this.error = null;
    if (wanted !== null) try { await this.start(wanted); } catch (error) {
      this.server = null;
      const { code } = error as NodeJS.ErrnoException;
      this.error = code === 'EADDRINUSE' ? `Another program uses port ${wanted}. Quit that program, or choose another port.` : code === 'EACCES' ? `macOS does not let Rinforzo use port ${wanted}. Choose another port.` : (error as Error).message;
    }
    if (JSON.stringify([this.server !== null, this.at, this.error]) !== before) this.changed();
  }
  private async start(port: number): Promise<void> {
    // macOS would allow it on the other addresses, and then this Mac and a phone would reach different servers.
    if (port === this.o.orch.port) throw Object.assign(new Error(), { code: 'EADDRINUSE' });
    const { key, cert } = await identity();
    this.name = (await place()).name;
    this.view = new Projection(this.o);
    this.hidden = null;
    await this.hide();
    const server = createServer({
      key, cert, minVersion: 'TLSv1.2', handshakeTimeout: 10_000, maxHeaderSize: 16 * 1024, headersTimeout: 15_000, requestTimeout: 60_000, keepAliveTimeout: 30_000, connectionsCheckingInterval: 5000,
    }, (req, res) => void this.answer(req, res));
    server.maxConnections = MOST_CONNECTIONS;
    server.on('connection', (socket: Socket) => {
      const from = socket.remoteAddress;
      if ([...this.sockets].filter((s) => s.remoteAddress === from).length >= MOST_FROM_ONE) { socket.destroy(); return; }
      this.sockets.add(socket);
      socket.setKeepAlive(true, 30_000);
      socket.once('close', () => this.sockets.delete(socket));
    });
    // Not a word about it: a stranger could fill the log.
    server.on('tlsClientError', (_error, socket) => socket.destroy());
    server.on('clientError', (_error, socket) => socket.destroy());
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      // IPv4 only. Home routers hide these addresses from the internet, which they do not always do for IPv6.
      server.listen(port, '0.0.0.0', () => { server.off('error', reject); resolve(); });
    });
    server.on('error', () => {});
    // From here on nothing waits, so no request comes in before all of it is there.
    this.server = server;
    this.queues = this.queueKeys();
    this.leave = this.o.orch.subscribe((m) => this.heard(m));
    this.beat = setInterval(() => { for (const res of this.streams.keys()) this.write(res, ': still here\n\n'); }, BEAT_MS);
  }
  private async stop(): Promise<void> {
    const { server } = this;
    this.server = null;
    this.pairing.drop();
    this.leave?.();
    this.leave = null;
    if (this.beat) clearInterval(this.beat);
    for (const { timer } of this.held.values()) clearTimeout(timer);
    this.held.clear();
    this.failures.clear();
    this.known = null;
    const closed = new Promise((resolve) => server!.close(resolve));
    for (const socket of this.sockets) socket.destroy();
    await closed;
    this.view = null;
    this.phones.flush();
  }
  /** Keep the user's saved keys out of what a phone sees, also one that was saved a moment ago. */
  private async hide(): Promise<void> {
    const keys = (await Promise.all([getSecret('openai'), getSecret('anthropic')])).filter((key) => key !== null);
    if (!this.view || keys.join() === this.hidden) return;
    this.hidden = keys.join();
    this.view.clean = cleaner(keys);
  }
  private hangUp(phone: string): void { for (const [res, id] of this.open) if (id === phone) res.socket?.destroy(); }

  // --- One request ---

  private async answer(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try { await this.handle(req, res); } catch (error) {
      if (res.headersSent || res.destroyed) { res.destroy(); return; }
      // Anything unexpected may hold a path or a prompt, so the phone hears only that it went wrong.
      const [status, said] = error instanceof Refused ? [error.status, error.message] : error instanceof ManifestError ? [400, error.message] : [500, 'Something went wrong on the Mac.'];
      this.send(res, status, { error: said });
    }
  }
  private send(res: ServerResponse, status: number, body: unknown): void {
    const clean = this.view?.clean ?? ((s: string) => s);
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
    // Cutting a text can split a character in two, and Swift refuses a whole answer for that.
    // The path of a project has to stay as it is: the phone sends it back.
    res.end(JSON.stringify(body, (key, value) => (typeof value !== 'string' ? value : key === 'path' ? value : clean(value).toWellFormed())));
  }
  private write(res: ServerResponse, chunk: string): void {
    // One that cannot keep up is dropped. The app connects again, and reads what it missed.
    if (res.writableLength > 256 * 1024) res.destroy(); else res.write(chunk);
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    // Only a browser sends an Origin, and no web page has any business here.
    if (req.headers.origin !== undefined || String(req.headers['user-agent']).includes(AGENT_BROWSER)) throw new Refused(403, 'Web pages may not use this connection.');
    let pathname: string;
    try { ({ pathname } = new URL(req.url ?? '/', 'https://mac')); } catch { throw new Refused(400, 'That is not an address.'); }
    if (req.method === 'POST' && pathname === '/remote/pair') return this.letIn(req, res);

    const token = /^Bearer ([0-9a-f]{64})$/i.exec(req.headers.authorization ?? '')?.[1];
    const phone = token ? this.phones.find(token.toLowerCase()) : null;
    if (!phone) {
      await this.slowDown(req, res);
      res.setHeader('www-authenticate', 'Bearer');
      throw new Refused(401, 'This phone is not paired with this Mac. Pair it again: on the Mac, open Settings and then Phone.');
    }
    this.failures.delete(req.socket.remoteAddress ?? '');
    this.phones.seen(phone.id);
    this.open.set(res, phone.id);
    res.once('close', () => this.open.delete(res));

    await this.hide();
    if (req.method === 'GET' && pathname === '/remote/events') return this.stream(res, phone.id);
    for (const [method, path, run] of this.routes) {
      const found = method === req.method && path.exec(pathname);
      if (!found) continue;
      const body = method === 'GET' ? {} : await readBody(req, MOST_BODY);
      // It may have been removed while its message was still coming in.
      if (!this.phones.has(phone.id)) throw new Refused(401, 'This phone was removed on the Mac.');
      this.send(res, 200, await run(body, found[1] ?? ''));
      return;
    }
    throw new Refused(404, 'There is nothing at that address.');
  }
  private async letIn(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = await readBody(req, MOST_PAIR_BODY);
    // Whatever is not the code counts as a wrong try.
    if (!this.pairing.use(typeof body.code === 'string' ? body.code : '')) {
      await this.slowDown(req, res);
      throw new Refused(403, 'That code is wrong, too old or already used. Make a new one on the Mac: open Settings, then Phone, and press Pair an iPhone.');
    }
    const { token, phone } = this.phones.add(body.name);
    this.failures.delete(req.socket.remoteAddress ?? '');
    this.send(res, 200, { token, device: { id: phone.id, name: phone.name }, mac: { name: this.name, version: this.o.version } });
    this.changed();
  }
  /** After a few wrong tries from one address, each answer takes twice as long as the last. */
  private async slowDown(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const from = req.socket.remoteAddress ?? '';
    const now = Date.now();
    for (const [address, f] of this.failures) if (now - f.at > FORGET_MS || this.failures.size > 1000) this.failures.delete(address);
    const n = (this.failures.get(from)?.n ?? 0) + 1;
    this.failures.delete(from);
    this.failures.set(from, { n, at: now });
    if (n <= FREE_FAILURES) return;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, Math.min(250 * 2 ** (n - FREE_FAILURES - 1), SLOWEST_MS));
      res.once('close', () => { clearTimeout(timer); resolve(); });
    });
  }

  // --- What a phone can ask for: this list, and nothing else ---

  private routes: [string, RegExp, (body: Json, id: string) => unknown][] = [
    ['GET', /^\/remote\/state$/, () => this.state()],
    ['GET', /^\/remote\/threads\/([a-z0-9]{4,40})$/, (_b, id) => this.view!.thread(id) ?? this.gone()],
    ['POST', /^\/remote\/runs$/, (b) => this.compose(b)],
    ['POST', /^\/remote\/runs\/([a-z0-9]{4,40})\/stop$/, async (_b, id) => ({ stopped: this.view!.task(id) ? await this.o.orch.cancel(id) : this.gone('That message is gone.') })],
    ['POST', /^\/remote\/queue\/resume$/, (b) => this.resume(b)],
    ['POST', /^\/remote\/queue\/([a-z0-9]{4,40})\/now$/, (_b, id) => this.now(id)],
    ['DELETE', /^\/remote\/queue\/([a-z0-9]{4,40})$/, (_b, id) => { this.item(id); this.o.orch.removeQueued(id); return { deleted: true }; }],
    ['POST', /^\/remote\/asks\/([a-z0-9]{4,40})$/, (b, id) => this.reply(b, id)],
  ];
  private gone(what = 'That conversation is gone.'): never { throw new Refused(404, what); }

  private async state() {
    const agents = await this.agents();
    const config = this.o.config();
    const view = this.view!;
    return {
      version: this.o.version, mac: this.name, busy: this.o.orch.busy(), agents, allow: { full: phoneBar(config) === null, app: true },
      projects: config.projects.map((path) => ({ path, name: path.split('/').at(-1) })), defaults: { mode: 'team', agent: config.lead, team: [...AGENTS] },
      threads: view.list(), asks: view.asks(),
    };
  }
  /** How the agents are. The first time it may take a few seconds to find out, and a phone does not wait for that. */
  private async agents(): Promise<Record<string, unknown>> {
    if (!this.known || Date.now() - this.known.at > AGENTS_FRESH_MS) {
      this.asking ??= this.o.agents().then((found) => {
        const value = Object.fromEntries(AGENTS.map((a) => [a, { ok: found[a]!.ok, name: AGENT_LABEL[a], model: found[a]!.defaultModel?.name ?? null, detail: found[a]!.detail }]));
        const news = JSON.stringify(value) !== JSON.stringify(this.known?.value);
        this.known = { at: Date.now(), value };
        if (news) this.tell('', { type: 'state' });
      }).catch(() => {}).finally(() => { this.asking = null; });
      if (!this.known) {
        let timer: NodeJS.Timeout | undefined;
        await Promise.race([this.asking, new Promise((resolve) => { timer = setTimeout(resolve, 1500); })]);
        clearTimeout(timer);
      }
    }
    return this.known?.value ?? Object.fromEntries(AGENTS.map((a) => [a, { ok: false, name: AGENT_LABEL[a], model: null, detail: 'Looking…' }]));
  }

  /** A message from a phone: a new conversation, the next message in one, or one more in the queue of one at work. */
  private compose(b: Json): { threadId: string; runId: string | null; queued: boolean } {
    const prompt = text(b, 'prompt')?.trim();
    if (!prompt) throw new Refused(400, 'Write a message first.');
    const threadId = text(b, 'threadId');
    const last = threadId === undefined ? undefined : this.view!.runs(threadId).at(-1) ?? this.gone();
    const config = this.o.config();

    const asked = oneOf<Access>(b, 'access', ['look', 'app', 'code', 'full']);
    const access = asked ?? (last ? accessOf(last) : 'look');
    const bar = access === 'full' ? phoneBar(config) : null;
    if (bar) throw new Refused(403, asked ? bar : `This conversation has full access. ${bar} Or send this with less access.`);

    const given = text(b, 'projectPath');
    if (given !== undefined && !config.projects.includes(given)) throw new Refused(400, 'That folder is not one of your projects. Add it on the Mac first.');
    const own = last && this.view!.runs(last.id).find((r) => r.projectDir)?.projectDir;
    if (given !== undefined && own && own !== given) throw new Refused(400, 'A conversation stays in its project. Start a new one for another project.');
    const projectDir = own ?? given ?? null;
    if (!projectDir && (access === 'app' || access === 'code')) throw new Refused(400, `Choose a project before allowing ${access === 'code' ? 'code changes' : 'app control'}.`);

    const mode = oneOf(b, 'mode', ['team', 'solo']) ?? (last ? modeOf(last) : 'team');
    const agent = oneOf(b, 'agent', AGENTS) ?? last?.agent ?? config.lead;
    if (b.team !== undefined && b.team !== null && !(Array.isArray(b.team) && b.team.every((a) => AGENTS.includes(a)))) throw new Refused(400, `team has to be a list of ${AGENTS.join(', ')}.`);
    const team = (b.team as AgentId[] | null | undefined) ?? (last && modeOf(last) === 'team' ? last.team : [...AGENTS]);
    const request: RunRequest = {
      prompt, mode, agent, team: [...new Set(team)], projectDir, app: access === 'app', write: access === 'code', full: access === 'full', phone: true,
      // A model belongs to its agent. Using the screen is never taken over.
      ...(last ? { continues: last.id, efforts: last.efforts, ...(agent === last.agent ? { model: last.model, effort: last.effort } : {}) } : {}),
    };
    if (last && isWorking(last)) return { threadId: this.o.orch.enqueue(request).threadId, runId: null, queued: true };
    const run = this.o.begin(request);
    return { threadId: run.threadId, runId: run.id, queued: false };
  }

  private item(id: string): SavedQueueItem { return this.o.orch.waiting().find((i) => i.id === id) ?? this.gone('That message is no longer waiting.'); }
  /** What waits may have been written on the Mac, with more than a phone may start. */
  private maySend({ request }: SavedQueueItem): void {
    if (request.screen === true) throw new Refused(403, 'That message uses the screen of your Mac, so it can be sent only there.');
    const bar = request.full === true ? phoneBar(this.o.config()) : null;
    if (bar) throw new Refused(403, `That message has full access. ${bar}`);
  }
  private now(id: string): { sending: boolean } {
    const item = this.item(id);
    this.maySend(item);
    const last = this.view!.runs(item.threadId).at(-1);
    if (last && isWorking(last) && !this.o.orch.phoneMay(last.permissions)) throw new Refused(403, `This conversation is at work with full access. ${phoneBar(this.o.config())} Or let the message wait its turn.`);
    return this.o.orch.sendNow(id);
  }
  private resume(b: Json): { resumed: true } {
    const threadId = text(b, 'threadId') ?? '';
    if (!this.view!.runs(threadId).length) this.gone();
    for (const item of this.o.orch.waiting()) if (item.threadId === threadId) this.maySend(item);
    this.o.orch.resumeQueue(threadId);
    return { resumed: true };
  }
  /** An answer to an agent. No always gets through. Anything that lets work with full access go on, or steers it, takes the phone's own yes. */
  private reply(b: Json, id: string): { sent: true; note: string | null } {
    const ask = this.view!.asks().find((a) => a.id === id);
    if (!ask) this.gone('That question is no longer open.');
    const said = text(b, 'text')?.trim() ?? '';
    const { allowed } = b;
    if (allowed !== undefined && allowed !== null && typeof allowed !== 'boolean') throw new Refused(400, 'allowed has to be true or false.');
    if (ask!.kind !== 'question' && typeof allowed !== 'boolean') throw new Refused(400, 'Say yes or no: allowed has to be true or false.');
    if (!ask!.mayAllow) {
      if (allowed !== false) throw new Refused(403, `This agent has full access. ${phoneBar(this.o.config())} You can still say no, or stop it.`);
      this.o.orch.reply(id, { allowed: false, text: '' });
      return { sent: true, note: said ? 'The agent was told no, without your words: they could steer an agent with full access.' : null };
    }
    this.o.orch.reply(id, { allowed: allowed !== false, text: said });
    return { sent: true, note: null };
  }

  // --- News ---

  private stream(res: ServerResponse, phone: string): void {
    const mine = [...this.streams].filter(([, id]) => id === phone).map(([old]) => old);
    for (const old of mine.slice(0, Math.max(mine.length - MOST_STREAMS_EACH + 1, 0))) { this.streams.delete(old); old.destroy(); }
    if (this.streams.size >= MOST_STREAMS) throw new Refused(503, 'Too many phones are watching right now.');
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
    res.write(': hello\n\n');
    this.streams.set(res, phone);
    res.once('close', () => this.streams.delete(res));
  }
  private queueKeys(): Map<string, string> {
    const { items, paused } = this.o.orch.queue();
    return new Map([...new Set([...items.map((i) => i.threadId), ...Object.keys(paused)])].map((id) => [id, JSON.stringify([items.filter((i) => i.threadId === id), paused[id]])]));
  }
  private heard(m: Broadcast): void {
    const threadId = this.view!.heard(m);
    if (threadId) this.tell(threadId, { type: 'changed', threadId });
    if (m.type === 'forgotten') this.tell('', { type: 'state' });
    if (m.type === 'local') { if (this.known) this.known.at = Math.min(this.known.at, Date.now() - AGENTS_FRESH_MS + 5000); this.tell('', { type: 'state' }); }
    if (m.type !== 'queue') return;
    const now = this.queueKeys();
    for (const id of new Set([...now.keys(), ...this.queues.keys()])) if (now.get(id) !== this.queues.get(id)) this.tell(id, { type: 'changed', threadId: id });
    this.queues = now;
  }
  /** Tell every phone that watches, but about the same thing at most once a second. The last news always gets out. */
  private tell(key: string, news: { type: string; threadId?: string }): void {
    if (!this.server) return;
    const held = this.held.get(key);
    if (held) { held.more = true; return; }
    if (!this.streams.size) return;
    for (const res of this.streams.keys()) this.write(res, `data: ${JSON.stringify(news)}\n\n`);
    const entry = { more: false, timer: setTimeout(() => { this.held.delete(key); if (entry.more) this.tell(key, news); }, EVENT_EVERY_MS) };
    this.held.set(key, entry);
  }
}
