import { ago, h, icon, spinner } from './dom.js';
import { redrawMenu } from './menu.js';
import { addProject, allFolders, pickFolder, short } from './projects.js';
import { $, act, api, folder, go, kept, keyed, part, state, toast, ui } from './state.js';
import { gitSummary, many, menuButtons } from './summary.js';
export { gitSummary, menuButtons };

/**
 * Branches, commits and pushing, for one project at a time. The server does the work (src/repo.ts) and answers every action
 * with how the repository looks after it. Each part of the page is drawn by itself, so that a message being written stays.
 */

/** What the page knows of each project: `view` from the server, and what the user typed and ticked. */
const knownMap = new Map();
export const about = (dir) => { if (!knownMap.has(dir)) knownMap.set(dir, { view: null, error: '', message: '', except: new Set(), secrets: new Set(), more: false, sure: null, doing: null }); return knownMap.get(dir); };
const choices = () => allFolders();
/** Open any folder in Git (POST /api/git), and give back the top folder of its repository. */
export async function openFolderInGit(path) { const { path: real } = await api('POST', '/api/git', { path }); state.config = await api('GET', '/api/config').catch(() => state.config); return real; }
/** A repository found through the chat's files may not be on any list yet; POST /api/git first. */
async function ensureListed(dir, touch = true) { if (!choices().includes(dir) && touch) { const real = await openFolderInGit(dir); if (real !== dir) return real; } return dir; }
let here = null;
const address = (path) => `/api/git/${encodeURIComponent(path)}`;
export const gitLink = (path) => `#/git/${encodeURIComponent(path)}`;

export async function loadFor(dir, quiet = false) {
  if (!dir || about(dir).doing) return dir;
  // Nothing new, and the open menu is left alone, so that a press on a button or an undo in the message goes on.
  let same = false;
  try {
    dir = await ensureListed(dir, !quiet);
    const view = await api('GET', address(dir));
    const g = about(dir);
    if (g.doing) return dir;
    same = quiet && !g.error && JSON.stringify(view) === JSON.stringify(g.view);
    Object.assign(g, { view, error: '' });
  } catch (error) { if (quiet) return dir; about(dir).error = error.message; }
  if (here === dir) paint();
  if (!same) redrawMenu('chat-git');
  return dir;
}
export async function loadGit(quiet = false) { if (here) await loadFor(here, quiet); }
/** Run one action, with its button showing that it is at work. */
export async function runFor(dir, action, body = {}, done = '') {
  dir = await ensureListed(dir);
  const g = about(dir);
  if (g.doing) return { ok: false, error: '' };
  g.doing = action;
  if (here === dir) paint();
  redrawMenu('chat-git');
  try {
    g.view = await api('POST', `${address(dir)}/${action}`, body);
    if (done) toast(done);
    return { ok: true, error: '' };
  } catch (error) {
    toast(error.message, true);
    // A commit may have worked before the push after it did not.
    g.view = await api('GET', address(dir)).catch(() => g.view);
    return { ok: false, error: error.message };
  } finally { g.doing = null; g.sure = null; if (here === dir) paint(); redrawMenu('chat-git'); }
}
async function run(action, body = {}, done = '') { return here ? (await runFor(here, action, body, done)).ok : false; }

