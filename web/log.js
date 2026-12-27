import { AGENT, duration, h, markdown } from './dom.js';

/** What each tool did, what it was trying to do when it failed, and its icon. */
const TOOL = {
  read_file: ['Read', 'read', 'file'], list_files: ['Listed files', 'list files', 'folder'], search: ['Searched for', 'search for', 'search'], edit_file: ['Edited', 'edit', 'edit'], write_file: ['Wrote', 'write', 'edit'], delete_file: ['Deleted', 'delete', 'trash'],
  run_command: ['Ran', 'run', 'terminal'], check_command: ['Checked on', 'check on', 'terminal'], browser_open: ['Opened', 'open', 'globe'], browser_look: ['Looked at the page', 'look at the page', 'globe'], browser_click: ['Clicked', 'click', 'globe'],
  browser_type: ['Filled in', 'fill in', 'globe'], browser_screenshot: ['Took a picture', 'take a picture', 'eye'], simulator_start: ['Started a simulator', 'start a simulator', 'phone'], simulator_install: ['Installed', 'install', 'phone'],
  simulator_launch: ['Launched', 'launch', 'phone'], simulator_open_url: ['Opened in the simulator', 'open in the simulator', 'phone'], simulator_screenshot: ['Took a picture', 'take a picture', 'eye'], answer_user: ['Answered you', 'answer you', 'chat'], ask_user: ['Asked you', 'ask you', 'chat'],
  find_files: ['Looked for files:', 'look for files:', 'search'], web_search: ['Searched the web for', 'search the web for', 'search'], web_fetch: ['Read', 'read', 'globe'], screen_look: ['Looked at the screen', 'look at the screen', 'screen'], screen_do: ['Used the screen:', 'finish on the screen:', 'screen'],
};
/** When these work, an event of their own says so. */
const SPEAKS = ['browser_screenshot', 'simulator_screenshot', 'ask_user', 'answer_user'];

/** Tool calls with how they ended. One that had to ask first is shown after the answer, so the order makes sense. */
export function toolCalls(events) {
  // Asked for several times each time the page is drawn, and a long run has thousands of events.
  const known = read.get(events);
  if (known?.n === events.length) return known.calls;
  const calls = new Map();
  const asks = events.filter((e) => e.kind === 'ask');
  for (const e of events) {
    const key = `${e.taskId}/${e.data.id}`;
    if (e.kind === 'tool_start') calls.set(key, { start: e });
    else if (e.kind === 'tool_end' && calls.has(key)) calls.get(key).end = e;
  }
  for (const c of calls.values()) c.asked = asks.some((q) => q.taskId === c.start.taskId && q.seq > c.start.seq && q.seq < (c.end?.seq ?? Infinity));
  read.set(events, { n: events.length, calls });
  return calls;
}
const read = new WeakMap();
const callOf = (e, calls) => calls.get(`${e.taskId}/${e.data.id}`);

/** Does an event show as a step at all? Cheap, unlike drawing it. */
export function speaks(e, calls) {
  const d = e.data;
  switch (e.kind) {
    case 'message': case 'note': return Boolean(d.text);
    case 'tool_start': case 'tool_end': {
      const call = callOf(e, calls);
      if ((call?.asked ?? false) !== (e.kind === 'tool_end')) return false;
      const { ok = true, denied } = call?.end?.data ?? {};
      return !(denied || (ok && SPEAKS.includes((e.kind === 'tool_start' ? e : call.start).data.name)));
    }
    case 'told': case 'checked_in': return true;
    case 'screenshot': return !d.label?.startsWith('the screen');
    default: return ['plan', 'step_done', 'delegated', 'worktree', 'ask', 'answered', 'artifact', 'conflict', 'applied', 'discarded', 'retry', 'completed', 'failed', 'timed_out', 'cancelled', 'replied'].includes(e.kind);
  }
}
/** Names a step for `keyed`. It changes when the call it tells about ends, since the words do too. */
export const stepKey = (e, calls, waiting = false) => `${e.seq}${e.kind === 'tool_start' && callOf(e, calls)?.end ? '+' : ''}${e.times ? `x${e.times}` : ''}${waiting ? 'w' : ''}`;
/** The ids a `replied` event has answered. */
export const answeredIds = (events) => new Set(events.flatMap((e) => e.kind === 'replied' ? e.data.ids ?? [] : []));
/** A question from the user, drawn like a message the user sent meanwhile. */
export const isQuestion = (e) => isTold(e) && e.data.ask === true;
/** An answer from the agent, at its own place in the steps. */
export const isAnswer = (e) => e.kind === 'replied';
/** Still waiting: a question, the run still going, and no `replied` has its id yet. */
export const waitingFor = (e, events, over) => isQuestion(e) && !over && !answeredIds(events).has(e.data.id);
/** Is it something the user said while the agents worked? The conversation shows it as what it is, a message. */
export const isTold = (e) => e.kind === 'told' && e.data.from === 'user';
/** Check-ins that follow each other become one line, so that a long wait does not fill the feed. */
export function merged(steps) {
  const out = [];
  for (const e of steps) {
    const last = out.at(-1);
    if (e.kind === 'checked_in' && last?.kind === e.kind && last.taskId === e.taskId) out[out.length - 1] = { ...e, seq: last.seq, times: (last.times ?? 1) + 1, data: { ...e.data, warnings: Math.max(e.data.warnings ?? 0, last.data.warnings ?? 0) } };
    else out.push(e);
  }
  return out;
}

