import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { clip } from './adapters/base.ts';
import { oldDir } from './carry.ts';
import { dataDir, type Config } from './config.ts';
import type { Broadcast, Orchestrator } from './orchestrator.ts';
import type { Store } from './store.ts';
import { cut } from './tools.ts';
import { AGENT_LABEL, TERMINAL, type AgentId, type Ask, type RunEvent, type TaskView } from './types.ts';

/**
 * What a phone gets to see. Every field is named here, so nothing new in a task or an event reaches a phone by itself.
 * docs/phone-api.md describes the result for whoever writes the app.
 */

const MOST_THREADS = 60;
const MOST_FEED = 80;
const MOST_TEXT = 20_000;
/** Runs that are over, kept ready: a phone reads its conversation again at every change. */
const MOST_READY = 100;

export type Access = 'look' | 'app' | 'code' | 'full';
export const accessOf = ({ permissions: p }: TaskView): Access => (p.full ? 'full' : p.write ? 'code' : p.app ? 'app' : 'look');
export const modeOf = (t: TaskView): 'team' | 'solo' => (t.role === 'lead' ? 'team' : 'solo');
export const isWorking = (t: TaskView): boolean => !TERMINAL.includes(t.state);

/**
 * Takes out what agents may have quoted and no phone needs: places in Sýnolo's own folder, the address an agent has for its
 * tools, the marker of real messages, and the user's saved keys. A file in an agent's copy keeps its name inside the project.
 */
export function cleaner(secrets: string[]): (text: string) => string {
  const quote = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const real = (path: string) => { try { return realpathSync(path); } catch { return path; } };
  const kept = [dataDir(), real(dataDir()), join(homedir(), '.synolo'), oldDir()];
  const folders = [...new Set([...kept, ...kept.filter((f) => f.startsWith(`${homedir()}/`)).map((f) => `~${f.slice(homedir().length)}`)])].sort((a, b) => b.length - a.length).map(quote).join('|');
  const rest = '[^\\s"\'`<>()\\[\\]{},;]*';
  const copies = new RegExp(`(?:${folders})/worktrees/[^/\\s"'\`]+/`, 'gi');
  const own = new RegExp(`(?:${folders})(?![\\w.-])${rest}`, 'gi');
  const hidden = secrets.filter((s) => s.length >= 8);
  return (text) => {
    let out = text.replace(copies, '').replace(own, '[Sýnolo’s own folder]').replace(/\/mcp\/[0-9a-f]{48}/g, '/mcp/[hidden]').replace(/Bearer [0-9a-f]{48}/g, 'Bearer [hidden]').replace(/\[\[synolo-message-[0-9a-f]+\]\]/g, '');
    for (const secret of hidden) out = out.replaceAll(secret, '[hidden]');
    return out;
  };
}

/** What each tool did, and what it was trying to do when it failed. web/log.js has the same for the page. */
const TOOL: Record<string, [string, string]> = {
  read_file: ['Read', 'read'], list_files: ['Listed files', 'list files'], search: ['Searched for', 'search for'], edit_file: ['Edited', 'edit'], write_file: ['Wrote', 'write'], delete_file: ['Deleted', 'delete'], run_command: ['Ran', 'run'], check_command: ['Checked on', 'check on'],
  browser_open: ['Opened', 'open'], browser_look: ['Looked at the page', 'look at the page'], browser_click: ['Clicked', 'click'], browser_type: ['Filled in', 'fill in'], browser_screenshot: ['Took a picture', 'take a picture'],
  simulator_start: ['Started a simulator', 'start a simulator'], simulator_install: ['Installed', 'install'], simulator_launch: ['Launched', 'launch'], simulator_open_url: ['Opened in the simulator', 'open in the simulator'], simulator_screenshot: ['Took a picture', 'take a picture'],
  find_files: ['Looked for files:', 'look for files:'], web_search: ['Searched the web for', 'search the web for'], web_fetch: ['Read', 'read'], screen_look: ['Looked at the screen', 'look at the screen'], screen_do: ['Used the screen:', 'finish on the screen:'],
};
const ASKED: Record<Ask['kind'], string> = { command: 'wants to run this', site: 'wants to open another site', question: 'asks' };
const files = (n: unknown) => `${n} ${n === 1 ? 'file' : 'files'}`;
const took = (ms: unknown) => { const s = Math.max(Math.round(Number(ms) / 1000), 1); return s < 60 ? `${s} s` : s < 3600 ? `${Math.floor(s / 60)} min ${s % 60} s` : `${Math.floor(s / 3600)} h ${Math.floor(s / 60) % 60} min`; };

