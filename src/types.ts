/** The agents Secondo can route work to. */
export const AGENTS = ['claude', 'codex', 'local'] as const;
export type AgentId = (typeof AGENTS)[number];

export const AGENT_LABEL: Record<AgentId, string> = {
  claude: 'Claude',
  codex: 'Codex',
  local: 'Local model',
};

export type OutputFormat = 'answer' | 'plan' | 'patch' | 'review' | 'data';
export type TaskState = 'queued' | 'running' | 'completed' | 'failed' | 'cancelled' | 'timed_out';
export const TERMINAL: readonly TaskState[] = ['completed', 'failed', 'cancelled', 'timed_out'];

/** Every task, delegated or not, carries this manifest. */
export interface TaskManifest {
  id: string;
  rootId: string;
  parentId: string | null;
  /** The run that began the conversation this belongs to. A run that continues nothing begins its own. */
  threadId: string;
  agent: AgentId;
  role: string;
  title: string;
  prompt: string;
  successCriteria: string;
  context: string;
  /** Paths, relative to projectDir, the agent is told it may read. */
  files: string[];
  output: OutputFormat;
  model: string | null;
  /** Reasoning effort for this run, if the user picked one. Else the agent's own setting. */
  effort: string | null;
  efforts?: Partial<Record<AgentId, string | null>>;
  projectDir: string | null;
  /** Working-time limit in ms, or null for none. Null, not Infinity, so it survives saving as JSON. */
  limits: { timeoutMs: number | null; maxTokens: number };
  /** When the working-time limit ends, or null for none. */
  deadline: number | null;
  /**
   * tools: may look at the project. write: change code, in its own git worktree. app: use the browser and simulators.
   * full: the user's real files, anywhere, and any command. screen: see the screen, and use the mouse and keyboard.
   */
  permissions: { tools: boolean; write: boolean; app: boolean; delegate: boolean; full: boolean; screen: boolean };
  /** Secondo sent this itself, to go on after a limit. */
  auto?: boolean;
  /** Sent from a phone, or handed out by a run that was. Its full access also needs `config.remote.full`, at every step. */
  phone?: boolean;
  /** Agents a lead may delegate to. */
  team: AgentId[];
  createdAt: number;
}

export interface Usage {
  inputTokens?: number;
  cachedInputTokens?: number;
  outputTokens?: number;
  costUsd?: number;
}

export interface DiffArtifact {
  kind: 'diff';
  author: AgentId;
  branch: string;
  worktree: string;
  base: string;
  files: { path: string; added: number; removed: number }[];
  patch: string;
  applied: boolean;
  discarded?: boolean;
  /** Made with full access, in the user's real files. `worktree` holds the earlier versions, and discarding it puts those back. */
  live?: boolean;
  /** Tasks whose unapplied changes were already in the copy this one started from. They have to be applied first. */
  includes?: string[];
}

/** The copy of the project one agent changes code in. */
export interface Workspace {
  path: string;
  branch: string;
  base: string;
}

/** Something an agent may do, or can know, only once the user answers. */
export interface Ask {
  id: string;
  kind: 'command' | 'site' | 'question';
  text: string;
  reason: string;
}
export interface Answer {
  allowed: boolean;
  text: string;
}

export interface ToolDef {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}
export interface ToolResult {
  text: string;
  ok: boolean;
  /** A few words for the activity feed, such as "exit code 1". */
  note?: string;
  image?: { data: string; mimeType: string };
}
/** Everything one agent can do on this Mac. Every tool call, from every agent, goes through here. */
export interface Tools {
  list(): ToolDef[];
  /** `sent` tells whether the result got to the agent, where that can go wrong. */
  call(name: string, args: unknown, sent?: Promise<boolean>): Promise<ToolResult>;
  /** A call that was turned down before it came here. It counts all the same, and a message for the agent goes along. */
  refuse?(name: string, args: unknown, why: string): Promise<ToolResult>;
}

export interface Plan {
  summary: string;
  steps: string[];
  /** The steps that are finished, counted from 0. */
  done?: number[];
}

export interface TaskResult {
  status: TaskState;
  summary: string;
  artifacts: DiffArtifact[];
  usage: Usage;
  /** Set when a plan's limit stopped it. `resume`: it goes on by itself once that limit has reset. */
  limit: { agent: AgentId; resetsAt: number | null; resume?: boolean } | null;
  timing: { queuedMs: number; firstTokenMs: number | null; totalMs: number };
  error: string | null;
}

/** Where a number came from. The UI never shows a value without it. */
export type Source = 'runtime' | 'client' | 'estimated';
export interface Measured {
  value: number;
  source: Source;
  note?: string;
}

export interface Metric {
  id?: number;
  taskId: string | null;
  benchId: string | null;
  arm: 'task' | 'bench' | 'secondo' | 'direct';
  ts: number;
  model: string;
  runtime: string;
  hardware: string;
  /** cold: the model had to be loaded first. warm: it was in memory. */
  start: 'cold' | 'warm' | 'unknown';
  contended: boolean;
  prefillTps: Measured | null;
  decodeTps: Measured | null;
  ttftMs: Measured | null;
  totalMs: number;
  promptTokens: number | null;
  cachedTokens: number | null;
  outputTokens: number | null;
  tokenGapsMs?: number[];
}

