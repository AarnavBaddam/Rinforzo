import { spawn, type ChildProcess } from 'node:child_process';
import { closeSync, existsSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { asJson, type Json } from './adapters/base.ts';
import { dataDir } from './config.ts';
import { ManifestError } from './files.ts';
import { capture } from './proc.ts';
import { OPEN } from './setup.ts';

/** What macOS itself has allowed. Only the user can change these, in System Settings. */
export interface MacStatus {
  /** Is the part that sees and works the screen there at all? */
  helper: boolean;
  /** Null: it could not be found out. */
  accessibility: boolean | null;
  screen: boolean | null;
  disk: boolean | null;
  /** Off now, but on for an earlier version, which macOS took for another app. */
  old: MacPermission[];
  /** One of those is needed to use the screen. */
  stale: boolean;
  /** Is this copy signed so that the next version is the same app to macOS? */
  lasting: boolean;
  /** Which app System Settings lists these under. */
  app: string;
}
export type MacPermission = 'accessibility' | 'screen' | 'disk';

/** The native helper: inside the app, or the one an installed or freshly built app has. */
function helper(): string | null {
  const inApp = 'Contents/Helpers/rinforzo-screen';
  return [process.env.RINFORZO_SCREEN, join(import.meta.dirname, '../../../Helpers/rinforzo-screen'), join(import.meta.dirname, '../dist/Rinforzo.app', inApp), `/Applications/Rinforzo.app/${inApp}`].find((p) => p && existsSync(p)) ?? null;
}

/**
 * Closed to every app without Full Disk Access, and open with it: checked on macOS 27. No Mac has all of them, so there are
 * several. ~/Library/Application Support/com.apple.TCC is not among them: on macOS 27 it does not exist.
 */
const GUARDED = ['~/Library/Mail', '~/Library/Messages', '~/Library/Safari', '~/Library/Cookies', '~/Library/HomeKit', '~/Library/Suggestions', '/Library/Application Support/com.apple.TCC', '/Library/Preferences/com.apple.TimeMachine.plist'];

/** Open a place and close it again, without reading what is in it. The reason when that fails, such as EPERM. */
function tryOpen(path: string): string | null {
  try { closeSync(openSync(path.replace(/^~/, homedir()), 'r')); return null; } catch (e) { return (e as NodeJS.ErrnoException).code ?? 'unknown'; }
}
/** macOS has no question for Full Disk Access, so try the places it guards. Null when they are not there, or do not agree. */
export function diskAccess(places: string[] = GUARDED, open: (path: string) => string | null = tryOpen): boolean | null {
  const answers = places.map(open);
  const opened = answers.includes(null);
  const refused = answers.some((a) => a === 'EPERM' || a === 'EACCES');
  return opened === refused ? null : opened;
}

/**
 * macOS ties a permission to how the app is signed, not to its name. `worked` holds the signature each was last on for: off
 * now with another signature means that the entry in System Settings is for an earlier version.
 */
function remember(now: Record<MacPermission, boolean | null>, signed: string): MacPermission[] {
  const file = join(dataDir(), 'mac.json');
  let worked: Json = {};
  try { worked = asJson(asJson(JSON.parse(readFileSync(file, 'utf8'))).worked); } catch { /* the first time */ }
  const before = JSON.stringify(worked);
  const old: MacPermission[] = [];
  for (const what of ['accessibility', 'screen', 'disk'] as const) {
    if (now[what]) worked[what] = signed;
    // Turned off by the user, for this same app.
    else if (now[what] === false && worked[what] === signed) delete worked[what];
    else if (now[what] === false && worked[what]) old.push(what);
  }
  if (JSON.stringify(worked) !== before) try { writeFileSync(file, JSON.stringify({ worked }), { mode: 0o600 }); } catch { /* only the hint is lost */ }
  return old;
}

export async function macStatus(places?: string[]): Promise<MacStatus> {
  const bin = helper();
  let may: Json = {};
  // A new process each time: one that is running keeps the answer it started with.
  if (bin) try { may = asJson(JSON.parse((await capture(bin, ['status'], { timeoutMs: 8000 })).stdout)); } catch { /* could not tell */ }
  const known = (x: unknown) => (typeof x === 'boolean' ? x : null);
  const now = { accessibility: known(may.accessibility), screen: known(may.screen), disk: diskAccess(places) };
  // The app says how it is signed. Started from a terminal, it is the terminal that macOS asks about.
  const signed = process.env.RINFORZO_SIGNED ?? '';
  const old = signed ? remember(now, signed) : [];
  return {
    helper: bin !== null, ...now, old, stale: old.some((what) => what !== 'disk'), lasting: Boolean(signed) && !signed.startsWith('cdhash'),
    app: process.env.RINFORZO_APP ? 'Rinforzo' : 'the app you started Rinforzo from, such as Terminal',
  };
}

const PANES: Record<MacPermission, string> = { accessibility: 'Privacy_Accessibility', screen: 'Privacy_ScreenCapture', disk: 'Privacy_AllFiles' };
/** Have macOS ask the user, and open the page where they can allow it. */
export async function requestPermission(what: MacPermission): Promise<void> {
  const bin = helper();
  if (what !== 'disk' && bin) await capture(bin, ['request', what], { timeoutMs: 8000 });
  await capture(OPEN, [`x-apple.systempreferences:com.apple.settings.PrivacySecurity.extension?${PANES[what]}`]);
}

export interface Seen { ok: boolean; text: string; label: string; picture: Buffer | null; note: string }
/** `most`: characters of text in one look. `port`: Rinforzo's own, whose page no agent may use. */
interface User { id: string; name: string; color: string; most: number; port: number; stopped: () => void }

/** The user's screen, mouse and keyboard. One agent has them at a time, until its task is over. */
export class Screen {
  private child: ChildProcess | null = null;
  private user: User | null = null;
  private next = 0;
  private waiting = new Map<number, (answer: Json) => void>();

  private ask(request: Json): Promise<Json> {
    const { child } = this;
    if (!child) return Promise.resolve({ ok: false, text: 'The screen is no longer yours to use.' });
    const id = ++this.next;
    return new Promise((resolve) => { this.waiting.set(id, resolve); child.stdin!.write(`${JSON.stringify({ id, ...request })}\n`); });
  }

  private async take(user: User): Promise<void> {
    if (this.user?.id === user.id && this.child) return;
    if (this.user) throw new ManifestError(`${this.user.name} is using the screen, and only one agent can at a time. Do something else first, and try again later.`);
    const bin = helper();
    if (!bin) throw new ManifestError('Using the screen needs the Rinforzo app. The user can open it, and then try again.');
    this.user = user;
    const child = spawn(bin, [], { stdio: ['pipe', 'pipe', 'ignore'] });
    this.child = child;
    child.stdin.on('error', () => {});
    createInterface({ input: child.stdout }).on('line', (line) => {
      let m: Json = {};
      try { m = asJson(JSON.parse(line)); } catch { return; }
      if (m.event === 'stopped') { user.stopped(); return; }
      this.waiting.get(m.id)?.(m);
      this.waiting.delete(m.id);
    });
    const gone = () => { if (this.child === child) this.drop('The part of Rinforzo that uses the screen has stopped.'); };
    child.once('error', gone);
    child.once('exit', gone);
    const { ok, text } = await this.ask({ do: 'begin', name: user.name, color: user.color, most: user.most, port: user.port });
    if (!ok) { this.release(user.id); throw new ManifestError(text); }
  }
  private drop(why: string): void {
    this.child = null;
    this.user = null;
    for (const answer of this.waiting.values()) answer({ ok: false, text: why });
    this.waiting.clear();
  }

  async use(user: User, request: { do: 'look'; app?: string } | { do: 'act'; steps: string[] }, signal: AbortSignal): Promise<Seen> {
    signal.throwIfAborted();
    // Stopping the task takes its hands off at once, also halfway through a step.
    const quit = () => this.release(user.id);
    signal.addEventListener('abort', quit, { once: true });
    try {
      await this.take(user);
      const { ok, text, label, image, note } = await this.ask(request);
      return { ok: ok === true, text: String(text ?? ''), label: String(label ?? ''), note: String(note ?? ''), picture: image ? Buffer.from(image, 'base64') : null };
    } finally { signal.removeEventListener('abort', quit); }
  }
  /** Give the screen back. The helper goes when its input closes, and what it drew goes with it. */
  release(id: string): void {
    if (this.user?.id !== id) return;
    const { child } = this;
    this.drop('Stopped.');
    child?.stdin?.end();
    setTimeout(() => child?.kill('SIGKILL'), 400).unref();
  }
  /** Take it from whoever has it. */
  clear(): void { if (this.user) this.release(this.user.id); }
}
