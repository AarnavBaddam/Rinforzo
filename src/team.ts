import { asJson, type Json } from './adapters/base.ts';
import { DEFAULTS } from './config.ts';
import type { LocalRoom } from './models.ts';
import type { DelegateRequest, Orchestrator } from './orchestrator.ts';
import { cut, define } from './tools.ts';
import { AGENT_LABEL, TERMINAL, type TaskView, type ToolDef } from './types.ts';

const text = (description?: string) => ({ type: 'string', ...(description ? { description } : {}) });

/** The tools a lead agent runs its team with. */
const defs = (task: TaskView, every: number, locals: LocalRoom['models']): ToolDef[] => [
  define('submit_plan', 'Show the user a short plan before starting. Call this once.', {
    summary: text('One sentence.'), steps: { type: 'array', maxItems: 6, items: { type: 'string' } },
  }, ['summary', 'steps']),
  define('finish_step', 'Cross a step of your plan off, so the user sees how far the work is. Call it as soon as that step is done and checked.', {
    step: { type: 'integer', minimum: 1, description: 'Its number in your plan. The first is 1.' },
  }, ['step']),
  define('delegate', 'Give one bounded task to another agent. Returns its task_id at once and runs in the background, so several can run together. The agent sees only what you send here, and the project.', {
    agent: { type: 'string', enum: task.team },
    ...(task.team.includes('local') && locals.length > 1 ? { local_model: { type: 'string', enum: locals.map((m) => m.name), description: 'Only for the local agent: which of the user\'s local models does it. A small one is quick, and good enough for easy work. Leave out for the one in use.' } } : {}),
    title: text('A few words the user will see. Start with a verb that says what the worker makes, for example "Build the check-in report".'),
    why: text('Needed when a job that changes files goes to someone other than the member the user wants to do most of the work: in one sentence, why that member cannot do it. The user sees it.'),
    task: text('Self-contained instructions.'),
    role: text('For example reviewer, implementer, summarizer.'),
    context: text('Background the agent needs.'),
    success_criteria: text(),
    files: { type: 'array', items: { type: 'string' }, description: 'Paths of project files to start from.' },
    output: { type: 'string', enum: ['answer', 'plan', 'patch', 'review', 'data'] },
    ...(task.permissions.write ? { write: { type: 'boolean', description: 'Let it change files, in its own copy of the project.' } } : {}),
    ...(task.permissions.app ? { app_control: { type: 'boolean', description: 'Let it use a browser and iPhone simulators, to check a running app or page.' } } : {}),
    ...(task.permissions.full ? { full_access: { type: 'boolean', description: 'Let it work on the real files anywhere on this Mac, and run any command. Pass full_access: false for reading and review, since agents with full access run one at a time.' } } : {}),
    ...(task.permissions.screen ? { screen: { type: 'boolean', description: 'Let it see the screen and use the mouse and keyboard.' } } : {}),
    timeout_minutes: { type: 'number' },
  }, ['agent', 'title', 'task']),
  define('check_tasks', 'See at once what every worker is doing: its state, and a report of its last steps, remarks, changed files, failures and warnings.', { task_ids: { type: 'array', items: { type: 'string' }, description: 'Leave out for all of them.' } }),
  define('wait_for_tasks', `Wait for delegated tasks. Returns after ${every} ${every === 1 ? 'minute' : 'minutes'} at most, with a report of what each worker did, so that you look at them before you wait again. Sooner if they are done, if one goes quiet (it is not stopped), or if the user has a message for you.`, {
    task_ids: { type: 'array', items: { type: 'string' }, description: 'Leave out for all of them.' },
  }),
  define('message_task', 'Put a running worker right without stopping it: it gets your message with its next tool result. Say in words what is wrong and what to do instead.', {
    task_id: text(), text: text('Your message.'),
  }, ['task_id', 'text']),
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

export function teamTools(orch: Orchestrator, task: TaskView, every = DEFAULTS.checkEveryMin, locals: LocalRoom['models'] = []): { defs: ToolDef[]; call(name: string, args: Json): Promise<string> } {
  /** What a lead tends to forget in a long run, told along with the results it reads anyway. */
  function reminders(): Json {
    const idle = orch.idleHelpers(task.id).map((a) => AGENT_LABEL[a]);
    const { steps = [], done = [] } = task.plan ?? {};
    const open = steps.flatMap((s, i) => (done.includes(i) ? [] : [`${i + 1}. ${s}`]));
    return {
      ...(idle.length ? { idle: `The user wants most of the work done by: ${idle.join(', ')}. Right now it has nothing to do. If there is work left that fits, delegate it there next.` } : {}),
      ...(open.length ? { open_steps: open } : {}),
    };
  }
  async function run(name: string, args: Json): Promise<unknown> {
    switch (name) {
      case 'submit_plan': {
        const steps = Array.isArray(args.steps) ? args.steps.map((s: unknown) => String(s).slice(0, 240)).slice(0, 6) : [];
        orch.setPlan(task.id, { summary: String(args.summary ?? '').slice(0, 400), steps });
        return 'The user can see your plan. Call finish_step for each step as soon as it is done.';
      }
      case 'finish_step': return orch.finishStep(task.id, Number(args.step));
      case 'delegate': {
        const child = orch.delegate(task.id, args as DelegateRequest);
        return { task_id: child.id, status: child.state, ...(!child.permissions.write && task.permissions.write && orch.isMore(child.agent) ? { look_only: 'This job can only read. If the work needs code, have this member make the change itself instead of drafting it for someone else.' } : {}), ...reminders() };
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
        const waiting = await orch.waitForTasks(task.id, wanted, orch.untilCheckIn(task.id));
        const tasks = mine.filter((c) => wanted.includes(c.id));
        return { quiet: waiting.quiet, still_running: tasks.filter((c) => !TERMINAL.includes(c.state)).length, progress: waiting.tasks, tasks: tasks.map((c) => { const unheard = orch.unheard(c.id); return { ...describeResult(c), ...(unheard.length ? { ended_before_your_message: unheard } : {}) }; }), ...reminders() };
      }
      case 'message_task': {
        if (!orch.children(task.id).some((c) => c.id === args.task_id)) throw new Error('Not a task of yours.');
        orch.tell(String(args.task_id), 'lead', String(args.text ?? ''));
        return 'It gets this with its next tool result. The next check-in shows what it does with it.';
      }
      case 'cancel_task': {
        if (!orch.children(task.id).some((c) => c.id === args.task_id)) throw new Error('Not a task of yours.');
        return { cancelled: await orch.cancel(String(args.task_id)) };
      }
      default: throw new Error(`Unknown tool: ${name}`);
    }
  }
  return {
    defs: defs(task, every, locals),
    async call(name, args) {
      const out = await run(name, asJson(args));
      return typeof out === 'string' ? out : JSON.stringify(out);
    },
  };
}
