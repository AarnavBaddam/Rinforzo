/** Build an element. Text always goes in as text, never as HTML. */
export function h(tag, props = {}, ...children) {
  const svg = SVG.has(tag);
  const el = svg ? document.createElementNS('http://www.w3.org/2000/svg', tag) : document.createElement(tag);
  for (const [key, value] of Object.entries(props ?? {})) {
    if (value === null || value === undefined || value === false) continue;
    if (key.startsWith('on')) el.addEventListener(key.slice(2), value);
    else if (key === 'style') for (const [k, v] of Object.entries(value)) k.startsWith('--') ? el.style.setProperty(k, v) : (el.style[k] = v);
    else if (key === 'value' || key === 'checked' || key === 'selected' || key === 'disabled') el[key] = value;
    else el.setAttribute(key, value === true ? '' : value);
  }
  for (const child of children.flat(Infinity)) if (child !== null && child !== undefined && child !== false) el.append(child instanceof Node ? child : String(child));
  return el;
}
const SVG = new Set(['svg', 'g', 'path', 'line', 'circle', 'rect', 'text', 'title']);

export const AGENT = {
  claude: { name: 'Claude', spoken: 'Claude' },
  codex: { name: 'Codex', spoken: 'Codex' },
  local: { name: 'Local model', spoken: 'your local model' },
};
/** All of them at once, for a team. */
export const trio = (list = AGENTS) => h('span', { class: 'trio', 'aria-hidden': 'true' }, list.map((a) => h('i', { class: `swatch agent-${a}` })));
export const AGENTS = Object.keys(AGENT);
export const STATE = { queued: 'Waiting', running: 'Working', completed: 'Done', failed: 'Failed', cancelled: 'Stopped', timed_out: 'Out of time' };

/**
 * The one sign that a model is at work. Every one keeps the same beat, the page's own clock, so that one drawn again goes on
 * exactly where the last one was. style.css has the same length.
 */
const BEAT = 1400;
export const beat = () => ({ '--beat': `${-Math.round((document.timeline?.currentTime ?? performance.now()) % BEAT)}ms` });
export const spinner = (more = '') => h('i', { class: `spin ${more}`, style: beat() });

export const duration = (ms) => {
  if (ms === null || ms === undefined) return '';
  if (ms < 1000) return `${Math.round(ms)} ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)} s`;
  const s = Math.round(ms / 1000);
  return s < 3600 ? `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, '0')}s` : `${Math.floor(s / 3600)}h ${String(Math.floor(s / 60) % 60).padStart(2, '0')}m`;
};
export const count = (n) => (n === null || n === undefined ? '?' : n >= 10_000 ? `${(n / 1000).toFixed(0)}k` : n.toLocaleString());
/** Token counts, from a handful to billions. */
export const tokens = (n) => { const [by, unit] = n >= 999_500_000 ? [1e9, 'B'] : n >= 999_500 ? [1e6, 'M'] : n >= 10_000 ? [1e3, 'K'] : [1, '']; const v = n / by; return unit ? `${v.toFixed(v < 10 ? 2 : v < 100 ? 1 : 0)}${unit}` : Math.round(n).toLocaleString(); };
export const money = (n) => (n > 0 && n < 0.01 ? '<$0.01' : `$${n.toLocaleString('en-US', n >= 1000 ? { maximumFractionDigits: 0 } : { minimumFractionDigits: n ? 2 : 0, maximumFractionDigits: 2 })}`);
/** How long ago, in as few letters as a list has room for. */
export const ago = (ts) => {
  const m = Math.floor((Date.now() - ts) / 60_000);
  return m < 1 ? 'now' : m < 60 ? `${m}m` : m < 1440 ? `${Math.floor(m / 60)}h` : m < 10_080 ? `${Math.floor(m / 1440)}d` : new Date(ts).toLocaleDateString([], { month: 'short', day: 'numeric' });
};
export const until = (ts) => {
  const m = Math.max(0, Math.ceil((ts - Date.now()) / 60_000));
  const d = Math.floor(m / 1440);
  const hours = Math.floor((m % 1440) / 60);
  return d ? `${d} ${d === 1 ? 'day' : 'days'}${hours && d < 3 ? ` ${hours} h` : ''}` : hours ? `${hours} h ${m % 60} min` : `${m} min`;
};
/** Time since the run began, on the same clock as the timeline. */
export const since = (ts, start) => {
  const s = Math.max(Math.round((ts - start) / 1000), 0);
  const mm = Math.floor(s / 60);
  const ss = String(s % 60).padStart(2, '0');
  return mm < 60 ? `${mm}:${ss}` : `${Math.floor(mm / 60)}:${String(mm % 60).padStart(2, '0')}:${ss}`;
};
export const when = (ts) => {
  const d = new Date(ts);
  const today = new Date().toDateString() === d.toDateString();
  return today ? d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }) : d.toLocaleDateString([], { month: 'short', day: 'numeric' });
};
export const SOURCE = { runtime: 'from the model server', client: 'timed by Rinforzo', estimated: 'estimate' };