export function gitPage() {
  const asked = state.view.part ? decodeURIComponent(state.view.part) : null;
  here = [asked, here, kept('git'), state.draft?.project, ...choices()].find(Boolean) ?? null;
  if (here) kept('git', here);
  const g = here && about(here);
  queueMicrotask(() => { paint(); void loadGit(); });
  if (!here) return h('div', { class: 'page' }, h('h1', {}, 'Git'), h('div', { class: 'nothing' }, icon('branch'), h('p', {}, 'Add a project to see its branches, commit your changes and push them.'), h('button', { class: 'btn primary', onclick: act(async () => { const path = await addProject(); if (path) { ui.side(); go(gitLink(path)); } }) }, icon('plus'), 'Add project'),
      h('button', { class: 'btn', onclick: act(async () => { const path = await pickFolder('Open a folder in Git', 'Open'); if (path) go(gitLink(await openFolderInGit(path))); }) }, icon('plus'), 'Open a folder…')));
  const area = h('textarea', { rows: 2, 'aria-label': 'What you changed', placeholder: 'What did you change?', value: g.message, oninput: () => { g.message = area.value; paintCommit(g); }, onkeydown: (e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); void save(g, Boolean(g.view?.remote)); } } });
  return h('div', { class: 'page git' },
    h('div', { class: 'row spread git-top' }, h('h1', {}, 'Git'), h('div', { class: 'row' },
      state.config?.gitFolders?.includes(here) && h('button', { class: 'btn small ghost', type: 'button', title: 'Take off this list. Nothing is deleted.', 'aria-label': 'Take off this list. Nothing is deleted.', onclick: act(async () => { const dir = here; here = null; kept('git', ''); state.config = await api('DELETE', '/api/git', { path: dir }); go('#/git'); }) }, icon('cross'), 'Take off this list'),
      h('select', { 'aria-label': 'Project', onchange: (e) => go(gitLink(e.target.value)) }, choices().map((p) => h('option', { value: p, selected: p === here, title: p }, folder(p)))),
      h('button', { class: 'btn small', type: 'button', onclick: act(async () => { const path = await pickFolder('Open a folder in Git', 'Open'); if (path) go(gitLink(await openFolderInGit(path))); }) }, icon('plus'), 'Open a folder…'))),
    h('div', { class: 'git-notes' }), h('section', { class: 'panel git-now' }),
    h('div', { class: 'git-body' },
      h('section', { class: 'git-changes' }, h('div', { class: 'git-head' }), h('div', { class: 'panel' }, h('ul', { class: 'git-files' }), h('div', { class: 'git-say' }, area, h('div', { class: 'row end' })))),
      h('section', { class: 'git-branches' }), h('section', { class: 'git-log' })));
}

function paint() {
  const page = $('.page.git');
  if (!page || !here) return;
  const g = about(here);
  const { view: v } = g;
  part($('.git-notes'), JSON.stringify([g.error, v?.unfinished, v?.working, v && v.root !== here]), () => [
    g.error && h('div', { class: 'notice bad' }, icon('warn'), h('span', {}, g.error)),
    v?.working && h('div', { class: 'notice warn' }, icon('warn'), 'An agent is changing these files right now. Wait for it before you commit or switch branches.'),
    v?.unfinished && h('div', { class: 'notice warn' }, icon('warn'), v.unfinished === 'merge' ? 'A merge was begun and is not finished. Solve the conflicts and commit, or run: git merge --abort' : 'A rebase was begun in a terminal. Finish it there first.'),
    v?.repo && v.root !== here && h('p', { class: 'hint' }, `This project is part of the repository ${short(v.root)}. The page shows all of it.`)]);
  const body = $('.git-body');
  body.hidden = !v?.repo;
  paintNow(g, v);
  if (!v?.repo) return;
  paintFiles(g, v);
  paintCommit(g);
  paintBranches(g, v);
  part($('.git-log'), JSON.stringify([v.commits.map((c) => [c.id, c.pushed, ago(c.at)]), Boolean(v.remote)]), () => v.commits.length > 0 && [h('div', { class: 'git-head' }, h('h2', {}, 'Commits')),
    h('ol', { class: 'panel commits' }, v.commits.map((c) => h('li', { class: c.pushed || !v.remote ? '' : 'waiting' }, h('i', { class: 'knot', title: c.pushed ? 'Pushed' : 'Only on this Mac' }), h('div', {}, h('b', { title: c.subject }, c.subject), h('small', {}, `${c.author}, ${ago(c.at)}`)), !c.pushed && v.remote && h('span', { class: 'tag' }, 'Not pushed'), h('code', {}, c.id.slice(0, 7)))))]);
}