type Line = [kind: 'message' | 'tool' | 'note' | 'told' | 'step', text: string];
/** A tool call: how it began, how it ended if it did, and whether the user was asked on the way. */
interface Call { start: RunEvent; end?: RunEvent; asked: boolean }
function callsOf(events: RunEvent[]): Map<string, Call> {
  const calls = new Map<string, Call>();
  for (const e of events) {
    const key = callKey(e);
    if (e.kind === 'tool_start') calls.set(key, { start: e, asked: false });
    else if (e.kind === 'tool_end' && calls.has(key)) calls.get(key)!.end = e;
    else if (e.kind === 'ask') for (const c of calls.values()) if (c.start.taskId === e.taskId && !c.end) c.asked = true;
  }
  return calls;
}
const callKey = (e: RunEvent) => `${e.taskId}/${e.data.id}`;

/** One line of the feed for an event, or null for one that says nothing by itself. */
function line(e: RunEvent, calls: Map<string, Call>): Line | null {
  const d = e.data as Record<string, any>;
  switch (e.kind) {
    case 'message': return d.text ? ['message', d.text] : null;
    case 'told': return ['told', d.text || 'A message that was not saved.'];
    case 'replied': return ['message', d.text || 'Answered a question.'];
    case 'plan': return ['step', d.summary ? `Plan: ${d.summary}` : 'Shared its plan'];
    case 'step_done': return ['step', `Finished step ${d.step}${d.text ? `: ${d.text}` : ''}`];
    case 'tool_start': case 'tool_end': {
      const call = calls.get(callKey(e));
      // One that had to ask first is told after the answer, or it would seem to run already.
      if (!call || call.asked !== (e.kind === 'tool_end')) return null;
      const { name, detail } = call.start.data as Record<string, any>;
      const { ok = true, note, denied } = call.end?.data ?? {};
      // A question and its answer have lines of their own, and so does a no.
      if (name === 'ask_user' || name === 'answer_user' || denied) return null;
      const [did, tried] = TOOL[name] ?? [String(name), `use ${name}`];
      const what = detail ? ` ${String(detail).replaceAll(`${homedir()}/`, '~/')}` : '';
      if (!ok && name !== 'run_command') return ['tool', `Could not ${tried}${what}${note ? `: ${note}` : ''}`];
      return ['tool', `${call.end || name !== 'run_command' ? did : 'Running'}${what}${note ? ` (${note})` : ''}`];
    }
    case 'delegated': return ['note', `Asked ${AGENT_LABEL[d.to as AgentId]}${d.title ? `: ${d.title}` : ''}`];
    case 'worktree': return ['note', 'Made its own copy of the project'];
    case 'ask': return ['note', d.text ? `${{ command: 'Asked to run', site: 'Asked to open', question: 'Asked you:' }[d.kind as Ask['kind']] ?? 'Asked you:'} ${d.text}` : 'Asked you something'];
    case 'answered': return ['note', d.kind === 'question' ? (d.allowed === false ? 'You left it to the agent' : `You answered${d.text ? `: ${d.text}` : ''}`) : d.allowed ? 'You allowed it' : `You said no${d.text ? `: ${d.text}` : ''}`];
    case 'artifact': return ['note', `Changed ${files(d.fileCount)}, +${d.added} -${d.removed}`];
    case 'conflict': return ['note', `Changed the same ${d.fileCount === 1 ? 'file' : 'files'} as ${d.otherAgent ?? 'another agent'}`];
    case 'applied': return ['note', 'Change applied to your project'];
    case 'discarded': return ['note', d.live ? 'Put the files back as they were' : 'Change discarded'];
    case 'retry': return ['note', `Trying again${d.reason ? `: ${d.reason}` : ''}`];
    case 'note': return d.text ? ['note', d.text] : null;
    // How the run itself ended is in its own fields.
    case 'completed': return e.taskId === e.rootId ? null : ['note', `Finished in ${took(d.totalMs)}`];
    case 'failed': return e.taskId === e.rootId ? null : ['note', d.error ? `Failed: ${d.error}` : 'Failed'];
    case 'timed_out': return e.taskId === e.rootId ? null : ['note', 'Stopped at its time limit'];
    case 'cancelled': return e.taskId === e.rootId ? null : ['note', 'Stopped'];
    default: return null;
  }
}

export interface ThreadRow {
  id: string; title: string; project: string | null; state: TaskView['state']; agent: AgentId; model: string | null; updatedAt: number; startedAt: number | null;
  step: { done: number; total: number; now: string | null } | null; workers: number; asks: number; queued: number; preview: string;
}

