import { AGENT, AGENTS, h, icon, tokens } from './dom.js';
import { outOf } from './limits.js';
import { pill, redrawMenu } from './menu.js';
import { modelFor, modelsOf, usedModel } from './names.js';
import { $, diffOf, folder, go, isOver, part, rootOf, state, ui } from './state.js';

/** How full the model's window is: the circle under the message box, and what can be done about it. */

const runs = () => (state.thread?.runs ?? []).map(rootOf);
const sizeOf = (model) => model?.contextWindow ?? null;

/** What is in the window now. `used` is null when nobody measured it, and `size` when nobody said how big it is. */
function contextNow() {
  const d = state.draft;
  const model = modelFor(d.agent, d);
  if (!state.thread) return { used: 0, size: sizeOf(model), estimated: false, model: model?.name, fresh: true };
  const all = runs();
  // A run that has just begun has not been measured yet, so the one before it still counts.
  const from = all.findLast((t) => t.context && typeof t.context.used === 'number');
  if (!from) return { used: null, size: sizeOf(model), estimated: false, model: model?.name };
  const { used, size, estimated } = from.context;
  const name = usedModel(from);
  const same = !isOver(all.at(-1)) || (from.agent === d.agent && (!model || !name || name === model.name || from.using?.id === model.id));
  if (same) return { used, size: size ?? (from.agent === d.agent ? sizeOf(model) : null), estimated: Boolean(estimated), model: name ?? model?.name };
  // Another model was picked since. It counts tokens its own way.
  return { used, size: sizeOf(model), estimated: true, model: model?.name, counted: name ?? AGENT[from.agent].name };
}
const share = ({ used, size }) => (used !== null && size ? Math.min(1, used / size) : null);
const tone = (x) => (x === null ? '' : x >= 0.95 ? 'out' : x >= 0.8 ? 'low' : '');
const WORDS = { low: 'nearly full', out: 'almost out' };

export function paintContext() {
  const slot = $('.composer .ctx');
  if (!slot) return;
  const now = contextNow();
  const x = share(now);
  const text = now.used === null ? 'Context' : x === null ? (now.fresh ? '0%' : tokens(now.used)) : `${now.estimated && x > 0 ? '~' : ''}${x > 0 && x < 0.01 ? '<1' : Math.round(x * 100)}%`;
  const key = JSON.stringify([now, text]);
  if (slot.dataset.key === key) return;
  const says = `Context window: ${now.used === null ? 'not measured yet' : x === null ? `${tokens(now.used)} tokens used` : `${text} full${tone(x) ? `, ${WORDS[tone(x)]}` : ''}`}`;
  part(slot, key, () => {
    const el = pill('context', ring(x), text, contextMenu, says, `ctx-pill ${tone(x)}`);
    el.setAttribute('aria-label', says);
    if (tone(x)) el.querySelector('span').append(h('em', {}, `, ${WORDS[tone(x)]}`));
    return el;
  });
  redrawMenu('context');
}
const ROUND = 2 * Math.PI * 6;
const ring = (x) => h('svg', { viewBox: '0 0 16 16', class: `ring-svg ${x === null ? 'unknown' : ''}`, 'aria-hidden': 'true' }, h('circle', { cx: 8, cy: 8, r: 6, class: 'whole' }),
  x > 0 && h('circle', { cx: 8, cy: 8, r: 6, class: 'filled', 'stroke-dasharray': `${Math.max(x * ROUND, 1)} ${ROUND}`, transform: 'rotate(-90 8 8)' }));