const label = (g, action, text, glyph) => [g.doing === action ? spinner() : glyph && icon(glyph), text];
/** The branch the user is on, and the one thing that comes next for it. */
function paintNow(g, v) {
  const box = $('.git-now');
  part(box, JSON.stringify([g.doing, v && [v.repo, v.branch, v.upstream, v.ahead, v.behind, v.remote, v.review, v.commits.length]]), () => {
    if (!v) return h('div', { class: 'git-state' }, g.error ? h('p', { class: 'soft' }, 'Nothing to show.') : spinner());
    const button = (action, text, glyph, main, done, title = '') => h('button', { class: `btn ${main ? 'primary' : ''}`, type: 'button', title, disabled: Boolean(g.doing), onclick: () => void run(action, {}, done) }, label(g, action, text, glyph));
    if (!v.repo) return h('div', { class: 'git-state' }, h('span', { class: 'git-badge' }, icon('branch')), h('div', {}, h('h2', {}, 'Git is not on in this folder yet'), h('p', { class: 'soft' }, 'With git you can go back to any earlier version, try things on a branch and push to GitHub. Agents need it to work in their own copies.')), button('init', 'Turn on git', 'plus', true, 'Git is on. Make your first commit next.'));
    const first = v.commits.length === 0;
    const where = first ? 'No commits yet' : !v.remote ? 'Only on this Mac' : !v.upstream ? 'This branch has not been pushed yet' : [v.ahead && `${many(v.ahead, 'commit')} to push`, v.behind && `${many(v.behind, 'commit')} to pull`].filter(Boolean).join(', ') || `Up to date with ${v.upstream}`;
    const url = h('input', { type: 'text', placeholder: 'https://github.com/you/project.git', 'aria-label': 'Address of the repository', spellcheck: 'false', autocomplete: 'off' });
    return [h('div', { class: 'git-state' }, h('span', { class: `git-badge ${v.ahead || v.behind ? 'moving' : ''}` }, icon('branch')),
      h('div', {}, h('h2', { title: v.branch ?? '' }, v.branch ?? 'No branch'), h('p', { class: 'soft' }, where)),
      h('div', { class: 'row git-do' },
        v.review && v.ahead === 0 && h('a', { class: 'btn', href: v.review, target: '_blank', rel: 'noreferrer noopener' }, icon('out'), 'Open a pull request'),
        v.remote && button('fetch', 'Fetch', 'again', false, 'Checked for new commits.', `Look for new commits at ${v.remote.url}`),
        v.behind > 0 && button('pull', `Pull ${v.behind}`, 'end', true, 'Pulled.'),
        v.remote && !first && v.branch && (v.ahead > 0 || !v.upstream) && button('push', v.upstream ? `Push ${many(v.ahead, 'commit')}` : 'Push this branch', 'send', !v.behind, 'Pushed.', `To ${v.remote.url}`))),
    !v.remote && !first && h('form', { class: 'git-remote', onsubmit: (e) => { e.preventDefault(); if (url.value.trim()) void run('remote', { url: url.value }, 'Saved. Now you can push.'); } },
      h('p', { class: 'soft' }, 'To push, make an empty repository on GitHub and paste its address here.'), h('div', { class: 'row' }, url, h('button', { class: 'btn', disabled: Boolean(g.doing) }, label(g, 'remote', 'Save'))))];
  });
}

