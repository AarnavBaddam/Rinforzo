/** Pure wording for a repository view, shared by the Git page and the chat menu. */
const many = (n, one, more = `${one}s`) => `${n} ${n === 1 ? one : more}`;
export { many };

export function gitSummary(v) {
  if (!v?.repo) return 'Git is not on in this folder yet.';
  if (!v.commits?.length && !v.fileCount) return 'No commits yet.';
  const parts = [];
  if (v.fileCount) parts.push(`${many(v.fileCount, 'changed file')}`);
  if (v.ahead) parts.push(v.remote && !v.upstream ? 'this branch has not been pushed yet' : `${many(v.ahead, 'commit')} to push`);
  if (v.behind) parts.push(`${many(v.behind, 'commit')} to pull`);
  if (parts.length) return parts.join(', ').replace(/^./, (c) => c.toUpperCase()) + '.';
  if (!v.remote) return 'Only on this Mac.';
  if (!v.upstream) return 'This branch has not been pushed yet.';
  return 'Everything is committed and pushed.';
}

/** Which buttons the chat menu shows for a view, in order. */
export function menuButtons(v) {
  if (!v?.repo) return ['init'];
  const out = [];
  if (v.fileCount) { out.push('commit'); if (v.remote && v.branch) out.push('commitpush'); }
  if (v.remote && v.branch && (v.ahead > 0 || (!v.upstream && v.commits?.length))) out.push('push');
  if (v.behind > 0) out.push('pull');
  return out;
}

/** The repositories of a chat with the folder that was chosen for it before, and which one to show. */
export function withKept(repos, before) {
  const list = !before || repos.some((r) => r.path === before) ? repos : [...repos, { path: before }];
  return { list, picked: before || (list[0]?.path ?? null) };
}
