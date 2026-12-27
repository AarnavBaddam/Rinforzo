import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { asJson, clip, type Json } from './adapters/base.ts';
import { claudeKey, codexKey, emptyDir, type Config } from './config.ts';
import { capture, childEnv } from './proc.ts';
import { randomUUID } from 'node:crypto';
import { AGENTS, type AgentId, type AgentLimits, type LimitWindow } from './types.ts';

export type CodexCall = string | { method: string; params?: Json };
/** Put questions to Codex's own app server. It answers them without using any tokens. */
export function askCodex(bin: string, methods: CodexCall[], timeoutMs = 15_000): Promise<Json[]> {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, ['app-server'], { cwd: emptyDir(), env: childEnv(), stdio: ['pipe', 'pipe', 'ignore'] });
    const answers = new Map<number, Json>();
    const end = (error?: Error) => {
      clearTimeout(timer);
      child.kill();
      if (error) reject(error); else resolve(methods.map((_, i) => answers.get(i + 1)!));
    };
    const timer = setTimeout(() => end(new Error('Codex did not answer in time.')), timeoutMs);
    const send = (message: Json) => child.stdin.write(`${JSON.stringify(message)}\n`);
    child.stdin.on('error', () => {});
    child.once('error', (cause) => end((cause as NodeJS.ErrnoException).code === 'ENOENT' ? new Error('Codex is not installed.') : cause));
    child.once('exit', () => end(new Error('Codex stopped before it answered.')));
    createInterface({ input: child.stdout }).on('line', (line) => {
      let m: Json;
      try { m = asJson(JSON.parse(line)); } catch { return; }
      if (m.id === 0) {
        send({ method: 'initialized' });
        methods.forEach((call, i) => send(typeof call === 'string' ? { id: i + 1, method: call, params: {} } : { id: i + 1, method: call.method, params: call.params ?? {} }));
      } else if (typeof m.id === 'number' && ('result' in m || 'error' in m)) {
        answers.set(m.id, m.error ? { error: clip(asJson(m.error).message), code: asJson(m.error).code } : asJson(m.result));
        if (answers.size === methods.length) end();
      }
    });
    send({ id: 0, method: 'initialize', params: { clientInfo: { name: 'rinforzo', title: 'Rinforzo', version: '1' } } });
  });
}

const lists = new Map<string, Promise<{ id: string; name: string; note: string; standard: boolean }[]>>();
/** The models the user's Codex offers. Asked for once. */
export function codexModels(bin: string): Promise<{ id: string; name: string; note: string; standard: boolean }[]> {
  if (!lists.has(bin)) {
    const list = askCodex(bin, ['model/list']).then(([answer]) => {
      if (!Array.isArray(answer!.data)) throw new Error('no list');
      return answer!.data.map(asJson).filter((m) => m.hidden !== true).map((m) => ({ id: String(m.model ?? m.id), name: String(m.displayName ?? m.id).replaceAll('-', ' ').replace('GPT ', 'GPT-'), note: clip(m.description, 80), standard: m.isDefault === true }));
    });
    lists.set(bin, list);
    list.catch(() => lists.delete(bin));
  }
  return lists.get(bin)!.catch(() => []);
}

const span = (minutes: number): string => (minutes === 10_080 ? 'Week' : minutes >= 1440 ? `${Math.round(minutes / 1440)} days` : `${Math.round(minutes / 60)} hours`);

async function codexLimits(bin: string): Promise<Omit<AgentLimits, 'agent' | 'at' | 'clearedAt'>> {
  const [answer] = await askCodex(bin, ['account/rateLimits/read']);
  if (answer!.error) return { plan: null, windows: [], note: /auth|sign|log ?in/i.test(answer!.error) ? 'Codex is not signed in.' : answer!.error, resets: null };
  const limits = asJson(answer!.rateLimits);
  const windows = ['primary', 'secondary'].flatMap((id): LimitWindow[] => {
    const w = asJson(limits[id]);
    if (typeof w.usedPercent !== 'number') return [];
    const minutes = Number(w.windowDurationMins) || null;
    return [{ id, label: minutes ? span(minutes) : 'Limit', used: w.usedPercent / 100, minutes, resetsAt: Number(w.resetsAt) * 1000 || null }];
  });
  const plan = typeof limits.planType === 'string' ? `ChatGPT ${limits.planType.replace(/^./, (c: string) => c.toUpperCase())}` : null;
  return { plan, windows, note: windows.length ? null : 'Codex reports no limits for this account.', resets: resetCredits(asJson(answer!.rateLimitResetCredits)) };
}

