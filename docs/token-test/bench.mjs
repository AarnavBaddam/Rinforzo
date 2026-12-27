// Does Rinforzo use fewer tokens than Claude Code? The same small tasks, the same model, taking turns, each checked by tests.
// It uses your own Claude account. Run: node bench.mjs <path to Rinforzo's code> [rounds] [arms, such as code,rinforzo,team]
// LARGE=1 uses Rinforzo's own code as the project (147 files) instead of the small shop. MODEL, OUT and PORT can be set as well, and LOCAL, the address of a local model, for team.
import { execFileSync, spawn } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
const [folder = '.', rounds = '3', wanted = 'code,rinforzo'] = process.argv.slice(2);
const code = resolve(folder);
const MODEL = process.env.MODEL ?? 'claude-haiku-5-5'; const PORT = Number(process.env.PORT ?? 4617); const LARGE = Boolean(process.env.LARGE);
const scratch = mkdtempSync(join(tmpdir(), 'token-test-'));
process.env.RINFORZO_HOME = join(scratch, 'home'); process.env.RINFORZO_PULSE = ''; mkdirSync(process.env.RINFORZO_HOME);
writeFileSync(join(process.env.RINFORZO_HOME, 'config.json'), JSON.stringify({ port: PORT, claude: { model: MODEL }, workload: { claude: 'less', local: 'more' }, local: { active: 'local', models: [{ id: 'local', name: 'Local', url: process.env.LOCAL ?? 'http://127.0.0.1:8080' }] } }));

