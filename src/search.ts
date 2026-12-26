/**
 * Searches files for a pattern, as its own short-lived process: an agent can write a pattern that
 * never finishes, and stopping a process is the only sure way out of one.
 */
import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const { root, files, pattern, ignoreCase, max } = JSON.parse(readFileSync(0, 'utf8')) as { root: string; files: string[]; pattern: string; ignoreCase: boolean; max: number };
let found = 0;
const out: string[] = [];
const test = new RegExp(pattern, ignoreCase ? 'i' : '');
for (const file of files) {
  let text: string;
  try {
    const path = join(root, file);
    // Not through links: those can lead out of the project.
    const info = lstatSync(path);
    if (!info.isFile() || info.size > 1_500_000) continue;
    text = readFileSync(path, 'utf8');
  } catch { continue; }
  if (text.slice(0, 4096).includes('\0')) continue;
  for (const [i, line] of text.split('\n').entries()) {
    if (!test.test(line)) continue;
    found++;
    if (out.length < max) out.push(`${file}:${i + 1}: ${line.trim().slice(0, 300)}`);
  }
}
process.stdout.write(JSON.stringify({ found, lines: out }));
