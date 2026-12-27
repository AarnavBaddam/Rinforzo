import { h, spinner } from './dom.js';
import { leftOf, moment, percent, windowsOf } from './limits.js';
import { $, api, state, toast, ui } from './state.js';

/** Saved resets for Codex and Claude: using one, and noticing when Claude's has been used. */

/** When a reset expires in words: "Jan 3, 11:59 PM", or "Does not expire". */
export const expiryText = (expiresAt) => (expiresAt ? moment(expiresAt) : 'Does not expire');
export const creditLabel = (credit) => credit.title || 'Saved reset';
export const creditLine = (credit) => `${creditLabel(credit)} · ${credit.expiresAt ? `expires ${expiryText(credit.expiresAt)}` : 'does not expire'}`;
/** The line under a Codex card's limits, or null when there is nothing to say. */
export const resetsLine = (resets) => {
  if (!resets) return null;
  if (resets.count === 0) return 'No saved resets.';
  const next = resets.list.find((c) => c.expiresAt);
  return `${resets.count} saved reset${resets.count === 1 ? '' : 's'}.${next ? ` The next one expires ${expiryText(next.expiresAt)}.` : ''}`;
};
/** OpenAI accepts a reset when at least one limit has less than 80% remaining, or in the last 48 hours before the reset itself expires when any limit is below 100%. A reset without a known expiry only has the 80% rule. */
export const likelyRefused = (windows, credit, now = Date.now()) => {
  const ws = windows ?? [];
  if (!ws.length) return false;
  if (ws.some((w) => leftOf(w) < 0.8)) return false;
  return !(credit?.expiresAt && credit.expiresAt - now <= 48 * 3600_000 && ws.some((w) => w.used > 0));
};
export const fullAgain = (windows) => (windows ?? []).length > 0 && (windows ?? []).every((w) => leftOf(w) >= 0.99);
export const refusedLine = () => 'OpenAI will probably refuse this right now: every limit still has 80% or more left. Your reset is then not used.';
/** Whether the Claude card should offer a reset on claude.ai: a plan, signed in. */
export const claudeResetVisible = (l) => Boolean(l) && !/API key|not signed in|not installed|reports no limits/i.test(l.note ?? '');

/** Ask whether to use a saved Codex reset. Gives back whether one was used. */
export function askCodexReset() {
  return new Promise((done) => {
    const l = state.limits.find((x) => x.agent === 'codex');
    const windows = windowsOf(l);
    const resets = l?.resets ?? { count: 0, list: [] };
    const credits = resets.list;
    const wrong = h('p', { class: 'bad', role: 'alert', hidden: true });
    const use = h('button', { class: 'btn primary', type: 'submit' }, 'Use reset');
    const cancel = h('button', { class: 'btn', type: 'button' }, 'Cancel');
    let busy = false;
    let used = false;
    const submit = async (e) => {
      e.preventDefault();
      if (busy) return;
      busy = true;
      use.disabled = true;
      cancel.disabled = true;
      use.replaceChildren(spinner(), 'Using…');
      try {
        const answer = await api('POST', '/api/limits/codex/reset', credits.length > 1 ? { credit: box.querySelector('select')?.value } : {});
        state.limits = answer.limits;
        used = true;
        box.close();
        ui.paintLeft?.();
        toast(fullAgain(windowsOf(state.limits.find((x) => x.agent === 'codex'))) ? 'Your Codex limits are full again.' : 'The reset was used. It can take a moment to show.');
      } catch (error) {
        wrong.textContent = error.message;
        wrong.hidden = false;
        busy = false;
        use.disabled = false;
        cancel.disabled = false;
        use.replaceChildren('Use reset');
      }
    };
    const box = h('dialog', { class: 'ask-path', 'aria-label': 'Use a saved reset?', onclose: () => { box.remove(); done(used); }, oncancel: (e) => { if (busy) e.preventDefault(); } }, h('form', { onsubmit: submit },
      h('h2', {}, 'Use a saved reset?'),
      windows.map((w) => h('p', { class: 'row spread' }, h('span', {}, w.label), h('b', {}, `${percent(leftOf(w))} left`))),
      h('p', { class: 'soft' }, 'This refills your Codex limits now, and it cannot be undone. Messages waiting for this limit go on by themselves.'),
      credits.length > 1 && h('label', { class: 'field' }, 'Which reset', h('select', { 'aria-label': 'Which reset', onchange: (e) => { const hint = box.querySelector('.refused-hint'); if (hint) { hint.hidden = !likelyRefused(windows, credits.find((c) => c.id === e.target.value)); } } }, credits.map((c, i) => h('option', { value: c.id, selected: i === 0 }, creditLine(c))))),
      h('p', { class: 'hint refused-hint', hidden: !likelyRefused(windows, credits[0]) }, refusedLine()),
      wrong,
      h('div', { class: 'row end' }, cancel, use)));
    cancel.onclick = () => { if (!busy) box.close(); };
    document.body.append(box);
    box.showModal();
    (box.querySelector('select') ?? use).focus();
  });
}

/** A link that opens claude.ai's usage page, and picks a reset up when the window gets focus again. */
export function claudeResetButton(className = 'btn small') {
  return h('a', { class: className, href: 'https://claude.ai/settings/usage', target: '_blank', rel: 'noreferrer noopener', onclick: () => noteClaudeAway() }, 'Use a reset on claude.ai');
}
/** Ask for the limits again when the window gets focus after a visit to claude.ai: at most once every 10 seconds, for 15 minutes. */
let away = null;
export function noteClaudeAway() {
  away = { until: Date.now() + 15 * 60_000, last: 0 };
}
window.addEventListener('focus', () => {
  if (!away || Date.now() > away.until) { away = null; return; }
  if (Date.now() - away.last < 10_000) return;
  away.last = Date.now();
  api('POST', '/api/limits').then((limits) => { state.limits = limits; ui.paintLeft?.(); }).catch(() => {});
});

/** The reset way on for a limit, first in the row of ways. For Codex, a task stopped by the limit that is saved and not set to continue by itself also gets set to continue after a successful reset. */
export function resetButton(agent, task = null) {
  const l = state.limits.find((x) => x.agent === agent);
  if (agent === 'codex' && l?.resets?.count > 0) {
    return h('button', { class: 'btn small', type: 'button', onclick: async () => {
      if (!(await askCodexReset())) return;
      if (task?.contentKept && !task.result?.limit?.resume) await api('POST', `/api/tasks/${task.id}/resume`, { on: true }).catch(() => {});
      ui.paintLeft?.();
    } }, `Use a saved reset (${l.resets.count})`);
  }
  if (agent === 'claude') return claudeResetVisible(l) ? claudeResetButton() : null;
  return null;
}
