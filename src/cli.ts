import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseArgs, styleText } from 'node:util';
import { createInterface } from 'node:readline/promises';
import type { BenchReport } from './bench.ts';
import type { UsageReport, UsageRow } from './usage.ts';
import { bringOver } from './carry.ts';
import { connect, findServer, Refusal, type Client } from './client.ts';
import type { Config, LocalModel } from './config.ts';
import { findModel, type LocalStatus, type ModelView } from './models.ts';
import type { Broadcast } from './orchestrator.ts';
import type { RemoteStatus } from './remote.ts';
import type { MacStatus } from './screen.ts';
import { startServer, VERSION } from './server.ts';
import type { Spread } from './stats.ts';
import { AGENTS, AGENT_LABEL, TERMINAL, type AgentId, type AgentLimits, type Ask, type RunEvent, type Measured, type Metric, type TaskView } from './types.ts';

const HELP = `synolo ${VERSION}: run a team of AI agents on one task, and measure your local model.

Work
  synolo run "<task>"            Claude leads, and delegates to the others
      -p, --project <folder>      Project to work in (default: this folder, if it is a git repo)
      -w, --write                 Let agents change code, each in its own git worktree
      -a, --app                   Let agents use a browser and simulators to check an app
      --lead <agent>              Who leads: claude, codex or local
      --team a,b                  Who may help: claude, codex, local
      -m, --model <name>          Model for the lead\n      --effort <level>             Reasoning effort for the lead
      -c, --continue <id>         Go on with an earlier run's conversation
      -d, --detach                Start it and return at once
      --full                      Give agents full access: any file, any command, without asking
      --screen                    Let agents see your screen and use the mouse and keyboard
      --timeout <minutes>         Limit the run, in minutes. 0 is no limit.
  synolo ask <agent> "<task>"    One agent on its own (same options, plus -f <file> to share files)
  synolo chat [agent]            Talk to one AI, back and forth (or to the team). /help shows how to switch
  synolo runs                    Recent runs
  synolo queue                   Messages waiting in each conversation
  synolo show <id>               A run's timeline and answer
  synolo cancel <id>             Stop a run or one of its tasks
  synolo reply <id> yes|no       Allow or refuse something an agent asked for
  synolo reply <id> "<text>"     Answer an agent's question
  synolo diff <id>               The change an agent made
  synolo apply <id>              Copy that change into your project
  synolo discard <id>            Throw that change away (with full access: put the files back)

Local models
  synolo model                   List them, and see which is in use
  synolo model <name>            Switch to one and load it
  synolo model stop [name]       Free its memory
  synolo model add "<name>" <address> [--start "<command>"] [--model <name on the server>]
  synolo model remove <name>     Take it off the list (its files stay)
  synolo bench                   Measure read and write speed
      --compare                   Also check Sýnolo against plain curl
      --size short|medium|long    Prompt length
      --runs <n>  --tokens <n>    How many runs, and tokens to write in each
  synolo stats                   Recent measurements

Usage
  synolo limits                  How much of your Claude and ChatGPT plans is left
  synolo usage [agent]           Tokens used in 24 hours, 7, 30 and 90 days, and what they would cost through the API

Setup
  synolo ui                      Open the dashboard
  synolo agents                  Check each agent is ready
  synolo mac                     See what agents may do on this Mac, and turn it on
  synolo phone                   Whether your iPhone can connect, and which phones are paired
  synolo config [key] [value]    Read or change a setting, for example: config claude.model sonnet
  synolo secret openai           Use an OpenAI (or anthropic) API key instead of a plan (add --clear to remove it)
  synolo serve | stop            Run the server here, or stop the background one

Add --json to most commands for machine-readable output.`;

