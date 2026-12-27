import { h, icon, spinner } from './dom.js';
import { about, gitLink, gitSummary, loadFor, menuButtons, openFolderInGit, runFor } from './git.js';
import { choice, openMenu } from './menu.js';
import { pickFolder, short } from './projects.js';
import { api, folder, kept, state } from './state.js';
import { many, withKept } from './summary.js';

/** The Git menu for one chat: the repositories this chat works in, and commit and push from the menu itself. */
export function openChatGit(button) {
  const threadId = state.thread?.id;
  if (!threadId) return;
  openMenu(button, (menu) => fill(menu, threadId), 'Git');
}
/** An error from choosing a folder, shown when the menu is opened again (the dialog closed the old one). */
const pendingError = new Map();

function fill(menu, threadId) {
  const { memo } = menu;
  const key = `chatGit:${threadId}`;
  memo.error ??= pendingError.get(threadId) ?? '';
  pendingError.delete(threadId);
  memo.stage ??= 'loading';
  if (memo.stage === 'loading' && !memo.loading) {
    memo.loading = true;
    api('GET', `/api/threads/${threadId}/git`).then(async ({ repos }) => {
      const before = kept(key);
      const { list, picked } = withKept(repos, before);
      Object.assign(memo, { repos: list, picked, stage: picked ? 'repos' : 'none' });
      menu.draw();
      if (!picked) return;
      await read(menu, threadId, picked);
      // The folder chosen before may be gone. Then the chat's own repositories are what is left.
      const { error } = about(memo.picked);
      if (memo.picked !== before || !error || repos.some((r) => r.path === before)) return;
      const rest = list.filter((r) => r.path !== before);
      kept(key, '');
      Object.assign(memo, { repos: rest, picked: rest[0]?.path ?? null, stage: rest.length ? 'repos' : 'none', error });
      menu.draw();
      if (memo.picked) await read(menu, threadId, memo.picked);
    }).catch((e) => { memo.error = e.message; memo.stage = 'none'; menu.draw(); });
  }
  memo.timer ??= setInterval(() => {
    if (!menu.isOpen()) clearInterval(memo.timer);
    else if (memo.picked) void loadFor(memo.picked, true);
  }, 5000);
  const pick = async () => {
    try {
      const path = await pickFolder('Open a folder in Git', 'Open');
      if (!path) return;
      const real = await openFolderInGit(path);
      kept(key, real);
      await loadFor(real);
    } catch (error) { pendingError.set(threadId, error.message); }
    const btn = document.querySelector('[data-menu="chat-git"]');
    if (btn && state.thread?.id === threadId) openChatGit(btn);
  };
  const title = h('div', { class: 'menu-title' }, 'Push from this chat');
  const err = memo.error ? h('p', { class: 'bad', role: 'alert' }, memo.error) : null;
  const page = h('p', { class: 'menu-note' }, h('a', { href: memo.picked ? gitLink(memo.picked) : '#/git', onclick: menu.close }, 'Open the Git page'));
  if (memo.stage === 'loading') return [title, h('div', { class: 'menu-part first' }, h('div', { class: 'row soft' }, spinner(), 'Looking for git repositories…'))];
  if (memo.stage === 'none') return [title, h('div', { class: 'menu-part first' }, err, h('p', { class: 'soft' }, 'This chat has not changed files in a git repository yet.'),
    h('button', { class: 'btn', type: 'button', onclick: () => void pick() }, icon('folder'), 'Choose a folder…')), page];
  const g = about(memo.picked);
  const several = memo.repos.length > 1;
  return [title,
    several && h('div', { role: 'radiogroup', 'aria-label': 'Repository' }, memo.repos.map((r) => choice({ on: r.path === memo.picked, title: folder(r.path), about: short(r.path), onclick: () => void read(menu, threadId, r.path) }))),
    h('div', { class: `menu-part ${several ? '' : 'first'}` }, err,
      !several && h('p', { class: 'git-repo' }, h('b', {}, folder(memo.picked)), h('small', {}, short(memo.picked))),
      g.view ? detail(menu, g, g.view) : g.error ? [h('p', { class: 'bad', role: 'alert' }, g.error), h('div', { class: 'row' }, h('button', { class: 'btn small', type: 'button', onclick: () => void read(menu, threadId, memo.picked) }, 'Try again'))] : h('div', { class: 'row soft' }, spinner(), 'Reading the repository…')),
    h('div', { class: 'menu-part' }, h('button', { class: 'btn', type: 'button', onclick: () => void pick() }, icon('folder'), 'Another folder…')), page];
}

/** Show one repository, and remember it for this chat. The server may know it by another path, its real one. */
async function read(menu, threadId, path) {
  const { memo } = menu;
  memo.picked = path;
  menu.draw();
  const real = await loadFor(path);
  if (memo.picked !== path) return;
  if (real !== path) { memo.repos = memo.repos.filter((r) => r.path !== real).map((r) => (r.path === path ? { ...r, path: real } : r)); memo.picked = real; }
  if (about(real).view) kept(`chatGit:${threadId}`, real);
  menu.draw();
}

