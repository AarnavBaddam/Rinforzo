import { readdirSync, statSync } from 'node:fs';
import { homedir, totalmem } from 'node:os';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { capture } from './proc.ts';

/** How many local models this Mac can run at once. All but reading the Mac and the disk is pure, so tests can make up a Mac. */

export const GB = 1024 ** 3;
/** The most at once, however large the Mac. */
export const MOST = 8;
/** What a llama.cpp server is taken to use for its context when nobody says how long that is. */
const USUAL_CONTEXT = 131_072;
const READ_MS = 1500;

export interface Specs {
  chip: string | null;
  totalBytes: number;
  /** What macOS lets the graphics chip use. Models run in there. */
  gpuBytes: number;
  /** Free at this moment. Null when it could not be read. */
  availableBytes: number | null;
}

/** macOS has no number for its own limit until somebody sets one, but this is what it does. */
export const usualGpu = (totalBytes: number): number => Math.floor(totalBytes <= 36 * GB ? totalBytes * 2 / 3 : totalBytes * 3 / 4);

/** The lines of `sysctl name name`. */
export function readSysctl(text: string, totalBytes: number): Pick<Specs, 'chip' | 'gpuBytes'> {
  const value = (name: string) => text.split('\n').find((l) => l.startsWith(`${name}:`))?.slice(name.length + 1).trim() || null;
  const set = Number(value('iogpu.wired_limit_mb'));
  return { chip: value('machdep.cpu.brand_string'), gpuBytes: set > 0 ? Math.min(set * 1024 ** 2, totalBytes) : usualGpu(totalBytes) };
}
export function readVmStat(text: string): number | null {
  const page = Number(/page size of (\d+) bytes/.exec(text)?.[1]);
  const pages = ['free', 'inactive', 'speculative', 'purgeable'].map((name) => Number(new RegExp(`^Pages ${name}:\\s+(\\d+)`, 'm').exec(text)?.[1]));
  const sum = pages.reduce((n, p) => n + p, 0) * page;
  return Number.isFinite(sum) ? sum : null;
}
/** What can be said without asking anybody. */
export const plainSpecs = (totalBytes = totalmem()): Specs => ({ chip: null, totalBytes, gpuBytes: usualGpu(totalBytes), availableBytes: null });
export async function readSpecs(): Promise<Specs> {
  const total = totalmem();
  const [sysctl, vm] = await Promise.all([
    capture('/usr/sbin/sysctl', ['machdep.cpu.brand_string', 'iogpu.wired_limit_mb'], { timeoutMs: READ_MS }),
    capture('/usr/bin/vm_stat', [], { timeoutMs: READ_MS }),
  ]);
  return { ...plainSpecs(total), ...readSysctl(sysctl.stdout, total), availableBytes: readVmStat(vm.stdout) };
}

// --- What a start command says ---

