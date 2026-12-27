import { h, icon } from './dom.js';
import { act, api, inApp, part, state, tell, toast, ui } from './state.js';

/** What the user lets agents do on this Mac: agreeing to it once, and the permissions macOS itself asks for. */

const LEAVES = 'What they read goes to the AI you talk to: Anthropic for Claude, OpenAI for Codex. With the local model it stays on this Mac, apart from what it searches the web for.';
const SEES = 'Pictures of your screen go to the AI you talk to: Anthropic for Claude, OpenAI for Codex. With the local model they stay on this Mac.';
export const ABOUT = {
  full: {
    title: 'Give agents full access to your Mac?', yes: 'Allow full access', needs: [],
    points: [
      ['file', 'They can read, change and delete any of your files, run any command and use the internet, without asking you first.'],
      ['out', LEAVES],
      ['edit', 'Files they edit can be put back with Undo. What a command does cannot.'],
    ],
  },
  screen: {
    title: 'Let agents use your screen, mouse and keyboard?', yes: 'Allow screen control', needs: ['accessibility', 'screen'],
    points: [
      ['screen', 'They can do whatever you could do by hand, in any app and any account you are signed in to.'],
      ['out', SEES],
      ['lock', 'They never see password managers, and never type into password fields.'],
      ['stop', 'A frame around the screen shows when one is working. Press Esc twice to stop it. It waits while you use the mouse or keyboard yourself.'],
    ],
  },
};
const MAC = {
  accessibility: ['Accessibility', 'To use the mouse and keyboard.'],
  screen: ['Screen Recording', 'To see the screen.'],
  disk: ['Full Disk Access', 'Optional. Without it, macOS keeps Mail, Messages and some other folders closed, and asks about others.'],
};

export async function loadMac() { state.mac = await api('GET', '/api/mac'); return state.mac; }
/** Is everything there for agents to use the screen? */
export const screenReady = () => Boolean(state.config.allow.screen && state.mac?.accessibility && state.mac?.screen);

/** One the screen needs was on for an earlier version. Its entry is still in the list of macOS, and does nothing. */
export const staleMac = () => Boolean(state.mac?.stale);
// macOS tells nobody when the user flips a switch in System Settings. They come back to this window after it, so look then.
window.addEventListener('focus', () => {
  if (!document.querySelector('[data-mac], .agree, .sky')) return;
  const before = JSON.stringify(state.mac);
  void loadMac().then(() => { if (JSON.stringify(state.mac) !== before) ui.mac(); }).catch(() => {});
});

/** What macOS says about one permission, in words, and how much that matters. */
function standing(what) {
  const on = state.mac[what];
  if (on) return ['On', 'good'];
  if (state.mac.old?.includes(what)) return ['On for an earlier version', what === 'disk' ? 'soft' : 'bad'];
  return on === null ? ['Could not tell', 'soft'] : ['Off', what === 'disk' ? 'soft' : 'bad'];
}
/** One macOS permission: whether it is on, and a way to turn it on. */
export function macRow(what, changed) {
  const [title, about] = MAC[what];
  const [word, tone] = state.mac ? standing(what) : [];
  return h('div', { class: 'item' }, h('div', {}, h('b', {}, title, word && h('span', { class: `tag ${tone}` }, word)), h('p', {}, about)),
    h('div', { class: 'control' }, state.mac?.[what] ? null : h('button', { class: 'btn', type: 'button', disabled: what !== 'disk' && state.mac?.helper === false, onclick: act(async () => { state.mac = await api('POST', `/api/mac/${what}`); changed(); }) }, 'Turn on…')));
}
/** How to get what is not on yet. Empty when everything is. */
export function macHint() {
  const { mac } = state;
  if (!mac || Object.keys(MAC).every((what) => mac[what])) return [];
  if (mac.helper === false) return ['Using the screen needs the Rinforzo app. Open it, or build it with: npm run app.'];
  if (mac.app !== 'Rinforzo') return [`macOS gives these to ${mac.app}. Turn them on for that app, then start it again.`];
  return [
    mac.old?.length ? 'macOS takes this version for another app, so the switches of the earlier one do nothing here. ' : 'Is a switch already on in System Settings, but not here? Then it belongs to an earlier version of Rinforzo. ',
    `Do this for Accessibility, for Screen & System Audio Recording and for Full Disk Access${mac.lasting ? '. It is needed once: later versions keep them' : ''}.`,
    h('ol', { class: 'once' }, [
      'Press Turn on… here. If System Settings stops at Privacy & Security, choose the page there.',
      'If Rinforzo is in the list, select it and press − to remove it.',
      'Press +, choose Rinforzo in Applications, and switch it on.',
      'After all three, press Reopen Rinforzo.',
    ].map((step) => h('li', {}, step))),
    !mac.lasting && 'This copy has no lasting signature, so the next version will need the same again. ',
    inApp && h('button', { class: 'btn small', type: 'button', onclick: act(async () => {
      const answer = await tell('reopen');
      if (!answer?.ok) throw new Error(answer?.error ?? 'Quit Rinforzo and open it again yourself.');
    }) }, 'Reopen Rinforzo'),
  ].filter(Boolean);
}

/** Ask the user to agree, and to turn on what macOS wants. True once everything is in place. */
export function agree(what) {
  const { title, yes, points, needs } = ABOUT[what];
  const missing = () => needs.some((n) => !state.mac?.[n]);
  return new Promise((resolve) => {
    let done = false;
    const rows = h('div', { class: 'panel mac' });
    const hint = h('div', { class: 'hint' });
    const go = h('button', { class: 'btn primary', type: 'button', onclick: async () => {
      go.disabled = true;
      try {
        if (!state.config.allow[what]) state.config = await api('PATCH', '/api/config', { allow: { [what]: true } });
        done = !missing();
      } catch (error) { toast(error.message, true); }
      if (done) box.close(); else paint();
    } });
    const paint = () => {
      const agreed = state.config.allow[what];
      rows.replaceChildren(...needs.map((n) => macRow(n, paint)));
      rows.hidden = !needs.length;
      const wanted = needs.length > 0 && missing();
      hint.hidden = !wanted;
      part(hint, JSON.stringify([wanted, state.mac]), () => (wanted ? h('div', {}, macHint()) : []));
      hint.className = staleMac() ? 'notice warn' : 'hint';
      go.textContent = agreed && needs.length ? 'Done' : yes;
      go.disabled = agreed && missing();
    };
    const box = h('dialog', { class: 'agree', 'aria-labelledby': 'agree-title' }, h('h2', { id: 'agree-title' }, title),
      h('ul', {}, points.map(([glyph, text]) => h('li', {}, icon(glyph), h('span', {}, text)))), rows, hint,
      h('div', { class: 'row end' }, h('button', { class: 'btn', type: 'button', onclick: () => box.close() }, 'Not now'), go));
    // macOS tells nobody when the user flips a switch in System Settings, so look again while this is open.
    const look = needs.length ? setInterval(() => { const before = JSON.stringify(state.mac); void loadMac().then(() => { if (JSON.stringify(state.mac) !== before) paint(); }).catch(() => {}); }, 1500) : null;
    box.addEventListener('close', () => { clearInterval(look); box.remove(); ui.pills(); resolve(done); });
    document.body.append(box);
    paint();
    box.showModal();
    if (needs.length) void loadMac().then(paint).catch((e) => toast(e.message, true));
  });
}