function detail(menu, g, v) {
  const { memo } = menu;
  const wrong = [v.files.some((f) => f.kind === 'conflict') && 'Some files have conflicts.', g.error, memo.wrong?.dir === memo.picked && memo.wrong.text].filter(Boolean);
  return [
    v.repo && h('p', { class: 'soft' }, v.branch ? `On branch ${v.branch}` : 'No branch'),
    h('p', { class: 'soft' }, gitSummary(v), ' ', v.fileCount > 0 && h('a', { href: gitLink(memo.picked), onclick: menu.close }, 'Choose files…')),
    v.unfinished && h('p', { class: 'soft' }, v.unfinished === 'merge' ? 'A merge was begun and is not finished. Solve the conflicts and commit, or run: git merge --abort' : 'A rebase was begun in a terminal. Finish it there first.'),
    v.working && h('p', { class: 'soft' }, 'An agent is changing these files right now. Wait for it before you commit or switch branches.'),
    wrong.map((text) => h('p', { class: 'bad', role: 'alert' }, text)),
    v.repo && !v.remote && h('p', { class: 'soft' }, 'To push, give this repository an address on the ', h('a', { href: gitLink(memo.picked), onclick: menu.close }, 'Git page'), '.'),
    v.fileCount ? commitBox(menu, g, v) : actionButtons(menu, g, v)];
}

function commitBox(menu, g, v) {
  const { memo } = menu;
  const dir = memo.picked;
  if (!memo.area || memo.areaDir !== dir) {
    memo.areaDir = dir;
    memo.area = h('textarea', { rows: 2, 'aria-label': 'What did you change?', placeholder: 'What did you change?', value: g.message,
      oninput: () => { g.message = memo.area.value; refreshCommitButtons(menu); },
      // The box stays while the repository changes, so what it can do is looked up when the keys are pressed.
      onkeydown: (e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); const btn = memo.pushBtn ?? memo.commitBtn; if (btn && !btn.disabled) btn.click(); } } });
  } else if (memo.area.value !== g.message) memo.area.value = g.message;
  const save = (action, tone, text) => h('button', { class: `btn ${tone}`, type: 'button', onclick: () => void commitWith(menu, action) }, g.doing === action && spinner(), text);
  const keys = menuButtons(v);
  memo.commitBtn = keys.includes('commit') ? save('commit', keys.includes('commitpush') ? '' : 'primary', 'Commit') : null;
  memo.pushBtn = keys.includes('commitpush') ? save('commitpush', 'primary', 'Commit and push') : null;
  refreshCommitButtons(menu);
  const secrets = v.files.filter((f) => f.secret).length;
  return [memo.area, secrets > 0 && h('p', { class: 'hint' }, `${many(secrets, 'new file')} that ${secrets === 1 ? 'looks' : 'look'} secret ${secrets === 1 ? 'is' : 'are'} left out.`),
    h('div', { class: 'row' }, memo.commitBtn, memo.pushBtn), actionButtons(menu, g, v)];
}

function refreshCommitButtons({ memo }) {
  const g = about(memo.areaDir);
  const empty = !g.message.trim();
  const off = Boolean(g.doing) || empty || g.view.files.some((f) => f.kind === 'conflict') || Boolean(g.view.working);
  for (const btn of [memo.commitBtn, memo.pushBtn]) if (btn) { btn.disabled = off; btn.title = empty ? 'Write what you changed first' : btn === (memo.pushBtn ?? memo.commitBtn) ? '⌘ Return' : ''; }
}

async function commitWith(menu, action) {
  const dir = menu.memo.picked;
  const g = about(dir);
  const message = g.message.trim();
  if (!message) return;
  const head = g.view.commits[0]?.id;
  const { error } = await runFor(dir, action, { message, except: [], secrets: [] }, action === 'commitpush' ? 'Committed and pushed.' : 'Committed.');
  // The commit may have worked even when only the push after it did not.
  if (g.view.commits[0]?.id !== head) { g.message = ''; g.secrets.clear(); }
  menu.memo.wrong = { dir, text: error };
  menu.draw();
}

/** What there is to do beside a commit. With something to pull, a push would be refused, so that comes first. */
function actionButtons(menu, g, v) {
  const button = (action, text, done) => h('button', { class: `btn ${v.fileCount || action === 'push' && v.behind ? '' : 'primary'}`, type: 'button', disabled: Boolean(g.doing), onclick: () => void runAction(menu, action, done) }, g.doing === action && spinner(), text);
  const all = menuButtons(v).map((key) => {
    if (key === 'push') return button('push', v.upstream ? `Push ${many(v.ahead, 'commit')}` : 'Push this branch', 'Pushed.');
    if (key === 'pull') return button('pull', `Pull ${v.behind}`, 'Pulled.');
    if (key === 'init') return button('init', 'Turn on git', 'Git is on. Make your first commit next.');
    return null;
  }).filter(Boolean);
  return all.length > 0 && h('div', { class: 'row' }, all);
}

async function runAction(menu, action, done) {
  const dir = menu.memo.picked;
  const { error } = await runFor(dir, action, {}, done);
  menu.memo.wrong = { dir, text: error };
  menu.draw();
}