// --- A small shop, with a bug, a missing feature and something to look up ---
const files = {
  'package.json': '{ "name": "shop", "type": "module", "scripts": { "test": "node --test" } }\n',
  'src/money.js': `export const cents = (amount) => Math.round(amount * 100);\nexport function format(value, currency = 'USD') {\n  return new Intl.NumberFormat('en-US', { style: 'currency', currency }).format(value / 100);\n}\n`,
  'src/tax.js': `import { regions } from './regions.js';\n/** Tax in cents on an amount in cents. */\nexport function tax(amount, region) {\n  const rate = regions[region]?.rate ?? 0;\n  return Math.round(amount * rate);\n}\n`,
  'src/regions.js': `export const regions = {\n  TX: { name: 'Texas', rate: 0.0625 },\n  CA: { name: 'California', rate: 0.0725 },\n  OR: { name: 'Oregon', rate: 0 },\n  NY: { name: 'New York', rate: 0.04 },\n};\n`,
  'src/discount.js': `/** Percent off for a number of items. */\nexport function bulk(count) {\n  if (count > 100) return 15;\n  if (count > 50) return 10;\n  if (count > 10) return 5;\n  return 0;\n}\nexport function apply(amount, percent) {\n  return amount - amount * percent / 100;\n}\n`,
  'src/cart.js': `import { apply, bulk } from './discount.js';\nimport { tax } from './tax.js';\n\nexport class Cart {\n  constructor(region) { this.region = region; this.lines = []; }\n  add(product, count = 1) {\n    const line = this.lines.find((l) => l.product.id === product.id);\n    if (line) line.count += count; else this.lines.push({ product, count });\n  }\n  get count() { return this.lines.reduce((n, l) => n + l.count, 0); }\n  get subtotal() { return this.lines.reduce((sum, l) => sum + l.product.price * l.count, 0); }\n  get discounted() { return apply(this.subtotal, bulk(this.count)); }\n  get total() { return this.discounted + tax(this.subtotal, this.region); }\n}\n`,
  'src/orders.js': `let next = 1000;\nexport function place(cart, customer) {\n  if (!cart.lines.length) throw new Error('The cart is empty');\n  return { id: next++, customer, at: new Date().toISOString(), lines: cart.lines.map((l) => ({ name: l.product.name, count: l.count, price: l.product.price })), total: cart.total };\n}\n`,
  'src/retry.js': `/** Tries again after 200, 400, 800 ms, and so on. */\nexport async function retry(fn, tries = 4) {\n  for (let i = 0; ; i++) {\n    try { return await fn(); } catch (error) {\n      if (i + 1 >= tries) throw error;\n      await new Promise((r) => setTimeout(r, 200 * 2 ** i));\n    }\n  }\n}\n`,
  'test/cart.test.js': `import assert from 'node:assert/strict';\nimport { test } from 'node:test';\nimport { Cart } from '../src/cart.js';\nconst pen = { id: 'pen', name: 'Pen', price: 200 };\ntest('adds up', () => { const c = new Cart('OR'); c.add(pen, 2); c.add(pen); assert.equal(c.total, 600); });\ntest('exactly 10 items already get 5% off', () => { const c = new Cart('OR'); c.add(pen, 10); assert.equal(c.total, 1900); });\ntest('tax is on the price after the discount', () => { const c = new Cart('TX'); c.add(pen, 20); assert.equal(c.total, 3800 + 238); });\n`,
};
const hidden = { csv: `import assert from 'node:assert/strict';\nimport { test } from 'node:test';\nimport { toCsv } from '../src/csv.js';\ntest('csv', () => { const o = { id: 7, customer: 'Ann "A" Lee, Inc', at: 'T', lines: [{ name: 'Pen, blue', count: 2, price: 200 }, { name: 'Cup', count: 1, price: 950 }] };\n  assert.equal(toCsv([o]).trim().replaceAll('\\r', ''), 'order,customer,item,count,price\\n7,"Ann ""A"" Lee, Inc","Pen, blue",2,2.00\\n7,"Ann ""A"" Lee, Inc",Cup,1,9.50'); });\n` };
const node = (dir, ...a) => { try { execFileSync('node', a, { cwd: dir, stdio: 'pipe' }); return true; } catch { return false; } };
const fitTest = `import assert from 'node:assert/strict';\nimport { test } from 'node:test';\nimport { fit } from '../src/adapters/local.ts';\nconst talk = () => [{ role: 'user', content: 'q' }, ...['a', 'b', 'c'].map((c) => ({ role: 'tool', content: c.repeat(9000) }))];\ntest('a short conversation stays as it is', () => { const t = talk(); fit(t, 100_000, 1000); assert.deepEqual(t, talk()); });\ntest('a long one loses its oldest tool results, never the latest', () => { const t = talk(); fit(t, 8000, 1000); assert.match(t[1].content, /left out/); assert.equal(t[3].content.length, 9000); });\n`;
const batchTest = `import assert from 'node:assert/strict';\nimport { test } from 'node:test';\nimport { price } from '../src/prices.ts';\nconst t = { input: 1e6, cached: 2e6, writeShort: 1e5, writeLong: 1e5, output: 3e5, searches: 4 };\nconst near = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, a + ' is not ' + b);\ntest('batch', () => { for (const [m, size, fast] of [['claude-opus-5-6', 0, false], ['claude-opus-5-6', 0, true], ['gpt-6.2-sol', 2, false]]) { const one = price(m, size, fast, t); const half = price(m, size, fast, t, true); near(half.usd, (one.usd - 0.04) / 2 + 0.04); near(half.saved, one.saved / 2); assert.deepEqual(price(m, size, fast, t, false), one); } assert.equal(price('nobody', 0, false, t, true), null); });\n`;
const TASKS = LARGE ? {
  fix: { write: true, prompt: 'node --test test/fit.test.ts fails. Find out why and fix the code in src, not the test. Run that test to check.', ok: (dir) => { writeFileSync(join(dir, 'test/fit.test.ts'), fitTest); return node(dir, '--test', 'test/fit.test.ts', 'test/units.test.ts'); } },
  add: { write: true, prompt: 'Give price() in src/prices.ts a fifth argument, batch, which is off by default. Work sent as a batch costs half of the normal price for all tokens, so usd and saved are half as well. Web searches cost the same as before. Add a test for it in test/batch.test.ts and run that test.', ok: (dir) => { writeFileSync(join(dir, 'test/hidden.test.ts'), batchTest); return node(dir, '--test', 'test/hidden.test.ts', 'test/usage.test.ts'); } },
  look: { write: false, prompt: 'When a plan limit stopped a message, this app can go on with it by itself once the limit has reset. How long after the reset may it still do that before it gives up, and which constant in which file says so?', ok: (_d, said) => /RESUME_STALE_MS/.test(said) && /orchestrator\.ts/.test(said) },
} : {
  fix: { write: true, prompt: 'Two tests fail. Find out why and fix the code in src, not the tests. Run the tests to check.', ok: (dir) => node(dir, '--test', 'test/cart.test.js') && execFileSync('git', ['diff', 'HEAD', '--stat', '--', 'test'], { cwd: dir, encoding: 'utf8' }) === '' },
  csv: { write: true, prompt: 'Add src/csv.js, which exports toCsv(orders) for orders as src/orders.js makes them. One row per line of each order, with the header order,customer,item,count,price. Prices in dollars with two decimals. Put quotes around a value only where it has a comma, a quote or a line break, and double the quotes inside. Add a test for it and run the tests.', ok: (dir) => { writeFileSync(join(dir, 'test/hidden.test.js'), hidden.csv); return node(dir, '--test', 'test/hidden.test.js'); } },
  look: { write: false, prompt: 'How long does this project wait, in total, before it gives up on something that keeps failing, with the standard settings? Answer with the number of milliseconds and the file.', ok: (_d, said) => /1,?400/.test(said) && /retry\.js/.test(said) },
};
function repo(name) {
  const dir = join(scratch, name);
  if (LARGE) {
    const git = (cwd, ...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...a], { cwd, stdio: 'pipe' });
    git(scratch, 'clone', '-q', code, dir); git(dir, 'checkout', '-qB', 'main', 'f483694');
    const path = join(dir, 'src/adapters/local.ts'); const text = readFileSync(path, 'utf8'); const right = 'of messages.slice(0, -2)) {';
    if (!text.includes(right)) throw new Error('The line to break is not there.');
    writeFileSync(path, text.replace(right, 'of messages.toReversed()) {')); writeFileSync(join(dir, 'test/fit.test.ts'), fitTest);
    git(dir, 'add', '-A'); git(dir, 'commit', '-qm', 'start');
    return dir;
  }
  for (const [path, text] of Object.entries(files)) { mkdirSync(join(dir, path, '..'), { recursive: true }); writeFileSync(join(dir, path), text); }
  const git = (...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...a], { cwd: dir, stdio: 'pipe' });
  git('init', '-qb', 'main'); git('add', '-A'); git('commit', '-qm', 'start');
  return dir;
}
const add = (u) => ({ fresh: u.input_tokens ?? 0, written: u.cache_creation_input_tokens ?? 0, cached: u.cache_read_input_tokens ?? 0, output: u.output_tokens ?? 0 });

