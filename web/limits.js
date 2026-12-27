import { until } from './dom.js';
import { modelFor } from './names.js';
import { state } from './state.js';

/** Which plans have run out, read from the limits themselves and from how a run ended. */

/** A window that has run out since it was read has begun again. */
export const windowsOf = (l) => (l?.windows ?? []).map((w) => (w.resetsAt && w.resetsAt <= Date.now() ? { ...w, used: 0, resetsAt: null } : w));
export const leftOf = (w) => Math.max(0, 1 - w.used);
export const level = (left) => (left <= 0.1 ? 'out' : left <= 0.2 ? 'low' : '');
export const percent = (x) => `${Math.round(x * 100)}%`;
export const moment = (ts) => `${new Date(ts).toDateString() === new Date().toDateString() ? '' : `${new Date(ts).toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' })}, `}${new Date(ts).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}`;

/** Some weekly limits count only one family of models. */
const family = (w) => /^seven_day_(.+)$/.exec(w.id)?.[1].replaceAll('_', ' ') ?? null;
/** The used-up window that keeps an agent from answering now, or null. */
export function outOf(a, model = modelFor(a)) {
  if (a === 'local') return null;
  const full = windowsOf(state.limits?.find((l) => l.agent === a)).filter((w) => w.used >= 1 && (!family(w) || (model?.name ?? '').toLowerCase().includes(family(w))));
  if (!full.length) return null;
  // With several used up, it answers again only after the last of them.
  const ends = full.map((w) => w.resetsAt);
  return { agent: a, resetsAt: ends.includes(null) ? null : Math.max(...ends), label: full.at(-1).label };
}

const LIMIT_WORDS = /\b(usage|session|weekly|rate|plan|5-hour|five-hour) limit\b|\bhit (your|the) (\S+ )?limit\b|\bout of (credits|usage)\b/i;
/** The provider's limit that stopped this run, while it still holds. */
export function limitOf(t) {
  if (t?.state !== 'failed') return null;
  const l = t.result?.limit ?? (LIMIT_WORDS.test(t.result?.error ?? '') ? { agent: t.agent, resetsAt: null } : null);
  if (!l || (l.resetsAt && l.resetsAt <= Date.now())) return null;
  // No time was given. The plan has been read again since, and says there is room.
  const since = state.limits?.find((x) => x.agent === l.agent);
  if (!l.resetsAt && since?.windows.length && since.at > (t.endedAt ?? 0) + 60_000 && !outOf(l.agent)) return null;
  if (since?.clearedAt && t.endedAt != null && since.clearedAt > t.endedAt) return null;
  return { ...l, resetsAt: l.resetsAt ?? outOf(l.agent)?.resetsAt ?? null };
}
export const resetText = (l) => (l.resetsAt ? ` It resets in ${until(l.resetsAt)}, ${moment(l.resetsAt)}.` : '');