export type ResetCredits = NonNullable<AgentLimits['resets']>;
/** rateLimitResetCredits, or null when anything is missing or of the wrong type. Never throws. */
export function resetCredits(raw: unknown): ResetCredits | null {
  if (!raw || typeof raw !== 'object') return null;
  const count = (raw as Json).availableCount;
  if (typeof count !== 'number' || !Number.isInteger(count) || count < 0) return null;
  const credits = (raw as Json).credits;
  if (credits === null || credits === undefined) return { count, list: [] };
  if (!Array.isArray(credits)) return { count, list: [] };
  const list = credits.flatMap((c) => {
    const item = asJson(c);
    if (item.status !== 'available' || typeof item.id !== 'string' || !item.id) return [];
    return [{ id: item.id, title: typeof item.title === 'string' ? item.title : null, about: typeof item.description === 'string' ? item.description : null, expiresAt: typeof item.expiresAt === 'number' ? item.expiresAt * 1000 : null }];
  });
  list.sort((a, b) => (a.expiresAt ?? Infinity) - (b.expiresAt ?? Infinity));
  return { count, list };
}

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
/** "Dec 25 at 6:30pm", or "6:30pm" for a time within a day. Claude Code writes it in this Mac's own time zone. */
export function resetTime(text: string, now: number): number | null {
  const m = /^(?:([a-z]{3})[a-z]* (\d{1,2})(?:,? at |, ?| ))?(\d{1,2})(?::(\d\d))? ?([ap])m/i.exec(text.trim());
  if (!m) return null;
  const at = new Date(now);
  if (m[1]) at.setMonth(MONTHS.indexOf(m[1].toLowerCase()), Number(m[2]));
  at.setHours((Number(m[3]) % 12) + (m[5]!.toLowerCase() === 'p' ? 12 : 0), Number(m[4] ?? 0), 0, 0);
  // It lies ahead: past New Year for a date that seems long gone, tomorrow for an hour that is over.
  if (at.getTime() < now - 60_000) if (m[1]) at.setFullYear(at.getFullYear() + 1); else at.setDate(at.getDate() + 1);
  return at.getTime();
}

