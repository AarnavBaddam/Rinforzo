import { AGENT, h, markdown } from './dom.js';
import { act, api, asksOf, isOver, toast } from './state.js';

/** What agents are waiting to hear from the user: questions, and requests to run or open something. */

/** Requests stay on screen as they are until answered, so that nothing typed in one is lost. */
export function paintAsks(box, root) {
  const asks = !root || isOver(root) ? [] : asksOf(root);
  const shown = [...box.children].map((el) => el.dataset.ask);
  for (const el of [...box.children]) if (!asks.some((a) => a.id === el.dataset.ask)) el.remove();
  for (const a of asks) if (!shown.includes(a.id)) box.append(askBox(a));
}
function askBox(a) {
  const send = (body, done) => act(async () => { await api('POST', `/api/asks/${a.id}`, body()); toast(done); });
  const { name } = AGENT[a.agent];
  const question = a.kind === 'question';
  const input = h('input', { type: 'text', placeholder: question ? 'Your answer' : 'If you say no, tell it why (optional)', 'aria-label': question ? 'Your answer' : 'What to tell it if you say no' });
  const no = send(() => ({ allowed: false, text: input.value }), `${name} was told no.`);
  return h('section', { class: `ask agent-${a.agent}`, 'data-ask': a.id },
    h('h2', { class: 'row' }, h('i', { class: 'swatch' }), { command: `${name} wants to run this`, site: `${name} wants to open another site`, question: `${name} asks` }[a.kind]),
    question ? h('div', { class: 'prose' }, markdown(a.text)) : h('pre', {}, h('code', {}, a.text)),
    a.reason && h('p', { class: 'soft' }, a.reason),
    h('form', { class: 'row', onsubmit: (e) => { e.preventDefault(); if (question) e.currentTarget.querySelector('button').click(); } }, input,
      question ? h('button', { class: 'btn primary', type: 'button', onclick: send(() => ({ text: input.value }), 'Sent.') }, 'Send')
        : [h('button', { class: 'btn', type: 'button', onclick: no }, 'Don’t allow'), h('button', { class: 'btn primary', type: 'button', onclick: send(() => ({ allowed: true }), 'Allowed.') }, 'Allow')]));
}