export function icon(name) {
  const d = {
    branch: 'M5 5.6v4.8M5 5.6a1.6 1.6 0 1 0 0-3.2 1.6 1.6 0 0 0 0 3.2zM5 13.6a1.6 1.6 0 1 0 0-3.2 1.6 1.6 0 0 0 0 3.2zM11.2 7a1.6 1.6 0 1 0 0-3.2 1.6 1.6 0 0 0 0 3.2zM11.2 7c0 2.6-6.2 1-6.2 3.4',
    undo: 'M6 3.5L3 6.5l3 3M3 6.5h6.2a3.3 3.3 0 0 1 0 6.6H6', mic: 'M8 2.2a2 2 0 0 0-2 2v3.6a2 2 0 0 0 4 0V4.2a2 2 0 0 0-2-2zM3.8 7.6a4.2 4.2 0 0 0 8.4 0M8 11.8v2', dive: 'M2.5 6.2a5.5 4 0 0 1 11 0zM2.5 6.2L8 11.2l5.5-5M8 11.2v2.3', window: 'M2.5 3.5h11v9h-11zM8 8.2h4v2.8H8z', back: 'M13 8H3.5M7 4L3 8l4 4',
    plus: 'M8 3v10M3 8h10', minus: 'M3 8h10', up: 'M4.5 9.5L8 6l3.5 3.5', clip: 'M12.6 7.6l-4.9 4.9a2.9 2.9 0 0 1-4.1-4.1l5.3-5.3a1.9 1.9 0 0 1 2.7 2.7l-5.2 5.2a.9.9 0 0 1-1.3-1.3l4.6-4.6', send: 'M8 12.6V3.8M4.2 7.4L8 3.6l3.8 3.8', panel: 'M2.5 3.5h11v9h-11zM9.5 3.5v9', side: 'M2.5 3.5h11v9h-11zM6.3 3.5v9', folder: 'M2 4.5h4l1.4 1.6H14v6.4H2z', trash: 'M3 4.5h10M6.3 4.3V3h3.4v1.3M4.5 4.8l.6 8.2h5.8l.6-8.2',
    terminal: 'M3 4.5l3.2 3.2L3 11M8 11.5h5', globe: 'M8 2.5a5.5 5.5 0 1 0 0 11 5.5 5.5 0 0 0 0-11zM2.7 8h10.6M8 2.5c-3.2 3.4-3.2 7.6 0 11M8 2.5c3.2 3.4 3.2 7.6 0 11', file: 'M4 2.5h5l3 3v8H4zM9 2.5v3h3', edit: 'M3 13l.6-2.8 7-7 2.2 2.2-7 7zM9.3 4.5l2.2 2.2',
    search: 'M7 3a4 4 0 1 0 0 8 4 4 0 0 0 0-8zM10 10l3.2 3.2', phone: 'M5 2.5h6v11H5zM7.2 11.7h1.6', people: 'M6 7.5a2 2 0 1 0 0-4 2 2 0 0 0 0 4zM2.5 12.5c0-4 7-4 7 0M10.5 7.3a1.7 1.7 0 1 0-.6-3.3M11.4 9.2c1.5.3 2.3 1.5 2.3 3.3', copy: 'M5.5 5.5h7v7h-7zM3.5 10.5v-7h7', chat: 'M2.5 3.5h11v7.5H7l-2.8 2.3V11H2.5z', eye: 'M1.8 8c3-5 9.4-5 12.4 0-3 5-9.4 5-12.4 0zM8 9.8a1.8 1.8 0 1 0 0-3.6 1.8 1.8 0 0 0 0 3.6z', lock: 'M4 7.3h8v5.7H4zM5.7 7V5.3a2.3 2.3 0 0 1 4.6 0V7', down: 'M4.5 6.5L8 10l3.5-3.5', speed: 'M2.5 12a5.5 5.5 0 1 1 11 0M8 12l2.6-4', gear: 'M2.5 5h7M12.5 5h1M2.5 11h1M6.5 11h7M11 3.5v3M5 9.5v3',
    screen: 'M2 3.5h12v7.5H2zM5.8 13.5h4.4M8 11v2.5', bolt: 'M9 2.5L4 9h3.5L7 13.5 12 7H8.5z',
    table: 'M2.5 3.5h11v9h-11zM2.5 6.7h11M2.5 9.7h11M6.5 6.7v5.8', chart: 'M3 13V9M8 13V3.5M13 13V6.5', again: 'M12.9 6.2A5.3 5.3 0 1 0 13.3 8.8M13.2 3v3.3H9.9', end: 'M8 3.2v9M4.2 8.6L8 12.4l3.8-3.8', key: 'M10.3 2.8a2.9 2.9 0 1 0 0 5.8 2.9 2.9 0 0 0 0-5.8zM8.2 7.8L3 13v.2h2.2v-1.7h1.6V9.8', sun: 'M8 5.3a2.7 2.7 0 1 0 0 5.4 2.7 2.7 0 0 0 0-5.4zM8 1.8v1.3M8 12.9v1.3M1.8 8h1.3M12.9 8h1.3M3.6 3.6l.9.9M11.5 11.5l.9.9M3.6 12.4l.9-.9M11.5 4.5l.9-.9', chip: 'M4.5 4.5h7v7h-7zM6.5 2.5v2M9.5 2.5v2M6.5 11.5v2M9.5 11.5v2M2.5 6.5h2M2.5 9.5h2M11.5 6.5h2M11.5 9.5h2', star: 'M8 2.6l1.5 3.9 3.9 1.5-3.9 1.5L8 13.4 6.5 9.5 2.6 8l3.9-1.5z',
    check: 'M3.5 8.5l3 3 6-7', cross: 'M4 4l8 8M12 4l-8 8', stop: 'M5 5h6v6H5z', out: 'M6 3.5H3.5v9h9V10M9 3.5h3.5V7M12.2 3.8L7.5 8.5', warn: 'M8 3l5.5 10h-11zM8 7v2.5M8 11.4v.1', clock: 'M8 4.5V8l2.2 1.6M8 2.5a5.5 5.5 0 1 0 0 11 5.5 5.5 0 0 0 0-11z',
  }[name];
  return h('svg', { viewBox: '0 0 16 16', class: 'icon', 'aria-hidden': 'true' }, h('path', { d }));
}

