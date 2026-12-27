import { closeSync, constants, existsSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, extname, join } from 'node:path';
import { asJson, clip, type Json } from './adapters/base.ts';
import { Browser, isLocalHost } from './browser.ts';
import type { Config } from './config.ts';
import { anyFile, anyPath, checkedFile, holdsHome, listFiles, ManifestError, isSecret, privatePath, readHead, safeFile, safePath, writablePath } from './files.ts';
import { capture } from './proc.ts';
import { Command, type Shell } from './sandbox.ts';
import type { Screen } from './screen.ts';
import { devices, Simulator } from './simulator.ts';
import type { Answer, Ask, Spent, ToolDef, ToolResult, Tools } from './types.ts';
import { shownPath, type Ledger } from './undo.ts';
import { isPrivateHost, readPage, searchWeb } from './web.ts';

const text = (description: string) => ({ type: 'string', description });
const whole = (description: string) => ({ type: 'integer', description });
const yes = (description: string) => ({ type: 'boolean', description });
export const define = (name: string, description: string, properties: Json = {}, required: string[] = []): ToolDef =>
  ({ name, description, inputSchema: { type: 'object', properties, required, additionalProperties: false } });

export const cut = (value: string, max: number): string => (value.length > max ? `${value.slice(0, max)}\n[cut: ${value.length - max} more characters]` : value);
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
const count = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

const need = (a: Json, key: string): string => {
  if (typeof a[key] !== 'string' || !a[key]) throw new ManifestError(`${key} is missing.`);
  return a[key];
};
const amount = (value: unknown, fallback: number, least: number, most: number): number => {
  const n = Math.floor(Number(value ?? fallback));
  return Number.isFinite(n) ? Math.min(Math.max(n, least), most) : fallback;
};
const on = (value: unknown) => value === true || value === 'true';

const PICTURES: Record<string, string> = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp' };
/** Models sometimes copy the line numbers that read_file shows into the text they want replaced. */
const unnumbered = (value: string): string | null =>
  value.split('\n').every((line) => /^\s*\d+\t/.test(line)) ? value.replace(/^\s*\d+\t/gm, '') : null;

export interface ToolboxOptions {
  /** The folder files are read from, and changed in when `write` is on. */
  root: string | null;
  /** Where commands run. Null when this agent may not run any. */
  shell: Omit<Shell, 'cwd'> | null;
  write: boolean;
  app: boolean;
  /** Every file on this Mac and any command, with nothing asked first. `root` is then only where it starts. */
  full: boolean;
  /** Keeps the files it changes as they were. Only with full access: otherwise it works in a copy. */
  ledger: Ledger | null;
  /** The user's screen, mouse and keyboard, and who to say is using them. */
  screen: { on: Screen; id: string; name: string; color: string; stopped: () => void } | null;
  /** Text whose web addresses the user has put in front of this agent. */
  given: string;
  /** May it put questions to the user? */
  asks: boolean;
  tmp: string;
  port: number;
  config: () => Config;
  /** Counts the tokens of a web search. */
  spent?: (spent: Spent) => void;
  signal: AbortSignal;
  /** The most characters one result may hold. */
  most: number;
  ask(request: Omit<Ask, 'id'>): Promise<Answer>;
  show(picture: Buffer, label: string): void;
  /** `call` is the whole call, to know it by when it is made again. */
  report(kind: 'tool_start' | 'tool_end', data: Record<string, unknown>, call?: string): void;
  /** What a lead runs its team with. These report themselves. */
  team: { defs: ToolDef[]; call(name: string, args: Json): Promise<string> } | null;
  /** Answer a question the user asked while you work. Null for workers, which have no such tool. */
  answerUser?: ((answer: string) => string[]) | null;
}

interface Entry { def: ToolDef; detail(a: Json): string; run(a: Json): ToolResult | string | Promise<ToolResult | string> }

const used = ({ page, name }: { page: string; name: string }): ToolResult => ({ ok: true, text: page, note: name });

/** Models send steps as a list, or as lines of text. */
const stepsOf = (value: unknown): string[] => (Array.isArray(value) ? value.map(String) : String(value ?? '').split('\n')).map((s) => s.trim()).filter(Boolean);

/** The user said no to something. */
class Refused extends ManifestError {}
/** Why an agent wants something, marked as its own words. */
const because = (reason: unknown) => { const why = clip(reason, 300); return why && `Its reason: ${why}${/[.!?]$/.test(why) ? '' : '.'}`; };

/** One agent's tools: which ones depends on what the user allowed, and none of them reach further than that. */
export class Toolbox implements Tools {
  private o: ToolboxOptions;
  private entries = new Map<string, Entry>();
  private commands = new Map<string, Command>();
  private browser: Browser | null = null;
  private simulator: Simulator | null = null;
  /** Sites the user has allowed, each with its subdomains. */
  private hosts = new Set<string>();
  /** Addresses it was given or found. It may read these pages, but not make up others: an address can carry the user's data away. */
  private links = new Set<string>();
  /** With full access: files as this agent last saw them. */
  private seen = new Map<string, string>();
  private approved = new Set<string>();
  private turn: Promise<unknown> = Promise.resolve();
  private calls = 0;

