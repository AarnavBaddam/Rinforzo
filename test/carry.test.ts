import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, test } from 'node:test';
import { cleanup, scratch } from './helpers.ts';
import { bringOver, oldDir } from '../src/carry.ts';
import { privatePath } from '../src/files.ts';
import { cleaner } from '../src/projection.ts';

after(cleanup);
const folder = (name: string) => { const dir = join(scratch, name); mkdirSync(dir, { recursive: true }); return dir; };
function old(name: string): string {
  const dir = folder(name);
  mkdirSync(join(dir, 'undo/t1/a'), { recursive: true });
  mkdirSync(join(dir, 'remote'));
  writeFileSync(join(dir, 'config.json'), '{"welcomed":true}', { mode: 0o600 });
  writeFileSync(join(dir, 'undo/t1/files.json'), '[]');
  writeFileSync(join(dir, 'remote/key.pem'), 'key', { mode: 0o600 });
  writeFileSync(join(dir, 'server.log'), 'old log');
  for (const file of ['secondo.sqlite', 'usage.sqlite']) {
    const db = new DatabaseSync(join(dir, file));
    db.exec(`PRAGMA journal_mode = WAL; CREATE TABLE t (x TEXT); INSERT INTO t VALUES ('${file}')`);
    db.close();
  }
  return dir;
}
const read = (path: string) => { const db = new DatabaseSync(path); try { return (db.prepare('SELECT x FROM t').all() as any[]).map((r) => r.x); } finally { db.close(); } };

test('the first start brings along what was kept under the old name, once, and leaves the old folder alone', async () => {
  const [from, to] = [old('old-1'), folder('new-1')];
  // The app makes its log before the server starts.
  writeFileSync(join(to, 'server.log'), '');
  assert.equal(await bringOver(from, to), true);
  assert.deepEqual([read(join(to, 'synolo.sqlite')), read(join(to, 'usage.sqlite'))], [['secondo.sqlite'], ['usage.sqlite']]);
  assert.equal(readFileSync(join(to, 'config.json'), 'utf8'), '{"welcomed":true}');
  assert.equal(readFileSync(join(to, 'undo/t1/files.json'), 'utf8'), '[]');
  assert.equal(statSync(join(to, 'remote/key.pem')).mode & 0o777, 0o600, 'a key stays private');
  assert.equal(readFileSync(join(to, 'server.log'), 'utf8'), '', 'logs stay behind');
  assert.ok(!existsSync(join(to, 'synolo.sqlite.part')));
  assert.deepEqual(read(join(from, 'secondo.sqlite')), ['secondo.sqlite']);

  writeFileSync(join(to, 'config.json'), '{}');
  assert.equal(await bringOver(from, to), false, 'not again');
  assert.equal(readFileSync(join(to, 'config.json'), 'utf8'), '{}');
  assert.equal(await bringOver(folder('nothing'), folder('new-2')), false, 'and not without anything to bring');
});

test('it waits until the old app is closed', async () => {
  const [from, to] = [old('old-3'), folder('new-3')];
  const server = createServer((_req, res) => { res.end('{"name":"secondo"}'); });
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  writeFileSync(join(from, 'server.json'), JSON.stringify({ port: (server.address() as AddressInfo).port }));
  await assert.rejects(bringOver(from, to), /still open\. Quit it first/);
  assert.ok(!existsSync(join(to, 'config.json')), 'nothing was copied yet');
  server.close(); server.closeAllConnections();
  assert.equal(await bringOver(from, to), true);
});

test('the old folder is as private as the new one', () => {
  const home = join(scratch, 'someone');
  assert.equal(privatePath(join(oldDir(home), 'config.json'), home), true);
  assert.equal(privatePath(join(oldDir(home), 'worktrees/p/a.ts'), home), false);
  assert.equal(cleaner([])('See ~/.secondo/config.json'), 'See [Sýnolo’s own folder]');
});
