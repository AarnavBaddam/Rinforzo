import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { AGENTS, type AgentId } from './types.ts';

/** A model server on this Mac, or one it can reach. */
export interface LocalModel {
  id: string;
  name: string;
  url: string;
  /** The command that starts its server. Without one, the user starts it. */
  start: string | null;
  /** Which model to ask for, when one server offers several. */
  model: string | null;
  /** Optional OpenRouter model id for price matching. */
  openrouter?: string | null;
}

export const WORKLOADS = ['less', 'normal', 'more'] as const;
export type Workload = (typeof WORKLOADS)[number];

export interface Config {
  port: number;
  lead: AgentId;
  claude: { model: string | null; effort: string | null; bin: string };
  /** searchModel: a quick one, for looking things up on the web. */
  codex: { model: string | null; effort: string | null; bin: string; searchModel: string };
  /**
   * `active` is the one in use unless a task names another. idleMin: free a model's memory after this long unused; 0 is never.
   * parallel: how many may run at once, never more than fit; 0 leaves it to what this Mac has.
   */
  local: { active: string; models: LocalModel[]; thinking: boolean; effort: string | null; maxTokens: number; idleMin: number; parallel: number };
  /** sandboxed: run at once, but locked in. ask: ask the user before each one. off: no commands. */
  commands: 'sandboxed' | 'ask' | 'off';
  /** What the user has agreed to in principle. Each task still has to be given it. */
  allow: { full: boolean; screen: boolean };
  /** The connection for the user's phones (src/remote.ts). full: they may use full access too, where `allow.full` is on. */
  remote: { enabled: boolean; port: number; full: boolean };
  /** May agents search the web and read pages? */
  web: boolean;
  worktree: { branchPrefix: string };
  browser: { bin: string; show: boolean };
  /** How much of a team's work each one gets, next to the others. The lead is told, and reminded. */
  workload: Record<AgentId, Workload>;
  /** Whether the lead may also hire a second agent of its own kind. */
  leadHelps: boolean;
  /** When a plan's limit stops a run, go on by itself once the limit has reset. */
  autoContinue: boolean;
  /** How often a lead gets to see what its workers are doing, in minutes. */
  checkEveryMin: number;
  /** Working-time limits in minutes. 0 is no limit. */
  taskTimeoutMin: number;
  runTimeoutMin: number;
  /** Prompts and outputs stay in memory only unless this is on. */
  saveContent: boolean;
  retentionDays: number;
  /** minimal: runtime numbers only. standard: plus request timestamps. detailed: plus per-token gaps. */
  telemetry: 'minimal' | 'standard' | 'detailed';
  /** Count what the user's own Claude Code and Codex sessions used as well. Reads their logs, so it needs a yes. */
  countHistory: boolean;
  /** Send the developer anonymous counts of what is used (src/pulse.ts). Off until the user says yes. */
  share: boolean;
  /** The user has been through the first steps. */
  welcomed: boolean;
  bench: { runs: number; maxTokens: number; thresholdPct: number };
  recentProjects: string[];
  projects: string[];
  /** Folders opened in Git that are not projects, newest first. */
  gitFolders: string[];
  /** Existing configs are seeded from recentProjects exactly once. */
  projectsSeeded: boolean;
  /** Existing configs had their old forced time limits cleared to none, exactly once. */
  timeLimitsReset: boolean;
}