export class Projection {
  private orch: Orchestrator;
  private store: Store;
  private config: () => Config;
  clean: (text: string) => string = cleaner([]);
  /** The runs of each conversation, oldest first, and when the latest was sent. Read once, and kept up by `heard`. */
  private threads: Map<string, { runs: string[]; at: number }> | null = null;
  private rows = new Map<string, ThreadRow>();
  private ready = new Map<string, unknown>();

  constructor(o: { orch: Orchestrator; store: Store; config: () => Config }) { this.orch = o.orch; this.store = o.store; this.config = o.config; }

  // --- Keeping up ---

  private index(): Map<string, { runs: string[]; at: number }> {
    if (this.threads) return this.threads;
    this.threads = new Map();
    for (const { id, threadId, createdAt } of this.store.rootIds()) this.sent(this.threads, threadId, id, createdAt);
    return this.threads;
  }
  private sent(threads: NonNullable<Projection['threads']>, threadId: string, id: string, at: number): void {
    const known = threads.get(threadId);
    if (!known) threads.set(threadId, { runs: [id], at });
    else if (!known.runs.includes(id)) { known.runs.push(id); known.at = at; }
  }
  /** Take in what has happened. Returns the conversation it is about, if it is about one. */
  heard(m: Broadcast): string | null {
    if (m.type === 'forgotten') {
      for (const id of this.threads?.get(m.threadId)?.runs ?? []) this.ready.delete(id);
      this.threads?.delete(m.threadId);
      this.rows.delete(m.threadId);
      return m.threadId;
    }
    if (m.type !== 'task' && m.type !== 'event' && m.type !== 'text') return null;
    const rootId = m.type === 'task' ? m.task.rootId : m.type === 'event' ? m.event.rootId : m.rootId;
    const threadId = m.type === 'task' ? m.task.threadId : this.task(rootId)?.threadId ?? rootId;
    if (m.type === 'task' && !m.task.parentId && this.threads) this.sent(this.threads, threadId, m.task.id, m.task.createdAt);
    this.rows.delete(threadId);
    this.ready.delete(rootId);
    return threadId;
  }

  // --- Looking things up. Ids count only whole, unlike in the command line. ---

  task(id: string): TaskView | null { return this.orch.task(id) ?? this.store.get(id); }
  /** The runs of a conversation, oldest first, found by its own id or that of any run in it. */
  runs(id: string): TaskView[] {
    const threadId = this.index().has(id) ? id : this.task(id)?.threadId;
    return (threadId ? this.index().get(threadId)?.runs ?? [] : []).flatMap((run) => this.task(run) ?? []);
  }
  private text(value: unknown): string { return cut(this.clean(String(value ?? '')), MOST_TEXT); }
  private modelName(t: TaskView): string | null {
    return t.using?.name ?? (t.agent === 'local' ? this.config().local.models.find((m) => m.id === t.model)?.name : null) ?? t.model ?? null;
  }

  // --- The list ---

  private row(threadId: string): ThreadRow | null {
    const known = this.rows.get(threadId);
    if (known) return known;
    const runs = this.index().get(threadId)?.runs ?? [];
    const first = this.task(runs[0] ?? '');
    const last = this.task(runs.at(-1) ?? '');
    if (!first || !last) return null;
    const project = first.projectDir ?? last.projectDir;
    const { plan } = last;
    const done = plan?.done ?? [];
    const row: ThreadRow = {
      id: threadId, title: this.text(first.title), project: project && basename(project), state: last.state, agent: last.agent, model: this.modelName(last),
      updatedAt: last.endedAt ?? this.orch.eventsOf(last.id).at(-1)?.ts ?? last.createdAt, startedAt: last.startedAt,
      step: plan?.steps.length ? { done: done.length, total: plan.steps.length, now: this.text(plan.steps.find((_, i) => !done.includes(i))) || null } : null,
      workers: this.orch.children(last.id).filter((c) => c.state === 'running').length, asks: 0, queued: 0, preview: this.preview(runs),
    };
    this.rows.set(threadId, row);
    return row;
  }
  /** The start of the latest thing the lead said, going back to earlier messages while there is nothing yet. */
  private preview(runs: string[]): string {
    for (const id of runs.toReversed()) {
      const remark = () => this.orch.eventsOf(id).findLast((e) => e.kind === 'message' && e.taskId === id && e.data.text)?.data.text;
      const said = this.task(id)?.output_text.trim() || remark();
      if (said) return clip(this.clean(String(said)), 200);
    }
    return '';
  }
  list(): ThreadRow[] {
    const asks = this.asks();
    const waiting = this.orch.waiting();
    const latest = [...this.index()].sort(([, a], [, b]) => b.at - a.at).slice(0, MOST_THREADS);
    return latest.flatMap(([id]) => this.row(id) ?? []).map((row) => ({ ...row, asks: asks.filter((a) => a.threadId === row.id).length, queued: waiting.filter((i) => i.threadId === row.id).length }));
  }