/** Split a command the way a shell does, as far as start commands go. What ends a command is a word of its own. */
function words(command: string): string[] {
  const out: string[] = [];
  let word: string | null = null;
  let quote = '';
  for (let i = 0; i < command.length; i++) {
    const c = command[i]!;
    if (quote) {
      if (c === quote) quote = '';
      else if (c === '\\' && quote === '"' && /["\\$`]/.test(command[i + 1] ?? '')) word += command[++i]!;
      else word += c;
    } else if (c === '"' || c === "'") { quote = c; word ??= ''; }
    else if (c === '\\') word = (word ?? '') + (command[++i] ?? '');
    else if (/[\s;&|]/.test(c)) {
      if (word !== null) out.push(word);
      word = null;
      if (!/\s/.test(c) && out.at(-1) !== ';') out.push(';');
    } else word = (word ?? '') + c;
  }
  if (word !== null) out.push(word);
  return out;
}

/** The model file or folder in a start command. Null when it names none, such as one that is downloaded by name. */
export function modelPath(start: string | null, home = homedir()): string | null {
  if (!start) return null;
  const list = words(start);
  // Start commands run from the home folder.
  let folder = home;
  const whole = (given: string): string => {
    const path = given.replace(/^~(?=\/|$)|\$HOME\b|\$\{HOME\}/g, home);
    return isAbsolute(path) ? path : join(folder, path);
  };
  let named: string | null = null;
  let loose: string | null = null;
  /** `python -m` names a program. Only a later -m can be a model. */
  let program = false;
  for (let i = 0; i < list.length; i++) {
    const word = list[i]!;
    const first = i === 0 || list[i - 1] === ';';
    if (word === ';') { program = false; continue; }
    if (first && word === 'cd') { folder = whole(list[++i] ?? '~'); continue; }
    if (/^python[\d.]*$/.test(basename(word))) { program = true; continue; }
    if (word === '-m' && program) { program = false; i++; continue; }
    const next = list[i + 1];
    if ((word === '-m' || word === '--model') && next && next !== ';' && !next.startsWith('-')) { named ??= whole(next); i++; continue; }
    const value = /^--model=(.+)$/s.exec(word)?.[1];
    if (value) named ??= whole(value);
    else if (/\.(gguf|pte)$/i.test(word)) loose ??= whole(word.replace(/^-[\w-]+=/, ''));
  }
  return named ?? loose;
}

/** How many tokens of context a start command asks for. */
export function contextIn(start: string | null): number | null {
  const list = start ? words(start) : [];
  for (const [i, word] of list.entries()) {
    const n = Number(word === '-c' || word === '--ctx-size' ? list[i + 1] : /^--ctx-size=(\d+)$/.exec(word)?.[1]);
    if (n > 0) return n;
  }
  return null;
}

/** The same command for another port. Null when it does not name the port, since a copy would then get in the way of the first. */
export function onPort(start: string, url: string, port: number): string | null {
  const now = new URL(url).port;
  if (!now) return null;
  // Where a port is usually named. Only a command without any of these is searched for the bare number, and then it has to be the only one.
  const named = new RegExp(`((?:^|\\s)(?:--?[\\w-]*port|-p)(?:\\s+|=)["']?|\\b\\w*PORT=["']?|:)${now}(?![\\w.])`, 'g');
  if (named.test(start)) return start.replace(named, (_, before: string) => `${before}${port}`);
  const bare = new RegExp(`(?<=^|[\\s"'])${now}(?=$|[\\s"'])`, 'g');
  return start.match(bare)?.length === 1 ? start.replace(bare, String(port)) : null;
}

// --- What a model needs ---

/** The size on disk of a model file with all its parts, or of a folder. Null when any of it is missing. */
export function sizeOnDisk(path: string | null): number | null {
  if (!path) return null;
  try {
    const file = statSync(path);
    if (file.isDirectory()) {
      let left = 5000;
      const inside = (dir: string): number => readdirSync(dir).reduce((sum, name) => {
        if (--left < 0) throw new Error('This is no model folder.');
        const at = join(dir, name);
        const it = statSync(at);
        return sum + (it.isDirectory() ? inside(at) : it.size);
      }, 0);
      return inside(path) || null;
    }
    const part = /^(.*)-\d{5}-of-(\d{5})\.gguf$/i.exec(basename(path));
    if (!part) return file.size || null;
    let sum = 0;
    for (let n = 1; n <= Number(part[2]); n++) sum += statSync(join(dirname(path), `${part[1]}-${String(n).padStart(5, '0')}-of-${part[2]}${path.slice(-5)}`)).size;
    return sum || null;
  } catch { return null; }
}
export const modelBytes = (start: string | null, home?: string): number | null => sizeOnDisk(modelPath(start, home));

/** What a model takes up once it runs: its weights, its context, and something for the program around it. */
export const needBytes = (size: number, context: number | null): number => Math.ceil(size * 1.1 + 1.5 * GB + size * 0.1 * ((context ?? USUAL_CONTEXT) / 32_768));

// --- What fits ---

/** `need` is null when nobody knows how large it is. */
export interface Sized { id: string; need: number | null }
export interface Plan {
  /** How many can run at once, 1 to 8, after what the user asked for. */
  most: number;
  /** The same without the user's wish. */
  possible: number;
  /** What local models may use together, leaving room for everything else. */
  budget: number;
  /** One plain sentence for the user. */
  why: string;
  need(id: string): number | null;
  /** May these run together? The same one twice is two copies. One alone always may, as there is nothing smaller to try. */
  fits(running: string[]): boolean;
}

export function plan(specs: Specs, models: Sized[], wish = 0): Plan {
  const { totalBytes, gpuBytes } = specs;
  const budget = Math.max(gpuBytes - Math.max(8 * GB, totalBytes * 0.15), 0);
  const needs = new Map(models.map((m) => [m.id, m.need]));
  // One of unknown size could be as large as the whole budget, so nothing goes beside it.
  const need = (id: string): number | null => needs.get(id) ?? null;
  const known = [...needs.values()].filter((n): n is number => n !== null && n > 0);
  const possible = known.length ? Math.min(Math.max(Math.floor(budget / Math.min(...known)), 1), MOST) : 1;
  const most = wish > 0 ? Math.min(Math.round(wish), possible) : possible;
  const mac = `This Mac has ${Math.round(totalBytes / GB)} GB.`;
  const why = most < possible ? `${mac} You chose ${most === 1 ? 'one local model' : `up to ${most} local models`} at a time, and there is room for ${possible}.`
    : !known.length ? `${mac} Rinforzo cannot tell how large your local ${models.length === 1 ? 'model is, so it runs alone' : 'models are, so they run one at a time'}.`
      : most === 1 ? `${mac} One local model at a time leaves enough for your other apps.`
        : `${mac} Up to ${most} local models at once leave enough for your other apps${known.length > 1 ? ', fewer when they are large' : ''}.`;
  return {
    most, possible, budget, why, need,
    fits: (running) => running.length <= 1 || (running.length <= most && running.every((id) => need(id) !== null) && running.reduce((sum, id) => sum + need(id)!, 0) <= budget),
  };
}

/** A server that can be up: how many copies of it there can be, and how many requests each one takes at a time. */
export interface Serving { id: string; copies: number; slots: number }
/** How many jobs can really run at the same time with these. */
export function atOnce(p: Plan, servers: Serving[]): number {
  const up: string[] = [];
  let jobs = 0;
  const each = (s: Serving) => (p.need(s.id) ?? Infinity) / s.slots;
  for (const s of servers.toSorted((a, b) => (each(a) === each(b) ? 0 : each(a) - each(b)))) {
    for (let n = 0; n < s.copies && jobs < p.most && p.fits([...up, s.id]); n++) { up.push(s.id); jobs += s.slots; }
  }
  return Math.min(Math.max(jobs, 1), p.most);
}
