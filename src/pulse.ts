import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { dataDir, type Config } from './config.ts';
import { TERMINAL, type TaskView } from './types.ts';

/**
 * Anonymous counts for the developer, only from users who said yes (`config.share`), and feedback they write themselves.
 *
 * What makes them anonymous: there is no id of any kind, so two days of one user cannot be put together. To count people all
 * the same, a day says of itself whether it is the first one shared this week or this month. Nothing about the user's work is
 * in it: no text, names, paths or models. FEATURES is a closed list, and the store refuses anything that is not on it.
 */
export const FEATURES = [
  'claude', 'codex', 'local', 'team', 'write', 'app', 'full', 'screen', 'apply', 'discard', 'queue', 'steer', 'git', 'resets', 'phone', 'bench', 'usage', 'find_models',
] as const;
export type Feature = (typeof FEATURES)[number];
export const AREAS = ['setup', 'team', 'claude', 'codex', 'local', 'code', 'full', 'screen', 'browser', 'usage', 'phone', 'speed', 'other'] as const;
export const KINDS = ['broken', 'annoying', 'idea'] as const;

/** Where they go. Empty turns all of it off, also in the settings. */
const HOME = 'https://firestore.googleapis.com/v1/projects/quiet-counts-2612/databases/(default)/documents';
export const pulseUrl = (): string => process.env.RINFORZO_PULSE ?? HOME;

export interface Day {
  v: 1;
  day: string;
  app: string;
  macos: string;
  /** The first day ever shared from this Mac. It is sent at once, without counts, so that somebody who stops after a day is seen too. */
  first: boolean;
  week: boolean;
  month: boolean;
  runs: number; done: number; failed: number; stopped: number; limited: number;
  used: Partial<Record<Feature, number>>;
}
interface Kept { day: string; counts: Pick<Day, 'runs' | 'done' | 'failed' | 'stopped' | 'limited' | 'used'>; waiting: Day[]; week: string; month: string; greeted: boolean }

const MOST = 999;
const dayOf = (at: number) => { const d = new Date(at); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
/** The Monday of that week. */
const weekOf = (day: string) => { const d = new Date(`${day}T12:00:00Z`); d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7)); return d.toISOString().slice(0, 10); };
const none = (): Kept['counts'] => ({ runs: 0, done: 0, failed: 0, stopped: 0, limited: 0, used: {} });
let system = '';
/** Only the main number: the rest would say more than is needed. */
const macos = () => (system ||= execFileSync('/usr/bin/sw_vers', ['-productVersion'], { encoding: 'utf8' }).split('.')[0]!.trim());

/** Firestore's way of writing a value down. */
function field(v: unknown): unknown {
  if (typeof v === 'boolean') return { booleanValue: v };
  if (typeof v === 'number') return { integerValue: String(v) };
  if (typeof v === 'string') return { stringValue: v };
  return { mapValue: { fields: Object.fromEntries(Object.entries(v as object).map(([k, x]) => [k, field(x)])) } };
}

/** The requests of the page that show a feature being used. Reading a page only counts for the Usage page. */
const ROUTES: [Feature, string, RegExp][] = [
  ['queue', 'POST', /^\/api\/queue$/], ['steer', 'POST', /^\/api\/queue\/\w+\/now$/], ['git', 'POST', /^\/api\/git\/[^/]+\/(commit|push|pull|switch|branch|merge)/],
  ['resets', 'POST', /^\/api\/limits\/codex\/reset$/], ['bench', 'POST', /^\/api\/bench$/], ['apply', 'POST', /^\/api\/tasks\/\w+\/apply$/], ['discard', 'POST', /^\/api\/tasks\/\w+\/discard$/],
  ['usage', 'GET', /^\/api\/usage$/], ['find_models', 'POST', /^\/api\/local\/find$/],
];

export class Pulse {
  private config: () => Config;
  private version: string;
  private now: () => number;
  private kept: Kept | null = null;
  private seen = new Set<string>();
  private sending = false;
  private timer: NodeJS.Timeout;

  constructor(o: { config: () => Config; version: string; now?: () => number }) {
    this.config = o.config;
    this.version = o.version;
    this.now = o.now ?? Date.now;
    this.timer = setInterval(() => void this.send(), 60 * 60_000);
    this.timer.unref();
  }
  private get file() { return join(dataDir(), 'pulse.json'); }
  get on(): boolean { return this.config().share && pulseUrl() !== ''; }

  private load(): Kept {
    if (!this.kept) {
      const fresh: Kept = { day: dayOf(this.now()), counts: none(), waiting: [], week: '', month: '', greeted: false };
      try { this.kept = { ...fresh, ...JSON.parse(readFileSync(this.file, 'utf8')) as Partial<Kept> }; } catch { this.kept = fresh; }
    }
    return this.kept;
  }
  private save(): void {
    writeFileSync(`${this.file}.tmp`, JSON.stringify(this.kept), { mode: 0o600 });
    renameSync(`${this.file}.tmp`, this.file);
  }
  private about(day: string, first: boolean): Pick<Day, 'v' | 'day' | 'app' | 'macos' | 'first'> { return { v: 1, day, app: this.version, macos: macos(), first }; }

