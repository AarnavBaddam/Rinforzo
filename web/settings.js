import { agree, macHint, macRow, staleMac } from './access.js';
import { AGENT, AGENTS, h, icon } from './dom.js';
import { atOncePanel, modelPicker, modelsPanel } from './models.js';
import { phonePage } from './phone.js';
import { feedbackDialog, sharedDialog } from './feedback.js';
import { act, api, go, kept, state, theme, toast, ui } from './state.js';

export const LIMITS = {
  sandboxed: 'Agents run commands locked into their own copy, without the internet or the rest of your files. They ask you before going further.',
  ask: 'Agents ask you before every command.',
  off: 'Agents cannot run commands.',
};
const PARTS = { general: ['General', 'gear'], agents: ['Agents', 'people'], models: ['Local models', 'chip'], rules: ['Permissions', 'lock'], phone: ['Phone', 'phone'], privacy: ['Usage and privacy', 'chart'] };

const patch = (path, value) => act(async () => {
  state.config = await api('PATCH', '/api/config', path.split('.').reduceRight((v, k) => ({ [k]: v }), value));
  toast('Saved.');
  if (/bin|url|model|route/.test(path)) ui.loadAgents(); else ui.main();
})();
const text = (path, value, placeholder) => h('input', { type: 'text', value: value ?? '', placeholder, 'aria-label': path, spellcheck: 'false', onchange: (e) => patch(path, e.target.value.trim() || null) });
const pick = (path, value, options, label = path) => h('select', { 'aria-label': label, onchange: (e) => patch(path, e.target.value || null) }, options.map(([v, l]) => h('option', { value: v, selected: v === (value ?? '') }, l)));
const number = (path, value, min, max, label = path) => h('input', { type: 'number', value, min, max, 'aria-label': label, onchange: (e) => patch(path, Number(e.target.value)) });
const toggle = (path, value, label) => h('label', { class: 'switch' }, h('input', { type: 'checkbox', checked: value, 'aria-label': label, onchange: (e) => patch(path, e.target.checked) }));
const segment = (path, value, options, label) => h('div', { class: 'segment', role: 'radiogroup', 'aria-label': label }, options.map(([v, l]) => h('button', { type: 'button', role: 'radio', 'aria-checked': String(v === value), onclick: () => { if (v !== value) void patch(path, v); } }, l)));
export const item = (title, about, control, badge) => h('div', { class: 'item' }, h('div', {}, h('b', {}, title, badge), h('p', {}, about)), h('div', { class: 'control' }, control));
export const group = (title, about, ...items) => h('section', {}, h('h2', {}, title), about && h('p', { class: 'hint', style: { margin: '-6px 0 10px' } }, about), h('div', { class: 'panel' }, items));

/** Which model an agent uses unless told otherwise: one from its own list, or any other by name. */
function modelChoice(a) {
  const { model } = state.config[a];
  const list = (state.agents?.[a]?.models ?? []).map((m) => [m.id, m.name]);
  const maker = a === 'claude' ? 'Claude Code' : 'Codex';
  if (!list.length) return text(`${a}.model`, model, `The one ${maker} picks`);
  if (model && !list.some(([id]) => id === model)) list.push([model, model]);
  // The server's word for the default follows the choice made here, so it counts only while there is none.
  const usual = state.agents[a].models.find((m) => m.standard)?.name ?? (model ? null : state.agents[a].defaultModel?.name);
  return pick(`${a}.model`, model, [['', usual ? `Default (${usual})` : `The one ${maker} picks`], ...list], `Model for ${AGENT[a].name}`);
}
function agentItem(a, control) {
  const s = state.agents?.[a];
  return h('div', { class: `item agent-${a}` }, h('div', {}, h('b', {}, h('i', { class: 'swatch' }), AGENT[a].name, s?.plan && h('span', { class: 'tag' }, s.plan), s ? h('span', { class: `tag ${s.ok ? 'good' : 'bad'}` }, s.ok ? 'Ready' : 'Not ready') : h('span', { class: 'tag' }, 'Checking…')), h('p', {}, s?.detail ?? '')),
    h('div', { class: 'control' }, s && !s.ok && a !== 'local' && h('button', { class: 'btn', onclick: () => go('#/welcome') }, 'Set up'), control));
}
function keyItem(name, title, about, saved, unused) {
  const key = h('input', { type: 'password', placeholder: saved ? 'Key saved' : unused, autocomplete: 'off', 'aria-label': title });
  const save = (value) => act(async () => { await api('PUT', `/api/secret/${name}`, { value }); state.config = await api('GET', '/api/config'); toast(value ? 'Saved in your Keychain.' : 'Removed.'); ui.main(); ui.loadAgents(); });
  return item(title, about, [key, h('button', { class: 'btn', onclick: (e) => save(key.value.trim())(e) }, 'Save'), saved && h('button', { class: 'btn', onclick: (e) => save('')(e) }, 'Remove')]);
}
/** Turning one of these on takes the same yes as in the message box. */
const allow = (what, label) => h('label', { class: 'switch' }, h('input', { type: 'checkbox', checked: state.config.allow[what], 'aria-label': label, onchange: async (e) => {
  if (e.target.checked) await agree(what); else state.config = await api('PATCH', '/api/config', { allow: { [what]: false } });
  ui.main();
} }));