export type EventKind =
  | 'queued' | 'started' | 'first_token' | 'plan' | 'step_done' | 'message' | 'tool_start' | 'tool_end'
  | 'delegated' | 'worktree' | 'ask' | 'answered' | 'screenshot' | 'artifact' | 'conflict' | 'applied' | 'discarded' | 'metric'
  | 'told' | 'replied' | 'checked_in' | 'retry' | 'note' | 'error' | 'completed' | 'failed' | 'cancelled' | 'timed_out';

export interface RunEvent {
  seq: number;
  ts: number;
  rootId: string;
  taskId: string;
  agent: AgentId;
  kind: EventKind;
  data: Record<string, unknown>;
}

/** What an adapter yields while it runs. Hidden reasoning is never among these. */
export type AdapterEvent =
  | { type: 'first_token' }
  | { type: 'text'; delta: string }
  | { type: 'message'; text: string }
  | { type: 'tool_start'; id: string; name: string; detail?: string }
  | { type: 'tool_end'; id: string; ok: boolean }
  | { type: 'usage'; usage: Usage }
  | { type: 'model'; model: string }
  | { type: 'context'; used: number; size: number | null; estimated: boolean }
  | { type: 'metric'; metric: Metric }
  | { type: 'limits'; windows: LimitWindow[] }
  | { type: 'spent'; spent: Spent }
  | { type: 'retry'; attempt: number; reason: string }
  | { type: 'note'; text: string }
  /** It waits for its turn on something, or no longer. That time is not its own. */
  | { type: 'waiting'; on: boolean }
  | { type: 'final'; text: string };

/** The tokens of one request to a model. */
export interface Spent {
  /** Names the request, so that it is never counted twice. */
  key: string;
  source: AgentId;
  ts: number;
  model: string;
  /** Neither read from the cache nor written to it. */
  input: number;
  cached: number;
  /** Written to the cache, to be kept for minutes or for hours. */
  writeShort: number;
  writeLong: number;
  output: number;
  fast?: boolean;
  searches?: number;
}

/** One of a plan's limits. */
export interface LimitWindow {
  id: string;
  label: string;
  /** 0 to 1. */
  used: number;
  minutes: number | null;
  resetsAt: number | null;
}
export interface AgentLimits {
  agent: AgentId;
  plan: string | null;
  windows: LimitWindow[];
  /** Why there are none. */
  note: string | null;
  at: number;
  /** Saved resets to use up. Null when not known or not applicable. */
  resets: { count: number; list: { id: string; title: string | null; about: string | null; expiresAt: number | null }[] } | null;
  /** When a used-up limit cleared early, or null. */
  clearedAt: number | null;
}

export interface TaskHandle {
  streamEvents(): AsyncIterable<AdapterEvent>;
  cancelTask(): Promise<void>;
  getUsage(): Usage;
}

export interface AdapterContext {
  signal: AbortSignal;
  /** What this agent may use, or null when it only answers from what it was sent. */
  tools: Tools | null;
  /** The same tools over MCP, for the agents that run as a command. */
  mcpUrl: string | null;
  /** Who it is and how to work here. Empty for a plain question. */
  instructions: string;
  /** Opens each real message in a tool result, so that they can be told from the rest of it. */
  marker?: string;
  /** Let the program behind the agent search the web by itself. Only Secondo's own search does this. */
  web?: boolean;
}

export interface Health {
  ok: boolean;
  detail: string;
  /** Whether the program behind it is on this Mac at all. */
  installed?: boolean;
  /** Such as "ChatGPT Go". */
  plan?: string;
  model?: string | null;
  /** What the user can choose from. */
  models?: { id: string; name: string; note?: string; standard?: boolean; group?: 'featured' | 'more'; contextWindow?: number; efforts?: string[] }[];
}

export interface Adapter {
  id: AgentId;
  startTask(manifest: TaskManifest, ctx: AdapterContext): TaskHandle;
  health(): Promise<Health>;
}

export interface TaskView extends Omit<TaskManifest, 'team' | 'context'> {
  contextPrompt: string;
  team: AgentId[];
  using: { id: string; name: string } | null;
  context: { used: number; size: number | null; estimated: boolean } | null;
  state: TaskState;
  startedAt: number | null;
  endedAt: number | null;
  firstTokenAt: number | null;
  output_text: string;
  plan: Plan | null;
  workspace: Workspace | null;
  asks: Ask[];
  result: TaskResult | null;
  /** False when the content was not kept because saving content is off. */
  contentKept: boolean;
  /** Working time used so far, in ms. Waiting for the user does not count. */
  usedMs: number;
  /** What it waits for while queued: its turn on the local model, or another agent on the real files. Null when not waiting on one of those. */
  waitsFor: 'local' | 'full' | null;
}
