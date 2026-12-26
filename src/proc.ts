import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { delimiter, join } from 'node:path';
import { homedir } from 'node:os';

/** Variables a surrounding agent session sets that would confuse a child agent. */
const PARENT_ONLY = /^(CLAUDECODE|CLAUDE_CODE_.*|CLAUDE_PID|ELECTRON_RUN_AS_NODE|AI_AGENT)$/;

export function childEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) if (!PARENT_ONLY.test(key)) env[key] = value;
  // Started from the Dock or launchd, PATH may lack the folder these CLIs live in.
  env.PATH = [join(homedir(), '.local/bin'), '/opt/homebrew/bin', '/usr/local/bin', env.PATH ?? '/usr/bin:/bin'].join(delimiter);
  return { ...env, ...extra };
}

const live = new Set<number>();
/** Stop every agent process still running. Used when the server shuts down. */
export function killAll(): void {
  for (const pid of live) killGroup(pid, 'SIGTERM');
}
export function killGroup(pid: number, signal: NodeJS.Signals): void {
  try { process.kill(-pid, signal); } catch { /* already gone */ }
}

export interface JsonLines {
  lines: AsyncIterable<unknown>;
  done: Promise<{ code: number | null; stderr: string }>;
}

/** Run a CLI that prints one JSON object per line. Aborting stops its whole process group. */
export function spawnJson(bin: string, args: string[], opts: { cwd: string; input: string; signal: AbortSignal; env?: Record<string, string> }): JsonLines {
  const child = spawn(bin, args, { cwd: opts.cwd, env: childEnv(opts.env), detached: true, stdio: ['pipe', 'pipe', 'pipe'] });
  if (child.pid) live.add(child.pid);
  let stderr = '';
  child.stderr.on('data', (chunk: Buffer) => { stderr = (stderr + chunk.toString('utf8')).slice(-8000); });
  child.stdin.on('error', () => {});
  child.stdin.end(opts.input);

  let killTimer: NodeJS.Timeout | undefined;
  const stop = () => {
    if (!child.pid) return;
    killGroup(child.pid, 'SIGTERM');
    killTimer = setTimeout(() => killGroup(child.pid!, 'SIGKILL'), 3000);
  };
  if (opts.signal.aborted) stop();
  else opts.signal.addEventListener('abort', stop, { once: true });

  const done = new Promise<{ code: number | null; stderr: string }>((resolve, reject) => {
    child.once('error', (cause: NodeJS.ErrnoException) => {
      reject(cause.code === 'ENOENT' ? new Error(`${bin} was not found. Is it installed and on your PATH?`) : cause);
    });
    child.once('close', (code) => {
      clearTimeout(killTimer);
      opts.signal.removeEventListener('abort', stop);
      if (child.pid) live.delete(child.pid);
      resolve({ code, stderr });
    });
  });
  done.catch(() => {});

  async function* lines() {
    for await (const line of createInterface({ input: child.stdout, crlfDelay: Infinity })) {
      if (!line.trim()) continue;
      try { yield JSON.parse(line) as unknown; } catch { /* a stray log line, not an event */ }
    }
  }
  return { lines: lines(), done };
}

export function capture(bin: string, args: string[], opts: { cwd?: string; input?: string; env?: Record<string, string>; timeoutMs?: number; maxBytes?: number; signal?: AbortSignal } = {}): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(bin, args, { cwd: opts.cwd, env: childEnv(opts.env), stdio: ['pipe', 'pipe', 'pipe'], signal: opts.signal, killSignal: 'SIGKILL' });
    const out: Buffer[] = [];
    let size = 0;
    let stderr = '';
    const limit = opts.maxBytes ?? 32 * 1024 * 1024;
    const timer = setTimeout(() => { stderr += `\nTimed out after ${opts.timeoutMs} ms`; child.kill('SIGKILL'); }, opts.timeoutMs ?? 60_000);
    child.stdout.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > limit) { stderr += '\nToo much output'; child.kill('SIGKILL'); } else out.push(chunk);
    });
    child.stderr.on('data', (chunk: Buffer) => { stderr = (stderr + chunk.toString('utf8')).slice(-8000); });
    child.stdin.on('error', () => {});
    child.stdin.end(opts.input);
    child.once('error', (cause) => { clearTimeout(timer); resolve({ code: 127, stdout: '', stderr: cause.message }); });
    child.once('close', (code) => { clearTimeout(timer); resolve({ code, stdout: Buffer.concat(out).toString('utf8'), stderr: stderr.trim() }); });
  });
}
