// Turns results.jsonl into the numbers used in the campaign. Run: node summary.mjs
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
const rows = readFileSync(join(import.meta.dirname, process.argv[2] ?? 'results.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
const middle = (list) => { const s = [...list].sort((a, b) => a - b); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const less = (a, b) => `${Math.round((1 - b / a) * 100)}%`;
const NAME = { fix: 'Fix a failing test', csv: 'Add a CSV export', add: 'Add an option to a function', look: 'Answer a question about the code' };
const count = (n) => Math.round(n).toLocaleString('en-US');
for (const model of [...new Set(rows.map((r) => r.model))]) {
  const of = (arm, task) => rows.filter((r) => r.model === model && r.arm === arm && (!task || r.task === task));
  const tasks = Object.keys(NAME).filter((t) => of('code', t).length);
  console.log(`\n${model}: ${of('code').length} runs with Claude Code, ${of('rinforzo').length} with Rinforzo, ${of('code').concat(of('rinforzo')).filter((r) => r.ok).length} passed`);
  console.log('| Task (middle run) | Tokens, Claude Code | Tokens, Rinforzo | Fewer | Price, Claude Code | Price, Rinforzo | Cheaper | Seconds |\n|---|---|---|---|---|---|---|---|');
  const sum = { code: [0, 0, 0, 0], rinforzo: [0, 0, 0, 0] };
  for (const task of tasks) {
    const m = {};
    for (const arm of ['code', 'rinforzo']) {
      m[arm] = [middle(of(arm, task).map((r) => r.total)), middle(of(arm, task).map((r) => r.usd)), middle(of(arm, task).map((r) => r.seconds)), middle(of(arm, task).map((r) => r.total - r.cached))];
      m[arm].forEach((v, i) => { sum[arm][i] += v; });
    }
    line(NAME[task], m.code, m.rinforzo);
  }
  line('**All three**', sum.code, sum.rinforzo);
  console.log(`Without the tokens read again from the cache: ${count(sum.code[3])} against ${count(sum.rinforzo[3])}, ${less(sum.code[3], sum.rinforzo[3])} fewer`);
  const pairs = tasks.flatMap((t) => of('rinforzo', t).map((r, i) => 1 - r.total / of('code', t)[i].total));
  console.log(`Smallest and largest saving in one pair: ${Math.round(Math.min(...pairs) * 100)}% and ${Math.round(Math.max(...pairs) * 100)}%`);
}
function line(name, a, b) { console.log(`| ${name} | ${count(a[0])} | ${count(b[0])} | ${less(a[0], b[0])} | $${a[1].toFixed(4)} | $${b[1].toFixed(4)} | ${less(a[1], b[1])} | ${count(a[2])} and ${count(b[2])} |`); }
