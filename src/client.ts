import { spawn } from 'node:child_process';
import { mkdirSync, openSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { sse } from './adapters/base.ts';
import { dataDir } from './config.ts';
import type { Broadcast } from './orchestrator.ts';

/** The server said no. `data` is everything it said. */
export class Refusal extends Error {
  data: any;
  constructor(text: string, data: any) { super(text); this.data = data; }
}

/** How the CLI talks to the server, starting it first if needed. */
export class Client {
  readonly url: string;
  constructor(url: string) { this.url = url; }

  async call<T = any>(method: string, path: string, body?: unknown): Promise<T> {
    const response = await fetch(this.url + path, {
      method, headers: { 'x-rinforzo': '1', ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const data = (await response.json().catch(() => ({}))) as any;
    if (!response.ok) throw new Refusal(data.error ?? `The Rinforzo server answered ${response.status}.`, data);
    return data;
  }
  get = <T = any>(path: string) => this.call<T>('GET', path);
  post = <T = any>(path: string, body: unknown = {}) => this.call<T>('POST', path, body);

  /** Open the live feed. Resolves once connected, so nothing started afterwards is missed. */
  async feed(signal: AbortSignal): Promise<AsyncGenerator<Broadcast>> {
    const response = await fetch(`${this.url}/api/events`, { signal });
    async function* read(): AsyncGenerator<Broadcast> {
      try { for await (const payload of sse(response.body!)) yield JSON.parse(payload); }
      catch (error) { if (!signal.aborted) throw error; }
    }
    return read();
  }
}

export async function findServer(): Promise<Client | null> {
  try {
    const { port } = JSON.parse(readFileSync(join(dataDir(), 'server.json'), 'utf8'));
    const client = new Client(`http://127.0.0.1:${port}`);
    const response = await fetch(`${client.url}/api/ping`, { signal: AbortSignal.timeout(2000) });
    return ((await response.json()) as any).name === 'rinforzo' ? client : null;
  } catch { return null; }
}

export async function connect(): Promise<Client> {
  const existing = await findServer();
  if (existing) return existing;
  mkdirSync(dataDir(), { recursive: true });
  const logPath = join(dataDir(), 'server.log');
  const log = openSync(logPath, 'a', 0o600);
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', join(import.meta.dirname, 'cli.ts'), 'serve'], { detached: true, stdio: ['ignore', log, log], cwd: dataDir() });
  let exited = false;
  child.once('exit', () => { exited = true; });
  child.unref();
  for (let i = 0; i < 100; i++) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    const client = await findServer();
    if (client) return client;
    if (exited) break;
  }
  const tail = readFileSync(logPath, 'utf8').trim().split('\n').slice(-3).join('\n');
  throw new Error(`The Rinforzo server did not start.\n${tail}`);
}
