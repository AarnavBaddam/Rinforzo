import { AGENT, duration } from './dom.js';
import { asksOf, isOver, state } from './state.js';

/** Which model an agent uses, what to call it, and how hard it can be told to think. */

export const SHORT = { claude: 'Claude', codex: 'Codex', local: 'Local' };
export const activeLocal = () => state.local?.models?.find((m) => m.active);
export const modelsOf = (a) => state.agents?.[a]?.models ?? [];
/** One the list does not have is called by its id: somebody typed it in. */
const byId = (a, id) => (id ? modelsOf(a).find((m) => m.id === id) ?? { id, name: id } : null);

/** What an agent uses when nothing is picked for a conversation. Null when nobody said, never a guess. */
export function standardModel(a) {
  if (a === 'local') {
    const m = activeLocal();
    return m ? { id: m.id, name: m.name, contextWindow: state.local.contextSize ?? null, efforts: state.local.efforts } : null;
  }
  const said = state.agents?.[a]?.defaultModel;
  return byId(a, state.config?.[a]?.model) ?? (said ? { ...modelsOf(a).find((m) => m.id === said.id), ...said } : null) ?? modelsOf(a).find((m) => m.standard) ?? null;
}
/** The model a message from this box goes to. */
export const modelFor = (a, d = state.draft) => (a === 'local' ? null : byId(a, d?.models?.[a])) ?? standardModel(a);
/** The name of the model a task really ran on, if it is known. */
export const usedModel = (t) => t.using?.name ?? (t.agent !== 'local' && t.model ? byId(t.agent, t.model).name : null);
/** Who did it: the model, or else the agent. */
export const nameOf = (t) => usedModel(t) ?? AGENT[t.agent].spoken.replace(/^./, (c) => c.toUpperCase());

/** What a run is doing, by name, and for how long. */
export function clock(t) {
  const name = nameOf(t);
  if (t.state === 'queued') {
    if (t.waitsFor === 'local') return 'Waiting for its turn on the local model';
    if (t.waitsFor === 'full') return 'Waiting for another agent of the same team working on the real files';
    return 'Waiting for its turn';
  }
  const took = duration((t.endedAt ?? Date.now()) - (t.startedAt ?? t.createdAt)).replace(/\.\d s$/, ' s');
  if (isOver(t)) return `${name} ${t.state === 'completed' ? 'worked for' : 'stopped after'} ${took}`;
  return asksOf(t).length ? `${name} is waiting for you` : `${name} has been working for ${took}`;
}

const EFFORT = { none: 'No thinking', minimal: 'Minimal', low: 'Low', medium: 'Medium', high: 'High', xhigh: 'Extra high', max: 'Max' };
export const effortName = (key) => EFFORT[key] ?? key.replace(/^./, (c) => c.toUpperCase());
/** The levels a model takes. Without word from the server, the three that every one of them knows. */
export function effortsOf(a, d = state.draft) {
  const list = modelFor(a, d)?.efforts ?? state.agents?.[a]?.efforts ?? (a === 'local' ? state.local?.efforts : null) ?? ['low', 'medium', 'high'];
  return list.map((e) => e.id ?? e);
}
/** The level picked for this conversation, unless the model chosen since does not have it. */
export const effortFor = (a, d = state.draft) => (effortsOf(a, d).includes(d?.efforts?.[a]) ? d.efforts[a] : null);

/** The quickest of an agent's models, going by what its own list says. Null when none says so. */
export function fastModel(a) {
  if (a === 'local') return null;
  const says = (test) => modelsOf(a).find((m) => m.group !== 'more' && test.test(`${m.name} ${m.note ?? ''}`)) ?? modelsOf(a).find((m) => test.test(`${m.name} ${m.note ?? ''}`));
  return says(/\b(quickest|fastest|haiku|mini|nano|flash|luna|spark|instant)\b/i) ?? says(/\b(fast|quick)\b/i) ?? null;
}