/** What to show for an event, as [text, icon, tone]. Null for what the page shows in another way. */
export function describe(e, calls) {
  if (!speaks(e, calls)) return null;
  const d = e.data;
  const files = (n) => `${n} ${n === 1 ? 'file' : 'files'}`;
  switch (e.kind) {
    case 'plan': return [d.summary ? `Plan: ${d.summary}` : 'Shared its plan', 'check'];
    case 'step_done': return [`Finished step ${d.step}${d.text ? `: ${d.text}` : ''}`, 'check', 'good'];
    case 'told': return [d.from === 'lead' ? `The lead told ${AGENT[e.agent].spoken}${d.text ? `: ${d.text}` : ' something'}` : `You said${d.text ? `: ${d.text}` : ' something that was not saved'}`, 'chat'];
    case 'checked_in': return [`Checked in on ${d.workers} ${d.workers === 1 ? 'worker' : 'workers'}${e.times ? `, ${e.times} times` : ''}${d.warnings ? `, ${d.warnings} ${d.warnings === 1 ? 'warning' : 'warnings'}` : ''}`, 'eye', 'quiet'];
    case 'message': return [h('div', { class: 'prose' }, markdown(d.text)), 'chat'];
    case 'tool_start': case 'tool_end': {
      const call = callOf(e, calls);
      const { name, detail } = (e.kind === 'tool_start' ? e : call.start).data;
      const { ok = true, note } = call?.end?.data ?? {};
      const [did, tried, glyph] = TOOL[name] ?? [name, `use ${name}`, 'gear'];
      // The page's own name for it says more than the number the agent used.
      const named = ok && note && /^browser_(click|type)$/.test(name);
      const what = detail && h('code', {}, named ? note : detail.replace(/\/Users\/[^/\s]+(?=\/)/g, '~'));
      // A command that ran and failed still ran.
      if (!ok && name !== 'run_command') return [[`Could not ${tried} `, what, note && `: ${note}`], glyph, 'bad'];
      return [[`${call?.end || name !== 'run_command' ? did : 'Running'} `, what, note && !named && (ok ? h('small', {}, ` ${note}`) : h('span', { class: 'bad' }, ` ${note}`))], glyph, 'quiet'];
    }
    case 'delegated': return [[`Asked ${AGENT[d.to].spoken}${d.title ? `: ${d.title}` : ''}${d.full ? ' (full access)' : d.write ? ' (may change code)' : d.screen ? ' (your screen)' : d.app ? ' (app control)' : ''}`, d.why && h('small', {}, ` ${d.why}`)], 'people'];
    case 'worktree': return ['Made its own copy of the project', 'folder', 'quiet'];
    case 'ask': return [[{ command: 'Asked to run ', site: 'Asked to open ', question: 'Asked you: ' }[d.kind] ?? 'Asked you', d.text && (d.kind === 'question' ? d.text : h('code', {}, d.text))], 'lock', 'warn'];
    case 'replied': return [d.text ? h('div', { class: 'prose' }, markdown(d.text)) : 'This answer was not saved.', 'chat'];
    case 'answered': return [d.kind === 'question' ? d.allowed === false ? 'You left it to the agent' : `You answered${d.text ? `: ${d.text}` : ''}` : d.allowed ? 'You allowed it' : `You said no${d.text ? `: ${d.text}` : ''}`, 'chat'];
    // There is one for every step on the screen. They are in the workspace.
    case 'screenshot': return [d.id ? h('img', { class: 'shot', src: `/api/pictures/${d.id}`, alt: `Picture of ${d.label}`, onerror: (x) => x.target.replaceWith('Took a picture, no longer kept') }) : 'Took a picture', 'eye', 'quiet'];
    case 'artifact': return [[`Changed ${files(d.fileCount)}${d.live ? ' in place' : ''} `, h('span', { class: 'plus' }, `+${d.added}`), ' ', h('span', { class: 'minus' }, `-${d.removed}`)], 'edit'];
    case 'conflict': return [`Changed the same ${d.fileCount === 1 ? 'file' : 'files'} as ${d.otherAgent ?? 'another agent'}${d.files ? `: ${d.files.join(', ')}` : ''}`, 'warn', 'warn'];
    case 'applied': return ['Change applied to your project', 'check', 'good'];
    case 'discarded': return [d.live ? 'Put the files back as they were' : 'Change discarded', d.live ? 'edit' : 'trash', 'quiet'];
    case 'retry': return [`Trying again${d.reason ? `: ${d.reason}` : ''}`, 'warn', 'warn'];
    case 'note': return [d.text, 'warn', 'quiet'];
    case 'completed': return [`Finished in ${duration(d.totalMs)}`, 'check', 'good'];
    case 'failed': return [d.error ?? 'Failed', 'cross', 'bad'];
    case 'timed_out': return ['Stopped at its time limit', 'clock', 'bad'];
    case 'cancelled': return ['Stopped', 'stop', 'quiet'];
    default: return null;
  }
}
