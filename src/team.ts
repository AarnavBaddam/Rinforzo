import { asJson, type Json } from './adapters/base.ts';
import type { DelegateRequest, Orchestrator } from './orchestrator.ts';
import { cut, define } from './tools.ts';
import { TERMINAL, type TaskView, type ToolDef } from './types.ts';

const text = (description?: string) => ({ type: 'string', ...(description ? { description } : {}) });

/** The tools a lead agent runs its team with. */
const defs = (task: TaskView): ToolDef[] => [
  define('submit_plan', 'Show the user a short plan before starting. Call this once.', {
    summary: text('One sentence.'), steps: { type: 'array', maxItems: 6, items: { type: 'string' } },
  }, ['summary', 'steps']),
  define('delegate', 'Give one bounded task to another agent. Returns its task_id at once and runs in the background, so several can run together. The agent sees only what you send here, and the project.', {
    agent: { type: 'string', enum: task.team },
    title: text('A few words the user will see.'),
    task: text('Self-contained instructions.'),
    role: text('For example reviewer, implementer, summarizer.'),
    context: text('Background the agent needs.'),
    success_criteria: text(),
    files: { type: 'array', items: { type: 'string' }, description: 'Paths of project files to start from.' },
    output: { type: 'string', enum: ['answer', 'plan', 'patch', 'review', 'data'] },
    ...(task.permissions.write ? { write: { type: 'boolean', description: 'Let it change files, in its own copy of the project.' } } : {}),
    ...(task.permissions.app ? { app_control: { type: 'boolean', description: 'Let it use a browser and iPhone simulators, to check a running app or page.' } } : {}),
    ...(task.permissions.full ? { full_access: { type: 'boolean', description: 'Let it work on the real files anywhere on this Mac, and run any command. Pass full_access: false for reading, review and drafting, since agents with full access run one at a time.' } } : {}),
    ...(task.permissions.screen ? { screen: { type: 'boolean', description: 'Let it see the screen and use the mouse and keyboard.' } } : {}),
    timeout_minutes: { type: 'number' },
  }, ['agent', 'title', 'task']),
  define('check_tasks', 'Check every delegated worker at once: state, time running, time since activity, last step, tool calls, and what it waits for.', { task_ids: { type: 'array', items: { type: 'string' }, description: 'Leave out for all of them.' } }),
  define('wait_for_tasks', 'Wait for delegated tasks. Returns after five minutes at most, or sooner if a running worker goes quiet; a quiet worker is not stopped.', {
    task_ids: { type: 'array', items: { type: 'string' }, description: 'Leave out for all of them.' },
  }),
  define('cancel_task', 'Stop a delegated task that is no longer needed.', { task_id: text() }, ['task_id']),
];

export function describeResult(t: TaskView): Json {
  const base: Json = { task_id: t.id, agent: t.agent, title: t.title, status: t.state };
  if (t.asks.length) base.note = 'Waiting for the user to answer it.';
  if (!t.result) return base;
  const { artifacts, usage, timing, error } = t.result;
  return {
    ...base, result: cut(t.result.summary, 24_000), ...(error ? { error } : {}), usage, seconds: Math.round(timing.totalMs / 100) / 10,
    ...(artifacts.length ? { changes: artifacts.map((a) => ({ ...(a.live ? {} : { branch: a.branch }), files: a.files, status: a.live ? 'made in the real files' : a.applied ? 'applied to the project' : 'waiting for the user to apply it', diff: cut(a.patch, 20_000) })) } : {}),
  };
}

export function teamTools(orch: Orchestrator, task: TaskView): { defs: ToolDef[]; call(name: string, args: Json): Promise<string> } {
  async function run(name: string, args: Json): Promise<unknown> {
    switch (name) {
      case 'submit_plan': {
        const steps = Array.isArray(args.steps) ? args.steps.map((s: unknown) => String(s).slice(0, 240)).slice(0, 6) : [];
        orch.setPlan(task.id, { summary: String(args.summary ?? '').slice(0, 400), steps });
        return 'The user can see your plan.';
      }
      case 'delegate': {
        const child = orch.delegate(task.id, args as DelegateRequest);
        return { task_id: child.id, status: child.state };
      }
      case 'check_tasks': {
        const mine = orch.children(task.id);
        const wanted: string[] = Array.isArray(args.task_ids) && args.task_ids.length ? args.task_ids.map(String) : mine.map((c) => c.id);
        const unknown = wanted.filter((id) => !mine.some((c) => c.id === id));
        if (unknown.length) throw new Error(`Not a task of yours: ${unknown.join(', ')}`);
        return orch.taskProgress(task.id, wanted);
      }
      case 'wait_for_tasks': {
        const mine = orch.children(task.id);
        const wanted: string[] = Array.isArray(args.task_ids) && args.task_ids.length ? args.task_ids.map(String) : mine.map((c) => c.id);
        const unknown = wanted.filter((id) => !mine.some((c) => c.id === id));
        if (unknown.length) throw new Error(`Not a task of yours: ${unknown.join(', ')}`);
        const waiting = await orch.waitForTasks(task.id, wanted, 300_000);
        const tasks = mine.filter((c) => wanted.includes(c.id));
        return { quiet: waiting.quiet, still_running: tasks.filter((c) => !TERMINAL.includes(c.state)).length, progress: waiting.tasks, tasks: tasks.map(describeResult) };
      }
      case 'cancel_task': {
        if (!orch.children(task.id).some((c) => c.id === args.task_id)) throw new Error('Not a task of yours.');
        return { cancelled: await orch.cancel(String(args.task_id)) };
      }
      default: throw new Error(`Unknown tool: ${name}`);
    }
  }
  return {
    defs: defs(task),
    async call(name, args) {
      const out = await run(name, asJson(args));
      return typeof out === 'string' ? out : JSON.stringify(out);
    },
  };
}