function contextMenu({ close }) {
  const now = contextNow();
  const x = share(now);
  const row = (name, value, tip) => value && h('div', { class: 'fact', title: tip }, h('span', {}, name), h('b', {}, value));
  const about = now.estimated ? '~' : '';
  const bigger = biggerModel(now.size);
  return [
    h('div', { class: 'menu-title' }, 'Context window'),
    h('div', { class: 'menu-part first ctx-menu' },
      h('div', { class: 'ctx-sum' }, h('strong', {}, now.used === null ? 'Not measured yet' : `${about}${now.used.toLocaleString()}`), now.used !== null && h('span', {}, now.size ? `of ${now.size.toLocaleString()} tokens` : 'tokens used')),
      x !== null && h('span', { class: `gauge ${tone(x)}` }, x > 0 && h('i', { style: { width: `${x * 100}%` } })),
      row('Left', x !== null && `${about}${Math.max(now.size - now.used, 0).toLocaleString()} tokens${tone(x) ? `, ${WORDS[tone(x)]}` : ''}`),
      row('Window', now.used === null && now.size && `${now.size.toLocaleString()} tokens`),
      row('Model', now.model),
      now.used !== null && !now.fresh && row('Measured', now.estimated ? 'An estimate' : 'Counted by the model', now.counted ? `Counted by ${now.counted}. ${now.model ?? 'The model you picked'} counts a little differently.` : ''),
      h('p', { class: 'hint' }, now.fresh ? `A new conversation starts empty.${now.size ? '' : ' How big the window is shows once the model has answered.'}`
        : now.used === null ? 'The model has not said how much of its window this conversation takes.'
          : now.size ? 'When the window is full, the model no longer sees the oldest parts.' : 'How big its window is, the model did not say.')),
    fills(now),
    state.thread && h('div', { class: 'menu-part' }, h('button', { class: 'btn', type: 'button', onclick: () => { close(); startFresh(); } }, icon('plus'), 'Start fresh with a summary'),
      bigger && h('button', { class: 'btn', type: 'button', onclick: () => { close(); switchTo(bigger); } }, icon('again'), `Switch to ${bigger.name}, ${tokens(bigger.size)} window`)),
  ];
}
/** About four characters to a token. Good enough to compare parts with each other, and marked as such. */
const roughly = (text) => Math.round((text ?? '').length / 4);
/** What fills the window: the messages of this conversation so far, and the rest. */
function fills(now) {
  const all = runs().filter((t) => t.contentKept && t.prompt);
  if (!all.length) return null;
  const sizes = all.map((t) => [t.title, roughly(t.prompt) + roughly(t.output_text)]);
  const said = sizes.reduce((n, [, x]) => n + x, 0);
  const rest = now.used === null ? 0 : now.used - said;
  const shown = sizes.slice(-5);
  const line = (name, n) => h('div', { class: 'fact' }, h('span', {}, name), h('b', {}, `~${tokens(n)}`));
  return h('div', { class: 'menu-part' }, h('div', { class: 'menu-title' }, 'What fills it, roughly'),
    sizes.length > shown.length && line(`${sizes.length - shown.length} earlier ${sizes.length - shown.length === 1 ? 'message' : 'messages'} with answers`, said - shown.reduce((n, [, x]) => n + x, 0)),
    shown.map(([title, n]) => line(title, n)),
    rest > 0 && line('Instructions, tools and what it read', rest));
}

/** A model with more room than the one in use: the same agent's first, else another AI that is ready. */
function biggerModel(size) {
  if (!size) return null;
  const d = state.draft;
  const best = (list) => list.filter((m) => m.contextWindow > size).sort((a, b) => b.contextWindow - a.contextWindow || (a.group === 'more' ? 1 : 0) - (b.group === 'more' ? 1 : 0))[0];
  const own = d.agent !== 'local' && best(modelsOf(d.agent));
  if (own) return { agent: d.agent, id: own.id, name: own.name, size: own.contextWindow };
  for (const a of AGENTS) {
    if (a === d.agent || a === 'local' || !state.agents?.[a]?.ok) continue;
    const m = [modelFor(a, d), best(modelsOf(a))].find((x) => x?.contextWindow > size);
    if (m && !outOf(a, m)) return { agent: a, id: m.id, name: `${m.name} (${AGENT[a].name})`, size: m.contextWindow };
  }
  return null;
}
function switchTo({ agent, id }) {
  const d = state.draft;
  Object.assign(d, { agent, models: { ...d.models, [agent]: id } });
  if (d.mode === 'team' && !d.team.includes(agent)) d.team = [...d.team, agent];
  ui.pills();
}

/** A short account of this conversation, made from what is on the page, for the user to correct before it is sent. */
function summary() {
  const all = state.thread.runs.map((r) => [rootOf(r), r]);
  const kept = all.map(([t]) => t).filter((t) => t.contentKept && t.prompt);
  const line = (text, most) => { const t = text.replace(/\s+/g, ' ').trim(); return t.length > most ? `${t.slice(0, most - 1)}…` : t; };
  const files = [...new Set(all.flatMap(([, r]) => [...r.tasks.values()]).flatMap((t) => { const d = diffOf(t); return d && !d.discarded ? d.files.map((f) => f.path) : []; }))];
  const answer = kept.findLast((t) => t.output_text?.trim())?.output_text.trim();
  const { projectDir } = all[0][0];
  return ['This goes on from an earlier conversation. In short:',
    kept.length ? `What I asked for${projectDir ? ` in ${folder(projectDir)}` : ''}:\n${kept.slice(-8).map((t) => `- ${line(t.prompt, 200)}`).join('\n')}` : `It was about: ${all[0][0].title}`,
    files.length && `Files changed: ${files.slice(0, 12).join(', ')}${files.length > 12 ? `, and ${files.length - 12} more` : ''}`,
    answer && `Where it stands, from the last answer:\n${answer.length > 1200 ? `${answer.slice(0, 1200).replace(/\s+\S*$/, '')}…` : answer}`,
    'What to do next: '].filter(Boolean).join('\n\n');
}
function startFresh() {
  const now = state.draft;
  const next = state.drafts.get('new');
  const text = summary();
  // Whatever was already waiting in the new message is kept, after the summary.
  for (const p of next.pasted) p.at += text.length + 2;
  Object.assign(next, { mode: now.mode, agent: now.agent, lead: now.lead, team: [...now.team], models: { ...now.models }, efforts: { ...now.efforts }, access: now.access, screen: now.screen, project: now.project || next.project,
    prompt: next.prompt.trim() || next.pasted.length ? `${text}\n\n${next.prompt}` : text });
  go('#/new');
}
