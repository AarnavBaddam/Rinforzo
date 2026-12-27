import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

/** One mistake in a page script stops the whole page, and nothing else reads them before a user does. */
test('page scripts use only names that exist, and import only what is exported', () => {
  const root = join(import.meta.dirname, '..');
  const files = readdirSync(join(root, 'web')).filter((f) => f.endsWith('.js')).map((f) => join('web', f));
  const { stdout } = spawnSync(join(root, 'node_modules/.bin/tsc'), ['--ignoreConfig', '--noEmit', '--allowJs', '--checkJs', '--strict', 'false', '--target', 'esnext', '--module', 'esnext', '--moduleResolution', 'bundler', '--lib', 'esnext,dom,dom.iterable', '--types', 'node', ...files], { cwd: root, encoding: 'utf8' });
  // Types are not written in these, so only the codes for: syntax, no such name, no such export, no such file, set twice.
  const wrong = stdout.split('\n').filter((line) => /error TS(1\d\d\d|2304|2305|2307|2451|2552|2588|2724):/.test(line));
  assert.deepEqual(wrong, []);
  assert.doesNotMatch(stdout, /error TS(5|6)\d\d\d:/, 'the check itself runs');
});
