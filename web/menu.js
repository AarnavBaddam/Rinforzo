import { h, icon } from './dom.js';

/** The menu that is open, if any: its key, and a way to draw it again. */
let open = null;
/** Draw a menu again because what it shows has changed. Does nothing when it is not open. */
export const redrawMenu = (key) => { if (open?.key === key) open.draw(); };

/**
 * Open a menu above or below a button. `fill` draws what is in it. It is given a way to close the menu, a way to draw
 * it again, and `memo`, an object that lasts as long as the menu is open.
 *
 * The page may replace the button while the menu is open, since picking something changes what the button says. A button
 * that is gone measures 0,0. So `data-menu` names the button, the one that took its place is looked up by that name, and
 * without one the menu stays where it was. Nothing here waits for an animation frame: a window in the background gets none.
 */
export function openMenu(button, fill, label) {
  const key = button.dataset.menu ?? '';
  const memo = {};
  const byKeys = button.matches(':focus-visible');
  /** Where the button was when it was last seen on the page. */
  let spot = { left: 8, top: 8, bottom: 8 };
  const box = h('div', { class: 'menu', popover: 'auto', role: 'dialog', 'aria-label': label });
  const anchor = () => {
    if (!button.isConnected) button = (key && document.querySelector(`[data-menu="${CSS.escape(key)}"]`)) || button;
    if (!button.isConnected) return;
    if (button.getAttribute('aria-expanded') !== 'true') button.setAttribute('aria-expanded', 'true');
    const { left, top, bottom, width } = button.getBoundingClientRect();
    if (width) spot = { left, top, bottom };
  };
  const place = () => {
    if (!box.isConnected) return;
    anchor();
    const top = Math.min(Math.max(spot.top, 0), innerHeight);
    const bottom = Math.min(Math.max(spot.bottom, 0), innerHeight);
    const up = top > innerHeight - bottom;
    box.style.maxHeight = `${Math.max((up ? top : innerHeight - bottom) - 16, 120)}px`;
    box.style.left = `${Math.max(8, Math.min(spot.left, innerWidth - box.offsetWidth - 8))}px`;
    box.style.top = up ? 'auto' : `${bottom + 6}px`;
    box.style.bottom = up ? `${innerHeight - top + 6}px` : 'auto';
  };
  const controls = () => [...box.querySelectorAll('button:not(:disabled), input, select, a')];
  const draw = () => {
    if (!box.isConnected) return;
    const was = document.activeElement;
    const at = controls().indexOf(was);
    const { scrollTop } = box;
    box.replaceChildren(...[fill({ close: () => box.hidePopover(), draw, memo, isOpen: () => box.isConnected })].flat(Infinity).filter(Boolean));
    if (was && was !== document.body && box.contains(was)) was.focus();
    else if (at >= 0) (controls()[at] ?? controls().at(-1))?.focus();
    box.scrollTop = scrollTop;
    place();
  };
  // Anything drawn again may move the button or put another in its place. This is told at once, also in the background.
  const watch = new MutationObserver(place);
  const leave = () => box.hidePopover();
  box.addEventListener('keydown', (e) => {
    const step = { ArrowDown: 1, ArrowUp: -1 }[e.key];
    if (!step || !(e.target instanceof HTMLButtonElement)) return;
    e.preventDefault();
    const all = controls();
    all[(all.indexOf(e.target) + step + all.length) % all.length]?.focus();
  });
  box.addEventListener('toggle', (e) => {
    if (e.newState !== 'closed') return;
    watch.disconnect();
    removeEventListener('resize', place);
    removeEventListener('scroll', place, true);
    removeEventListener('hashchange', leave);
    const lost = box.contains(document.activeElement) || document.activeElement === document.body;
    if (open?.box === box) open = null;
    anchor();
    box.remove();
    button.setAttribute('aria-expanded', 'false');
    if (byKeys && lost && button.isConnected) button.focus();
  });
  anchor();
  document.body.append(box);
  box.showPopover();
  open = { key, box, draw };
  draw();
  watch.observe(document.body, { childList: true, subtree: true });
  addEventListener('resize', place);
  addEventListener('scroll', place, true);
  addEventListener('hashchange', leave);
  if (byKeys) (box.querySelector('[aria-checked=true]') ?? controls()[0])?.focus();
}

/** What a button that opens a menu listens to. A press on it while the menu is open closes that, and the click that follows should not open it again. */
export function opens(open) {
  let was = false;
  return { onpointerdown: (e) => { was = e.currentTarget.getAttribute('aria-expanded') === 'true'; }, onclick: (e) => { if (was) { was = false; return; } open(e.currentTarget); } };
}

/** A small button that opens a menu. `key` names it, so that its menu finds it again after it was drawn anew. */
export function pill(key, glyph, label, fill, name, tone = '') {
  return h('button', { class: `pill ${tone}`, type: 'button', 'data-menu': key, 'aria-haspopup': 'dialog', 'aria-expanded': 'false', title: name, ...opens((button) => openMenu(button, fill, name)) }, glyph, h('span', {}, label), icon('down'));
}

export const choice = ({ on, title, about, tone = '', dot, onclick, many = false }) => h('button', { class: `choice ${tone}`, type: 'button', role: many ? 'checkbox' : 'radio', 'aria-checked': String(on), onclick },
  dot ? h('i', { class: `swatch agent-${dot}` }) : null, h('span', {}, h('b', {}, title), about && h('small', {}, about)), h('span', { class: 'mark-on' }, on && icon('check')));