  constructor(o: ToolboxOptions) {
    this.o = o;
    if (o.root) this.addReading(o.root);
    if (o.root && o.write) this.addWriting(o.root);
    if (o.root && o.shell && o.config().commands !== 'off') this.addCommands(o.root, o.shell);
    if (o.app) { this.addBrowser(); this.addSimulator(o.root); }
    if (o.screen) this.addScreen(o.screen);
    if (o.config().web) { this.addWeb(); this.found(o.given); }
    if (o.answerUser) {
      this.add(define('answer_user', 'Answers a question the user asked while you work; the user sees it at once. Only for a question marked as one from the user.', { answer: text('A few plain sentences.') }, ['answer']),
        (a) => String(a.answer ?? ''),
        (a) => { o.answerUser!(need(a, 'answer')); return 'Answered the question. Go on with your work.'; });
    }
    if (o.asks) {
      this.add(define('ask_user', 'Ask the user a question and wait for the answer. They may be away, so only ask when you cannot sensibly go on without it.', { question: text('One clear question.') }, ['question']),
        (a) => String(a.question ?? ''),
        async (a) => {
          const { text: answer } = await o.ask({ kind: 'question', text: need(a, 'question').slice(0, 2000), reason: '' });
          return answer ? `The user answered: ${answer}` : 'The user did not answer. Use your best judgement, and say what you assumed.';
        });
    }
  }

  private add(def: ToolDef, detail: Entry['detail'], run: Entry['run']): void { this.entries.set(def.name, { def, detail, run }); }

  list(): ToolDef[] { return [...(this.o.team?.defs ?? []), ...[...this.entries.values()].map((e) => e.def)]; }

  async call(name: string, args: unknown): Promise<ToolResult> {
    const a = asJson(args);
    if (this.o.team?.defs.some((d) => d.name === name)) {
      try { return { ok: true, text: await this.o.team.call(name, a) }; } catch (error) { return { ok: false, text: message(error) }; }
    }
    const entry = this.entries.get(name);
    if (!entry) return { ok: false, text: `There is no tool called ${name}. You have: ${this.list().map((d) => d.name).join(', ')}.` };
    const id = `t${++this.calls}`;
    this.o.report('tool_start', { id, name, detail: clip(entry.detail(a), 400) }, `${name} ${JSON.stringify(a)}`);
    let result: ToolResult;
    let denied = false;
    try {
      this.o.signal.throwIfAborted();
      // Looked up each time, so that turning a permission off in Settings holds from that moment.
      const { allow } = this.o.config();
      if ((this.o.full && !allow.full) || (name.startsWith('screen_') && !allow.screen)) throw new Refused('The user has turned this permission off. Finish, and say what is missing.');
      const out = await entry.run(a);
      result = typeof out === 'string' ? { ok: true, text: out } : out;
    } catch (error) {
      denied = error instanceof Refused;
      result = { ok: false, text: message(error), note: clip(message(error), 160) };
    }
    this.o.report('tool_end', { id, ok: result.ok, ...(result.note ? { note: result.note } : {}), ...(denied ? { denied } : {}), ...(name === 'run_command' || name === 'check_command' ? { output: result.text.slice(-6000) } : {}) });
    return { ...result, text: cut(result.text, this.o.most) };
  }

  async refuse(name: string, args: unknown, why: string): Promise<ToolResult> {
    const a = asJson(args);
    const entry = this.entries.get(name);
    if (entry) {
      const id = `t${++this.calls}`;
      this.o.report('tool_start', { id, name, detail: clip(entry.detail(a), 400) }, `${name} ${JSON.stringify(a)}`);
      this.o.report('tool_end', { id, ok: false, note: clip(why, 160) });
    }
    return { ok: false, text: why };
  }

  /** Ask the user before going further than an agent may on its own. */
  private async permit(request: Omit<Ask, 'id'>): Promise<void> {
    const key = `${request.kind} ${request.text}`;
    if (this.approved.has(key)) return;
    const { allowed, text: why } = await this.o.ask(request);
    if (!allowed) throw new Refused(`The user did not allow this${why ? `, and said: "${why}"` : ''}. Do not try to get round it. Carry on without it, or finish and say what is missing.`);
    this.approved.add(key);
  }

  // --- Files ---

  private shown(path: string): string { return shownPath(this.o.root!, path); }
  private saw(path: string): void { const { mtimeMs, size } = statSync(path); this.seen.set(path, `${mtimeMs}/${size}`); }

