import assert from 'node:assert/strict';
import { test } from 'node:test';

// @ts-ignore -- plain JavaScript, no types
const { gitSummary, menuButtons, withKept } = await import('../web/summary.js');
// @ts-ignore -- plain JavaScript, no types
const { opens } = await import('../web/menu.js');

const view = (over: any = {}) => ({ repo: true, root: '/r', branch: 'main', upstream: 'origin/main', ahead: 0, behind: 0, remote: { name: 'origin', url: 'https://x', site: null }, review: null, unfinished: null, files: [], fileCount: 0, branches: [], commits: [{ id: 'a' }], ...over });

test('gitSummary wording', () => {
  assert.equal(gitSummary(view({ fileCount: 3, ahead: 2 })), '3 changed files, 2 commits to push.');
  assert.equal(gitSummary(view({ fileCount: 1 })), '1 changed file.');
  assert.equal(gitSummary(view({ ahead: 2 })), '2 commits to push.');
  assert.equal(gitSummary(view({ behind: 3 })), '3 commits to pull.');
  assert.equal(gitSummary(view()), 'Everything is committed and pushed.');
  assert.equal(gitSummary(view({ remote: null, upstream: null, ahead: 2 })), '2 commits to push.');
  assert.equal(gitSummary(view({ remote: null, upstream: null })), 'Only on this Mac.');
  assert.equal(gitSummary(view({ commits: [] })), 'No commits yet.');
  assert.equal(gitSummary(view({ upstream: null, ahead: 2 })), 'This branch has not been pushed yet.');
  assert.equal(gitSummary(view({ upstream: null })), 'This branch has not been pushed yet.');
  assert.equal(gitSummary(view({ repo: false, branch: null })), 'Git is not on in this folder yet.');
});

test('menuButtons for each state', () => {
  assert.deepEqual(menuButtons(view({ fileCount: 2 })), ['commit', 'commitpush']);
  assert.deepEqual(menuButtons(view({ fileCount: 1, ahead: 2, behind: 1 })), ['commit', 'commitpush', 'push', 'pull']);
  assert.deepEqual(menuButtons(view({ upstream: null, ahead: 0 })), ['push']);
  assert.deepEqual(menuButtons(view({ fileCount: 2, remote: null })), ['commit']);
  assert.deepEqual(menuButtons(view({ ahead: 2 })), ['push']);
  assert.deepEqual(menuButtons(view({ upstream: null, ahead: 3 })), ['push']);
  assert.deepEqual(menuButtons(view({ behind: 2 })), ['pull']);
  assert.deepEqual(menuButtons(view({ ahead: 1, behind: 1 })), ['push', 'pull']);
  assert.deepEqual(menuButtons(view()), []);
  assert.deepEqual(menuButtons(view({ repo: false })), ['init']);
});

test('the folder chosen for a chat comes after its own repositories, and is the one shown', () => {
  const [a, b] = [{ path: '/a' }, { path: '/b' }];
  assert.deepEqual(withKept([a, b], '/x'), { list: [a, b, { path: '/x' }], picked: '/x' });
  assert.deepEqual(withKept([a, b], '/b'), { list: [a, b], picked: '/b' });
  assert.deepEqual(withKept([a, b], null), { list: [a, b], picked: '/a' });
  assert.deepEqual(withKept([], '/x'), { list: [{ path: '/x' }], picked: '/x' });
  // Forgotten, as after the folder was deleted.
  assert.deepEqual(withKept([], ''), { list: [], picked: null });
});

test('a press on the button of an open menu does not open it again, and the next one does', () => {
  const opened: unknown[] = [];
  const button = { expanded: 'false', getAttribute: () => button.expanded };
  const { onpointerdown, onclick } = opens((b: unknown) => opened.push(b));
  // The press closes an open menu before the click arrives.
  const press = () => { onpointerdown({ currentTarget: button }); button.expanded = 'false'; onclick({ currentTarget: button }); };
  press();
  assert.deepEqual(opened, [button]);
  button.expanded = 'true';
  press();
  assert.equal(opened.length, 1);
  press();
  assert.equal(opened.length, 2);
});