/** A small Markdown reader that builds elements directly, so model output can never inject markup. */
export function markdown(source) {
  const out = document.createDocumentFragment();
  const lines = String(source ?? '').replace(/\r/g, '').split('\n');
  let i = 0;
  const special = (l) => /^(\s*([-*+]|\d+[.)])\s|#{1,6}\s|\s*(```|~~~)|>\s?|\s*\|.*\|\s*$|\s*([-*_])(\s*\4){2,}\s*$)/.test(l);
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) { i++; continue; }
    const fence = /^\s*(```|~~~)\s*(\S*)/.exec(line);
    if (fence) {
      const body = [];
      i++;
      while (i < lines.length && !lines[i].trim().startsWith(fence[1])) body.push(lines[i++]);
      i++;
      out.append(fence[2] === 'diff' ? diffView(body.join('\n')) : h('pre', {}, h('code', {}, body.join('\n'))));
      continue;
    }
    const heading = /^(#{1,6})\s+(.*)/.exec(line);
    if (heading) { out.append(h(`h${Math.min(heading[1].length + 2, 6)}`, {}, inline(heading[2]))); i++; continue; }
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) { out.append(h('hr')); i++; continue; }
    if (/^\s*\|.*\|\s*$/.test(line) && /^\s*\|[\s:|-]+\|\s*$/.test(lines[i + 1] ?? '')) {
      const cells = (l) => l.trim().slice(1, -1).split('|').map((c) => c.trim());
      const head = cells(line);
      i += 2;
      const rows = [];
      while (i < lines.length && /^\s*\|.*\|\s*$/.test(lines[i])) rows.push(cells(lines[i++]));
      out.append(h('div', { class: 'scroll' }, h('table', {}, h('thead', {}, h('tr', {}, head.map((c) => h('th', {}, inline(c))))), h('tbody', {}, rows.map((r) => h('tr', {}, r.map((c) => h('td', {}, inline(c)))))))));
      continue;
    }
    if (/^\s*([-*+]|\d+[.)])\s/.test(line)) { const [list, next] = readList(lines, i); out.append(list); i = next; continue; }
    if (/^>\s?/.test(line)) {
      const body = [];
      while (i < lines.length && /^>\s?/.test(lines[i])) body.push(lines[i++].replace(/^>\s?/, ''));
      out.append(h('blockquote', {}, markdown(body.join('\n'))));
      continue;
    }
    const para = [lines[i++]];
    while (i < lines.length && lines[i].trim() && !special(lines[i])) para.push(lines[i++]);
    out.append(h('p', {}, inline(para.join('\n'))));
  }
  return out;
}

function readList(lines, start) {
  const item = (l) => /^(\s*)([-*+]|\d+[.)])\s+(.*)/.exec(l);
  const first = item(lines[start]);
  const depth = first[1].length;
  const ordered = /\d/.test(first[2]);
  const list = h(ordered ? 'ol' : 'ul', ordered && parseInt(first[2], 10) !== 1 ? { start: parseInt(first[2], 10) } : {});
  let i = start;
  while (i < lines.length) {
    const m = item(lines[i]);
    if (m && m[1].length < depth) break;
    if (m && m[1].length > depth + 1 && list.lastChild) { const [inner, next] = readList(lines, i); list.lastChild.append(inner); i = next; continue; }
    if (m) {
      if (/\d/.test(m[2]) !== ordered) break;
      list.append(h('li', {}, inline(m[3])));
      i++;
    } else if (lines[i].trim() && /^\s{2,}/.test(lines[i]) && list.lastChild) list.lastChild.append(' ', ...inline(lines[i++].trim()));
    else if (!lines[i].trim() && item(lines[i + 1] ?? '')) i++;
    else break;
  }
  return [list, i];
}

function inline(text) {
  const parts = [];
  // Code that holds a backtick is wrapped in more of them.
  const pattern = /(?<!`)(?<ticks>`+)(?!`)(?<code>[^]+?)(?<!`)\k<ticks>(?!`)|\*\*([^*]+)\*\*|__([^_]+)__|\[([^\]]+)\]\(([^)\s]+)\)|(?<![\w*])\*([^*\s][^*]*)\*(?![\w*])/g;
  let last = 0;
  for (const m of text.matchAll(pattern)) {
    if (m.index > last) parts.push(text.slice(last, m.index));
    const [, , , bold = m[4], , label, link, slant] = m;
    if (m.groups.code !== undefined) parts.push(h('code', {}, m.groups.code.replace(/^ (?=.*[^ ])([^]*) $/, '$1')));
    else if (bold) parts.push(h('strong', {}, inline(bold)));
    else if (label) parts.push(/^https?:\/\//.test(link) ? h('a', { href: link, target: '_blank', rel: 'noreferrer noopener' }, label) : h('code', {}, label));
    else parts.push(h('em', {}, slant));
    last = m.index + m[0].length;
  }
  if (last < text.length) parts.push(text.slice(last));
  return parts;
}

