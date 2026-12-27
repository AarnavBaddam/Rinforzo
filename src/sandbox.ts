import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { mkdirSync, realpathSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { delimiter, join } from 'node:path';
import { killGroup } from './proc.ts';

/**
 * What a command may touch, in macOS's own sandbox language. Everything starts out refused.
 * - Read: the system, installed toolchains and the project. Nothing else in the home folder, and no secrets.
 * - Write: the agent's worktree and a private temp folder. Never git's own files: a changed hook
 *   or config there would run later, outside this sandbox.
 * - Network: this Mac only, and not Rinforzo, or an agent could approve its own requests.
 * - No other apps: `open`, AppleScript and launchd are all refused with the rest.
 */
const PROFILE = `(version 1)
(deny default)
(allow process-exec process-fork)
(allow process-info* signal (target same-sandbox))
(allow sysctl-read)
(allow sysctl-write (sysctl-name "kern.grade_cputype"))
(allow ipc-posix-sem pseudo-tty)
(allow mach-lookup (global-name "com.apple.system.opendirectoryd.libinfo") (global-name "com.apple.PowerManagement.control")
  (global-name "com.apple.FSEvents") (global-name "com.apple.system.notification_center") (global-name "com.apple.logd") (global-name "com.apple.bsd.dirhelper"))
(allow file-read*)
(deny file-read-data (subpath "/Users") (subpath "/Volumes") (subpath (param "HOME")))
(allow file-read-data TOOLCHAINS (subpath (param "GIT")) (subpath (param "TREE")) (subpath (param "TMP")))
(deny file-read-data (regex #"/\\.(ssh|aws|gnupg)(/|$)" #"/keyrings(/|$)" #"/auth\\.json$" #"/\\.(netrc|npmrc|pypirc)$"))
(deny file-read-data (require-all (regex #"/\\.env(\\.[^/]*)?$") (require-not (regex #"/\\.env\\.(example|sample|template|dist)$"))))
(allow file-write* (subpath (param "TMP")) (literal "/dev/null") (literal "/dev/zero") (literal "/dev/tty") (literal "/dev/ptmx") (regex #"^/dev/ttys[0-9]+$"))
(allow file-ioctl (literal "/dev/ptmx") (literal "/dev/tty") (regex #"^/dev/ttys[0-9]+$"))
WRITE
(allow network-bind network-inbound (local ip "*:*") (local unix-socket (subpath (param "TMP"))))
(allow network-outbound (remote ip "localhost:*") (remote unix-socket (subpath (param "TMP"))))
PORTS
`;
const TOOLCHAINS = ['.local', '.nvm', '.fnm', '.volta', '.asdf', '.bun', '.deno', '.cargo', '.rustup', '.pyenv', '.rbenv', '.rvm', '.gem', '.sdkman', '.swiftpm', 'go', 'Library/pnpm', 'Library/Python', 'Library/Developer/Toolchains'];

export interface Shell {
  /** Where commands start. */
  cwd: string;
  /** The whole worktree or project, which `cwd` is in. */
  tree: string;
  /** The repository's shared git folder, which a worktree needs to read. */
  gitDir: string | null;
  write: boolean;
  tmp: string;
  /** Rinforzo's own port, which commands may not reach. */
  port: number;
  /** The same for the one its phones come in at. */
  phonePort?: number;
}

let xcode: string | null | undefined;
/** Xcode's real tools. The stand-ins in /usr/bin look them up again each time, which the sandbox slows down. */
function xcodeBin(): string | null {
  if (xcode === undefined) {
    const found = spawnSync('/usr/bin/xcode-select', ['-p'], { encoding: 'utf8' });
    xcode = found.status === 0 ? join(found.stdout.trim(), 'usr/bin') : null;
  }
  return xcode;
}

/** A clean environment: Rinforzo's own may hold keys that a command has no business seeing. */
function environment(shell: Shell, sandboxed: boolean): Record<string, string> {
  const home = homedir();
  const mine = (process.env.PATH ?? '').split(delimiter).filter((p) => p.startsWith('/') && !p.includes('/.claude/'));
  const path = [join(home, '.local/bin'), '/opt/homebrew/bin', '/usr/local/bin', ...mine.filter((p) => !/^\/(usr\/)?s?bin$/.test(p)), xcodeBin(), '/usr/bin', '/bin', '/usr/sbin', '/sbin'];
  return {
    PATH: [...new Set(path.filter((p): p is string => p !== null))].join(delimiter), HOME: home, USER: userInfo().username, LOGNAME: userInfo().username,
    SHELL: '/bin/bash', LANG: 'en_US.UTF-8', TERM: 'dumb', NO_COLOR: '1', PAGER: 'cat', GIT_PAGER: 'cat', GIT_TERMINAL_PROMPT: '0', TMPDIR: shell.tmp,
    // Inside, the usual places for caches and settings are out of reach, so tools get their own.
    ...(sandboxed ? {
      XDG_CACHE_HOME: join(shell.tmp, 'cache'), XDG_CONFIG_HOME: join(shell.tmp, 'config'), npm_config_cache: join(shell.tmp, 'npm'), npm_config_update_notifier: 'false',
      PYTHONPYCACHEPREFIX: join(shell.tmp, 'pycache'), CLANG_MODULE_CACHE_PATH: join(shell.tmp, 'clang'),
      GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_OPTIONAL_LOCKS: '0',
    } : {}),
  };
}

function wrap(shell: Shell, command: string): [string, string[]] {
  const home = homedir();
  // Paths go in as parameters or quoted strings, never as bare text: a folder name must not become a rule.
  const quote = (text: string) => `"${text.replace(/[\\"]/g, '\\$&')}"`;
  const profile = PROFILE
    .replace('TOOLCHAINS', () => TOOLCHAINS.map((d) => `(subpath ${quote(join(home, d))})`).join(' '))
    .replace('WRITE', shell.write ? '(allow file-write* (subpath (param "TREE")))\n(deny file-write* (subpath (string-append (param "TREE") "/.git")))' : '')
    .replace('PORTS', [shell.port, shell.phonePort].filter(Boolean).map((port) => `(deny network-outbound (remote ip "localhost:${port}"))`).join('\n'));
  const real = (path: string) => realpathSync(path);
  return ['/usr/bin/sandbox-exec', ['-D', `HOME=${real(home)}`, '-D', `TREE=${real(shell.tree)}`, '-D', `TMP=${real(shell.tmp)}`, '-D', `GIT=${shell.gitDir ? real(shell.gitDir) : '/dev/null'}`, '-p', profile, '/bin/bash', '-c', command]];
}

const HEAD = 8000;
const TAIL = 16_000;

/** One running command, with the start and end of what it printed. */
export class Command {
  readonly started = Date.now();
  readonly sandboxed: boolean;
  code: number | null = null;
  ended = false;
  readonly done: Promise<void>;
  private child: ChildProcess;
  private head = '';
  private tail = '';
  private total = 0;
  private read = 0;
  private gone = false;

  constructor(shell: Shell, command: string, sandboxed: boolean) {
    this.sandboxed = sandboxed;
    mkdirSync(shell.tmp, { recursive: true, mode: 0o700 });
    const [bin, args] = sandboxed ? wrap(shell, command) : ['/bin/bash', ['-c', command]] as [string, string[]];
    // Its own process group, so that whatever it starts stops with it.
    this.child = spawn(bin, args, { cwd: shell.cwd, env: environment(shell, sandboxed), detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    for (const stream of [this.child.stdout!, this.child.stderr!]) {
      stream.setEncoding('utf8');
      stream.on('data', (chunk: string) => this.add(chunk));
    }
    this.done = new Promise((resolve) => {
      const end = (code: number | null) => { this.code = code; this.ended = true; resolve(); };
      this.child.once('error', (error) => { this.add(error.message); end(127); });
      // 'exit', not 'close': something it left in the background can hold its output open for ever.
      this.child.once('exit', (code) => { this.alive(); setTimeout(() => end(code), 60); });
    });
  }
  private add(text: string): void {
    this.total += text.length;
    const room = HEAD - this.head.length;
    if (room > 0) { this.head += text.slice(0, room); text = text.slice(room); }
    this.tail = (this.tail + text).slice(-TAIL);
  }
  /** What it printed. With `fresh`, only what is new since the last look. */
  output(fresh = false): string {
    const from = fresh ? this.read : 0;
    this.read = this.total;
    const lost = this.total - this.head.length - this.tail.length;
    const tailStart = this.total - this.tail.length;
    const parts = [this.head.slice(from)];
    if (lost > 0 && from < tailStart) parts.push(`\n[${lost} characters left out]\n`);
    parts.push(this.tail.slice(Math.max(from - tailStart, 0)));
    return parts.join('').replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').trim();
  }
  /** Is it, or anything it left behind, still running? */
  private alive(): boolean {
    if (this.gone || !this.child.pid) return false;
    // Once the group is empty its number can be handed to something else, so it is never used again.
    try { process.kill(-this.child.pid, 0); } catch { this.gone = true; }
    return !this.gone;
  }
  /** Stop it, with everything it started. */
  async stop(): Promise<void> {
    if (this.alive()) killGroup(this.child.pid!, 'SIGTERM');
    for (let i = 0; i < 40 && this.alive(); i++) {
      if (i === 30) killGroup(this.child.pid!, 'SIGKILL');
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    this.child.stdout?.destroy();
    this.child.stderr?.destroy();
  }
  /** Wait for it to end, for `ms` at most, or until the task is stopped. */
  async wait(ms: number, signal: AbortSignal): Promise<boolean> {
    let timer: NodeJS.Timeout | undefined;
    let quit = () => {};
    const other = new Promise<void>((resolve) => { timer = setTimeout(resolve, ms); quit = resolve; signal.addEventListener('abort', quit, { once: true }); });
    await Promise.race([this.done, other]);
    clearTimeout(timer);
    signal.removeEventListener('abort', quit);
    return this.ended;
  }
}