type Style = Parameters<typeof styleText>[0];
const paint = (style: Style, text: string) => styleText(style, text, { stream: process.stdout });
const dim = (s: string) => paint('dim', s);
const bold = (s: string) => paint('bold', s);
const COLOR: Record<AgentId, Style> = { claude: 'yellow', codex: 'green', local: 'magenta' };
const who = (a: AgentId, width = 15) => paint(COLOR[a], AGENT_LABEL[a].padEnd(width));
const short = (id: string) => id.slice(-8);
const say = (text = ''): void => { process.stdout.write(`${text}\n`); };
process.stdout.on('error', () => process.exit(0)); // piped into something like head, which closed early
const secs = (ms: number | null | undefined) => (ms == null ? '-' : ms < 1000 ? `${Math.round(ms)}ms` : ms < 60_000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.floor(ms / 60_000)}m ${Math.round((ms % 60_000) / 1000)}s`);
const STATE: Record<TaskView['state'], Style> = { queued: 'dim', running: 'cyan', completed: 'green', failed: 'red', cancelled: 'dim', timed_out: 'red' };
const state = (t: TaskView) => paint(STATE[t.state], (t.asks.length ? 'needs you' : t.state.replace('_', ' ')).padEnd(10)) + (t.state === 'queued' && t.waitsFor ? dim(t.waitsFor === 'local' ? ' (waiting for its turn on the local model)' : ' (waiting for another agent on the real files)') : '');
const SOURCE: Record<Measured['source'], string> = { runtime: 'from the model server', client: 'timed by Sýnolo', estimated: 'estimate' };
const rate = (m: Measured | null, unit = 'tok/s') => (m ? `${m.source === 'estimated' ? '~' : ''}${m.value.toFixed(1)} ${unit} ${dim(`(${SOURCE[m.source]})`)}` : dim('unavailable'));

class Usage extends Error {}

const { values: flags, positionals } = (() => {
  try {
    return parseArgs({
      allowPositionals: true,
      options: {
        help: { type: 'boolean', short: 'h' }, version: { type: 'boolean', short: 'v' }, json: { type: 'boolean' },
        project: { type: 'string', short: 'p' }, write: { type: 'boolean', short: 'w' }, app: { type: 'boolean', short: 'a' }, full: { type: 'boolean' }, screen: { type: 'boolean' }, lead: { type: 'string' }, team: { type: 'string' },
        model: { type: 'string', short: 'm' }, effort: { type: 'string' }, detach: { type: 'boolean', short: 'd' }, file: { type: 'string', short: 'f', multiple: true },
        compare: { type: 'boolean' }, size: { type: 'string' }, runs: { type: 'string' }, tokens: { type: 'string' }, clear: { type: 'boolean' }, continue: { type: 'string', short: 'c' }, start: { type: 'string' }, port: { type: 'string' },
        yes: { type: 'boolean', short: 'y' }, timeout: { type: 'string' },
      },
    });
  } catch (error) {
    process.stderr.write(`${(error as Error).message}\nSee: synolo --help\n`);
    process.exit(2);
  }
})();

const json = (value: unknown) => say(JSON.stringify(value, null, 2));
const need = (value: string | undefined, what: string): string => {
  if (!value?.trim()) throw new Usage(`Missing ${what}.`);
  return value;
};
const wholeNumber = (text: string | undefined, name: string, least = 1): number | undefined => {
  if (text === undefined) return undefined;
  const n = Number(text);
  if (!Number.isInteger(n) || n < least) throw new Usage(`${name} must be a whole number${name === '--timeout' ? ' (0 is no limit)' : ''}.`);
  return n;
};
async function textArg(value: string | undefined): Promise<string> {
  if (value !== '-') return need(value, 'the task (put it in quotes, or use - to read it from stdin)');
  let text = '';
  for await (const chunk of process.stdin) text += chunk;
  return need(text, 'the task on stdin');
}
function projectArg(): string | null {
  if (flags.project) return flags.project.startsWith('~') ? flags.project : resolve(flags.project);
  const found = spawnSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' });
  return found.status === 0 ? found.stdout.trim() : null;
}

const ASKS: Record<Ask['kind'], string> = { command: 'wants to run:', site: 'wants to open:', question: 'asks:' };

/** One line per thing that happened. Hidden reasoning never reaches the event log, so none shows here. */
function eventLine(e: RunEvent): string | null {
  const d = e.data as any;
  switch (e.kind) {
    case 'started': return dim('started');
    case 'first_token': return dim(`first output after ${secs(d.afterMs)}`);
    case 'plan': return `${bold('plan')} ${d.summary ?? ''}${(d.steps ?? []).map((s: string, i: number) => `\n${' '.repeat(23)}${i + 1}. ${s}`).join('')}`;
    case 'step_done': return paint('green', `finished step ${d.step}${d.text ? `: ${d.text}` : ''}`);
    case 'message': return d.text ? String(d.text).split('\n')[0]! : null;
    case 'tool_start': return dim(`${d.name} ${d.detail ?? ''}`.trim());
    case 'tool_end': return d.ok ? null : dim(`that did not work${d.note ? `: ${d.note}` : ''}`);
    case 'delegated': return `asks ${who(d.to, 0)}${d.title ? `: ${d.title}` : ''}${d.full ? dim(' (full access)') : d.write ? dim(' (may change code)') : d.screen ? dim(' (your screen)') : d.app ? dim(' (app control)') : ''} ${dim(short(d.childId))}`;
    case 'worktree': return dim(`working in its own copy, on branch ${d.branch}`);
    case 'ask': return paint('yellow', d.text ? `${ASKS[d.kind as Ask['kind']]} ${d.text}${d.reason ? `\n${' '.repeat(25)}${d.reason}` : ''}\n${' '.repeat(25)}synolo reply ${d.id} ${d.kind === 'question' ? '"..."' : 'yes|no'}` : 'needed an answer from you');
    case 'replied': return paint('green', `answered${d.text ? `: ${d.text}` : ''}`);
    case 'told': return d.from === 'lead' ? `hears from its lead${d.text ? `: ${d.text}` : ''}` : `${bold('you said')}${d.text ? `: ${d.text}` : ' something that was not saved'}`;
    case 'checked_in': return dim(`checked in on ${d.workers} ${d.workers === 1 ? 'worker' : 'workers'}${d.warnings ? `, ${d.warnings} ${d.warnings === 1 ? 'warning' : 'warnings'}` : ''}`);
    case 'answered': return dim(d.kind === 'question' ? (d.allowed === false ? 'you left it to the agent' : `you answered${d.text ? `: ${d.text}` : ''}`) : d.allowed ? 'you allowed it' : 'you said no');
    case 'screenshot': return d.label?.startsWith('the screen') ? null : dim(`took a picture${d.label ? ` of ${d.label}` : ''} (see it in the dashboard)`);
    case 'discarded': return dim(d.live ? 'files put back as they were' : 'change discarded');
    case 'artifact': return `changed ${d.fileCount} ${d.fileCount === 1 ? 'file' : 'files'}${d.live ? ' in place' : ''} ${paint('green', `+${d.added}`)} ${paint('red', `-${d.removed}`)}  ${dim(`synolo diff ${short(e.taskId)}`)}`;
    case 'conflict': return paint('yellow', `changed the same ${d.fileCount === 1 ? 'file' : 'files'} as ${d.otherAgent ?? 'another agent'}: ${(d.files ?? []).join(', ')}`);
    case 'applied': return paint('green', 'change applied to your project');
    case 'metric': return `read ${rate(d.prefillTps)}  write ${rate(d.decodeTps)}`;
    case 'retry': return paint('yellow', `retrying: ${d.reason ?? ''}`);
    case 'note': return d.text ? dim(d.text) : null;
    case 'completed': return paint('green', `done in ${secs(d.totalMs)}`);
    case 'failed': case 'timed_out': return paint('red', `${e.kind.replace('_', ' ')}: ${d.error ?? ''}`);
    case 'cancelled': return dim('cancelled');
    default: return null;
  }
}
const printEvent = (e: RunEvent) => {
  const line = eventLine(e);
  if (line) say(`${dim(new Date(e.ts).toLocaleTimeString('en-GB'))}  ${who(e.agent)}${line}`);
};

function printChanges(tasks: TaskView[]): void {
  const live = tasks.filter((t) => t.result?.artifacts.some((a) => a.live && !a.discarded));
  if (live.length) say(`\n${bold('Changed in your files')}`);
  for (const t of live) say(`  ${who(t.agent)}${t.result!.artifacts[0]!.files.map((f) => f.path).join(', ')}\n${' '.repeat(15)}${dim(`synolo diff ${short(t.id)}   synolo discard ${short(t.id)} (puts them back)`)}`);
  const changed = tasks.filter((t) => t.result?.artifacts.some((a) => a.files.length && !a.applied && !a.discarded));
  if (!changed.length) return;
  say(`\n${bold('Changes waiting for you')} ${dim('(nothing in your project has been touched)')}`);
  for (const t of changed) say(`  ${who(t.agent)}${t.title}\n${' '.repeat(15)}${dim(t.state === 'completed' ? `synolo diff ${short(t.id)}   synolo apply ${short(t.id)}   synolo discard ${short(t.id)}` : `unfinished, so it cannot be applied. It is in ${t.workspace?.path ?? 'its worktree'}`)}`);
}

/**
 * Puts what agents ask to the person at this terminal, one at a time. An empty answer to a request
 * means no, and one that was answered elsewhere, or is no longer needed, goes away by itself.
 */
function asker(client: Client) {
  const open = new Map<string, AbortController>();
  let turn = Promise.resolve();
  return {
    ask(a: Ask): void {
      const gone = new AbortController();
      open.set(a.id, gone);
      turn = turn.then(async () => {
        if (gone.signal.aborted) return;
        const rl = createInterface({ input: process.stdin, output: process.stdout });
        rl.on('SIGINT', () => process.emit('SIGINT'));
        try {
          const text = (await rl.question(paint('yellow', a.kind === 'question' ? '  Your answer: ' : '  Allow it? [y/N] '), { signal: gone.signal })).trim();
          await client.post(`/api/asks/${a.id}`, a.kind === 'question' ? { text: text || 'No answer. Use your best judgement.' } : { allowed: /^y(es)?$/i.test(text) });
        } catch (error) {
          if (!gone.signal.aborted) say(dim((error as Error).message)); else say();
        } finally { rl.close(); }
      });
    },
    settled(id: string): void { open.get(id)?.abort(); open.delete(id); },
    close(): void { for (const gone of open.values()) gone.abort(); },
  };
}

async function follow(client: Client, begin: () => Promise<TaskView>, brief = false): Promise<TaskView> {
  const stop = new AbortController();
  const feed = await client.feed(stop.signal);
  const root = await begin();
  if (!flags.json && !brief) say(dim(`Run ${short(root.id)}. Ctrl+C stops it.\n`));
  let interrupts = 0;
  const onInterrupt = () => {
    if (++interrupts > 1) process.exit(130);
    process.stderr.write('\nStopping. Press Ctrl+C again to leave at once.\n');
    void client.post(`/api/tasks/${root.id}/cancel`).catch(() => {});
  };
  process.on('SIGINT', onInterrupt);
  let shown = 0;
  const questions = process.stdin.isTTY && process.stdout.isTTY && !flags.json ? asker(client) : null;
  const seen = (e: RunEvent) => {
    if (e.rootId !== root.id || e.seq <= shown) return;
    shown = e.seq;
    if (!flags.json && !(brief && ['started', 'first_token', 'metric', 'completed'].includes(e.kind))) printEvent(e);
    if (e.kind === 'ask') questions?.ask(e.data as unknown as Ask);
    if (e.kind === 'answered') questions?.settled(String(e.data.id));
  };
  const end = async () => {
    stop.abort();
    questions?.close();
    process.off('SIGINT', onInterrupt);
    const run = await client.get<{ tasks: TaskView[] }>(`/api/runs/${root.id}`);
    const final = run.tasks.find((t) => t.id === root.id)!;
    if (flags.json) json(run.tasks);
    else {
      if (final.result?.summary) say(`\n${final.result.summary}`);
      printChanges(run.tasks);
    }
    process.exitCode = final.state === 'completed' ? 0 : 1;
    return final;
  };
  for await (const m of feed as AsyncGenerator<Broadcast>) {
    if (m.type === 'event') seen(m.event);
    if (m.type === 'task' && m.task.id === root.id && TERMINAL.includes(m.task.state)) return end();
  }
  throw new Error('Lost the connection to the Sýnolo server.');
}

const spreadLine = (name: string, s: Spread | null, unit: string, source?: Measured['source'] | null) =>
  `  ${name.padEnd(8)}${s ? `${bold(`${source === 'estimated' ? '~' : ''}${s.median.toFixed(1)}`.padStart(8))} ${unit}  ${dim(`middle half ${s.q1.toFixed(1)} to ${s.q3.toFixed(1)}, ${s.n} runs${source === 'client' || source === 'estimated' ? `, ${SOURCE[source]}` : ''}`)}` : dim('unavailable')}`;

/** Two decimals, without a minus sign on zero. */
const pct = (n: number) => `${(Math.round(n * 100) / 100 || 0).toFixed(2)}%`;
function printBench(r: BenchReport): void {
  say(`\n${bold(r.model)} ${dim(`${r.runtime}, ${r.size} prompt, ${r.maxTokens} tokens written`)}`);
  say(spreadLine('Read', r.prefill, 'tok/s', r.sources?.prefill));
  say(spreadLine('Write', r.decode, 'tok/s', r.sources?.decode));
  say(spreadLine('First', r.ttft, 'ms   '));
  if (r.comparisons.length) {
    say(`\n${bold('Sýnolo against plain curl')} ${dim(`(limit ${r.thresholdPct}%)`)}`);
    const name = { decode: 'Write', prefill: 'Read', total: 'Total' };
    const label = { pass: paint('green', 'within limit'), fail: paint('red', 'over limit'), inconclusive: paint('yellow', 'too noisy to say') };
    for (const c of r.comparisons) {
      const word = c.slowdownPct >= 0 ? 'slower' : 'faster';
      say(`  ${name[c.metric].padEnd(8)}${Math.abs(c.slowdownPct).toFixed(2).padStart(6)}% ${word}  ${dim(`95% range ${pct(c.intervalPct[0])} to ${pct(c.intervalPct[1])}`)}  ${label[c.verdict]}`);
    }
    if (r.verdict === 'inconclusive') say(dim(`  More runs narrow the range: synolo bench --compare --runs ${Math.min(r.runs * 2, 50)}`));
  }
  for (const note of r.notes) say(paint('yellow', `  ${note}`));
}

async function openUi(client: Client): Promise<void> {
  const chrome = '/Applications/Google Chrome.app';
  // A Chrome app window has no address bar or tabs, so it feels like its own app.
  const args = existsSync(chrome) ? ['-na', chrome, '--args', `--app=${client.url}`] : [client.url];
  spawnSync('/usr/bin/open', args);
  say(`Dashboard: ${client.url}`);
}

async function readSecret(prompt: string): Promise<string> {
  if (!process.stdin.isTTY) { let text = ''; for await (const chunk of process.stdin) text += chunk; return text.trim(); }
  process.stdout.write(prompt);
  const rl = createInterface({ input: process.stdin, terminal: true });
  // Nothing typed is echoed.
  const value = await rl.question('');
  rl.close();
  say();
  return value.trim();
}

const commands: Record<string, (args: string[]) => Promise<void>> = {
  async serve() {
    if (await findServer()) throw new Error('The Sýnolo server is already running. Stop it with: synolo stop');
    if (!process.env.SYNOLO_HOME && await bringOver()) say('Brought along what Secondo kept, the old name of this app.');
    const server = await startServer({ port: /* 0 takes any free one. */ wholeNumber(flags.port, '--port', 0) });
    say(`Sýnolo is running at http://127.0.0.1:${server.port}`);
    const stop = () => void server.close().then(() => process.exit(0));
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
    // Force Quit gives the app no chance to stop this. Agents must not go on with no window to stop them from.
    const app = process.ppid;
    if (process.env.SYNOLO_APP) setInterval(() => { if (process.ppid !== app) stop(); }, 1000).unref();
  },
  async stop() {
    const client = await findServer();
    if (!client) return say('The Sýnolo server is not running.');
    await client.post('/api/shutdown');
    say('Stopped.');
  },
  async ui() { await openUi(await connect()); },
  async run([task]) {
    const prompt = await textArg(task);
    if (flags.lead && !AGENTS.includes(flags.lead as AgentId)) throw new Usage(`--lead must be one of ${AGENTS.join(', ')}.`);
    const team = flags.team?.split(',').map((s) => s.trim()).filter(Boolean);
    const wrong = team?.filter((t) => !AGENTS.includes(t as AgentId));
    if (wrong?.length) throw new Usage(`Unknown agent: ${wrong.join(', ')}. Choose from ${AGENTS.join(', ')}.`);
    await launch({ mode: 'team', prompt, ...(flags.lead ? { agent: flags.lead } : {}), ...(team ? { team } : {}) });
  },
  async ask([agent, task]) {
    if (!AGENTS.includes(agent as AgentId)) throw new Usage(`Name an agent first: ${AGENTS.join(', ')}.`);
    await launch({ mode: 'solo', agent, prompt: await textArg(task) });
  },
  async chat([agent = 'claude']) {
    const names: Record<string, string> = { claude: 'claude', codex: 'codex', local: 'local', team: 'team' };
    if (!names[agent]) throw new Usage(`Choose who to talk to: ${Object.keys(names).join(', ')}.`);
    if (!process.stdin.isTTY) throw new Usage('chat needs a terminal. Use synolo ask instead.');
    const client = await connect();
    const may = await permissions(client);
    let to = agent;
    let last: string | null = flags.continue ?? null;
    const project = projectArg();
    const about = () => dim(`Talking to ${to === 'team' ? 'the team' : AGENT_LABEL[to as AgentId]}${project ? ` in ${project}` : ''}${may.full ? ', with full access' : ''}${may.screen ? ', using your screen' : ''}.`);
    say(`${about()} ${dim('/help shows the commands, Ctrl+D leaves.')}\n`);
    for (;;) {
      const rl = createInterface({ input: process.stdin, output: process.stdout });
      const text = await new Promise<string | null>((resolve) => { rl.once('close', () => resolve(null)); rl.question(paint('bold', '> ')).then(resolve, () => resolve(null)); });
      rl.close();
      if (text === null) return say();
      const line = text.trim();
      if (!line) continue;
      if (line.startsWith('/')) {
        const word = line.slice(1).toLowerCase();
        if (['quit', 'exit'].includes(word)) return;
        if (names[word]) to = word;
        else if (word === 'full' || word === 'screen') may[word] = !may[word] && await consent(client, word);
        else if (word === 'new') last = null;
        else { say(dim('/claude /codex /local /team   who answers, from the next message on\n/full     full access on or off\n/screen   screen control on or off\n/new      start a new conversation\n/quit     leave')); continue; }
        say(about());
        continue;
      }
      try {
        const answer = await follow(client, () => client.post<TaskView>('/api/runs', { mode: to === 'team' ? 'team' : 'solo', ...(to === 'team' ? {} : { agent: to }), prompt: line, projectDir: project, write: flags.write === true, app: flags.app === true, ...may, ...(last ? { continues: last } : {}) }), true);
        last = answer.id;
        if (answer.result?.error) say(paint('red', answer.result.error));
      } catch (error) { say(paint('red', (error as Error).message)); }
      say();
    }
  },
  async mac() {
    const client = await connect();
    const [mac, config] = await Promise.all([client.get<MacStatus>('/api/mac'), client.get<Config>('/api/config')]);
    if (flags.json) return json({ ...mac, allow: config.allow });
    const mark = (on: boolean | null) => (on ? paint('green', 'on ') : dim(on === null ? '?  ' : 'off'));
    say(`${bold('You allow')} ${dim('(change with: synolo config allow.full true)')}\n  ${mark(config.allow.full)}  Full access\n  ${mark(config.allow.screen)}  Screen, mouse and keyboard\n`);
    say(`${bold('macOS allows')} ${dim(`(System Settings, Privacy & Security, for ${mac.app})`)}\n  ${mark(mac.accessibility)}  Accessibility: to use the mouse and keyboard\n  ${mark(mac.screen)}  Screen Recording: to see the screen\n  ${mark(mac.disk)}  Full Disk Access: optional, for Mail, Messages and other closed folders`);
    if ([mac.accessibility, mac.screen, mac.disk].includes(null)) say(dim('  ?    could not tell'));
    if (mac.old.length) say(paint('yellow', '\nThose were on for an earlier version. Remove the old entry from each list with −, and add Sýnolo with +.'));
    if (!mac.helper) say(paint('yellow', '\nUsing the screen needs the Sýnolo app. Build it with: npm run app'));
  },
  async queue() {
    const value = await (await connect()).get<any>('/api/state').then((s) => s.queue);
    if (flags.json) return json(value);
    if (!value?.items.length) return say('No messages are waiting.');
    for (const item of value.items) {
      const paused = value.paused[item.threadId];
      say(`${dim(short(item.threadId))}  ${item.sending ? paint('cyan', 'arrives at its next step') : paused ? paint('yellow', `paused (${paused.reason})`) : dim('waiting')}  ${item.prompt.replace(/\\s+/g, ' ').slice(0, 120)}`);
      if (paused?.error) say(`  ${dim(paused.error)}`);
    }
  },
  async runs() {
    const runs = await (await connect()).get<TaskView[]>('/api/runs');
    if (flags.json) return json(runs);
    if (!runs.length) return say('No runs yet. Start one with: synolo run "<task>"');
    for (const t of runs.slice(0, 30)) say(`${dim(short(t.id))}  ${state(t)} ${who(t.agent)}${dim(new Date(t.createdAt).toLocaleString('en-GB', { dateStyle: 'short', timeStyle: 'short' }))}  ${t.title}`);
  },
  async show([id]) {
    const run = await (await connect()).get<{ tasks: TaskView[]; events: RunEvent[] }>(`/api/runs/${need(id, 'the run id')}`);
    if (flags.json) return json(run);
    const root = run.tasks.find((t) => !t.parentId) ?? run.tasks[0]!;
    say(`${bold(root.title)}  ${state(root)}\n`);
    run.events.forEach(printEvent);
    if (!root.contentKept) say(dim('\nPrompts and answers were not saved. To keep them from now on: synolo config saveContent true'));
    if (root.result?.summary) say(`\n${root.result.summary}`);
    printChanges(run.tasks);
  },
  async cancel([id]) {
    const { cancelled } = await (await connect()).post(`/api/tasks/${need(id, 'the run or task id')}/cancel`);
    say(cancelled ? 'Stopped.' : 'That had already finished.');
  },
  async reply([id, text]) {
    const answer = await textArg(text);
    const plain = /^(y|yes|n|no)$/i.test(answer.trim());
    await (await connect()).post(`/api/asks/${need(id, 'the id shown with the question')}`, { allowed: plain && /^y/i.test(answer.trim()), text: answer.trim() });
    say('Sent.');
  },
  async discard([id]) {
    const client = await connect();
    const task = await client.get<TaskView>(`/api/tasks/${need(id, 'the task id')}`);
    if (!flags.yes) {
      if (!process.stdin.isTTY) throw new Usage('Add --yes to discard without being asked.');
      const rl = createInterface({ input: process.stdin, output: process.stdout });
      const answer = await rl.question(task.result?.artifacts[0]?.live ? 'Put these files back as they were before? [y/N] ' : `Delete ${AGENT_LABEL[task.agent]}'s change and its worktree? This cannot be undone. [y/N] `);
      rl.close();
      if (!/^y(es)?$/i.test(answer.trim())) return say('Kept.');
    }
    await client.post(`/api/tasks/${task.id}/discard`);
    say('Discarded.');
  },
  async diff([id]) {
    const task = await (await connect()).get<TaskView>(`/api/tasks/${need(id, 'the task id')}`);
    const diff = task.result?.artifacts[0];
    if (!diff) throw new Error('That task has no change to show.');
    if (flags.json) return json(diff);
    for (const line of diff.patch.split('\n')) {
      say(/^(\+\+\+|---|diff |index )/.test(line) ? bold(line) : line.startsWith('+') ? paint('green', line) : line.startsWith('-') ? paint('red', line) : line.startsWith('@@') ? paint('cyan', line) : line);
    }
  },
  async apply([id]) {
    const client = await connect();
    const task = await client.get<TaskView>(`/api/tasks/${need(id, 'the task id')}`);
    const diff = task.result?.artifacts[0];
    if (!diff) throw new Error('That task has no change to apply.');
    say(`${AGENT_LABEL[task.agent]} changed these files in ${task.projectDir}:`);
    for (const f of diff.files) say(`  ${f.path}  ${paint('green', `+${f.added}`)} ${paint('red', `-${f.removed}`)}`);
    if (!flags.yes) {
      if (!process.stdin.isTTY) throw new Usage('Add --yes to apply without being asked.');
      const rl = createInterface({ input: process.stdin, output: process.stdout });
      const answer = await rl.question('Copy them into your project? [y/N] ');
      rl.close();
      if (!/^y(es)?$/i.test(answer.trim())) return say('Nothing changed.');
    }
    await client.post(`/api/tasks/${task.id}/apply`);
    say('Applied. The changes are uncommitted, so you can review them with git diff.');
  },
  async bench() {
    const client = await connect();
    const stop = new AbortController();
    const feed = await client.feed(stop.signal);
    if (flags.size && !['short', 'medium', 'long'].includes(flags.size)) throw new Usage('--size must be short, medium or long.');
    const started = await client.post<BenchReport>('/api/bench', { compare: flags.compare === true, size: flags.size, runs: wholeNumber(flags.runs, '--runs'), maxTokens: wholeNumber(flags.tokens, '--tokens') });
    process.once('SIGINT', () => void client.post('/api/bench/cancel'));
    const live = process.stdout.isTTY && !flags.json;
    if (!flags.json) say(dim(`Warming up, then ${started.total} measured requests. Ctrl+C stops it.`));
    for await (const m of feed) {
      if (m.type !== 'bench') continue;
      const report = m.report as BenchReport;
      if (report.id !== started.id) continue;
      if (live) process.stdout.write(`\r\x1b[K${dim(`${report.done} of ${report.total}`)}`);
      if (report.state === 'running') continue;
      stop.abort();
      if (live) process.stdout.write('\r\x1b[K');
      if (flags.json) json(report); else if (report.done) printBench(report);
      if (report.state === 'failed') throw new Error(report.error ?? 'The benchmark failed.');
      if (report.state === 'cancelled') say(dim('Stopped early.'));
      process.exitCode = report.verdict === 'fail' ? 1 : 0;
      return;
    }
  },
  async stats() {
    const metrics = await (await connect()).get<Metric[]>('/api/metrics');
    if (flags.json) return json(metrics);
    if (!metrics.length) return say('Nothing measured yet. Try: synolo bench');
    for (const m of metrics.slice(-20)) {
      say(`${dim(new Date(m.ts).toLocaleString('en-GB', { dateStyle: 'short', timeStyle: 'short' }))}  ${m.arm.padEnd(8)}${m.start.padEnd(8)}read ${rate(m.prefillTps)}  write ${rate(m.decodeTps)}  ${dim(`${m.promptTokens ?? '?'} in, ${m.outputTokens ?? '?'} out, ${secs(m.totalMs)}${m.contended ? ', shared' : ''}`)}`);
    }
  },
  async model([what, ...rest]) {
    const client = await connect();
    const status = await client.get<LocalStatus>('/api/local');
    const pick = (text: string | undefined): ModelView => {
      const found = findModel(status.models, need(text, 'the name of a local model')) as ModelView | null;
      if (!found) throw new Usage(`No local model matches "${text}". You have: ${status.models.map((m) => m.id).join(', ')}.`);
      return found;
    };
    const agree = async (question: string): Promise<boolean> => {
      if (flags.yes) return true;
      if (!process.stdin.isTTY) return false;
      const rl = createInterface({ input: process.stdin, output: process.stdout });
      const answer = await rl.question(`${question} [y/N] `);
      rl.close();
      return /^y(es)?$/i.test(answer.trim());
    };
    const plain = (m: ModelView): LocalModel => ({ id: m.id, name: m.name, url: m.url, start: m.start, model: m.model });
    if (!what) {
      if (flags.json) return json(status);
      const word: Record<ModelView['state'], string> = { ready: paint('green', 'loaded'.padEnd(9)), asleep: dim('asleep'.padEnd(9)), loading: paint('cyan', 'loading'.padEnd(9)), off: dim('off'.padEnd(9)) };
      for (const m of status.models) say(`${m.active ? paint('green', '●') : ' '} ${bold(m.id.padEnd(12))}${word[m.state]}${m.name}${m.copies > 1 ? ` (${m.copies} copies)` : ''}  ${dim(m.url)}${m.error ? `\n${' '.repeat(23)}${paint('red', m.error)}` : ''}`);
      say(`\n${status.specs.chip ? `${status.specs.chip}. ` : ''}${status.why} ${status.running || 'None'} loaded now.`);
      return say(dim(`Switch with: synolo model <name>${status.possible > 1 ? `\nChange how many at once with: synolo config local.parallel <1 to ${status.possible}, or 0 for automatic>` : ''}`));
    }
    if (what === 'add') {
      const [name, url] = rest;
      const id = need(name, 'a name for the model').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
      await client.call('PATCH', '/api/config', { local: { models: [...status.models.map(plain), { id, name, url: need(url, 'the address of its server, such as http://127.0.0.1:8080'), start: flags.start ?? null, model: flags.model ?? null }] } });
      return say(`Added. Switch to it with: synolo model ${id}`);
    }
    if (what === 'remove') {
      const m = pick(rest.join(' '));
      await client.call('PATCH', '/api/config', { local: { models: status.models.filter((x) => x !== m).map(plain) } });
      return say(`${m.name} is off the list.`);
    }
    if (what === 'stop') {
      const m = rest.length ? pick(rest.join(' ')) : status.models.find((x) => x.ours) ?? status.models.find((x) => x.active)!;
      if (m.state === 'off') return say(`${m.name} is not running.`);
      if (!m.ours && !(await agree(`Sýnolo did not start ${m.name}. Stop it anyway?`))) return say(`Left ${m.name} running.${process.stdin.isTTY ? '' : ' Add --yes to stop it.'}`);
      await client.post(`/api/local/${m.id}/stop`, { force: !m.ours });
      return say(`${m.name} is stopped.`);
    }
    const m = pick([what, ...rest].join(' '));
    try { await client.post(`/api/local/${m.id}/use`, { stopOthers: flags.yes === true }); } catch (error) {
      if (!(error instanceof Refusal) || !error.data.inTheWay || !(await agree(`${error.data.inTheWay.name} is loaded, and Sýnolo did not start it. Stop it and switch?`))) throw error;
      await client.post(`/api/local/${m.id}/use`, { stopOthers: true });
    }
    if (process.stdout.isTTY) process.stdout.write(dim(`Loading ${m.name}...`));
    for (;;) {
      await new Promise((resolve) => setTimeout(resolve, 400));
      const now = (await client.get<LocalStatus>('/api/local')).models.find((x) => x.id === m.id);
      if (now?.state === 'loading') continue;
      if (process.stdout.isTTY) process.stdout.write('\r\x1b[K');
      if (now?.error) throw new Error(now.error);
      return say(`Now using ${m.name}.${now?.state === 'asleep' ? ' It loads on the first question.' : ''}`);
    }
  },
  async limits() {
    const limits = await (await connect()).call<AgentLimits[]>('POST', '/api/limits');
    if (flags.json) return json(limits);
    for (const l of limits) {
      say(`${who(l.agent, 0)}${l.plan ? dim(`  ${l.plan}`) : ''}${l.windows.length ? '' : `  ${dim(l.note ?? '')}`}`);
      if (l.agent === 'codex' && l.resets?.count) { const next = l.resets.list.find((c) => c.expiresAt); say(`  ${l.resets.count} saved reset${l.resets.count === 1 ? '' : 's'}${next ? `, next expires ${new Date(next.expiresAt!).toLocaleDateString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}` : ''}. Use them in the app on the Usage page.`); }
      for (const w of l.windows) {
        const left = Math.round((1 - w.used) * 100);
        const bar = Math.round(left / 100 * 24);
        say(`  ${w.label.padEnd(14)}${paint(left <= 10 ? 'red' : left <= 20 ? 'yellow' : COLOR[l.agent], '█'.repeat(bar))}${dim('░'.repeat(24 - bar))} ${`${left}%`.padStart(4)} left${w.resetsAt ? dim(`   resets ${new Date(w.resetsAt).toLocaleString('en-US', { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}`) : ''}`);
      }
    }
  },
  async usage([agent]) {
    if (agent && !AGENTS.includes(agent as AgentId)) throw new Usage(`Choose one of ${AGENTS.join(', ')}, or none for all of them.`);
    const client = await connect();
    let report = await client.call<UsageReport>('POST', '/api/usage');
    while (report.scanning) { await new Promise((resolve) => setTimeout(resolve, 200)); report = await client.get<UsageReport>('/api/usage'); }
    if (flags.json) return json(report);
    const day = (back: number) => { const d = new Date(); d.setDate(d.getDate() - back); return d.toLocaleDateString('en-CA'); };
    const ranges: [string, UsageRow[]][] = [['24 hours', report.hours], ...[7, 30, 90].map((n): [string, UsageRow[]] => [`${n} days`, report.days.filter((r) => String(r.at) >= day(n - 1))])];
    const size = (n: number) => (n >= 1e9 ? `${(n / 1e9).toFixed(2)}B` : n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}K` : String(n));
    const total = (rows: UsageRow[]) => ({ tokens: rows.reduce((n, r) => n + r.input + r.cached + r.written + r.output, 0), usd: rows.reduce((n, r) => n + (r.usd ?? 0), 0) });
    const cell = (rows: UsageRow[]) => { const t = total(rows); return `${size(t.tokens).padStart(9)} ${dim(`$${t.usd.toFixed(2)}`.padStart(10))}`; };
    say(`${''.padEnd(17)}${ranges.map(([name]) => bold(name.padStart(9)) + ' '.repeat(11)).join(' ')}`);
    const shown = agent ? [agent as AgentId] : AGENTS;
    for (const a of shown) say(`${who(a, 17)}${ranges.map(([, rows]) => cell(rows.filter((r) => r.source === a))).join(' ')}`);
    if (!agent) say(`${'All'.padEnd(17)}${ranges.map(([, rows]) => cell(rows)).join(' ')}`);
    const models = Map.groupBy(ranges[2]![1].filter((r) => shown.includes(r.source)), (r) => r.name);
    if (models.size) say(`\n${bold('By model, 30 days')}`);
    for (const [name, rows] of [...models].sort((a, b) => total(b[1]).tokens - total(a[1]).tokens)) say(`  ${name.slice(0, 30).padEnd(32)}${size(total(rows).tokens).padStart(9)} ${dim(rows[0]!.source === 'local' ? 'on this Mac'.padStart(11) : rows.some((r) => r.usd === null) ? 'no price listed' : `$${total(rows).usd.toFixed(2)}`.padStart(11))}`);
    say(dim(`\nIncludes tokens read from the cache. Dollars are what this would cost through the API (list prices of ${report.prices.date}), not what you paid.`));
    if (!report.history) say(dim('Only Sýnolo\'s own work is counted. To add your Claude Code and Codex sessions: synolo config countHistory true'));
  },
  async agents() {
    const agents = await (await connect()).get('/api/agents');
    if (flags.json) return json(agents);
    for (const a of AGENTS) say(`${agents[a].ok ? paint('green', 'ready') : paint('red', 'not ready')}`.padEnd(process.stdout.isTTY ? 20 : 11) + `${who(a)}${agents[a].detail}${agents[a].model ? dim(`  ${agents[a].model}`) : ''}`);
  },
  async phone() {
    const remote = await (await connect()).get<RemoteStatus>('/api/remote');
    if (flags.json) return json(remote);
    say(remote.running ? `${paint('green', 'On')}, at ${remote.hosts.join(' and ')}, port ${remote.port}.` : remote.error ? `${paint('red', 'Not running.')} ${remote.error}` : `Off. Turn it on with: synolo config remote.enabled true`);
    if (remote.enabled) say(dim(remote.away ? 'It has an address in a private network, so it also works away from home.' : 'It works on the same Wi-Fi. Away from home it needs a private network such as Tailscale.'));
    say(`Phones may ${remote.full ? '' : 'not '}use full access.`);
    say(remote.devices.length ? `\n${bold('Paired phones')}` : '\nNo phone is paired. Pair one in the app, in Settings under Phone.');
    for (const d of remote.devices) say(`  ${d.name.padEnd(28)}${dim(`last seen ${new Date(d.lastSeen).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}, paired ${new Date(d.added).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })}`)}`);
  },
  async config([key, ...rest]) {
    const client = await connect();
    const config = await client.get('/api/config');
    if (!key) return json(config);
    const path = key.split('.');
    const current = path.reduce((v: any, k) => (v && Object.hasOwn(v, k) ? v[k] : undefined), config);
    if (current === undefined) throw new Usage(`There is no setting called ${key}.`);
    if (!rest.length) return say(typeof current === 'object' ? JSON.stringify(current, null, 2) : String(current));
    const raw = rest.join(' ');
    const value = ['null', 'none', 'default'].includes(raw) ? null : typeof current === 'number' ? Number(raw) : typeof current === 'boolean' ? raw === 'true' : raw;
    if (typeof value === 'number' && !Number.isFinite(value)) throw new Usage(`${key} must be a number.`);
    if (typeof current === 'boolean' && raw !== 'true' && raw !== 'false') throw new Usage(`${key} must be true or false.`);
    if (Array.isArray(current)) throw new Usage(path[1] === 'models' ? 'Change the list with: synolo model add, or synolo model remove' : `${key} is kept by Sýnolo itself.`);
    if (current !== null && typeof current === 'object') throw new Usage(`${key} is a group. Set one of: ${Object.keys(current).map((k) => `${key}.${k}`).join(', ')}`);
    await client.call('PATCH', '/api/config', path.reduceRight<unknown>((v, k) => ({ [k]: v }), value));
    say(`${key} is now ${value ?? 'the default'}.${key === 'port' ? ' Restart the server to use it.' : ''}`);
  },
  async secret([name, extra]) {
    const which = name === 'set' ? extra : name;
    if (which !== 'openai' && which !== 'anthropic') throw new Usage('Choose which key: openai or anthropic.');
    const client = await connect();
    const value = flags.clear ? '' : need(await readSecret(`${which === 'openai' ? 'OpenAI' : 'Anthropic'} API key (hidden): `), 'the key');
    await client.call('PUT', `/api/secret/${which}`, { value });
    say(flags.clear ? 'Removed.' : 'Saved in your Keychain.');
  },
};

const CONSENT = {
  full: 'Full access lets agents read, change and delete any of your files, run any command and use the internet, without asking first.\nWhat they read goes to the AI you talk to (with the local model it stays on this Mac, apart from what it searches the web for).',
  screen: 'Screen control lets agents see your screen and use your mouse and keyboard, in any app and any account you are signed in to.\nPictures of your screen go to the AI you talk to (with the local model they stay on this Mac). Press Esc twice to stop them.',
};
/** The first time, the user has to agree. After that it is remembered, until turned off in Settings. */
async function consent(client: Client, what: 'full' | 'screen'): Promise<boolean> {
  if (!(await client.get<Config>('/api/config')).allow[what]) {
    say(CONSENT[what]);
    if (!process.stdin.isTTY) throw new Error(`You have not allowed this yet. To allow it: synolo config allow.${what} true`);
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    const answer = await rl.question('Allow it? [y/N] ');
    rl.close();
    if (!/^y(es)?$/i.test(answer.trim())) return false;
    await client.call('PATCH', '/api/config', { allow: { [what]: true } });
  }
  if (what === 'screen') {
    const mac = await client.get<MacStatus>('/api/mac');
    const missing = [!mac.accessibility && 'Accessibility', !mac.screen && 'Screen Recording'].filter(Boolean);
    if (mac.helper && missing.length) say(paint('yellow', `macOS still has to allow ${missing.join(' and ')} for ${mac.app}, in System Settings under Privacy & Security.`));
  }
  return true;
}
async function permissions(client: Client): Promise<{ full: boolean; screen: boolean }> {
  return { full: flags.full === true && await consent(client, 'full'), screen: flags.screen === true && await consent(client, 'screen') };
}

async function launch(request: Record<string, unknown>): Promise<void> {
  const client = await connect();
  const may = await permissions(client);
  if ((flags.full && !may.full) || (flags.screen && !may.screen)) return say('Not started.');
  const body = {
    ...request, projectDir: projectArg(), write: flags.write === true, app: flags.app === true, ...may, ...(flags.model ? { model: flags.model } : {}), ...(flags.effort ? { effort: flags.effort } : {}), ...(flags.file ? { files: flags.file } : {}), ...(flags.continue ? { continues: flags.continue } : {}),
    ...(flags.timeout ? { timeoutMin: wholeNumber(flags.timeout, '--timeout', 0) } : {}),
  };
  if (!flags.detach) { await follow(client, () => client.post<TaskView>('/api/runs', body)); return; }
  const task = await client.post<TaskView>('/api/runs', body);
  if (flags.json) json(task); else say(`Started ${short(task.id)}. Follow it with: synolo show ${short(task.id)}`);
}

const [command, ...args] = positionals;
try {
  if (flags.version) say(VERSION);
  else if (flags.help || !command || command === 'help') say(HELP);
  else if (!Object.hasOwn(commands, command)) throw new Usage(`Unknown command: ${command}`);
  else await commands[command]!(args);
} catch (error) {
  process.stderr.write(`${styleText('red', (error as Error).message, { stream: process.stderr })}\n`);
  if (error instanceof Usage) process.stderr.write('See: synolo --help\n');
  process.exitCode = error instanceof Usage ? 2 : 1;
  // Its timers would keep a server that could not start alive, and the app waits for it to end before it tries another port.
  if (command === 'serve') process.exit();
}