/** No limit by default: the switch is off, and turning it on shows the two minute fields. */
function timeLimits(c) {
  const on = c.runTimeoutMin > 0 || c.taskTimeoutMin > 0;
  const setOn = async (checked) => act(async () => {
    state.config = await api('PATCH', '/api/config', checked ? { runTimeoutMin: c.runTimeoutMin || 60, taskTimeoutMin: c.taskTimeoutMin || 15 } : { runTimeoutMin: 0, taskTimeoutMin: 0 });
    toast('Saved.'); ui.main();
  })();
  return group('Time limits', 'Off: agents work until they are done. On: an agent that takes longer is stopped, and what it did until then is kept.',
    item('Limit how long agents work', 'Off by default. 0 minutes means no limit for that one.', h('label', { class: 'switch' }, h('input', { type: 'checkbox', checked: on, 'aria-label': 'Limit how long agents work', onchange: (e) => setOn(e.target.checked) }))),
    ...(on ? [
      item('Time per run', 'For one message and everything the agents do for it, in minutes.', number('runTimeoutMin', c.runTimeoutMin, 0, 10080, 'Time per run')),
      item('Time per delegated task', 'For one piece of work the lead hands out, in minutes.', number('taskTimeoutMin', c.taskTimeoutMin, 0, 10080, 'Time per delegated task')),
    ] : []));
}