  private addReading(root: string): void {
    const { full } = this.o;
    const place = full ? 'any folder on this Mac' : this.o.write ? 'your copy of the project' : 'the project';
    const where = full ? 'Its path: from the folder you start in, from ~ or from /.' : 'Path from the project folder.';
    this.add(define('read_file', `Read a file in ${place}, with line numbers. Also shows pictures.`, {
      path: text(where), start_line: whole('First line to read. Default 1.'), line_count: whole('How many lines. Default: as many as fit.'),
    }, ['path']), (a) => `${a.path ?? ''}${a.start_line ? ` from line ${a.start_line}` : ''}`, (a) => {
      const name = need(a, 'path');
      const path = full ? checkedFile(root, name) : safeFile(root, name);
      if (full) this.saw(path);
      const type = PICTURES[extname(path).toLowerCase()];
      if (type) {
        if (statSync(path).size > 4_000_000) throw new ManifestError(`${name} is too large a picture to show.`);
        return { ok: true, text: `${name} is a picture.`, image: { data: readFileSync(path).toString('base64'), mimeType: type } };
      }
      const { text: content, cut: partial } = readHead(path, 5_000_000);
      const lines = content.split('\n');
      if (lines.at(-1) === '' && lines.length > 1) lines.pop();
      const first = amount(a.start_line, 1, 1, lines.length);
      const wanted = amount(a.line_count, lines.length, 1, lines.length);
      const out: string[] = [];
      let size = 0;
      let next = first;
      for (; next < first + wanted && next <= lines.length; next++) {
        const line = `${next}\t${cut(lines[next - 1]!, 2000)}`;
        size += line.length + 1;
        if (size > this.o.most - 200 && out.length) break;
        out.push(line);
      }
      if (next <= lines.length) out.push(`[lines ${first} to ${next - 1} of ${lines.length}${partial ? ' or more' : ''}; read on with start_line ${next}]`);
      return { ok: true, text: content ? out.join('\n') : `${name} is empty.`, note: count(next - first, 'line') };
    });

    /** The files to go through, and what to put before their names. */
    const files = async (a: Json, pattern: unknown): Promise<{ base: string; under: string; names: string[] }> => {
      const folder = String(a.folder || '.');
      const like = pattern ? String(pattern) : undefined;
      if (!full) return { base: root, under: '', names: await listFiles(root, folder, like) };
      const base = anyPath(root, folder);
      if (full && privatePath(base)) throw new ManifestError(`${folder} is private app data, so it is not shared with agents.`);
      if (!existsSync(base)) throw new ManifestError(`${folder} does not exist.`);
      const under = this.shown(base);
      return statSync(base).isFile() ? { base: dirname(base), under: this.shown(dirname(base)), names: [basename(base)] } : { base, under: under === '.' ? '' : under, names: await listFiles(base, '.', like) };
    };
    this.add(define('list_files', `List the files in ${place}. Files git ignores are left out.${full ? ' Outside a git project, a folder shows only what is directly in it, unless you give a pattern.' : ''}`, {
      folder: text(full ? 'Which folder. Default: the one you start in.' : 'Only this folder.'), pattern: text('Only names that match, for example *.ts or src/**/*.css.'),
    }), (a) => [a.folder, a.pattern].filter(Boolean).join(' '), async (a) => {
      if (full && !a.pattern) {
        const dir = anyPath(root, String(a.folder || '.'));
        if (privatePath(dir)) throw new ManifestError('That folder is private app data.');
        const inGit = existsSync(dir) && (await capture('git', ['rev-parse', '--git-dir'], { cwd: statSync(dir).isDirectory() ? dir : dirname(dir) })).code === 0;
        if (existsSync(dir) && statSync(dir).isDirectory() && !inGit) {
          const names = readdirSync(dir, { withFileTypes: true }).filter((e) => { if (e.name === '.DS_Store') return false; try { const path = realpathSync(join(dir, e.name)); return !privatePath(path) && !isSecret(path); } catch { return false; } }).map((e) => e.name + (e.isDirectory() ? '/' : '')).sort();
          return { ok: true, text: `${this.shown(dir)} holds:\n${names.slice(0, 600).join('\n') || '(nothing)'}${names.length > 600 ? `\n[${names.length - 600} more]` : ''}`, note: count(names.length, 'item') };
        }
      }
      const { under, names } = await files(a, a.pattern);
      const list = names.map((n) => join(under, n));
      const shown = list.slice(0, 600);
      return { ok: true, text: list.length ? shown.join('\n') + (list.length > shown.length ? `\n[${list.length - shown.length} more; narrow it with folder or pattern]` : '') : 'No files match.', note: count(list.length, 'file') };
    });

    this.add(define('search', `Search the text of the files in ${place} with a regular expression. Returns file, line number and line.`, {
      pattern: text('A JavaScript regular expression.'), folder: text('Only this folder.'), files: text('Only file names that match, for example *.py.'), ignore_case: yes('Treat capitals and small letters alike.'),
    }, ['pattern']), (a) => String(a.pattern ?? ''), async (a) => {
      const { base, under, names } = await files(a, a.files);
      const input = JSON.stringify({ root: base, files: names, pattern: need(a, 'pattern'), ignoreCase: on(a.ignore_case), max: 200 });
      const { code, stdout, stderr } = await capture(process.execPath, [join(import.meta.dirname, 'search.ts')], { input, timeoutMs: 15_000, signal: this.o.signal });
      if (code !== 0) throw new ManifestError(/Invalid regular expression[^\n]*/.exec(stderr)?.[0] ?? 'That search took too long. Use a simpler pattern or fewer files.');
      const { found, lines } = JSON.parse(stdout) as { found: number; lines: string[] };
      const put = under ? lines.map((l) => join(under, l)) : lines;
      return { ok: true, text: found ? put.join('\n') + (found > lines.length ? `\n[${found - lines.length} more matches]` : '') : `Nothing matches in ${count(names.length, 'file')}.`, note: count(found, 'match', 'matches') };
    });
    if (full) {
      this.add(define('find_files', 'Find files and folders anywhere on this Mac, by name or by what is in them (Spotlight). Newest first.', {
        name: text('Part of the name.'), containing: text('Words in the text of the file, for example in a PDF or a document.'), folder: text('Only in this folder. Default: the home folder.'),
      }), (a) => [a.name, a.containing, a.folder].filter(Boolean).join(', '), async (a) => {
        // Goes inside a query of Spotlight's own language, so nothing may close the quotes early.
        const quote = (value: unknown) => String(value).replace(/["\\*]/g, '').trim();
        const parts = [a.name && `kMDItemFSName == "*${quote(a.name)}*"cd`, a.containing && `kMDItemTextContent == "${quote(a.containing)}*"cd`].filter(Boolean);
        if (!parts.length) throw new ManifestError('Give a name, or words to look for.');
        const { stdout } = await capture('/usr/bin/mdfind', ['-onlyin', anyPath(root, String(a.folder || '~')), parts.join(' && ')], { timeoutMs: 20_000, signal: this.o.signal });
        const found = stdout.split('\n').filter((p) => p && !privatePath(p) && !isSecret(p) && !/\/(node_modules|\.git)\//i.test(p)).flatMap((path) => { try { const { mtimeMs, size } = statSync(path); return [{ path, mtimeMs, size }]; } catch { return []; } }).sort((x, y) => y.mtimeMs - x.mtimeMs);
        const lines = found.slice(0, 100).map((f) => `${this.shown(f.path)}  ${new Date(f.mtimeMs).toLocaleDateString('en-CA')}  ${f.size < 1e6 ? `${Math.ceil(f.size / 1000)} KB` : `${(f.size / 1e6).toFixed(1)} MB`}`);
        return { ok: true, text: lines.length ? lines.join('\n') + (found.length > 100 ? `\n[${found.length - 100} more]` : '') : 'Spotlight finds nothing. It leaves out hidden and system files: look for those with a command.', note: count(found.length, 'match', 'matches') };
      });
    }
  }

  private addWriting(root: string): void {
    const { full, ledger } = this.o;
    const where = text(full ? 'Its path: from the folder you start in, from ~ or from /.' : 'Path from the project folder.');
    const target = (name: string): string => {
      if (!full) return writablePath(root, name);
      const path = anyPath(root, name);
      if (full && (privatePath(path) || isSecret(path))) throw new ManifestError(`${name} is secret or private app data.`);
      if (existsSync(path) && !statSync(path).isFile()) throw new ManifestError(`${name} is not a file.`);
      return path;
    };
    const save = (path: string, content: string) => {
      ledger?.before(path);
      mkdirSync(dirname(path), { recursive: true });
      const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW, 0o644);
      try { writeFileSync(fd, content); } finally { closeSync(fd); }
      ledger?.after(path);
      if (full) this.saw(path);
    };
    const lines = (value: string) => (value ? value.replace(/\n$/, '').split('\n').length : 0);

    this.add(define('edit_file', 'Replace text in a file. old_text must match the file exactly and only once, without the line numbers read_file shows.', {
      path: where, old_text: text('The text to replace.'), new_text: text('What to put there. Empty removes it.'), all: yes('Replace every place it appears.'),
    }, ['path', 'old_text', 'new_text']), (a) => String(a.path ?? ''), (a) => {
      const name = need(a, 'path');
      const path = target(name);
      if (full) anyFile(root, name); else safeFile(root, name);
      const before = readFileSync(path, 'utf8');
      let old = need(a, 'old_text');
      let fresh = String(a.new_text ?? '');
      if (!before.includes(old)) {
        const bare = unnumbered(old);
        if (bare !== null) { old = bare; fresh = unnumbered(fresh) ?? fresh; }
        if (before.includes('\r\n') && !old.includes('\r')) { old = old.replaceAll('\n', '\r\n'); fresh = fresh.replaceAll('\n', '\r\n'); }
      }
      const parts = before.split(old);
      if (parts.length === 1) throw new ManifestError(`old_text is not in ${name}. Read the file again and copy the text exactly, without line numbers.`);
      if (parts.length > 2 && !on(a.all)) throw new ManifestError(`old_text appears ${parts.length - 1} times in ${name}. Include more of the lines around it, or set all to true.`);
      save(path, parts.join(fresh));
      return { ok: true, text: `Changed ${name}.`, note: `+${lines(fresh)} -${lines(old)}` };
    });

    this.add(define('write_file', 'Create a file, or replace all of it. To change part of a file, use edit_file.', {
      path: where, content: text('The whole file.'),
    }, ['path', 'content']), (a) => String(a.path ?? ''), (a) => {
      const name = need(a, 'path');
      const content = String(a.content ?? '');
      const path = target(name);
      // Someone else may have written it: the user, or another agent.
      if (full && existsSync(path)) {
        const { mtimeMs, size } = statSync(path);
        const last = this.seen.get(path);
        if (last !== `${mtimeMs}/${size}`) throw new ManifestError(last ? `${name} has changed since you read it. Read it again, so that nothing is lost.` : `${name} already exists. Read it first, so that you know what you are replacing.`);
      }
      save(path, content);
      return { ok: true, text: `Wrote ${name}.`, note: count(lines(content), 'line') };
    });

    this.add(define('delete_file', full ? 'Move a file or folder to the Trash.' : 'Delete one file.', { path: where }, ['path']), (a) => String(a.path ?? ''), async (a) => {
      if (full) {
        const name = need(a, 'path');
        const path = anyPath(root, name);
        if (!existsSync(path)) throw new ManifestError(`${name} does not exist.`);
        if (holdsHome(path, realpathSync(homedir()))) throw new ManifestError('That is the home folder, or holds it.');
        const file = statSync(path).isFile();
        if (file) ledger?.before(path);
        const { code, stderr } = await capture('/usr/bin/trash', [path]);
        if (code !== 0) throw new ManifestError(`${name} could not be moved to the Trash. ${clip(stderr)}`);
        if (file) ledger?.after(path);
        return `Moved ${name} to the Trash.`;
      }
      const path = writablePath(root, need(a, 'path'));
      if (!existsSync(path)) throw new ManifestError(`${a.path} does not exist.`);
      rmSync(path);
      return `Deleted ${a.path}.`;
    });
  }

  // --- Commands ---

  private addCommands(root: string, shell: Omit<Shell, 'cwd'>): void {
    const free = this.o.full;
    this.add(define('run_command', free
      ? 'Run a shell command (bash) on the user\'s Mac, with the same access as the user: every file, the internet, and other apps (open, osascript, shortcuts). It cannot answer questions that a command asks, and sudo does not work.'
      : 'Run a shell command (bash) in your copy of the project. It runs in a sandbox: it can change files in your copy and reach servers on this Mac, but not the internet, other folders or other apps.', {
      command: text('The command.'), folder: text(free ? 'Folder to run it in. Default: the one you start in.' : 'Folder to run it in, from the project folder.'),
      timeout_seconds: whole('Stop it after this long. Default 120, at most 900.'),
      background: yes('Leave it running and return at once, for a dev server or a long job. Look at it with check_command.'),
      ...(free ? {} : {
        full_access: yes('Run it outside the sandbox, for example to install packages or build an app with Xcode. The user is asked each time, so only when it is really needed.'),
        reason: text('With full_access: why it is needed, in a few words for the user.'),
      }),
    }, ['command']), (a) => String(a.command ?? ''), async (a) => {
      const line = need(a, 'command');
      const cwd = free ? anyPath(root, String(a.folder || '.')) : safePath(root, String(a.folder || '.'));
      if (!existsSync(cwd) || !statSync(cwd).isDirectory()) throw new ManifestError(`${a.folder} is not a folder.`);
      const full = free || on(a.full_access);
      if ((full && !free) || this.o.config().commands === 'ask') await this.permit({ kind: 'command', text: line, reason: `${because(a.reason)}${full ? ' This runs outside the sandbox, with the same access as you.' : ''}`.trim() });
      const command = new Command({ ...shell, cwd }, line, !full);
      const id = `c${this.commands.size + 1}`;
      this.commands.set(id, command);
      if (on(a.background)) {
        await command.wait(2500, this.o.signal);
        return command.ended ? this.outcome(command) : { ok: true, text: `Running in the background as ${id}.\n${command.output(true)}`.trim(), note: `running as ${id}` };
      }
      const seconds = amount(a.timeout_seconds, 120, 1, 900);
      if (await command.wait(seconds * 1000, this.o.signal)) return this.outcome(command);
      await command.stop();
      return { ok: false, text: `Stopped after ${seconds} seconds. Use background: true for something that keeps running.\n${command.output()}`.trim(), note: `stopped after ${seconds} s` };
    });

    this.add(define('check_command', 'See what a background command has printed since you last looked, and whether it is still running.', {
      id: text('Such as c1.'), wait_seconds: whole('Wait up to this long for it to end. Default 0, at most 300.'), stop: yes('Stop it.'),
    }, ['id']), (a) => `${a.id ?? ''}${on(a.stop) ? ' stop' : ''}`, async (a) => {
      const command = this.commands.get(String(a.id));
      if (!command) throw new ManifestError(`There is no command called ${a.id}.`);
      if (on(a.stop) && !command.ended) {
        await command.stop();
        return { ok: true, text: `Stopped.\n${command.output(true)}`.trim(), note: 'stopped' };
      }
      await command.wait(amount(a.wait_seconds, 0, 0, 300) * 1000, this.o.signal);
      return command.ended ? this.outcome(command, true) : { ok: true, text: `Still running.\n${command.output(true) || '(nothing new)'}`, note: 'still running' };
    });
  }

  private outcome(command: Command, fresh = false): ToolResult {
    this.o.ledger?.settle(command.started);
    const printed = command.output(fresh);
    const ok = command.code === 0;
    const status = command.code === null ? 'It was stopped' : `Exit code ${command.code}`;
    // Say what the sandbox did, or a model keeps trying to fix the wrong thing.
    const blocked = !ok && command.sandboxed && /operation not permitted|\bEPERM\b|could not resolve host|ENOTFOUND|EAI_AGAIN|nodename nor servname|temporary failure in name resolution/i.test(printed);
    return {
      ok, note: ok ? `${((Date.now() - command.started) / 1000).toFixed(1)} s` : status.toLowerCase(),
      text: `${status}.\n${printed || '(no output)'}${blocked ? '\n\n[The sandbox may have blocked part of this. If the task really needs it, run it again with full_access and a reason, and the user will be asked.]' : ''}`,
    };
  }

  // --- Browser and simulators ---

  /** Steps in an app run one at a time, in the order they were asked for. */
  /** The user allowed a site since the browser started. */
  private newSites = false;
  private inTurn<T>(work: () => Promise<T>): Promise<T> {
    const next = this.turn.then(work, work);
    this.turn = next.catch(() => {});
    return next;
  }
  private async permitSites(sites: string[], reason: unknown): Promise<boolean> {
    const wanted = [...new Set(sites.map((s) => s.toLowerCase()))].filter((s) => !isLocalHost(s) && ![...this.hosts].some((h) => s === h || s.endsWith(`.${h}`)));
    const odd = wanted.find((s) => !/^[a-z\d]([a-z\d.-]*[a-z\d])?$/.test(s));
    if (odd) throw new ManifestError(`${odd} is not a site name.`);
    if (!wanted.length || this.o.full) return false;
    await this.permit({ kind: 'site', text: wanted.join(', '), reason: because(reason) });
    for (const site of wanted) this.hosts.add(site);
    return true;
  }
  private address(raw: string): URL {
    let url: URL;
    try { url = new URL(/^[a-z][a-z\d+.-]*:\/\//i.test(raw) ? raw : `http://${raw}`); } catch { throw new ManifestError(`${raw} is not an address.`); }
    if (isLocalHost(url.hostname) && Number(url.port || 80) === this.o.port) throw new ManifestError('That is Secondo itself, which agents may not use.');
    return url;
  }
  private page(): Browser {
    if (!this.browser || this.browser.closed) throw new ManifestError('No page is open. Use browser_open first.');
    return this.browser;
  }

  private addBrowser(): void {
    const target = text('The number shown in [ ] beside it, or its exact label.');
    this.add(define('browser_open', 'Open a web page in your own browser and get its text, with a [number] beside everything you can use. '
      + (this.o.full ? 'It is a window of your own, where the user is not signed in to anything.' : 'Pages on this Mac open at once. For any other site the user is asked first.'), {
      url: text('For example http://localhost:3000.'), width: whole('Window width, for example 390 for a phone.'), height: whole('Window height.'),
      other_hosts: { type: 'array', items: { type: 'string' }, description: 'Other sites the page needs, such as one that serves its fonts. The user is asked about these too.' },
      reason: text('For another site: why you need it, in a few words for the user.'),
    }, ['url']), (a) => String(a.url ?? ''), async (a) => {
      const url = this.address(need(a, 'url'));
      if (!/^https?:$/.test(url.protocol)) throw new ManifestError('Only http and https pages can be opened.');
      // Asked before taking a turn, so that the agent can go on using the page while the user decides.
      if (await this.permitSites([url.hostname, ...(Array.isArray(a.other_hosts) ? a.other_hosts.map(String) : [])], a.reason)) this.newSites = true;
      return this.inTurn(async () => {
        // Chrome takes the list of sites only when it starts, so it starts again with the same profile.
        if (this.newSites && this.browser) { await this.browser.close(true); this.browser = null; }
        this.newSites = false;
        if (!this.browser || this.browser.closed) {
          const { bin, show } = this.o.config().browser;
          this.browser = await Browser.open({ bin, show, dir: join(this.o.tmp, 'chrome'), hosts: this.o.full ? null : this.hosts, notPort: this.o.port });
        }
        const size = a.width || a.height ? { width: amount(a.width, 1280, 240, 2560), height: amount(a.height, 860, 240, 2560) } : undefined;
        return this.browser.goto(url.href, size);
      });
    });
    this.add(define('browser_look', 'Read the open page again, with fresh numbers and anything it reported since, such as errors.'), () => '', () => this.inTurn(() => this.page().look()));
    this.add(define('browser_click', 'Click something on the open page, and read the page again.', { target }, ['target']), (a) => String(a.target ?? ''),
      (a) => this.inTurn(async () => used(await this.page().click(String(a.target ?? '')))));
    this.add(define('browser_type', 'Fill in a field on the open page, replacing what it holds, or choose an option in a list.', {
      target, text: text('What to type, or the option to choose.'), press_enter: yes('Press Enter afterwards.'),
    }, ['target', 'text']), (a) => String(a.target ?? ''), (a) => this.inTurn(async () => used(await this.page().type(String(a.target ?? ''), String(a.text ?? ''), on(a.press_enter)))));
    this.add(define('browser_screenshot', 'Take a picture of the open page. The user sees it too.', { full_page: yes('The whole page, not only what fits in the window.') }), () => '', (a) => this.inTurn(async () => {
      const page = this.page();
      return this.picture(await page.screenshot(on(a.full_page)), await page.title());
    }));
  }
  private picture(data: Buffer, label: string): ToolResult {
    this.o.show(data, label);
    return { ok: true, text: `Picture of ${label}.`, image: { data: data.toString('base64'), mimeType: 'image/jpeg' } };
  }

  private addSimulator(root: string | null): void {
    const { signal } = this.o;
    const running = () => {
      if (!this.simulator) throw new ManifestError('No simulator is running. Use simulator_start first.');
      return this.simulator;
    };
    this.add(define('simulator_start', 'Start an iPhone or iPad simulator of your own, or see which there are. It is switched off when you finish. You cannot tap in it: use links, launching apps and screenshots.', { device: text('Its name. Leave out for the list.') }),
      (a) => String(a.device ?? 'list'), (a) => this.inTurn(async () => {
        if (!a.device) return (await devices()).map((d) => `${d.name} (${d.system})${d.on ? ', in use' : ''}`).join('\n') || 'There are no simulators on this Mac.';
        if (this.simulator) throw new ManifestError(`You already have ${this.simulator.device.name} running.`);
        this.simulator = await Simulator.start(String(a.device), signal);
        return `${this.simulator.device.name} (${this.simulator.device.system}) is running.`;
      }));
    if (root) {
      this.add(define('simulator_install', 'Install an app you built, from its .app folder. The user is asked first.', { app: text('Path to the .app folder, from the project folder.') }, ['app']), (a) => String(a.app ?? ''), async (a) => {
        const path = safePath(root, need(a, 'app'));
        if (!path.endsWith('.app')) throw new ManifestError(`${a.app} is not an .app folder.`);
        const sim = running();
        await this.permit({ kind: 'command', text: `Install and run ${basename(path)} in the ${sim.device.name} simulator`, reason: 'Apps in a simulator run outside the sandbox.' });
        return this.inTurn(async () => {
          await sim.install(path, signal);
          return `Installed ${basename(path)}.`;
        });
      });
    }
    this.add(define('simulator_launch', 'Launch an installed app, from the start.', { bundle_id: text('For example com.apple.mobilesafari.') }, ['bundle_id']), (a) => String(a.bundle_id ?? ''), (a) => this.inTurn(async () => {
      const id = need(a, 'bundle_id');
      if (!/^[\w.-]+$/.test(id)) throw new ManifestError(`${id} is not a bundle id.`);
      await running().launch(id, signal);
      return `Launched ${id}.`;
    }));
    this.add(define('simulator_open_url', 'Open a web page or an app link in the simulator. For sites that are not on this Mac the user is asked first.', { url: text('A web address or an app link.'), reason: text('For another site: why you need it.') }, ['url']), (a) => String(a.url ?? ''), async (a) => {
      const url = this.address(need(a, 'url'));
      running();
      if (/^https?:$/.test(url.protocol)) await this.permitSites([url.hostname], a.reason);
      return this.inTurn(async () => {
        await running().openUrl(url.href, signal);
        return `Opened ${url.href}.`;
      });
    });
    this.add(define('simulator_screenshot', 'Take a picture of the simulator. The user sees it too.'), () => '', () => this.inTurn(async () => {
      const sim = running();
      mkdirSync(this.o.tmp, { recursive: true, mode: 0o700 });
      return this.picture(await sim.screenshot(this.o.tmp, signal), sim.device.name);
    }));
  }

  // --- The user's own screen ---

  private addScreen(o: NonNullable<ToolboxOptions['screen']>): void {
    const user = { id: o.id, name: o.name, color: o.color, most: Math.min(this.o.most - 2000, 20_000), port: this.o.port, stopped: o.stopped };
    const use = async (request: Parameters<Screen['use']>[1]): Promise<ToolResult> => {
      const { ok, text: said, label, picture, note } = await o.on.use(user, request, this.o.signal);
      if (picture) this.o.show(picture, `the screen${label ? `, with ${label} in front` : ''}`);
      return { ok, text: said, ...(note || !ok ? { note: clip(note || said, 160) } : {}), ...(picture ? { image: { data: picture.toString('base64'), mimeType: 'image/jpeg' } } : {}) };
    };
    this.add(define('screen_look', 'See the user\'s screen: a picture of it, and the app in front in words, with a [number] beside everything you can use.', { app: text('Bring this running app to the front first.') }), (a) => String(a.app ?? ''),
      (a) => use({ do: 'look', ...(a.app ? { app: String(a.app) } : {}) }));
    this.add(define('screen_do', `Use the mouse and keyboard on the user's screen, and see the result as screen_look shows it. Give one step or several, done in order until one fails:
open Safari (an app, a file or a web address)
click 12 (a number from the latest look, a point in the picture such as 640,380, or a name such as "Save")
double_click, right_click, hover (used like click)
type Hello there (into whatever has the cursor; \\n is Return)
press cmd+s
menu File > Save As…
scroll down 5 (or up, left, right; add "at 12" to say where)
drag 12 to 640,380
wait 2 (seconds)`, {
      steps: { type: 'array', items: { type: 'string' }, description: 'The steps, for example ["click \\"Search\\"", "type weather", "press return"].' },
    }, ['steps']), (a) => stepsOf(a.steps).join('; '), (a) => {
      const steps = stepsOf(a.steps);
      if (!steps.length) throw new ManifestError('steps is empty.');
      if (steps.length > 40) throw new ManifestError('That is more than 40 steps. Do fewer, and look at the result.');
      return use({ do: 'act', steps });
    });
  }

  // --- The web ---

  /** Take note of the addresses in a text. */
  private found(content: string): void {
    for (const [raw] of content.matchAll(/https?:\/\/[^\s<>"'`|)\]}]+/g)) this.link(raw.replace(/[.,;:!?*]+$/, ''));
    // People leave out the first part.
    for (const [raw] of content.matchAll(/(?<![\w@/.-])(?:[a-z\d-]+\.)+[a-z]{2,12}(?:\/[^\s<>"'`|)\]}]*)?/gi)) this.link(`https://${raw.replace(/[.,;:!?*]+$/, '')}`);
  }
  private link(raw: string): void { try { const url = new URL(raw); url.hash = ''; this.links.add(url.href.replace(/^http:/, 'https:')); } catch { /* not an address */ } }
  private known(url: URL): boolean { const bare = new URL(url); bare.hash = ''; return this.links.has(bare.href.replace(/^http:/, 'https:')); }

  private addWeb(): void {
    this.add(define('web_search', 'Search the web. Returns pages with their addresses. Read the ones that matter with web_fetch.', { query: text('What to look for.') }, ['query']), (a) => String(a.query ?? ''), async (a) => {
      const results = await searchWeb(this.o.config(), need(a, 'query').slice(0, 400), this.o.signal, this.o.spent);
      this.found(results);
      return { ok: true, text: results, note: count(results.match(/https?:\/\//g)?.length ?? 0, 'result') };
    });
    this.add(define('web_fetch', `Read a web page or a text file on the web.${this.o.full ? '' : ' Pages you found by searching, on other pages or in the task open at once. For any other address the user is asked first.'}`, {
      url: text('Its full address.'), start: whole('Go on from this character, when an earlier answer was cut.'), ...(this.o.full ? {} : { reason: text('For another address: why you need it, in a few words for the user.') }),
    }, ['url']), (a) => String(a.url ?? ''), async (a) => {
      const raw = need(a, 'url');
      const first = this.address(/^[a-z][a-z\d+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`);
      if (!this.o.full && !this.known(first)) await this.permitSites([first.hostname], a.reason);
      const page = await readPage(first.href, (url) => {
        // Also where a page sends it on to.
        if (!/^https?:$/.test(url.protocol)) throw new ManifestError('Only http and https pages can be read.');
        this.address(url.href);
        if (!this.o.full && isPrivateHost(url.hostname)) throw new ManifestError(`${url.host} is on the user's own network. Use browser_open or a command for that, if you have them.`);
      }, this.o.signal);
      this.found(page);
      const from = amount(a.start, 0, 0, page.length);
      const room = this.o.most - 200;
      return { ok: true, text: page.slice(from, from + room) + (page.length > from + room ? `\n[cut: ${page.length - from - room} more characters; read on with start ${from + room}]` : ''), note: page.split(' at ')[0]!.slice(0, 80) };
    });
  }

  /** Stop everything this agent started. */
  async close(): Promise<void> {
    this.o.screen?.on.release(this.o.screen.id);
    // Commands that have ended too: a server started with & outlives its command.
    const commands = [...this.commands.values()].map((c) => c.stop());
    // Let a browser or simulator that is still starting up finish, so that it can be closed.
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([this.turn, new Promise((resolve) => { timer = setTimeout(resolve, 5000); })]);
    clearTimeout(timer);
    await Promise.all([this.browser?.close(), this.simulator?.close(), ...commands]);
    try { rmSync(this.o.tmp, { recursive: true, force: true }); } catch { /* a read-only cache someone left there */ }
  }
}
