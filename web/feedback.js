import { h } from './dom.js';
import { act, api, toast } from './state.js';

/** What the user tells the developer, and a look at the anonymous counts (src/pulse.ts). */

const AREAS = [['setup', 'Setup and signing in'], ['team', 'Several AIs on one task'], ['claude', 'Claude'], ['codex', 'Codex'], ['local', 'Local models'], ['code', 'Code changes and Git'], ['full', 'Full access and files'],
  ['screen', 'Screen, mouse and keyboard'], ['browser', 'Browser and simulators'], ['usage', 'Usage and limits'], ['phone', 'iPhone app'], ['speed', 'Speed or crashes'], ['other', 'Something else']];
const KINDS = [['broken', 'Something is broken'], ['annoying', 'Something annoys me'], ['idea', 'Something is missing']];
const ISSUES = 'https://github.com/AarnavBaddam/Rinforzo/issues/new/choose';

function dialog(title, ...inside) {
  const box = h('dialog', { class: 'agree', 'aria-label': title }, h('h2', {}, title), inside);
  box.addEventListener('close', () => box.remove());
  document.body.append(box);
  box.showModal();
  return box;
}
const choose = (label, options) => h('select', { 'aria-label': label }, options.map(([value, name]) => h('option', { value }, name)));

export function feedbackDialog() {
  const [kind, area] = [choose('What kind', KINDS), choose('Which part', AREAS)];
  const text = h('textarea', { rows: 5, maxlength: 2000, 'aria-label': 'What you want to say', placeholder: 'What happened, or what would you like?' });
  const box = dialog('Send feedback',
    h('div', { class: 'feedback' }, kind, area, text, h('p', { class: 'hint' }, 'Sends these words, your Rinforzo version and your macOS version. Nothing else. There is no way to answer you here: for that, ', h('a', { href: ISSUES, target: '_blank', rel: 'noopener' }, 'open an issue on GitHub'), '.')),
    h('div', { class: 'row end' }, h('button', { class: 'btn', type: 'button', onclick: () => box.close() }, 'Cancel'),
      h('button', { class: 'btn primary', type: 'button', onclick: act(async () => { await api('POST', '/api/feedback', { kind: kind.value, area: area.value, text: text.value }); box.close(); toast('Sent. Thank you.'); }) }, 'Send')));
  text.focus();
}

export async function sharedDialog() {
  const { sharing, today } = await api('GET', '/api/pulse');
  const box = dialog('What is sent',
    h('p', { class: 'hint' }, sharing ? 'This is today so far, exactly as it goes out tomorrow. Before it, one message without counts says that somebody new said yes.' : 'Nothing is sent now. If you turn it on, a day looks like this:'),
    h('pre', { class: 'shared' }, JSON.stringify(today, null, 2)),
    h('div', { class: 'row end' }, h('button', { class: 'btn primary', type: 'button', onclick: () => box.close() }, 'Close')));
}