const SHARE = {
  less: 'Only gets what the others cannot do well enough.',
  normal: 'Gets its part, and what the others find too hard.',
  more: 'Gets work first, and the lead keeps it busy the whole time.',
};
const PAGE = {
  general: (c) => {
    const now = kept('theme') ?? 'system';
    return [
      group('Look', null, item('Theme', 'System follows your Mac.', h('div', { class: 'segment', role: 'radiogroup', 'aria-label': 'Theme' }, [['system', 'System'], ['light', 'Light'], ['dark', 'Dark']].map(([key, name]) => h('button', { type: 'button', role: 'radio', 'aria-checked': String(now === key), onclick: () => { theme(key); ui.main(); } }, name))))),
      timeLimits(c),
      group('Plan limits', null, item('Continue automatically after a limit', 'When a 5-hour or weekly limit stops a message, Sýnolo picks it up again once the limit resets. Sýnolo has to be open and the Mac awake.', toggle('autoContinue', c.autoContinue, 'Continue automatically after a limit'))),
      group('Sýnolo', null, item(`Version ${state.version}`, 'Setup shows which AIs are ready and helps with the others.', h('button', { class: 'btn', onclick: () => go('#/welcome') }, 'Open setup')),
        item('Something wrong or missing?', 'Tell the developer what is broken or annoying, or what you would like.', h('button', { class: 'btn', onclick: feedbackDialog }, 'Send feedback'))),
    ];
  },
  agents: (c) => [
    group('Agents', 'Pick another model for one conversation in the message box.', agentItem('claude', modelChoice('claude')), agentItem('codex', modelChoice('codex')), agentItem('local', state.local && modelPicker(false))),
    group('Who does the work', 'When a team works on something. The lead plans, hands out the work and checks it, and never writes code itself.', AGENTS.map((a) =>
      h('div', { class: `item agent-${a}` }, h('div', {}, h('b', {}, h('i', { class: 'swatch' }), AGENT[a].name), h('p', {}, SHARE[c.workload[a]])), h('div', { class: 'control' }, segment(`workload.${a}`, c.workload[a], [['less', 'Less'], ['normal', 'Normal'], ['more', 'More']], `Share of the work for ${AGENT[a].name}`)))),
      item('Let the lead hire a second one of itself', 'Off: when Claude leads, no second Claude works under it, so less of your plan is used. The same goes for Codex. If nobody else is on the team, it is still used.', toggle('leadHelps', c.leadHelps, 'Let the lead hire a second one of itself'))),
    group('Checking on workers', null, item('Check in every', 'In minutes. At least this often, the lead gets to see what each worker is really doing, and puts right one that goes wrong.', number('checkEveryMin', c.checkEveryMin, 1, 30, 'Minutes between check-ins'))),
    group('API keys', 'Optional. With a key, that AI is billed by use instead of through your plan. Keys are kept in your Mac’s Keychain.',
      keyItem('anthropic', 'Anthropic', 'For Claude.', c.hasAnthropicKey, 'Uses your Claude plan'), keyItem('openai', 'OpenAI', 'For Codex.', c.hasOpenaiKey, 'Uses your ChatGPT plan')),
  ],
  models: (c) => [
    h('section', {}, h('h2', {}, 'Local models'), h('p', { class: 'hint', style: { margin: '-6px 0 10px' } }, (state.local?.most ?? 1) > 1 ? 'Tasks use the one you pick here, unless they name another. The others stay loaded as long as there is room.' : 'One is in use at a time. Switching loads the new one and frees the memory of the last.'), modelsPanel()),
    h('section', {}, h('h2', {}, 'This Mac'), atOncePanel()),
    group('How they run', null,
      item('Thinking', 'Lets the local model reason before it answers. Slower, sometimes better. Some models, such as Muse Glimmer, always reason a little.', toggle('local.thinking', c.local.thinking, 'Local model thinking')),
      item('Free memory when unused', 'After this many minutes without work, a model Sýnolo started is unloaded. It loads again when needed. 0 keeps it loaded.', number('local.idleMin', c.local.idleMin, 0, 720, 'Free memory when unused'))),
  ],
  rules: (c) => [
    h('section', {}, h('h2', {}, 'Your Mac'), h('p', { class: 'hint', style: { margin: '-6px 0 10px' } }, 'Allow it here once, then pick it for a conversation under the message box. Turning it off also takes it away from agents at work, from their next step on.'),
      h('div', { class: 'panel', 'data-mac': true },
        item('Full access', 'Agents may read and change any file and run any command, without asking.', allow('full', 'Full access')),
        item('Screen, mouse and keyboard', 'Agents may see your screen and use any app. Press Esc twice to stop them.', allow('screen', 'Screen, mouse and keyboard')),
        ['accessibility', 'screen', 'disk'].map((w) => macRow(w, ui.main))),
      staleMac() ? h('div', { class: 'notice warn', style: { marginTop: '10px' } }, icon('warn'), h('div', {}, macHint())) : h('div', { class: 'hint', style: { marginTop: '10px' } }, macHint())),
    group('In every conversation', null,
      item('Use the web', 'Agents search the web and read pages. Searches go through your Codex sign-in, or else Claude’s, also those of the local model.', toggle('web', c.web, 'Use the web')),
      item('Commands', `${LIMITS[c.commands]} This applies when you allow code changes or app control. With full access they run without limits, unless you pick Ask every time or Off.`, pick('commands', c.commands, [['sandboxed', 'Sandboxed'], ['ask', 'Ask every time'], ['off', 'Off']], 'Commands')),
      item('Show the browser', 'Lets you watch agents use the browser. When off, it works out of sight.', toggle('browser.show', c.browser.show, 'Show the browser'))),
  ],
  phone: phonePage,
  privacy: (c) => [
    group('Usage', null, item('Count tokens from Claude Code and Codex', 'Adds what you use outside Sýnolo to the Usage page. It keeps counts from their logs on this Mac, no text, and sends nothing anywhere. Turning it off deletes those counts.', toggle('countHistory', c.countHistory, 'Count tokens from Claude Code and Codex'))),
    group('Privacy', null, item('Save prompts and answers', `Off: only timings and task states are kept, and text is gone after a restart. Records are deleted after ${c.retentionDays} days.`, toggle('saveContent', c.saveContent, 'Save prompts and answers'))),
    group('Help improve Sýnolo', null,
      item('Share anonymous counts', 'Once a day: how many tasks ran, how they ended and which features were used. Never your prompts, files, names or models, and no id that could recognise you. Off unless you turn it on.', [h('button', { class: 'btn', onclick: act(sharedDialog) }, 'See what is sent'), toggle('share', c.share, 'Share anonymous counts')])),
    group('Measuring local models', null,
      item('Detail', 'Detailed also records the gap between tokens. Minimal keeps only the model server’s own numbers.', pick('telemetry', c.telemetry, [['minimal', 'Minimal'], ['standard', 'Standard'], ['detailed', 'Detailed']], 'Detail')),
      item('Slowdown limit', 'The most Sýnolo may slow the model, in percent, before a comparison fails.', number('bench.thresholdPct', c.bench.thresholdPct, 0.1, 50, 'Slowdown limit'))),
  ],
};
export function settingsPage() {
  const now = PARTS[state.view.part] ? state.view.part : 'general';
  return h('div', { class: 'page' }, h('h1', {}, 'Settings'), h('div', { class: 'with-list' },
    h('nav', { class: 'nav', 'aria-label': 'Settings' }, Object.entries(PARTS).map(([key, [name, glyph]]) => h('button', { 'aria-current': key === now ? 'page' : null, onclick: () => go(`#/settings/${key}`) }, icon(glyph), name))),
    h('div', {}, PAGE[now](state.config))));
}
