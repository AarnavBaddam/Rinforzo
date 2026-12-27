import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { scratch } from './helpers.ts';

/** `rinforzo serve` in a process of its own, as the Mac app starts it. */
function serve(t: TestContext, name: string, port: number) {
  const home = join(scratch, name);
  mkdirSync(home, { recursive: true });
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', join(import.meta.dirname, '../src/cli.ts'), 'serve', '--port', String(port)], { env: { ...process.env, RINFORZO_HOME: home, RINFORZO_PULSE: '' }, stdio: ['ignore', 'pipe', 'pipe'] });
  t.after(() => { child.kill(); });
  let said = '';
  const ended = new Promise<number | null>((resolve) => child.once('exit', resolve));
  const line = new Promise<string>((resolve) => { for (const s of [child.stdout, child.stderr]) s.on('data', (d) => { said += d; if (said.includes('\n')) resolve(said); }); });
  return { ended, line };
}

test('a server whose port is taken says so and ends, so that the app can try another', { timeout: 20_000 }, async (t) => {
  const other = createServer().listen(0, '127.0.0.1');
  await new Promise((resolve) => other.once('listening', resolve));
  t.after(() => { other.close(); });
  const { ended, line } = serve(t, 'taken', (other.address() as AddressInfo).port);
  assert.match(await line, /is taken/);
  assert.equal(await ended, 1);
});

test('port 0 takes any free port', { timeout: 20_000 }, async (t) => {
  const { line } = serve(t, 'any', 0);
  const url = /http:\/\/127\.0\.0\.1:\d+/.exec(await line)?.[0];
  assert.ok(url, 'it says where it runs');
  assert.equal(((await (await fetch(`${url}/api/ping`)).json()) as { name: string }).name, 'rinforzo');
});