const KIND = { new: ['N', 'New'], changed: ['M', 'Changed'], deleted: ['D', 'Deleted'], conflict: ['!', 'Has conflicts'] };
const ticked = (g, f) => (f.secret ? g.secrets.has(f.path) : !g.except.has(f.path));
const chosen = (g) => g.view.files.filter((f) => ticked(g, f)).length + (g.view.fileCount - g.view.files.length);
function paintFiles(g, v) {
  // Files that are gone from the list are not left out for ever.
  for (const set of [g.except, g.secrets]) for (const path of set) if (!v.files.some((f) => f.path === path)) set.delete(path);
  const usual = v.files.filter((f) => !f.secret);
  const all = usual.every((f) => ticked(g, f));
  part($('.git-changes .git-head'), JSON.stringify([v.fileCount, all]), () => [h('h2', {}, 'Changes'), h('span', { class: 'hint' }, v.fileCount ? many(v.fileCount, 'file') : ''),
    usual.length > 1 && h('button', { class: 'btn small ghost', type: 'button', onclick: () => { for (const f of usual) if (all) g.except.add(f.path); else g.except.delete(f.path); paint(); } }, all ? 'Select none' : 'Select all')]);
  const list = $('.git-files');
  list.parentElement.classList.toggle('clean', !v.fileCount);
  const rows = v.files.length ? v.files : [{ path: '', kind: 'none' }];
  keyed(list, [...rows, ...(v.fileCount > v.files.length ? [{ path: '', kind: 'more' }] : [])], (f) => `${f.kind}/${f.path}`, (f) => {
    if (f.kind === 'none') return h('li', { class: 'hint clean-note' }, icon('check'), 'Everything is committed.');
    if (f.kind === 'more') return h('li', { class: 'hint' });
    const at = f.path.lastIndexOf('/') + 1;
    const box = h('input', { type: 'checkbox', class: 'tick-box', onchange: (e) => { if (f.secret) { if (e.target.checked) g.secrets.add(f.path); else g.secrets.delete(f.path); } else if (e.target.checked) g.except.delete(f.path); else g.except.add(f.path); paint(); } });
    return Object.assign(h('li', {}, h('label', { title: f.path }, box, h('i', { class: `kind ${f.kind}`, title: KIND[f.kind][1] }, KIND[f.kind][0]), h('span', { class: 'path' }, h('b', {}, f.path.slice(at)), at > 0 && h('small', {}, f.path.slice(0, at - 1))), f.secret && h('span', { class: 'tag bad', title: 'Its name looks like a password or key. Once pushed, others can read it.' }, 'Looks secret'))), { box });
  }, (el, f) => { if (el.box) el.box.checked = ticked(g, f); else if (f.kind === 'more') el.textContent = `And ${many(v.fileCount - v.files.length, 'more file')}, all selected except any that look secret.`; });
}
function paintCommit(g) {
  const { view: v } = g;
  if (!v?.repo) return;
  const bar = $('.git-say .row');
  const area = $('.git-say textarea');
  if (area.value !== g.message) area.value = g.message;
  const n = chosen(g);
  const off = Boolean(g.doing) || !n || !g.message.trim();
  const why = !n ? 'Select at least one file' : !g.message.trim() ? 'Write what you changed first' : '';
  part(bar, JSON.stringify([g.doing, off, n, Boolean(v.remote), v.branch]), () => [h('span', { class: 'hint' }, v.fileCount ? `${n} of ${v.fileCount} selected` : ''),
    h('button', { class: `btn ${v.remote ? '' : 'primary'}`, type: 'button', disabled: off, title: why, onclick: () => void save(g, false) }, label(g, 'commit', 'Commit')),
    v.remote && v.branch && h('button', { class: 'btn primary', type: 'button', disabled: off, title: why || '⌘ Return', onclick: () => void save(g, true) }, label(g, 'commitpush', 'Commit and push', 'send'))]);
}
async function save(g, push) {
  const message = g.message.trim();
  if (!message || !g.view?.repo || !chosen(g)) return;
  const head = g.view.commits[0]?.id;
  await run(push ? 'commitpush' : 'commit', { message, except: [...g.except], secrets: [...g.secrets] }, push ? 'Committed and pushed.' : 'Committed.');
  // Also when only the push after it went wrong.
  if (g.view.commits[0]?.id !== head) { g.message = ''; g.secrets.clear(); }
  paint();
}