const LIMIT = /\byou(?:['’]ve| have) (?:hit|reached) (?:your|the) (?:[\w-]+ ){0,3}limit\b|\b(?:plan|usage|session|weekly) limit (?:has been )?(?:reached|exceeded|hit)\b|\bquota exceeded\b|\bbilling hard limit\b/i;
/** Did a plan's limit cause this error, and when does the error say it resets? Null when it was something else. */
export function limitIn(error: string | null, now: number): { resetsAt: number | null } | null {
  if (!error || !LIMIT.test(error)) return null;
  // Claude Code: "resets 11:30pm (America/Chicago)". Codex: "try again at Dec 30th, 2026 3:05 PM", or "in 2 days 3 hours".
  const at = /\b(?:resets|try again)(?: at| on)? (?!in\b)([^.·]+)/i.exec(error)?.[1];
  const known = at && resetTime(at.replace(/(\d)(?:st|nd|rd|th)\b/i, '$1').replace(/, 20\d\d/, ''), now);
  if (known) return { resetsAt: known };
  const wait = /\b(?:resets|try again) in ([^.·]+)/i.exec(error)?.[1] ?? '';
  const ms = [...wait.matchAll(/(\d+) ?(d|h|m)/gi)].reduce((sum, [, n, unit]) => sum + Number(n) * { d: 86_400_000, h: 3_600_000, m: 60_000 }[unit!.toLowerCase() as 'd' | 'h' | 'm'], 0);
  return { resetsAt: ms ? now + ms : null };
}

const CLAUDE_WINDOWS: Record<string, [label: string, minutes: number]> = { five_hour: ['5 hours', 300], seven_day: ['Week', 10_080], seven_day_opus: ['Week, Opus', 10_080], seven_day_sonnet: ['Week, Sonnet', 10_080] };
/** What Claude Code's own /usage says, line by line. */
export function readClaudeUsage(text: string, now: number): LimitWindow[] {
  return text.split('\n').flatMap((line): LimitWindow[] => {
    const m = /^\s*Current (session|week)(?: \(([^)]+)\))?:\s*(\d+(?:\.\d+)?)% used(?:.*?\bresets (.+))?/i.exec(line);
    if (!m) return [];
    const only = m[2] && !/^all/i.test(m[2]) ? m[2] : null;
    const id = /session/i.test(m[1]!) ? 'five_hour' : only ? `seven_day_${only.toLowerCase().replace(/ only$/, '').replace(/\W+/g, '_')}` : 'seven_day';
    const [label, minutes] = CLAUDE_WINDOWS[id] ?? [`Week, ${only}`, 10_080];
    return [{ id, label, used: Number(m[3]) / 100, minutes, resetsAt: m[4] ? resetTime(m[4], now) : null }];
  });
}
async function claudeLimits(bin: string): Promise<Omit<AgentLimits, 'agent' | 'at' | 'clearedAt'>> {
  const { code, stdout, stderr } = await capture(bin, ['-p', '/usage', '--output-format', 'json', '--no-session-persistence', '--setting-sources', '', '--strict-mcp-config'], { cwd: emptyDir(), timeoutMs: 20_000 });
  if (code === 127) return { plan: null, windows: [], note: 'Claude Code is not installed.', resets: null };
  let text = '';
  try { text = String(asJson(JSON.parse(stdout)).result ?? ''); } catch { text = stderr; }
  const windows = readClaudeUsage(text, Date.now());
  return { plan: null, windows, note: windows.length ? null : /log ?in|sign|auth/i.test(text) ? 'Claude Code is not signed in.' : 'Claude Code reports no limits for this account.', resets: null };
}

/** How much of the user's plans is left. Each program reports its own, and neither spends tokens on it. */
export class Limits {
  private held = new Map<AgentId, AgentLimits>();
  private cleared = new Map<AgentId, number>();
  private fullSeen = new Map<AgentId, Map<string, number>>(); // window id -> reset time
  private consuming: Promise<string> | null = null;
  private keys = new Map<string, string>();
  private reading: Promise<void> | null = null;
  private readAt = 0;
  private config: () => Config;
  private changed: () => void;
  private consumeTimeoutMs: number;
  constructor(o: { config: () => Config; changed: () => void; consumeTimeoutMs?: number }) { this.config = o.config; this.changed = o.changed; this.consumeTimeoutMs = o.consumeTimeoutMs ?? 30_000; }

  list(): AgentLimits[] { return AGENTS.flatMap((a) => { const held = this.held.get(a); return held ? [{ ...held, clearedAt: this.clearedAt(a) }] : []; }); }

  /** Ask again, unless that was done less than `olderThanMs` ago. */
  read(olderThanMs = 0): Promise<void> {
    if (this.reading) return this.reading;
    if (Date.now() - this.readAt < olderThanMs) return Promise.resolve();
    this.reading = (async () => {
      const { claude, codex } = this.config();
      const billed = async (key: Promise<Record<string, string>>) => Object.keys(await key).length > 0;
      const one = async (agent: AgentId, ask: () => Promise<Omit<AgentLimits, 'agent' | 'at' | 'clearedAt'>>, key: Promise<Record<string, string>>) => {
        try {
          const found = (await billed(key)) ? { plan: null, windows: [], note: 'You use an API key, which is billed by use and has no plan limits.', resets: null } : await ask();
          this.noteWindows(agent, found.windows);
          this.held.set(agent, { agent, at: Date.now(), ...found, clearedAt: this.clearedAt(agent) });
        } catch (error) {
          // The last known numbers are better than none. Their age is shown with them.
          const old = this.held.get(agent);
          this.held.set(agent, old?.windows.length ? old : { agent, plan: null, windows: [], note: (error as Error).message, at: Date.now(), resets: null, clearedAt: this.clearedAt(agent) });
        }
        this.changed();
      };
      await Promise.all([one('claude', () => claudeLimits(claude.bin), claudeKey()), one('codex', () => codexLimits(codex.bin), codexKey())]);
      this.readAt = Date.now();
    })().finally(() => { this.reading = null; });
    return this.reading;
  }

  /** A limit that was used up and is now below full cleared early. */
  private noteWindows(agent: AgentId, windows: LimitWindow[]): void {
    const old = this.held.get(agent);
    if (!old) { this.fullSeen.set(agent, new Map(windows.flatMap((w) => (w.used >= 1 && w.resetsAt && w.resetsAt > Date.now() ? [[w.id, w.resetsAt] as const] : [])))); return; }
    const now = Date.now();
    const kept = this.fullSeen.get(agent) ?? new Map<string, number>();
    for (const [id, at] of kept) if (at <= now) kept.delete(id); // ended in the normal way
    const merged = [...old.windows.map((x) => windows.find((w) => w.id === x.id) ?? x), ...windows.filter((w) => !old.windows.some((x) => x.id === w.id))];
    let tookOut = 0;
    for (const [id] of kept) if ((merged.find((w) => w.id === id)?.used ?? 1) <= 0.9) { kept.delete(id); tookOut++; }
    if (tookOut && kept.size === 0) this.cleared.set(agent, now);
    for (const w of merged) if (w.used >= 1 && w.resetsAt && w.resetsAt > now) kept.set(w.id, w.resetsAt);
    this.fullSeen.set(agent, kept);
  }

  /** When a plan's limit cleared early, or null when it has not. */
  clearedAt(agent: AgentId): number | null { return this.cleared.get(agent) ?? null; }

  /** Use one saved Codex reset. Returns the outcome, or throws a message for the user. */
  async consumeReset(creditId?: string): Promise<string> {
    if (this.consuming) return this.consuming;
    this.consuming = this.runConsume(creditId).finally(() => { this.consuming = null; });
    return this.consuming;
  }

  private async runConsume(creditId?: string): Promise<string> {
    const { codex } = this.config();
    if (Object.keys(await codexKey()).length > 0) throw new Error('Saved resets need a ChatGPT sign-in. You use an OpenAI API key, which has no plan resets.');
    const known = this.held.get('codex')?.resets?.list ?? [];
    let id: string | undefined;
    if (creditId) {
      if (!known.some((c) => c.id === creditId)) throw new Error('That reset is no longer saved on this account. It was used already, or it has expired.');
      id = creditId;
    } else if (known.length) id = known[0]!.id;
    const keyFor = id ?? '';
    let key = this.keys.get(keyFor);
    if (!key) this.keys.set(keyFor, key = randomUUID());
    let answer: Json;
    try {
      [answer] = await askCodex(codex.bin, [{ method: 'account/rateLimitResetCredit/consume', params: { idempotencyKey: key, ...(id ? { creditId: id } : {}) } }], this.consumeTimeoutMs);
    } catch (error) {
      // No clear outcome: keep the key for the next try with this credit. Only a missing install is certain.
      if (error instanceof Error && /not installed/.test(error.message)) throw error;
      void this.read();
      throw new Error('Codex did not answer, so it is not certain that the reset was used. Look at your limits before you try again.');
    }
    if (answer!.error) {
      if (answer!.code === -32601 || /unknown variant|method not found/i.test(String(answer!.error))) throw new Error('This version of Codex cannot use a reset from here. Update Codex, or use it in the ChatGPT app under Settings, Usage & billing.');
      void this.read();
      throw new Error(String(answer!.error));
    }
    const outcome = typeof answer!.outcome === 'string' ? answer!.outcome : '';
    if (outcome === 'reset' || outcome === 'alreadyRedeemed') {
      this.keys.delete(keyFor);
      this.fullSeen.delete('codex');
      this.cleared.set('codex', Date.now());
      await this.reading?.catch(() => {});
      await this.read().catch(() => {});
      return outcome;
    }
    if (outcome === 'nothingToReset' || outcome === 'noCredit') {
      this.keys.delete(keyFor);
      throw new Error(outcome === 'nothingToReset' ? 'Codex found nothing to reset, so your reset was not used. One can be used when less than 80% of a limit is left, or in the last 48 hours before the reset expires.' : 'There is no saved reset on this account any more.');
    }
    // Not one of the four: not clear either, so keep the key.
    void this.read();
    throw new Error(`Codex answered “${outcome}”, so it is not certain that the reset was used. Look at your limits before you try again.`);
  }

  /** When an agent that has used up its plan can answer again. Null when it is not known to be used up. */
  resetsAt(agent: AgentId): number | null {
    const full = (this.held.get(agent)?.windows ?? []).flatMap((w) => (w.used >= 1 && w.resetsAt && w.resetsAt > Date.now() ? [w.resetsAt] : []));
    return full.length ? Math.max(...full) : null;
  }

  /** An agent at work reported these. */
  heard(agent: AgentId, windows: LimitWindow[]): void {
    const old = this.held.get(agent);
    this.noteWindows(agent, windows);
    const named = windows.map((w) => ({ ...w, label: CLAUDE_WINDOWS[w.id]?.[0] ?? w.label, minutes: CLAUDE_WINDOWS[w.id]?.[1] ?? w.minutes }));
    const rest = (old?.windows ?? []).filter((w) => !named.some((x) => x.id === w.id));
    this.held.set(agent, { agent, plan: old?.plan ?? null, note: null, at: Date.now(), resets: old?.resets ?? null, clearedAt: this.clearedAt(agent), windows: [...named.filter((w) => CLAUDE_WINDOWS[w.id]), ...rest].sort((a, b) => (a.minutes ?? 0) - (b.minutes ?? 0)) });
    this.changed();
  }
}
