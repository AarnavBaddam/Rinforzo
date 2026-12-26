import { spawn, type ChildProcess } from 'node:child_process';
import { closeSync, openSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { isBusy, runtimeInfo, type RuntimeInfo } from './adapters/local.ts';
import { dataDir, type Config, type LocalModel } from './config.ts';
import { capture, childEnv, killGroup } from './proc.ts';

/** ready: in memory. asleep: its server is up and loads it on first use. off: its server is not running. */
export type ModelState = 'ready' | 'asleep' | 'loading' | 'off';
export interface ModelView extends LocalModel { active: boolean; state: ModelState; ours: boolean; runtime: string | null; error: string | null }
export interface LocalStatus { ok: boolean; name: string; model: string; runtime: string; sleeping: boolean | null; contextSize: number | null; active: string; models: ModelView[] }

/** Another model holds the memory, and Secondo did not start it, so stopping it is the user's choice. */
export class InTheWay extends Error {
  by: { id: string; name: string };
  constructor(by: LocalModel, wanted: LocalModel) {
    super(`${by.name} is loaded, and Secondo did not start it. It and ${wanted.name} may not fit in memory together. Close it, or let Secondo stop it.`);
    this.by = { id: by.id, name: by.name };
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const LOAD_LIMIT_MS = 5 * 60_000;

/** Find a model by its id or name, or by the start of either if only one fits. */
export function findModel(models: LocalModel[], text: string): LocalModel | null {
  const t = text.trim().toLowerCase();
  if (!t) return null;
  const exact = models.find((m) => m.id === t || m.name.toLowerCase() === t);
  if (exact) return exact;
  const near = models.filter((m) => m.id.startsWith(t) || m.name.toLowerCase().startsWith(t));
  return near.length === 1 ? near[0]! : null;
}
export const activeModel = (config: Config): LocalModel => config.local.models.find((m) => m.id === config.local.active) ?? config.local.models[0]!;

interface Options { config: () => Config; activate: (id: string) => void; changed: () => void; working: () => boolean }

/**
 * Starts, switches and stops the local models. One is loaded at a time, because two rarely fit in
 * memory. Only servers started here are stopped without asking.
 */
export class Models {
  private o: Options;
  private own = new Map<string, { child: ChildProcess; model: LocalModel; ended: Promise<void>; stopping: boolean }>();
  private loading: { id: string; stop: AbortController } | null = null;
  private errors = new Map<string, string>();
  private turn: Promise<unknown> = Promise.resolve();
  private used = Date.now();
  /** Models that have already served a Secondo task in this process. */
  private usedForTask = new Set<string>();
  private idle: NodeJS.Timeout;

  constructor(o: Options) {
    this.o = o;
    this.idle = setInterval(() => void this.unloadIdle(), 30_000);
    this.idle.unref();
  }

  private probe = (m: LocalModel): Promise<RuntimeInfo | null> => runtimeInfo(m.url, m.model).catch(() => null);

  async status(): Promise<LocalStatus> {
    const { models } = this.o.config().local;
    const active = activeModel(this.o.config());
    const infos = await Promise.all(models.map(this.probe));
    const info = infos[models.indexOf(active)];
    return {
      ok: Boolean(info), name: active.name, model: info?.model ?? active.name, runtime: info?.runtime ?? '', sleeping: info?.sleeping ?? null, contextSize: info?.contextSize ?? null, active: active.id,
      models: models.map((m, i) => ({
        ...m, active: m === active, ours: this.own.has(m.id), runtime: infos[i]?.runtime ?? null, error: this.errors.get(m.id) ?? null,
        state: this.loading?.id === m.id ? 'loading' : !infos[i] ? 'off' : infos[i].sleeping ? 'asleep' : 'ready',
      })),
    };
  }

  /** Make this the local model, and load it. Loading goes on in the background; watch `status` for the end of it. */
  async use(model: LocalModel, stopOthers: boolean): Promise<void> {
    if (this.o.working()) throw new Error('The local model is working on something. Switch when it is done, or stop that run first.');
    if (!stopOthers) await this.checkRoom(model);
    if (this.loading && this.loading.id !== model.id) this.loading.stop.abort();
    this.errors.delete(model.id);
    this.o.activate(model.id);
    void this.ready(model, new AbortController(), stopOthers).catch(() => {});
    this.o.changed();
  }

  /** Have this model in memory, or ready to load itself. Calls take turns, so two never load at once. */
  ready(model: LocalModel, stop: AbortController | AbortSignal, stopOthers = false, forTask = false): Promise<void> {
    const own = stop instanceof AbortController ? stop : new AbortController();
    const outer = stop instanceof AbortSignal ? stop : null;
    const quit = () => own.abort();
    const mine = this.turn.catch(() => {}).then(async () => {
      if (outer?.aborted) own.abort();
      outer?.addEventListener('abort', quit, { once: true });
      own.signal.throwIfAborted();
      this.loading = { id: model.id, stop: own };
      try {
        // A later task gets a fresh inference process when Secondo owns the server.
        // This prevents runtime-side KV/cache state from leaking across tasks.
        if (forTask && this.usedForTask.has(model.id) && this.own.has(model.id)) await this.halt(model.id);
        await this.load(model, own.signal, stopOthers);
        this.errors.delete(model.id);
        if (forTask) this.usedForTask.add(model.id);
        this.used = Date.now();
      } catch (error) {
        if (!own.signal.aborted) this.errors.set(model.id, (error as Error).message);
        throw error;
      } finally {
        outer?.removeEventListener('abort', quit);
        this.loading = null;
        this.o.changed();
      }
    });
    this.turn = mine;
    mine.catch(() => {});
    return mine;
  }

  /** Is it already in memory? Lets a task skip saying that it is loading. */
  async loaded(model: LocalModel): Promise<boolean> {
    const info = await this.probe(model);
    return info !== null && info.sleeping !== true;
  }
  touch(): void { this.used = Date.now(); }

  /** Models loaded by another program. A plain model list says nothing about memory, so those servers are left alone. */
  private async others(model: LocalModel): Promise<LocalModel[]> {
    const rest = this.o.config().local.models.filter((m) => m.url !== model.url && !this.own.has(m.id));
    const infos = await Promise.all(rest.map(this.probe));
    return rest.filter((_, i) => infos[i] && infos[i].kind !== 'other' && infos[i].sleeping !== true);
  }
  private async checkRoom(model: LocalModel): Promise<void> {
    if (await this.loaded(model)) return;
    const [other] = await this.others(model);
    if (other) throw new InTheWay(other, model);
  }

  private async load(model: LocalModel, signal: AbortSignal, stopOthers: boolean): Promise<void> {
    const now = await this.probe(model);
    if (now && now.sleeping !== true) return;
    if (!stopOthers) await this.checkRoom(model);
    for (const [id, o] of [...this.own]) if (id !== model.id && o.model.url !== model.url) { this.o.changed(); await this.halt(id); }
    if (stopOthers) for (const other of await this.others(model)) await stopServer(other);
    signal.throwIfAborted();
    if (now) return; // asleep: it loads itself on the first request
    if (!model.start) throw new Error(`${model.name} is not running at ${model.url}. Start it yourself, or give it a start command in Settings.`);
    this.o.changed();
    await this.start(model, signal);
  }

  private async start(model: LocalModel, signal: AbortSignal): Promise<void> {
    const path = join(dataDir(), `model-${model.id}.log`);
    const log = openSync(path, 'w', 0o600);
    // A login shell, so that the command works just as it does in the user's own terminal.
    const child = spawn('/bin/zsh', ['-lc', model.start!], { cwd: homedir(), env: childEnv(), detached: true, stdio: ['ignore', log, log] });
    closeSync(log);
    const ended = new Promise<void>((resolve) => { child.once('close', () => resolve()); child.once('error', () => resolve()); });
    const entry = { child, model, ended, stopping: false };
    this.own.set(model.id, entry);
    let over = false;
    void ended.then(() => {
      over = true;
      if (this.own.get(model.id) === entry) this.own.delete(model.id);
      if (!entry.stopping && this.loading?.id !== model.id) this.errors.set(model.id, `It stopped by itself. ${lastLine(path)}`.trim());
      this.o.changed();
    });
    const limit = Date.now() + LOAD_LIMIT_MS;
    try {
      while (!(await this.probe(model))) {
        signal.throwIfAborted();
        if (over) throw new Error(`${model.name} did not start. ${lastLine(path) || `Its command was: ${model.start}`}`);
        if (Date.now() > limit) throw new Error(`${model.name} did not answer at ${model.url} within 5 minutes. ${lastLine(path)}`.trim());
        await sleep(300);
      }
    } catch (error) {
      await this.halt(model.id);
      throw error;
    }
  }

  /** Free its memory. `force` also stops a server that something else started. */
  async stop(model: LocalModel, force: boolean): Promise<void> {
    if (this.o.working()) throw new Error('The local model is working on something. Stop that run first.');
    if (this.loading?.id === model.id) this.loading.stop.abort();
    if (this.own.has(model.id)) await this.halt(model.id);
    else if (await this.probe(model)) {
      if (!force) throw new Error(`Secondo did not start ${model.name}, so it only stops it if you say so.`);
      await stopServer(model);
    }
    this.errors.delete(model.id);
    this.o.changed();
  }
  private async halt(id: string): Promise<void> {
    const entry = this.own.get(id);
    if (!entry) return;
    entry.stopping = true;
    const { pid } = entry.child;
    if (pid) killGroup(pid, 'SIGTERM');
    // Large models take a while to let go of their memory.
    if (await Promise.race([entry.ended.then(() => false), sleep(25_000).then(() => true)]) && pid) { killGroup(pid, 'SIGKILL'); await entry.ended; }
    this.own.delete(id);
  }

  /** After the list was edited: stop servers whose entry is gone or now starts differently. */
  async sync(): Promise<void> {
    const { models } = this.o.config().local;
    for (const id of [...this.errors.keys()]) this.errors.delete(id);
    for (const [id, { model }] of [...this.own]) {
      const now = models.find((m) => m.id === id);
      if (!now || now.url !== model.url || now.start !== model.start) await this.halt(id);
    }
    this.o.changed();
  }

  private async unloadIdle(): Promise<void> {
    const { idleMin } = this.o.config().local;
    if (!idleMin || !this.own.size || this.loading || this.o.working()) return;
    if (Date.now() - this.used < idleMin * 60_000) return;
    for (const [id, { model }] of [...this.own]) {
      // Someone may be chatting with it outside Secondo.
      if (await isBusy(model.url)) { this.touch(); return; }
      await this.halt(id);
    }
    this.o.changed();
  }

  async close(): Promise<void> {
    clearInterval(this.idle);
    this.loading?.stop.abort();
    await Promise.all([...this.own.keys()].map((id) => this.halt(id)));
  }
}

const lastLine = (path: string): string => {
  try {
    // eslint-disable-next-line no-control-regex
    return readFileSync(path, 'utf8').replace(/\x1b\[[0-9;]*[A-Za-z]/g, '').trim().split('\n').at(-1)!.slice(0, 300);
  } catch { return ''; }
};

/** Stop whatever is listening at a model's address on this Mac. Only ever done when the user said so. */
async function stopServer(model: LocalModel): Promise<void> {
  const { hostname, port } = new URL(model.url);
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(hostname) || !port) throw new Error(`${model.name} runs on another computer, so stop it there.`);
  const { stdout } = await capture('/usr/sbin/lsof', ['-nP', '-t', `-iTCP:${port}`, '-sTCP:LISTEN']);
  const pids = stdout.split('\n').map(Number).filter((pid) => pid > 1 && pid !== process.pid);
  if (!pids.length) throw new Error(`Could not find the program that runs ${model.name}. Close it yourself.`);
  for (const pid of pids) try { process.kill(pid, 'SIGTERM'); } catch { throw new Error(`${model.name} belongs to another user, so it cannot be stopped from here.`); }
  for (let i = 0; i < 100; i++) {
    await sleep(300);
    if (!(await runtimeInfo(model.url, null).catch(() => null))) return;
  }
  throw new Error(`${model.name} did not stop. Close it yourself.`);
}