function paintBranches(g, v) {
  const box = $('.git-branches');
  const mine = v.branches.filter((b) => !b.remote && !b.agent);
  const agents = v.branches.filter((b) => b.agent);
  const there = v.branches.filter((b) => b.remote);
  const typed = box.querySelector('input')?.value ?? '';
  part(box, JSON.stringify([g.doing, g.more, g.sure, v.branches.map((b) => [b, ago(b.at)])]), () => {
    const does = (name, what, title, run2) => h('button', { class: 'btn small ghost', type: 'button', title, disabled: Boolean(g.doing), onclick: run2 }, what);
    const row = (b) => h('li', { class: b.current ? 'current' : '' }, icon(b.current ? 'check' : b.remote ? 'globe' : 'branch'),
      h('div', {}, h('b', { title: b.name }, b.name), h('small', { title: b.subject }, [ago(b.at), b.gone ? 'deleted over there' : b.ahead || b.behind ? [b.ahead && `${b.ahead} to push`, b.behind && `${b.behind} to pull`].filter(Boolean).join(', ') : '', b.subject].filter(Boolean).join(' · '))),
      !b.current && h('div', { class: 'row' },
        does(b, 'Switch', `Work on ${b.name}`, () => void run('switch', { name: b.name }, `You are on ${b.name.replace(b.remote ? /^[^/]+\// : /^$/, '')} now.`)),
        v.branch && !b.merged && does(b, 'Merge', `Bring the commits of ${b.name} into ${v.branch}`, () => void run('merge', { name: b.name }, `Merged into ${v.branch}.`)),
        !b.remote && (g.sure === b.name ? h('button', { class: 'btn small danger', type: 'button', onclick: () => void run('delete', { name: b.name }, 'Branch deleted.') }, 'Delete?')
          : h('button', { class: 'plain', type: 'button', title: 'Delete. Refused while it holds commits that are nowhere else.', 'aria-label': `Delete ${b.name}`, disabled: Boolean(g.doing), onclick: () => { g.sure = b.name; paint(); setTimeout(() => { if (g.sure === b.name) { g.sure = null; paint(); } }, 4000); } }, icon('trash')))));
    const name = h('input', { type: 'text', placeholder: 'New branch', 'aria-label': 'Name of the new branch', value: typed, spellcheck: 'false', autocomplete: 'off' });
    return [h('div', { class: 'git-head' }, h('h2', {}, 'Branches'), h('form', { class: 'row', onsubmit: async (e) => { e.preventDefault(); const wanted = name.value.trim(); if (!wanted) { name.focus(); return; } if (await run('branch', { name: wanted }, 'Created. You are on it now.')) { const next = $('.git-branches input'); if (next) next.value = ''; } } }, name, h('button', { class: 'btn small', disabled: Boolean(g.doing), title: v.branch ? `Starts from ${v.branch}, and takes along what is not committed yet` : '' }, icon('plus'), 'Create'))),
      h('ul', { class: 'panel branches' }, mine.map(row), there.length > 0 && h('li', { class: 'fold' }, h('button', { class: 'see-more', type: 'button', 'aria-expanded': String(g.more), onclick: () => { g.more = !g.more; paint(); } }, icon('down'), `${many(there.length, 'branch', 'branches')} not on this Mac`)), g.more && there.map(row)),
      agents.length > 0 && h('p', { class: 'hint' }, `${many(agents.length, 'more branch', 'more branches')} ${agents.length === 1 ? 'belongs' : 'belong'} to changes of agents that you have not applied or discarded yet.`)];
  });
}

// Files change in other programs too.
addEventListener('focus', () => { if (state.view.name === 'git') void loadGit(true); });
setInterval(() => { if (state.view.name === 'git' && !document.hidden) void loadGit(true); }, 5000);