export function diffView(patch) {
  const MAX = 3000;
  const lines = patch.replace(/\n$/, '').split('\n');
  const kind = (l) => (/^(diff |index |\+\+\+|---|new file|deleted file|old mode|new mode|similarity)/.test(l) ? 'meta' : l.startsWith('@@') ? 'hunk' : l.startsWith('+') ? 'add' : l.startsWith('-') ? 'del' : '');
  return h('pre', { class: 'diff' }, lines.slice(0, MAX).map((l) => h('span', { class: kind(l) }, `${l}\n`)), lines.length > MAX && h('span', { class: 'meta' }, `${lines.length - MAX} more lines. Use "rinforzo diff" to see them all.\n`));
}

/** A patch, one part per file: its path and its changed lines without git's headers. */
export function fileDiffs(patch) {
  return patch.split(/^(?=diff --git )/m).filter((p) => p.startsWith('diff --git')).map((p) => {
    const lines = p.replace(/\n$/, '').split('\n');
    const at = lines.findIndex((l) => l.startsWith('@@'));
    const name = lines.find((l) => l.startsWith('+++ b/'))?.slice(6) ?? lines.find((l) => l.startsWith('--- a/'))?.slice(6) ?? / b\/(.*)$/.exec(lines[0])?.[1] ?? '';
    return { path: name.trim(), body: at < 0 ? '' : lines.slice(at).join('\n'), kind: /^new file/m.test(p) ? 'new' : /^deleted file/m.test(p) ? 'deleted' : '' };
  });
}