  /** Close the day when it is over, so that its counts can go out. */
  private turn(): Kept {
    const kept = this.load();
    const today = dayOf(this.now());
    if (!kept.greeted) { kept.greeted = true; kept.waiting.push({ ...this.about(today, true), week: false, month: false, ...none() }); }
    if (kept.day !== today) {
      const { counts, day } = kept;
      // A day without any work or clicks tells nothing, so it is not sent.
      if (counts.runs || Object.keys(counts.used).length) {
        const [week, month] = [weekOf(day), day.slice(0, 7)];
        kept.waiting.push({ ...this.about(day, false), week: week !== kept.week, month: month !== kept.month, ...counts });
        Object.assign(kept, { week, month });
      }
      Object.assign(kept, { day: today, counts: none(), waiting: kept.waiting.slice(-14) });
    }
    return kept;
  }
  private use(kept: Kept, feature: Feature): void { kept.counts.used[feature] = Math.min((kept.counts.used[feature] ?? 0) + 1, MOST); }

  /** The user did something on the page. */
  route(method: string, path: string): void {
    if (!this.on) return;
    const found = ROUTES.find(([, m, p]) => m === method && p.test(path));
    if (!found) return;
    this.use(this.turn(), found[0]);
    this.save();
  }
  /** A message to the agents is over. `tasks` is the run with everything it handed out. */
  run(root: TaskView, tasks: TaskView[]): void {
    if (!this.on || root.parentId || !TERMINAL.includes(root.state) || this.seen.has(root.id)) return;
    this.seen.add(root.id);
    const kept = this.turn();
    const { counts } = kept;
    counts.runs = Math.min(counts.runs + 1, MOST);
    const end = root.result?.limit ? 'limited' : root.state === 'completed' ? 'done' : root.state === 'cancelled' ? 'stopped' : 'failed';
    counts[end] = Math.min(counts[end] + 1, MOST);
    const { permissions: may } = root;
    const used: Feature[] = [...new Set(tasks.map((t) => t.agent))];
    if (tasks.length > 1) used.push('team');
    for (const p of ['write', 'app', 'full', 'screen'] as const) if (may[p]) used.push(p);
    if (root.phone) used.push('phone');
    for (const feature of used) this.use(kept, feature);
    this.save();
  }
  /** What would go out for today, exactly as it is, for the user to look at. */
  preview(): Day {
    const { counts, day, week, month } = this.on ? this.turn() : { counts: none(), day: dayOf(this.now()), week: '', month: '' };
    return { ...this.about(day, false), week: weekOf(day) !== week, month: day.slice(0, 7) !== month, ...counts };
  }
  /** Say yes or no. A no also throws away what had not been sent. */
  changed(): void {
    if (this.on) { this.turn(); this.save(); void this.send(); return; }
    this.kept = null;
    if (existsSync(this.file)) rmSync(this.file);
  }
  async send(): Promise<void> {
    if (!this.on || this.sending) return;
    this.sending = true;
    try {
      const kept = this.turn();
      this.save();
      while (this.on && kept.waiting.length) {
        const status = await this.post('days', kept.waiting[0]!);
        // Kept for later when the store cannot be reached. One that is refused would be refused again.
        if (status === null || status >= 500 || status === 429) break;
        kept.waiting.shift();
        if (this.kept === kept) this.save();
      }
    } finally { this.sending = false; }
  }
  /** Words the user wrote and sent with a button. This needs no other yes, and nothing is added but the two versions. */
  async feedback(o: { area?: unknown; kind?: unknown; text?: unknown }): Promise<void> {
    if (!pulseUrl()) throw new Error('This version cannot send feedback. Open an issue on GitHub instead.');
    const text = String(o.text ?? '').trim();
    if (!text) throw new Error('Write something first.');
    if (text.length > 2000) throw new Error('That is too long. Keep it under 2,000 characters.');
    if (!(AREAS as readonly unknown[]).includes(o.area) || !(KINDS as readonly unknown[]).includes(o.kind)) throw new Error('Choose what it is about.');
    const status = await this.post('feedback', { v: 1, day: dayOf(this.now()), app: this.version, macos: macos(), area: o.area, kind: o.kind, text });
    if (status !== 200) throw new Error('That could not be sent. Check your connection, or open an issue on GitHub.');
  }
  private async post(where: 'days' | 'feedback', body: object): Promise<number | null> {
    try {
      const fields = (field(body) as { mapValue: { fields: unknown } }).mapValue.fields;
      const r = await fetch(`${pulseUrl()}/${where}`, { method: 'POST', headers: { 'content-type': 'application/json', 'user-agent': 'Rinforzo' }, body: JSON.stringify({ fields }), signal: AbortSignal.timeout(10_000) });
      await r.body?.cancel();
      return r.status;
    } catch { return null; }
  }
  close(): void { clearInterval(this.timer); }
}