export const DEFAULTS: Config = {
  port: 4517,
  lead: 'claude',
  claude: { model: null, effort: null, bin: 'claude' },
  codex: { model: null, effort: null, bin: 'codex', searchModel: 'gpt-6-luna' },
  local: { effort: null, active: 'local', models: [{ id: 'local', name: 'Local model', url: 'http://127.0.0.1:8080', start: null, model: null }], thinking: false, maxTokens: 8192, idleMin: 15, parallel: 0 },
  commands: 'sandboxed',
  allow: { full: false, screen: false },
  remote: { enabled: false, port: 4518, full: false },
  web: true,
  worktree: { branchPrefix: 'synolo' },
  browser: { bin: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', show: false },
  // A model on this Mac costs nothing to run.
  workload: { claude: 'normal', codex: 'normal', local: 'more' },
  leadHelps: false,
  autoContinue: true,
  checkEveryMin: 3,
  // 0 is no limit.
  taskTimeoutMin: 0,
  runTimeoutMin: 0,
  saveContent: false,
  retentionDays: 30,
  telemetry: 'standard',
  countHistory: false,
  share: false,
  welcomed: false,
  bench: { runs: 10, maxTokens: 128, thresholdPct: 1 },
  recentProjects: [],
  projects: [],
  gitFolders: [],
  projectsSeeded: false,
  timeLimitsReset: false,
};

export function dataDir(): string {
  const dir = process.env.SYNOLO_HOME ?? join(homedir(), '.synolo');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

/** Why a phone may not use full access, in words for the user. Null when it may: that takes a yes in two places. */
export function phoneBar({ allow, remote }: Config): string | null {
  if (allow.full && remote.full) return null;
  const where = [!allow.full && '“Full access” under Permissions', !remote.full && '“Phones may use full access” under Phone'].filter(Boolean).join(' and ');
  return `Phones may not use full access. To allow it, open Settings in Sýnolo on your Mac and turn on ${where}.`;
}

/** A folder with nothing in it, to start agents in that should only see what they are sent. */
export function emptyDir(): string {
  const dir = join(dataDir(), 'empty');
  mkdirSync(dir, { recursive: true });
  return dir;
}

type Plain = Record<string, unknown>;
const isPlain = (v: unknown): v is Plain => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Overlay `patch` on `base`, keeping only known keys whose type matches. */
export function merge<T>(base: T, patch: unknown): T {
  if (!isPlain(base) || !isPlain(patch)) return base;
  const out: Plain = { ...base };
  for (const [key, value] of Object.entries(patch)) {
    if (!Object.hasOwn(base, key)) continue;
    const old = (base as Plain)[key];
    if (isPlain(old)) out[key] = merge(old, value);
    else if (old === null || value === null) {
      if (value === null || ['string', 'number', 'boolean'].includes(typeof value)) out[key] = value;
    } else if (typeof old === typeof value && Array.isArray(old) === Array.isArray(value)) out[key] = value;
  }
  return out as T;
}

const NULLABLE = new Set(['claude.model', 'claude.effort', 'codex.model', 'codex.effort', 'local.effort']);
const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
const CHOICES: Record<string, readonly string[]> = {
  lead: AGENTS,
  telemetry: ['minimal', 'standard', 'detailed'],
  commands: ['sandboxed', 'ask', 'off'],
  'workload.claude': WORKLOADS, 'workload.codex': WORKLOADS, 'workload.local': WORKLOADS,
  'claude.effort': EFFORTS, 'codex.effort': EFFORTS, 'local.effort': EFFORTS,
};
const RANGES: Record<string, [number, number]> = {
  port: [1024, 65535], 'remote.port': [1024, 65535], checkEveryMin: [1, 30], taskTimeoutMin: [0, 10080], runTimeoutMin: [0, 10080], retentionDays: [1, 3650],
  'local.maxTokens': [16, 131072], 'local.idleMin': [0, 720], 'local.parallel': [0, 8], 'bench.runs': [2, 50], 'bench.maxTokens': [16, 4096], 'bench.thresholdPct': [0.1, 50],
};

function normalizeLegacyClaude(model: string): string {
  const aliases: Record<string, string> = { opus: 'claude-opus-5-6', sonnet: 'claude-sonnet-5-6', haiku: 'claude-haiku-5-5', fable: 'claude-fable-5-2' };
  if (aliases[model]) return aliases[model]!;
  if (model.startsWith('claude-')) return model;
  const m = /^(opus|sonnet|haiku|fable|mythos)-(\d+)\.(\d+)(?:-(\d{8}))?$/.exec(model);
  if (m) return `claude-${m[1]}-${m[2]}-${m[3]}${m[4] ? `-${m[4]}` : ''}`;
  return model.replace(/^(opus|sonnet|haiku|fable|mythos)-(\d+)$/, 'claude-$1-$2');
}
/** Keep only the known fields, so the list stays tidy whoever sends it. */
function tidyModels(list: unknown[]): LocalModel[] {
  const text = (v: unknown) => (typeof v === 'string' ? v.trim() : '');
  return list.filter(isPlain).map((m) => ({ id: text(m.id), name: text(m.name), url: text(m.url).replace(/\/+$/, ''), start: text(m.start) || null, model: text(m.model) || null, ...(typeof m.openrouter === 'string' && m.openrouter.trim() ? { openrouter: m.openrouter.trim() } : {}) }));
}
/** Words the `synolo model` command uses itself. */
const TAKEN = ['add', 'remove', 'stop'];
function modelProblems(models: LocalModel[]): string[] {
  if (!models.length) return ['There has to be at least one local model'];
  return models.flatMap((m, i) => [
    ...(!/^[a-z0-9][a-z0-9._-]{0,39}$/.test(m.id) || TAKEN.includes(m.id) ? [`"${m.id}" cannot be used as a short name`] : []),
    ...(models.findIndex((x) => x.id === m.id) !== i ? [`There are two local models called ${m.id}`] : []),
    ...(!m.name || m.name.length > 60 ? ['A local model needs a name of up to 60 characters'] : []),
    ...(!/^https?:\/\/[^\s/]+(\/\S*)?$/.test(m.url) ? [`${m.name || m.id} needs an address that starts with http:// or https://`] : []),
    ...(m.start && (m.start.length > 500 || /[\r\n]/.test(m.start)) ? [`The start command for ${m.name} must be one line`] : []),
  ]);
}
/** Settings that depend on each other. */
function settle(config: Config): Config {
  const models = tidyModels(config.local.models);
  const active = models.some((m) => m.id === config.local.active) ? config.local.active : models[0]?.id ?? '';
  const claude = { ...config.claude, model: config.claude.model && normalizeLegacyClaude(config.claude.model) };
  return { ...config, claude, local: { ...config.local, models, active } };
}

function problems(value: unknown, path = ''): string[] {
  if (path === 'local.models') return modelProblems(value as LocalModel[]);
  if (isPlain(value)) return Object.entries(value).flatMap(([k, v]) => problems(v, path ? `${path}.${k}` : k));
  if (value === null) return NULLABLE.has(path) ? [] : [`${path} cannot be empty`];
  const choice = CHOICES[path];
  if (choice && !choice.includes(String(value))) return [`${path} must be one of ${choice.join(', ')}`];
  const range = RANGES[path];
  if (range && !(typeof value === 'number' && value >= range[0] && value <= range[1])) return [`${path} must be ${range[0]} to ${range[1]}`];
  if (['local.parallel', 'remote.port'].includes(path) && !Number.isInteger(value)) return [`${path} must be a whole number`];
  if (path === 'worktree.branchPrefix' && !/^[\w][\w.-]*$/.test(String(value))) return [`${path} may hold only letters, digits, dots and dashes`];
  return [];
}

const file = () => join(dataDir(), 'config.json');

export function loadConfig(): Config {
  if (!existsSync(file())) return structuredClone(DEFAULTS);
  let saved: unknown;
  try {
    saved = JSON.parse(readFileSync(file(), 'utf8'));
  } catch (cause) {
    throw new Error(`${file()} is not valid JSON. Fix or remove it.`, { cause });
  }
  // Before there was a list, there was one address.
  const old = isPlain(saved) && isPlain(saved.local) ? saved.local : {};
  if (typeof old.url === 'string' && !old.models) old.models = [{ ...DEFAULTS.local.models[0], url: old.url, model: old.model }];
  // How many local jobs at once was a plain number until it was worked out. More than one was somebody's choice.
  const wish = isPlain(saved) && isPlain(saved.concurrency) ? saved.concurrency.local : null;
  if (typeof wish === 'number' && wish > 1 && old.parallel === undefined) (saved as Plain).local = { ...old, parallel: Math.min(Math.round(wish), 8) };
  const config = settle(merge(structuredClone(DEFAULTS), saved));
  // Seed once from the old recent list, including the empty case. The marker prevents a removed
  // project from being reintroduced on the next launch. The same way, clear the time limits a user
  // was given before there was a choice: once, so a limit set after this stays.
  if (!config.projectsSeeded || !config.timeLimitsReset) {
    const patch: Record<string, unknown> = {};
    if (!config.projectsSeeded) {
      const projects = (isPlain(saved) && Object.hasOwn(saved, 'projects')) ? config.projects : config.recentProjects.filter((p) => existsSync(p) && (() => { try { return statSync(p).isDirectory(); } catch { return false; } })());
      patch.projects = [...new Set(projects)];
      patch.projectsSeeded = true;
    }
    if (!config.timeLimitsReset) { patch.taskTimeoutMin = 0; patch.runTimeoutMin = 0; patch.timeLimitsReset = true; }
    return saveConfig(config, patch);
  }
  const bad = problems(config);
  if (bad.length) throw new Error(`${file()}: ${bad.join('; ')}`);
  return config;
}

/** Only what differs from the defaults is saved, so a better default still reaches someone who changed something else. */
function changed(value: Plain, base: Plain): Plain {
  const out: Plain = {};
  for (const [key, v] of Object.entries(value)) {
    const b = base[key];
    if (isPlain(v) && isPlain(b)) {
      const inner = changed(v, b);
      if (Object.keys(inner).length) out[key] = inner;
    } else if (JSON.stringify(v) !== JSON.stringify(b)) out[key] = v;
  }
  return out;
}

export function saveConfig(current: Config, patch: unknown): Config {
  // A file written by this version has had the old forced limits cleared, even on a fresh install
  // where loadConfig never got to say so. Only a file from an older version is reset on load.
  const next = settle(merge(current, patch));
  next.timeLimitsReset = true;
  const bad = problems(next);
  if (bad.length) throw new Error(bad.join('; '));
  const tmp = `${file()}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(changed(next as unknown as Plain, DEFAULTS as unknown as Plain), null, 2) + '\n', { mode: 0o600 });
  renameSync(tmp, file());
  return next;
}

// Secrets live in the macOS Keychain, never in the config file or the event log.
const SERVICE = process.env.SYNOLO_KEYCHAIN_SERVICE ?? 'dev.synolo';
const run = (args: string[], input?: string) =>
  new Promise<{ code: number; out: string }>((resolve) => {
    const child = execFile('/usr/bin/security', args, (error, stdout) =>
      resolve({ code: error ? 1 : 0, out: stdout }));
    child.stdin?.on('error', () => {});
    child.stdin?.end(input);
  });

export type SecretName = 'openai' | 'anthropic';
/** What Claude Code needs to use the saved key. Nothing, when it is to use its own sign-in. */
export async function claudeKey(): Promise<Record<string, string>> {
  const key = await getSecret('anthropic');
  return key ? { ANTHROPIC_API_KEY: key } : {};
}
/** The same for Codex, which then leaves the ChatGPT sign-in alone. */
export async function codexKey(): Promise<Record<string, string>> {
  const key = await getSecret('openai');
  return key ? { CODEX_API_KEY: key } : {};
}
const cache = new Map<SecretName, string | null>();

export async function getSecret(name: SecretName): Promise<string | null> {
  const hit = cache.get(name);
  if (hit !== undefined) return hit;
  if (process.env.SYNOLO_NO_KEYCHAIN) return null;
  const { code, out } = await run(['find-generic-password', '-s', SERVICE, '-a', name, '-w']);
  // Stored as base64 so that no character needs quoting.
  const value = code === 0 && out.trim() ? Buffer.from(out.trim(), 'base64').toString('utf8') : null;
  cache.set(name, value);
  return value;
}

export async function setSecret(name: SecretName, value: string | null): Promise<void> {
  if (process.env.SYNOLO_NO_KEYCHAIN) { cache.set(name, value); return; }
  if (value === null) {
    await run(['delete-generic-password', '-s', SERVICE, '-a', name]);
  } else {
    const encoded = Buffer.from(value, 'utf8').toString('base64');
    // Sent over stdin: arguments are visible to every process through ps.
    await run(['-i'], `add-generic-password -U -s ${SERVICE} -a ${name} -w ${encoded}\n`);
    cache.delete(name);
    if ((await getSecret(name)) !== value) throw new Error('The Keychain did not save the secret.');
  }
  cache.delete(name);
}
