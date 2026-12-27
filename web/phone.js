import { ago, h, icon } from './dom.js';
import { group, item } from './settings.js';
import { $, act, api, go, say, state, toast, ui } from './state.js';

/** Settings, Phone: the connection for the user's iPhone, the code to pair it with, and which phones may come in. */

/** The code on show, with the phones there were before it: whichever is new has used it. */
let code = null;
/** The phone that has just been paired, to say so where its code was. */
let paired = null;
const open = () => state.view.name === 'settings' && state.view.part === 'phone';
const paint = () => { if (open()) ui.main(); };

export async function loadPhone() { gotRemote(await api('GET', '/api/remote')); }
/** How things stand, asked for or told by the server when a phone comes or goes. */
export function gotRemote(remote) {
  const plain = (r) => JSON.stringify(r, (key, value) => (key === 'lastSeen' ? undefined : value));
  // No more than a new time: not worth taking a field away from under someone's hands.
  const quiet = plain(remote) === plain(state.remote) && document.activeElement?.matches('.page input');
  state.remote = remote;
  const fresh = code && remote.devices.find((d) => !code.before.includes(d.id));
  if (fresh) { code = null; paired = fresh; toast(`${fresh.name} is paired.`); }
  if (!remote.running) code = null;
  if (!quiet) paint();
}
const set = (remote) => act(async () => { state.config = await api('PATCH', '/api/config', { remote }); await loadPhone(); });
const newCode = act(async () => {
  const before = state.remote.devices.map((d) => d.id);
  code = { ...await api('POST', '/api/remote/pair'), before };
  paired = null;
  paint();
});

const left = () => { const s = Math.max(Math.ceil((code.expiresAt - Date.now()) / 1000), 0); return `Valid for ${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}. It works once.`; };
setInterval(() => {
  if (!code) return;
  if (code.expiresAt <= Date.now()) { code = { ...code, old: true }; if ($('.phone-code')) paint(); } else if ($('.phone-left')) say($('.phone-left'), left());
}, 1000);
/** When each was last seen changes all the time, which is not worth a message from the server. */
setInterval(() => { if (open() && !document.hidden && state.remote?.enabled) void loadPhone().catch(() => {}); }, 20_000);

const toggle = (on, label, change, disabled = false) => h('label', { class: 'switch' }, h('input', { type: 'checkbox', checked: on, disabled, 'aria-label': label, onchange: (e) => change(e.target.checked) }));
const seen = (ts) => { const t = ago(ts); return t === 'now' ? 'just now' : /^\d+[mhd]$/.test(t) ? `${t} ago` : t; };

function pairing(remote) {
  if (paired) return h('div', { class: 'phone-pair', role: 'status' }, h('div', { class: 'notice good' }, icon('check'), h('span', {}, h('b', {}, `${paired.name} is paired. `), 'It can now see your conversations and start work on this Mac.')), h('button', { class: 'btn', type: 'button', onclick: newCode }, 'Pair another'));
  if (!code) return h('div', { class: 'phone-pair' }, h('button', { class: 'btn primary', type: 'button', disabled: !remote.running, onclick: newCode }, icon('phone'), 'Pair an iPhone'), h('p', { class: 'hint' }, 'Shows a code to scan with the Rinforzo app on your iPhone.'));
  if (code.old) return h('div', { class: 'phone-pair' }, h('p', { class: 'soft' }, 'That code is too old now.'), h('button', { class: 'btn primary', type: 'button', onclick: newCode }, 'New code'));
  const link = h('input', { type: 'text', readonly: true, value: code.link, 'aria-label': 'Pairing link', spellcheck: 'false', onfocus: (e) => e.target.select() });
  return h('div', { class: 'phone-pair' },
    h('img', { class: 'phone-code', src: `data:image/svg+xml,${encodeURIComponent(code.qr)}`, alt: 'QR code to pair an iPhone' }),
    h('p', {}, 'Scan this with the Rinforzo app on your iPhone. Whoever scans it can use Rinforzo on this Mac, so show it to nobody else.'),
    h('p', { class: 'hint num phone-left' }, left()),
    h('div', { class: 'row phone-link' }, link, h('button', { class: 'btn', type: 'button', title: 'Copy the link', onclick: act(async () => { await navigator.clipboard.writeText(code.link); toast('Copied.'); }) }, icon('copy'), 'Copy link')),
    h('button', { class: 'btn ghost small', type: 'button', onclick: newCode }, 'New code'));
}

export function phonePage(c) {
  const { remote } = state;
  if (!remote) return [group('iPhone', null, item('Phone connection', 'Looking…'))];
  const { enabled, running, error, devices, away, hosts, port } = remote;
  const about = running ? `On, at ${hosts.join(' and ')}, port ${port}.` : 'Off. Turn it on to see what your agents do, answer them and send them work from your iPhone.';
  return [
    group('iPhone', null,
      item('Phone connection', error ? 'It could not start.' : about, toggle(enabled, 'Phone connection', (on) => set({ enabled: on })())),
      error && h('div', { class: 'pad phone-error' }, h('div', { class: 'notice bad', role: 'alert' }, icon('warn'), h('span', {}, error)), h('button', { class: 'btn', type: 'button', onclick: set({ enabled: true }) }, 'Try again')),
      enabled && item('Port', 'Phones that are paired already have to pair again after you change it.', h('input', { type: 'number', value: port, min: 1024, max: 65535, 'aria-label': 'Port for phones', onchange: (e) => set({ port: Number(e.target.value) })() }))),
    enabled && !error && h('section', {}, h('h2', {}, 'Pair'), h('div', { class: 'panel' }, pairing(remote))),
    (enabled || devices.length > 0) && group('Phones', null, devices.length ? devices.map((d) => item(d.name, `Last seen ${seen(d.lastSeen)}. Paired ${new Date(d.added).toLocaleDateString([], { month: 'short', day: 'numeric', year: 'numeric' })}.`,
      h('button', { class: 'btn', type: 'button', 'aria-label': `Remove ${d.name}`, onclick: act(async () => { await api('DELETE', `/api/remote/devices/${d.id}`); if (paired?.id === d.id) paired = null; await loadPhone(); toast(`${d.name} is cut off. To use it again, pair it again.`); }) }, 'Remove'))) : item('None yet', 'A phone you pair shows up here.')),
    group('What phones may do', null, item('Phones may use full access', ['When this is on, anyone who has a paired phone in hand can have agents read, change and delete any file on this Mac and run any command. When it is off, a phone can still start work in your projects, and allow single commands and sites that an agent asks for.',
      !c.allow.full && [' ', c.remote.full ? 'It has no effect while ' : 'This first needs ', h('a', { href: '#/settings/rules' }, 'Full access under Permissions'), c.remote.full ? ' is off.' : '.']],
    toggle(c.remote.full, 'Phones may use full access', (on) => set({ full: on })(), !c.allow.full && !c.remote.full))),
    group('Help', null,
      item('Get the app', 'The iPhone app is not in the App Store. README says how to put it on your phone.'),
      item('At home', 'It works at once when the iPhone is on the same Wi-Fi as this Mac. macOS may ask once whether Rinforzo (it may say “node”) may accept incoming connections: choose Allow. The Mac has to be awake, with Rinforzo open.'),
      item('Away from home', ['Put both on a private network, such as Tailscale. ', away ? 'This Mac has an address in one, and it is in the code you scan.' : 'This Mac is not in one now. Once it is, pair the iPhone again, so that it learns the new address.', ` Never open port ${port} on your router: that would let the whole internet knock.`])),
  ].filter(Boolean);
}