const { startServer } = await import(join(code, 'src/server.ts'));
const server = await startServer({ port: PORT });
const { DatabaseSync } = await import('node:sqlite');
const ARMS = {
  /** Claude Code as it comes, without the user's own settings, plugins and servers. */
  code: async (dir, t) => {
    const args = ['-p', '--output-format', 'json', '--no-session-persistence', '--setting-sources', '', '--strict-mcp-config', '--model', MODEL, '--permission-mode', 'acceptEdits', '--allowedTools', 'Bash', 'Read', 'Edit', 'Write', 'Glob', 'Grep'];
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(CLAUDECODE|CLAUDE_CODE_.*|CLAUDE_PID|AI_AGENT|RINFORZO_.*)$/.test(k)));
    const out = await new Promise((done) => { const p = spawn('claude', args, { cwd: dir, env, stdio: ['pipe', 'pipe', 'ignore'] }); let s = ''; p.stdout.on('data', (d) => { s += d; }); p.on('close', () => done(s)); p.stdin.end(t.prompt); });
    const r = JSON.parse(out);
    return { said: String(r.result), dir, error: r.is_error ? String(r.result).slice(0, 200) : null, turns: r.num_turns, usd: r.total_cost_usd, claude: add(r.usage) };
  },
  rinforzo: (dir, t) => through(dir, t, { mode: 'solo', agent: 'claude' }),
  team: (dir, t) => through(dir, t, { mode: 'team', agent: 'claude', team: ['local'] }),
};
async function through(dir, t, how) {
  const from = Date.now();
  const task = server.orch.startRun({ ...how, prompt: t.prompt, projectDir: dir, write: t.write });
  await server.orch.wait([task.id], 20 * 60_000);
  await new Promise((r) => setTimeout(r, 1500));
  const run = await server.orch.run(task.id);
  const root = run.tasks.find((x) => x.id === task.id);
  const db = new DatabaseSync(join(process.env.RINFORZO_HOME, 'usage.sqlite'), { readOnly: true });
  const sum = (who) => db.prepare('SELECT COALESCE(SUM(input),0) fresh, COALESCE(SUM(write_short+write_long),0) written, COALESCE(SUM(cached),0) cached, COALESCE(SUM(output),0) output, COUNT(*) requests FROM spent WHERE ts >= ? AND source = ?').get(from, who);
  const [claude, local] = [sum('claude'), sum('local')]; db.close();
  const change = run.tasks.map((x) => x.result?.artifacts.find((a) => a.kind === 'diff')).filter(Boolean).at(-1);
  return { said: root.result?.summary ?? '', dir: change?.worktree ?? dir, error: root.result?.error ?? null, usd: root.result?.usage.costUsd, claude, local: { ...local }, agents: run.tasks.map((x) => x.agent).join('+') };
}
const file = join(import.meta.dirname, process.env.OUT ?? 'results.jsonl');
try {
  for (let round = 1; round <= Number(rounds); round++) for (const [name, t] of Object.entries(TASKS)) {
    const arms = wanted.split(','); if (round % 2 === 0) arms.reverse();
    for (const arm of arms) {
      const at = Date.now();
      try {
        const r = await ARMS[arm](repo(`${name}-${arm}-${round}`), t);
        const c = r.claude; const total = c.fresh + c.written + c.cached + c.output;
        const row = { arm, task: name, round, ok: !r.error && t.ok(r.dir, r.said), seconds: Math.round((Date.now() - at) / 1000), total, ...c, usd: r.usd, turns: r.turns, local: r.local, agents: r.agents, error: r.error, model: MODEL };
        appendFileSync(file, `${JSON.stringify(row)}\n`); console.log(arm, name, round, row.ok ? 'ok' : 'NOT OK', `${row.seconds}s`, total, r.usd?.toFixed(4), r.agents ?? '', r.error ?? '');
      } catch (e) { console.log(arm, name, round, 'broke:', e.message); }
    }
  }
} finally { await server.close(); rmSync(scratch, { recursive: true, force: true }); process.exit(0); }