  // --- Questions ---

  asks(threadId?: string) {
    return this.orch.asks().flatMap((a) => {
      const run = this.task(a.rootId);
      const task = this.task(a.taskId);
      if (!run || !task || (threadId && run.threadId !== threadId)) return [];
      return [{
        id: a.id, threadId: run.threadId, runId: run.id, taskId: a.taskId, agent: a.agent, kind: a.kind, title: `${AGENT_LABEL[a.agent]} ${ASKED[a.kind]}`, text: this.text(a.text), reason: this.text(a.reason) || null,
        full: run.permissions.full || run.permissions.screen, mayAllow: this.orch.phoneMay(run.permissions) && this.orch.phoneMay(task.permissions),
      }];
    });
  }

  // --- One conversation ---

  thread(id: string) {
    const runs = this.runs(id);
    const first = runs[0];
    const last = runs.at(-1);
    if (!first || !last) return null;
    const project = first.projectDir ?? last.projectDir;
    const paused = this.orch.queue().paused[first.threadId];
    return {
      id: first.threadId, title: this.text(first.title), project: project && basename(project), access: accessOf(last), mode: modeOf(last), agent: last.agent, team: last.team,
      runs: runs.map((r) => this.run(r)), asks: this.asks(first.threadId),
      queue: this.orch.waiting().filter((i) => i.threadId === first.threadId).map((i) => ({ id: i.id, prompt: this.text(i.prompt), sending: Boolean(i.sending) })),
      paused: paused?.reason ?? null, pausedBecause: paused ? this.text(WHY[paused.reason] ?? paused.error ?? 'Sending has stopped.') : null,
    };
  }
  private run(root: TaskView) {
    const known = this.ready.get(root.id);
    if (known) return known;
    const tasks = this.store.tasks(root.id).map((t) => this.orch.task(t.id) ?? t);
    const events = this.orch.eventsOf(root.id);
    const calls = callsOf(events);
    const lines = events.flatMap((e) => { const l = line(e, calls); return l ? [{ e, l }] : []; });
    const { result, plan } = root;
    const run = {
      id: root.id, prompt: this.text(root.prompt), state: root.state, agent: root.agent, model: this.modelName(root), createdAt: root.createdAt, startedAt: root.startedAt, endedAt: root.endedAt,
      answer: this.text(root.output_text), error: result?.error ? this.text(result.error) : null,
      limit: result?.limit ? { agent: result.limit.agent, resetsAt: result.limit.resetsAt, resume: result.limit.resume === true } : null,
      plan: plan && { summary: this.text(plan.summary), steps: plan.steps.map((text, i) => ({ text: this.text(text), done: plan.done?.includes(i) ?? false })) },
      workers: tasks.filter((t) => t.parentId).map((t) => ({
        id: t.id, agent: t.agent, model: this.modelName(t), title: this.text(t.title), role: this.text(t.role), state: t.state, startedAt: t.startedAt, endedAt: t.endedAt,
        waitsFor: isWorking(t) ? t.waitsFor ?? null : null,
        lastStep: isWorking(t) ? clip(this.clean(lines.findLast(({ e }) => e.taskId === t.id)?.l[1] ?? ''), 200) || null : null, summary: this.text(t.output_text),
      })),
      feed: lines.slice(-MOST_FEED).map(({ e, l: [kind, text] }) => ({ id: String(e.seq), at: e.ts, agent: e.agent, worker: e.taskId === root.id ? null : e.taskId, kind, text: this.text(text) })),
      saved: root.contentKept, auto: root.auto === true,
    };
    if (!tasks.some(isWorking)) {
      this.ready.set(root.id, run);
      for (const old of [...this.ready.keys()].slice(0, -MOST_READY)) this.ready.delete(old);
    }
    return run;
  }
}
const WHY: Record<string, string> = { stopped: 'You stopped the last message.', failed: 'The last message failed.', restarted: 'Sýnolo was restarted.', limit: 'They go out once the plan’s limit has reset.' };
