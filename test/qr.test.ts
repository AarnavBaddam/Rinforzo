import { cleanup, scratch } from './helpers.ts';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { mostBytes, qrModules, qrSvg } from '../src/qr.ts';

after(cleanup);

const link = (hosts: string) => `rinforzo://pair?v=1&name=${encodeURIComponent('Anna’s MacBook Pro')}&hosts=${encodeURIComponent(hosts)}&port=4518&pin=${'0123456789abcdef'.repeat(4)}&code=${'f0'.repeat(16)}`;
/** Text of just this many bytes that does not repeat itself. */
const filler = (n: number) => Array.from({ length: n }, (_, i) => 'rinforzo://pair?0123456789abcdefXYZ%.&='[(i * 7 + (i >> 4)) % 38]).join('');

test('a QR code has the size and the fixed patterns of its version', () => {
  assert.equal(qrModules('x').length, 21);
  assert.deepEqual([1, 9, 10, 18, 20].map(mostBytes), [14, 180, 213, 560, 666], 'the capacities in the standard for level M');
  const rows = qrModules(filler(300));
  assert.equal(rows.length, 69, '300 bytes take version 13');
  for (const [x, y] of [[0, 0], [62, 0], [0, 62]] as const) assert.deepEqual(rows.slice(y, y + 7).map((r) => r.slice(x, x + 7).map(Number).join('')), ['1111111', '1000001', '1011101', '1011101', '1011101', '1000001', '1111111']);
  assert.throws(() => qrModules(filler(667)), /at most 666 bytes/);
});

test('Vision and CoreImage read back what was put in, for every version', { skip: spawnSync('/usr/bin/xcrun', ['--find', 'swift']).status !== 0 && 'needs the Swift compiler' }, () => {
  const texts = [link('annas-mac.local,192.168.1.108'), link('annas-mac.local,192.168.1.108,10.0.0.12,172.20.10.2,100.101.102.103'), 'Grüße, 日本 🎹',
    // Full to the last byte, and one more than fits in the version before: both ends of the padding, all block layouts.
    ...Array.from({ length: 20 }, (_, i) => [filler(mostBytes(i + 1)), filler((i ? mostBytes(i) : 0) + 1)]).flat()];
  const dir = join(scratch, 'qr');
  mkdirSync(dir);
  const files = texts.map((text, i) => { const path = join(dir, `${i}.svg`); writeFileSync(path, qrSvg(text)); return path; });
  const { stdout, stderr } = spawnSync('/usr/bin/xcrun', ['swift', join(import.meta.dirname, 'qr.swift'), ...files], { encoding: 'utf8' });
  const read = stdout.trim().split('\n').map((line) => JSON.parse(line || '{}'));
  assert.equal(read.length, texts.length, stderr);
  for (const [i, text] of texts.entries()) {
    const bytes = Buffer.from(text);
    for (const reader of ['vision', 'coreImage']) assert.deepEqual(read[i][reader], [text], `${reader}, ${bytes.length} bytes`);
    const { version, level } = read[i];
    assert.deepEqual([version, level], [Array.from({ length: 20 }, (_, v) => mostBytes(v + 1)).findIndex((most) => most >= bytes.length) + 1, 'M']);
    // 0100, the length, the text, 0000, and from there on ec and 11 in turn.
    const start = `4${bytes.length.toString(16).padStart(version < 10 ? 2 : 4, '0')}${bytes.toString('hex')}0`;
    const pads = mostBytes(version) - bytes.length;
    assert.equal(read[i].bytes, start + 'ec11'.repeat(pads).slice(0, pads * 2), `the bytes inside, padding included, for ${bytes.length} bytes`);
  }
});
