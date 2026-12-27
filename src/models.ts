import { spawn, type ChildProcess } from 'node:child_process';
import { closeSync, openSync, readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { runtimeInfo, slotsOf, type RuntimeInfo } from './adapters/local.ts';
import { atOnce, contextIn, modelBytes, needBytes, onPort, plainSpecs, plan, readSpecs, sizeOnDisk, type Plan, type Specs } from './capacity.ts';
import { dataDir, type Config, type LocalModel } from './config.ts';
import { capture, childEnv, killGroup } from './proc.ts';

/** ready: in memory. asleep: its server is up and loads it on first use. off: its server is not running. */
export type ModelState = 'ready' | 'asleep' | 'loading' | 'off';
export interface ModelView extends LocalModel { active: boolean; state: ModelState; ours: boolean; /** How many servers have it in memory. */ copies: number; runtime: string | null; error: string | null }
/** What this Mac can run. `most` heeds the user's wish and `possible` does not; `atOnce` is what the listed models really come to; `running` is how many are in memory. */
export interface LocalStatus {
  ok: boolean; name: string; model: string; runtime: string; sleeping: boolean | null; contextSize: number | null; active: string; models: ModelView[];
  specs: Specs; most: number; possible: number; atOnce: number; budget: number; why: string; running: number;
}
/** How many local jobs can really run at the same time, in all and for each model by itself. */
export interface LocalRoom { atOnce: number; models: { id: string; name: string; atOnce: number }[] }

/** Another model holds the memory, and Rinforzo did not start it, so stopping it is the user's choice. */
export class InTheWay extends Error {
  by: { id: string; name: string };
  constructor(by: LocalModel, wanted: LocalModel) {
    super(`${by.name} is loaded, and Rinforzo did not start it. It and ${wanted.name} may not fit in memory together. Close it, or let Rinforzo stop it.`);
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

interface Options { config: () => Config; activate: (id: string) => void; changed: () => void; working: () => boolean; /** What this Mac has. Tests make one up. */ specs?: () => Promise<Specs> }

/** What a job hears while it waits: words for the feed, and whether the wait is on. */
type Say = (event: { type: 'note'; text: string } | { type: 'waiting'; on: boolean }) => void;
/** One request's turn on a server. `shared`: others ran on this Mac when it began, so its speed says less. */
export interface Lease { url: string; shared: boolean; release(): void }
/**
 * One task's place among the servers, from its first request to its last. It has a server to come back to, but holds
 * it only while a request runs (`hold`). So a lead that waits for its workers never keeps them from the model.
 */
export interface Seat {
  model: LocalModel;
  /** Which model to ask that server for. */
  asks(named: string | null): string | null;
  /** Wait for a turn, loading the model if need be. */
  hold(signal: AbortSignal, say?: Say): Promise<Lease>;
  leave(): void;
}
interface Place extends Seat { at: string | null; any: boolean; lead: boolean; fresh: boolean; alone: boolean }
/** A request that waits. */
interface Ticket { seat: Place; lease: Lease | null; said: Set<string> }
/** What Rinforzo itself does on one server, whoever started it. */
interface Spot { slots: number; requests: number; seats: Set<Place>; /** This one waits for the server to be stopped, so it takes no new work. */ claim: Ticket | null; used: number }
/** A server Rinforzo started. `from` is its entry in the list, `url` where it answers: a copy has a port of its own. */
interface Own { key: string; from: LocalModel; url: string; child: ChildProcess; ended: Promise<void>; gone: Promise<void> | null; ready: boolean; /** Has worked on a task. */ served: boolean; /** Its entry has changed or left the list. */ stale: boolean }
/** A server as it is right now. `info` is null when it does not answer. */
interface Up { model: LocalModel; url: string; own: Own | null; info: RuntimeInfo | null; spot: Spot }

/** Whether a model takes this Mac's memory. */
const here = (m: LocalModel): boolean => { try { return ['127.0.0.1', 'localhost', '[::1]', '0.0.0.0'].includes(new URL(m.url).hostname); } catch { return false; } };
const freePort = (): Promise<number> => new Promise((resolve, reject) => {
  const s = createServer();
  s.once('error', reject);
  s.listen(0, '127.0.0.1', () => { const { port } = s.address() as { port: number }; s.close(() => resolve(port)); });
});
/** Other programs come and go, and nobody tells when, so whoever waits for memory looks again this often. */
const LOOK_AGAIN_MS = 2000;
/** Memory of a server that was just stopped comes back a little later. */
const FREED_MS = 5000;
const SIZE_KEPT_MS = 60_000;
const BUSY = 'The local model is working on something.';

/**
 * Starts, shares and stops the local models. As many are loaded at once as this Mac has room for (src/capacity.ts),
 * which is often one. Only servers started here are ever stopped without asking or run twice, and none is stopped
 * while a request runs on it.
 */
export class Models {
  private o: Options;
  private own = new Map<string, Own>();
  private spots = new Map<string, Spot>();
  /** Servers up that Rinforzo did not start, as last seen. */
  private outside = new Set<string>();
  private loading: { key: string; id: string; stop: AbortController; forTask: boolean } | null = null;
  private errors = new Map<string, string>();
  /** Loading and unloading take turns, so that two never count on the same memory. */
  private turn: Promise<unknown> = Promise.resolve();
  private line: Ticket[] = [];
  private requests = 0;
  /** A benchmark has everything to itself. */
  private alone = false;
  private change = Promise.withResolvers<void>();
  private specs: Specs = plainSpecs();
  private specsAt = 0;
  private sizes = new Map<string, { at: number; bytes: number | null }>();
  /** Told by a running server: its model file and its context. */
  private told = new Map<string, { path: string | null; context: number | null }>();
  /** Models of which a second copy would not start. */
  private single = new Set<string>();
  private lastRoom = '';
  private closed = false;
  private idle: NodeJS.Timeout;

  constructor(o: Options) {
    this.o = o;
    this.idle = setInterval(() => void this.unloadIdle(), 30_000);
    this.idle.unref();
  }

  private probe = (m: LocalModel): Promise<RuntimeInfo | null> => runtimeInfo(m.url, m.model).catch(() => null);
  private spot(url: string): Spot {
    let spot = this.spots.get(url);
    if (!spot) this.spots.set(url, spot = { slots: 1, requests: 0, seats: new Set(), claim: null, used: Date.now() });
    return spot;
  }
  private ownAt(url: string): Own | undefined { return [...this.own.values()].find((o) => o.url === url); }
  /** Something has changed that a waiting job may have waited for. */
  private wake(): void {
    this.pump();
    const { resolve } = this.change;
    this.change = Promise.withResolvers();
    resolve();
  }

  // --- What fits ---

  private need(m: LocalModel): number | null {
    const told = this.told.get(m.url);
    const key = `${m.start}\n${told?.path}`;
    let size = this.sizes.get(key);
    if (!size || Date.now() - size.at > SIZE_KEPT_MS) this.sizes.set(key, size = { at: Date.now(), bytes: modelBytes(m.start) ?? sizeOnDisk(told?.path ?? null) });
    return size.bytes === null ? null : needBytes(size.bytes, contextIn(m.start) ?? told?.context ?? null);
  }
  private plan(): Plan {
    const { models, parallel } = this.o.config().local;
    const all = new Map([...this.own.values()].map((o) => [o.from.id, o.from]));
    for (const m of models) if (here(m)) all.set(m.id, m);
    return plan(this.specs, [...all.values()].map((m) => ({ id: m.id, need: this.need(m) })), parallel);
  }
  private async look(olderThanMs = 0): Promise<void> {
    if (Date.now() - this.specsAt < olderThanMs) return;
    this.specs = await (this.o.specs ?? readSpecs)().catch(() => ({ ...this.specs, availableBytes: null }));
    this.specsAt = Date.now();
  }
  private canCopy(m: LocalModel): boolean { return here(m) && !this.single.has(m.id) && !this.outside.has(m.url) && m.start !== null && onPort(m.start, m.url, 1) !== null; }

  /** How many local jobs can really run at the same time. Going by what is known now, without asking the servers. */
  room(): LocalRoom {
    const p = this.plan();
    const models = this.o.config().local.models;
    const serving = models.map((m) => ({ id: m.id, copies: this.canCopy(m) ? p.most : m.start || this.outside.has(m.url) ? 1 : 0, slots: this.spots.get(m.url)?.slots ?? 1 }));
    // Several names for one server are still one server.
    const apart = serving.filter((s, i) => here(models[i]!) && (s.copies > 1 || models.findIndex((m) => m.url === models[i]!.url) === i));
    return { atOnce: atOnce(p, apart), models: models.map((m, i) => ({ id: m.id, name: m.name, atOnce: atOnce(p, [serving[i]!]) })) };
  }

  /** Every server there is, and what it says. */
  private async survey(): Promise<Up[]> {
    const own = [...this.own.values()];
    const seen = new Set(own.map((o) => o.url));
    const others = this.o.config().local.models.filter((m) => !seen.has(m.url) && seen.add(m.url));
    const all = [...own.map((o) => ({ model: { ...o.from, url: o.url }, own: o as Own | null })), ...others.map((model) => ({ model, own: null }))];
    const [infos] = await Promise.all([Promise.all(all.map((x) => this.probe(x.model))), this.look()]);
    const up = all.map(({ model, own }, i): Up => ({ model, own, url: model.url, info: infos[i]!, spot: this.heard(model.url, infos[i]!) }));
    for (const u of up) if (!u.own && u.info) this.outside.add(u.url); else this.outside.delete(u.url);
    const room = JSON.stringify(this.room());
    if (room !== this.lastRoom) { this.lastRoom = room; this.o.changed(); }
    return up;
  }
  private heard(url: string, info: RuntimeInfo | null): Spot {
    const spot = this.spot(url);
    if (info && !info.loading) {
      spot.slots = info.slots ?? 1;
      this.told.set(url, { path: info.path ?? null, context: info.contextSize ?? this.told.get(url)?.context ?? null });
    }
    return spot;
  }
  /** Does this server have this model? One server can go by several names. */
  private serves(u: Up, m: LocalModel): boolean { return u.own ? u.own.from.url === m.url && (!m.start || m.start === u.own.from.start) : u.url === m.url; }
  /**
   * Is a model of it in this Mac's memory? A server Rinforzo started counts from the first moment to the last. A plain
   * model list says nothing about memory, so such a server counts only while Rinforzo works with it.
   */
  private holds(u: Up): boolean {
    if (u.own) return true;
    return here(u.model) && u.info !== null && ((u.info.kind !== 'other' && u.info.sleeping !== true) || u.spot.seats.size > 0);
  }
  /** Has somebody who came before `by` asked for this server to make way? */
  private claimed(spot: Spot, by: Ticket): boolean {
    const at = spot.claim && spot.claim !== by ? this.line.indexOf(spot.claim) : -1;
    return at >= 0 && at < this.line.indexOf(by);
  }
  private usable(u: Up): boolean { return u.info !== null && u.info.sleeping !== true && !u.info.loading && !u.own?.gone; }

  /** Is there room for this one next to those? `freed` is what is about to be given back. */
  private fitsBeside(beside: Up[], model: LocalModel, freed = 0): boolean {
    // Alone, it is tried whatever its size, as there is nothing left to stop. So it has always been. On another computer it needs nothing here.
    if (!beside.length || !here(model)) return true;
    const p = this.plan();
    return p.fits([...beside.map((u) => u.model.id), model.id]) && (this.specs.availableBytes ?? 0) + freed >= p.need(model.id)!;
  }
  /** Which servers have to go before this one fits, taking them in this order. Null when that is not enough. */
  private clear(beside: Up[], model: LocalModel, may: Up[]): Up[] | null {
    // Two servers cannot have one address.
    const out = beside.filter((u) => u.own && u.url === model.url);
    if (out.some((u) => !may.includes(u))) return null;
    const left = may.filter((u) => !out.includes(u));
    const p = this.plan();
    for (;;) {
      const freed = out.reduce((sum, u) => sum + (p.need(u.model.id) ?? Infinity), 0);
      if (this.fitsBeside(beside.filter((u) => !out.includes(u)), model, freed)) return out;
      const next = left.shift();
      if (!next) return null;
      out.push(next);
    }
  }
  /** Stop these, and see whether the memory is really there now. */
  private async makeWay(out: Up[], beside: Up[], model: LocalModel, signal: AbortSignal): Promise<boolean> {
    for (const u of out) { this.o.changed(); await this.halt(u.own!); }
    signal.throwIfAborted();
    const left = beside.filter((u) => !out.includes(u));
    if (!left.length) return true;
    for (const until = Date.now() + (out.length ? FREED_MS : 0); ;) {
      await this.look();
      if (this.fitsBeside(left, model)) return true;
      if (Date.now() >= until) return false;
      await sleep(300);
      signal.throwIfAborted();
    }
  }
  /** The first that is in the way and not Rinforzo's to stop, if the memory is short because of those. */
  private inTheWay(beside: Up[], model: LocalModel): LocalModel | null {
    const others = beside.filter((u) => !u.own);
    return others.length && here(model) && !this.plan().fits([...others.map((u) => u.model.id), model.id]) ? others[0]!.model : null;
  }

  // --- Turns ---

  /** A place for one task. `any`: another loaded model will do when this one is busy. `lead`: it waits for others that need a model too. */
  sit(o: { model: LocalModel; any?: boolean; lead?: boolean; fresh?: boolean; alone?: boolean }): Seat {
    const seat: Place = {
      model: o.model, any: o.any ?? false, lead: o.lead ?? false, fresh: o.fresh ?? true, alone: o.alone ?? false, at: null,
      asks: (named) => named ?? seat.model.model,
      hold: (signal, say = () => {}) => this.hold(seat, signal, say),
      leave: () => {
        const { at } = seat;
        seat.at = null;
        if (at) { const spot = this.spot(at); spot.seats.delete(seat); spot.used = Date.now(); }
        this.tidy();
        this.wake();
      },
    };
    return seat;
  }

  private async hold(seat: Place, signal: AbortSignal, say: Say): Promise<Lease> {
    const ticket: Ticket = { seat, lease: null, said: new Set() };
    const stopped = Promise.withResolvers<void>();
    const stop = () => stopped.resolve();
    signal.addEventListener('abort', stop, { once: true });
    this.line.push(ticket);
    let waits = false;
    try {
      for (;;) {
        signal.throwIfAborted();
        if (this.closed) throw new Error('Rinforzo is closing.');
        // Taken first, so that nothing that happens from here on is missed.
        const { promise } = this.change;
        if (!seat.at) await this.inTurn(signal, async () => { await this.place(ticket, signal, say); });
        this.pump();
        if (ticket.lease) { signal.throwIfAborted(); return ticket.lease; }
        if (!waits) { waits = true; say({ type: 'waiting', on: true }); }
        let timer: NodeJS.Timeout | undefined;
        await Promise.race([promise, stopped.promise, new Promise((resolve) => { timer = setTimeout(resolve, LOOK_AGAIN_MS); })]);
        clearTimeout(timer);
      }
    } catch (error) {
      ticket.lease?.release();
      throw error;
    } finally {
      signal.removeEventListener('abort', stop);
      this.line = this.line.filter((t) => t !== ticket);
      if (waits) say({ type: 'waiting', on: false });
      this.wake();
    }
  }
  /** Give out turns, first come first served. Never more at once than this Mac runs, and never more on a server than it takes. */
  private pump(): void {
    const { most } = this.plan();
    for (const t of this.line) {
      if (this.alone || this.requests >= most) return;
      const { seat } = t;
      if (t.lease || !seat.at) continue;
      if (seat.alone && this.requests) return;
      const spot = this.spot(seat.at);
      if (this.ownAt(seat.at)?.gone || spot.requests >= spot.slots) continue;
      // A server that has to make way finishes the work on it. A lead does not count as that: it may be waiting for the very job this is for.
      if (seat.lead && this.claimed(spot, t)) continue;
      const shared = this.requests > 0;
      this.requests++;
      spot.requests++;
      this.alone = seat.alone;
      let over = false;
      t.lease = { url: seat.at, shared, release: () => {
        if (over) return;
        over = true;
        this.requests--;
        spot.requests--;
        spot.used = Date.now();
        if (seat.alone) this.alone = false;
        this.wake();
      } };
    }
  }
  private async inTurn<T>(signal: AbortSignal, work: () => Promise<T>): Promise<T> {
    const before = this.turn;
    const mine = Promise.withResolvers<void>();
    this.turn = before.then(() => mine.promise);
    const stopped = Promise.withResolvers<void>();
    const stop = () => stopped.resolve();
    signal.addEventListener('abort', stop, { once: true });
    try {
      await Promise.race([before, stopped.promise]);
      signal.throwIfAborted();
      return await work();
    } finally {
      signal.removeEventListener('abort', stop);
      mine.resolve();
    }
  }

  private take(seat: Place, url: string, model: LocalModel): void {
    const own = this.ownAt(url);
    // It was stopped a moment ago. The next look finds another.
    if (own?.gone) return;
    if (own && seat.fresh) own.served = true;
    // Its conversation stays with the model that began it.
    seat.model = model;
    seat.any = false;
    seat.at = url;
    this.spot(url).seats.add(seat);
  }

  /** Find a server for a task, or start one. Leaves it without when there is no room yet, and then it waits. */
  private async place(t: Ticket, signal: AbortSignal, say: Say): Promise<void> {
    const { seat } = t;
    const { model } = seat;
    const note = (text: string) => { if (!t.said.has(text)) { t.said.add(text); say({ type: 'note', text }); } };
    const up = await this.survey();
    signal.throwIfAborted();
    const mine = up.filter((u) => this.serves(u, model));
    const open = (u: Up) => this.usable(u) && !this.claimed(u.spot, t);
    const roomy = (u: Up) => u.spot.seats.size < u.spot.slots;
    const ready = mine.filter(open);

    // First a free place on a server that is up, and best one that no other program is busy with.
    const free = ready.filter(roomy);
    const calm = await Promise.all(free.map(async (u) => { const s = await slotsOf(u.url); return !s || s.used - u.spot.requests < s.all - u.spot.seats.size; }));
    signal.throwIfAborted();
    const best = free.find((_, i) => calm[i]);
    if (best) return this.settle(t, best, up, signal);
    // Then another model that is loaded. A plain model list does not say whether it is.
    if (ready.length && seat.any) {
      const other = up.find((u) => !mine.includes(u) && open(u) && roomy(u) && u.info!.kind !== 'other' && !u.own?.stale);
      if (other) { note(`${model.name} is busy, so ${other.model.name} does this.`); return this.settle(t, other, up, signal); }
    }
    // It is on its way up, or about to make way for another. Either ends by itself.
    if (!ready.length && mine.some((u) => u.info?.loading || (!u.own?.gone && this.claimed(u.spot, t)))) return;
    // Then one more server.
    if (await this.further(t, up, mine, ready, signal, note)) return;
    // Then a place next to others. A lead leaves room for its workers between two requests, and they for it.
    const workers = (u: Up) => [...u.spot.seats].filter((s) => !s.lead).length;
    const share = ready.filter((u) => (seat.lead || workers(u) < u.spot.slots) && !u.own?.gone).toSorted((a, b) => a.spot.seats.size - b.spot.seats.size)[0];
    if (share) this.take(seat, share.url, seat.model);
    else if (ready.length) note(`${model.name} is busy with other work, so this waits its turn.`);
  }

  /** Take a place on a server that is up. A later task gets a fresh process, so that nothing one task left in the server reaches the next. */
  private async settle(t: Ticket, u: Up, up: Up[], signal: AbortSignal): Promise<void> {
    const { own } = u;
    const model = this.serves(u, t.seat.model) ? t.seat.model : own?.from ?? u.model;
    if (own?.served && t.seat.fresh && !u.spot.seats.size && !u.spot.requests) {
      const beside = up.filter((x) => x !== u && this.holds(x));
      if (!(await this.makeWay([u], beside, own.from, signal))) return;
      await this.start(own.from, own.key, own.url, signal, true);
    }
    this.take(t.seat, u.url, model);
  }

  /** Bring up another server with this model, if there is room for it or room can be made. True once the task has a place. */
  private async further(t: Ticket, up: Up[], mine: Up[], ready: Up[], signal: AbortSignal, note: (text: string) => void): Promise<boolean> {
    const { seat } = t;
    const { model } = seat;
    // A server that sleeps loads the model by itself, and needs the same room.
    const asleep = mine.find((u) => u.info?.sleeping === true && !u.own?.gone);
    const copy = ready.length > 0;
    if (copy && (asleep ? false : !this.canCopy(model) || !ready.some((u) => u.own))) return false;
    if (!asleep && !model.start) throw new Error(`${model.name} is not running at ${model.url}. Start it yourself, or give it a start command in Settings.`);
    // The first one has the address from the list. If only copies are left, that address is free.
    const atHome = !asleep && !mine.some((u) => u.url === model.url && (u.info || (u.own && !u.own.gone)));
    const target = asleep || atHome || !copy ? model : { ...model, url: '' };

    const beside = up.filter((u) => u !== asleep && this.holds(u));
    const byUse = (list: Up[]) => list.toSorted((a, b) => a.spot.used - b.spot.used);
    const working = (u: Up) => [...u.spot.seats].some((s) => !s.lead);
    const mayGo = byUse(beside.filter((u) => u.own && !this.claimed(u.spot, t) && !(copy && mine.includes(u))));
    const idle = mayGo.filter((u) => !u.spot.seats.size && !u.spot.requests);
    let out = this.clear(beside, target, idle);
    // Only a model that is not up at all is worth taking one from somebody else.
    if (!out && !copy) out = this.clear(beside, target, [...idle, ...mayGo.filter((u) => !idle.includes(u) && !working(u)), ...mayGo.filter(working)]);
    if (!out) {
      if (copy) return false;
      const by = this.inTheWay(beside, model);
      if (by) throw new InTheWay(by, model);
      note(`Waiting until there is enough free memory for ${model.name}.`);
      return false;
    }
    // From here on those take nothing new. What works on them finishes first.
    for (const u of out) u.spot.claim = t;
    if (out.some((u) => u.spot.requests || working(u))) { note(`Waiting for the other local model to finish, so that ${model.name} can load.`); return false; }
    note(copy ? `Starting another copy of ${model.name}.` : `Loading ${model.name} first.`);
    if (!(await this.makeWay(out, beside, model, signal))) { if (!copy) note(`Waiting until there is enough free memory for ${model.name}.`); return false; }
    let { url } = model;
    if (asleep) url = asleep.url;
    else if (atHome || !copy) await this.start(model, model.id, url, signal, true);
    else {
      let n = 2;
      while (this.own.has(`${model.id}+${n}`)) n++;
      try {
        url = new URL(model.url).origin.replace(/\d+$/, String(await freePort()));
        await this.start(model, `${model.id}+${n}`, url, signal, true);
      } catch {
        signal.throwIfAborted();
        // The first one works, so this is no reason to fail. It is not tried again until the list changes.
        this.single.add(model.id);
        return false;
      }
    }
    this.take(seat, url, model);
    return seat.at !== null;
  }

  // --- For the user ---

  async status(): Promise<LocalStatus> {
    const { models } = this.o.config().local;
    const active = activeModel(this.o.config());
    const [infos] = await Promise.all([Promise.all(models.map(this.probe)), this.look(1000)]);
    for (const [i, m] of models.entries()) {
      this.heard(m.url, infos[i]!);
      if (infos[i] && !this.ownAt(m.url)) this.outside.add(m.url); else this.outside.delete(m.url);
    }
    const info = infos[models.indexOf(active)];
    const own = [...this.own.values()];
    const copiesOf = (m: LocalModel) => own.filter((o) => o.ready && !o.gone && o.url !== m.url && o.from.id === m.id).length;
    const inMemory = (m: LocalModel, i: number) => Boolean(infos[i] && infos[i].sleeping !== true && !infos[i].loading);
    const up = new Set(models.flatMap((m, i) => (inMemory(m, i) && here(m) && (infos[i]!.kind !== 'other' || this.ownAt(m.url)) ? [m.url] : [])));
    for (const o of own) if (o.ready && !o.gone && !models.some((m) => m.url === o.url)) up.add(o.url);
    const { most, possible, budget, why } = this.plan();
    return {
      ok: Boolean(info && !info.loading), name: active.name, model: info?.model ?? active.name, runtime: info?.runtime ?? '', sleeping: info?.sleeping ?? null, contextSize: info?.contextSize ?? null, active: active.id,
      models: models.map((m, i) => ({
        ...m, active: m === active, ours: own.some((o) => o.from.id === m.id), copies: copiesOf(m) + (inMemory(m, i) ? 1 : 0), runtime: infos[i]?.runtime ?? null, error: this.errors.get(m.id) ?? null,
        state: this.loading?.key === m.id || infos[i]?.loading ? 'loading' : !infos[i] ? (copiesOf(m) ? 'ready' : 'off') : infos[i].sleeping ? 'asleep' : 'ready',
      })),
      specs: this.specs, most, possible, atOnce: this.room().atOnce, budget, why, running: up.size,
    };
  }

  /** Make this the local model, and load it. Loading goes on in the background; watch `status` for the end of it. */
  async use(model: LocalModel, stopOthers: boolean): Promise<void> {
    const up = await this.survey();
    const there = up.some((u) => this.serves(u, model) && this.usable(u));
    const beside = up.filter((u) => this.holds(u) && !this.serves(u, model));
    if (!there) {
      const idle = beside.filter((u) => u.own && !u.spot.seats.size && !u.spot.requests);
      const busy = this.o.working() || this.line.length > 0 || [...this.spots.values()].some((s) => s.seats.size > 0);
      // Where there is room for both, the work goes on next to it.
      if (busy && (!beside.length || !this.clear(beside, model, idle))) throw new Error(`${BUSY} Switch when it is done, or stop that run first.`);
      const by = stopOthers ? null : this.inTheWay(beside, model);
      if (by) throw new InTheWay(by, model);
    }
    if (this.loading && !this.loading.forTask && this.loading.id !== model.id) this.loading.stop.abort();
    this.errors.delete(model.id);
    this.o.activate(model.id);
    void this.ready(model, new AbortController(), stopOthers).catch(() => {});
    this.o.changed();
  }

  /** Have this model in memory, or ready to load itself. Not for a task: that takes a place with `sit`. */
  async ready(model: LocalModel, stop: AbortController | AbortSignal, stopOthers = false): Promise<void> {
    const own = stop instanceof AbortController ? stop : new AbortController();
    const signal = stop instanceof AbortSignal ? AbortSignal.any([stop, own.signal]) : own.signal;
    await this.inTurn(signal, async () => {
      this.loading = { key: model.id, id: model.id, stop: own, forTask: false };
      try {
        await this.load(model, signal, stopOthers);
        this.errors.delete(model.id);
        this.spot(model.url).used = Date.now();
      } catch (error) {
        if (!signal.aborted) this.errors.set(model.id, (error as Error).message);
        throw error;
      } finally {
        this.loading = null;
        this.o.changed();
        this.wake();
      }
    });
  }
  private async load(model: LocalModel, signal: AbortSignal, stopOthers: boolean): Promise<void> {
    const up = await this.survey();
    signal.throwIfAborted();
    const mine = up.filter((u) => this.serves(u, model));
    if (mine.some((u) => this.usable(u))) return;
    const asleep = mine.find((u) => u.info?.sleeping === true && !u.own?.gone);
    if (mine.some((u) => u.info?.loading)) { await this.answers(model.url, model, signal, () => null); return; }
    if (!asleep && !model.start) throw new Error(`${model.name} is not running at ${model.url}. Start it yourself, or give it a start command in Settings.`);
    let beside = up.filter((u) => u !== asleep && this.holds(u));
    const idle = beside.filter((u) => u.own && !u.spot.seats.size && !u.spot.requests);
    let out = this.clear(beside, model, idle);
    for (const other of stopOthers ? beside.filter((u) => !u.own && !u.spot.seats.size && !u.spot.requests) : []) {
      if (out) break;
      await stopServer(other.model);
      await this.look();
      beside = beside.filter((u) => u !== other);
      out = this.clear(beside, model, idle);
    }
    if (!out) {
      const by = this.inTheWay(beside, model);
      if (by) throw new InTheWay(by, model);
      throw new Error(beside.some((u) => u.spot.seats.size) ? `${BUSY} Load ${model.name} when it is done.` : `There is not enough free memory for ${model.name} right now.`);
    }
    if (!(await this.makeWay(out, beside, model, signal))) throw new Error(`There is not enough free memory for ${model.name} right now.`);
    if (!asleep) await this.start(model, model.id, model.url, signal, false);
  }

  /** Start a server, and wait until its model is in memory. */
  private async start(model: LocalModel, key: string, url: string, signal: AbortSignal, forTask: boolean): Promise<void> {
    if (this.closed) throw new Error('Rinforzo is closing.');
    const command = url === model.url ? model.start! : onPort(model.start!, model.url, Number(new URL(url).port))!;
    const stop = new AbortController();
    if (forTask) this.loading = { key, id: model.id, stop, forTask };
    const quit = AbortSignal.any([signal, stop.signal]);
    this.outside.delete(url);
    this.o.changed();
    const path = join(dataDir(), `model-${key}.log`);
    const log = openSync(path, 'w', 0o600);
    // A login shell, so that the command works just as it does in the user's own terminal.
    const child = spawn('/bin/zsh', ['-lc', command], { cwd: homedir(), env: childEnv(), detached: true, stdio: ['ignore', log, log] });
    closeSync(log);
    const ended = new Promise<void>((resolve) => { child.once('close', () => resolve()); child.once('error', () => resolve()); });
    const listed = this.o.config().local.models.find((m) => m.id === model.id);
    const entry: Own = { key, from: model, url, child, ended, gone: null, ready: false, served: false, stale: listed?.url !== model.url || listed.start !== model.start };
    this.own.set(key, entry);
    let over = false;
    void ended.then(() => {
      over = true;
      this.forget(entry);
      if (!entry.gone && entry.ready) this.errors.set(model.id, `It stopped by itself. ${lastLine(path)}`.trim());
      this.o.changed();
    });
    try {
      await this.answers(url, { ...model, url }, quit, () => (over ? `${model.name} did not start. ${lastLine(path) || `Its command was: ${command}`}` : null), path);
      entry.ready = true;
      this.spot(url).used = Date.now();
      if (forTask) this.errors.delete(model.id);
    } catch (error) {
      await this.halt(entry);
      if (forTask && key === model.id && !quit.aborted) this.errors.set(model.id, (error as Error).message);
      throw error;
    } finally {
      if (forTask) { this.loading = null; this.o.changed(); }
    }
  }
  private async answers(url: string, model: LocalModel, signal: AbortSignal, failed: () => string | null, log?: string): Promise<void> {
    const limit = Date.now() + LOAD_LIMIT_MS;
    for (;;) {
      const info = await this.probe(model);
      signal.throwIfAborted();
      const why = failed();
      if (why) throw new Error(why);
      if (info && !info.loading) { this.heard(url, info); return; }
      if (Date.now() > limit) throw new Error(`${model.name} did not answer at ${url} within 5 minutes. ${log ? lastLine(log) : ''}`.trim());
      await sleep(300);
    }
  }

  /** Free its memory, that of every copy too. `force` also stops a server that something else started. */
  async stop(model: LocalModel, force: boolean): Promise<void> {
    const servers = [...this.own.values()].filter((o) => o.from.id === model.id);
    const inUse = [model.url, ...servers.map((o) => o.url)].some((url) => { const spot = this.spots.get(url); return spot && (spot.seats.size > 0 || spot.requests > 0); });
    if (inUse || (this.loading?.id === model.id && this.loading.forTask)) throw new Error(`${BUSY} Stop that run first.`);
    if (this.loading?.id === model.id) this.loading.stop.abort();
    if (servers.length) await Promise.all(servers.map((o) => this.halt(o)));
    else if (await this.probe(model)) {
      if (!force) throw new Error(`Rinforzo did not start ${model.name}, so it only stops it if you say so.`);
      await stopServer(model);
    }
    this.errors.delete(model.id);
    this.o.changed();
    this.wake();
  }
  /** Stop a server. It takes nothing new from this moment on. */
  private halt(entry: Own): Promise<void> {
    entry.gone ??= (async () => {
      const { pid } = entry.child;
      if (pid) killGroup(pid, 'SIGTERM');
      // Large models take a while to let go of their memory.
      const patience = setTimeout(() => { if (pid) killGroup(pid, 'SIGKILL'); }, 25_000);
      await entry.ended;
      clearTimeout(patience);
      this.forget(entry);
    })();
    return entry.gone;
  }
  /** A server is no more. Whoever had a place on it finds another with the next request. */
  private forget(entry: Own): void {
    if (this.own.get(entry.key) !== entry) return;
    this.own.delete(entry.key);
    const spot = this.spot(entry.url);
    for (const seat of spot.seats) seat.at = null;
    spot.seats.clear();
    // The port of a copy is not used again.
    if (entry.url !== entry.from.url) { this.spots.delete(entry.url); this.told.delete(entry.url); }
    this.wake();
  }

  /** After the list was edited: stop servers whose entry is gone or now starts differently, once nobody works with them. */
  async sync(): Promise<void> {
    const { models } = this.o.config().local;
    this.errors.clear();
    this.single.clear();
    for (const o of this.own.values()) {
      const now = models.find((m) => m.id === o.from.id);
      o.stale = !now || now.url !== o.from.url || now.start !== o.from.start;
    }
    await Promise.all(this.tidy());
    this.o.changed();
    this.wake();
  }
  /** How many may run at once was changed. */
  wished(): void { this.o.changed(); this.wake(); }
  private tidy(): Promise<void>[] {
    return [...this.own.values()].filter((o) => { const spot = this.spot(o.url); return o.stale && this.loading?.key !== o.key && !spot.seats.size && !spot.requests; }).map((o) => this.halt(o));
  }

  private async unloadIdle(): Promise<void> {
    const { idleMin } = this.o.config().local;
    if (!idleMin || this.loading) return;
    for (const o of [...this.own.values()]) {
      const spot = this.spot(o.url);
      const rests = () => !o.gone && !this.loading && !spot.seats.size && !spot.requests && Date.now() - spot.used >= idleMin * 60_000;
      if (!rests()) continue;
      // Someone may be chatting with it outside Rinforzo.
      if ((await slotsOf(o.url))?.used) { spot.used = Date.now(); continue; }
      if (!rests()) continue;
      await this.halt(o);
      this.o.changed();
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    clearInterval(this.idle);
    this.loading?.stop.abort();
    this.wake();
    await Promise.all([...this.own.values()].map((o) => this.halt(o)));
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
