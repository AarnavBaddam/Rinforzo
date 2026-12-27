import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { asJson } from './adapters/base.ts';
import { dataDir } from './config.ts';
import { capture } from './proc.ts';
import { logFolders } from './usage.ts';

/** From each company's own install page. The dashboard shows a command before it runs. */
export const SETUP = {
  claude: { install: 'curl -fsSL https://claude.ai/install.sh | bash', signin: 'claude auth login' },
  codex: { install: 'curl -fsSL https://chatgpt.com/codex/install.sh | sh', signin: 'codex login' },
};
export const OPEN = process.env.RINFORZO_OPEN ?? '/usr/bin/open';

/** Do one step in a Terminal window, where the user sees all of it and can answer what it asks. */
export async function setUp(who: keyof typeof SETUP, what: 'install' | 'signin'): Promise<void> {
  const { install, signin } = SETUP[who];
  const dir = join(dataDir(), 'setup');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, `${who}-${what}.command`);
  const steps = what === 'install' ? `${install} && export PATH="$HOME/.local/bin:$PATH" && ${signin}` : signin;
  writeFileSync(file, `#!/bin/zsh -l\nexport PATH="$PATH:$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin"\nclear\necho '${steps.replaceAll("'", `'\\''`)}'\necho\n${steps}\necho\necho 'Done. You can close this window and go back to Rinforzo.'\n`, { mode: 0o700 });
  const { code, stderr } = await capture(OPEN, ['-a', 'Terminal', file]);
  if (code !== 0) throw new Error(`Terminal could not be opened. ${stderr}`.trim());
}

/** Where the usual model servers listen. Only this Mac is asked, and only when the user wants to look. */
const SERVERS: [name: string, port: number][] = [['Ollama', 11434], ['LM Studio', 1234], ['Jan', 1337], ['A model server', 8080], ['A model server', 8000]];
export async function findModels(servers = SERVERS): Promise<{ name: string; url: string; model: string }[]> {
  const lists = await Promise.all(servers.map(async ([name, port]) => {
    const url = `http://127.0.0.1:${port}`;
    try {
      const answer = asJson(await (await fetch(`${url}/v1/models`, { signal: AbortSignal.timeout(1500) })).json());
      const ids = Array.isArray(answer.data) ? answer.data.map((m) => asJson(m).id).filter((id): id is string => typeof id === 'string' && id !== '') : [];
      // Those that turn text into numbers cannot chat.
      return ids.filter((id) => !/embed/i.test(id)).slice(0, 40).map((model) => ({ name, url, model }));
    } catch { return []; }
  }));
  return lists.flat();
}

/** The first folder a log names as its own. */
function folderOf(log: string): string | null {
  const file = openSync(log, 'r');
  try {
    const start = Buffer.alloc(65_536);
    const text = start.subarray(0, readSync(file, start, 0, start.length, 0)).toString('utf8');
    const found = /"cwd":("(?:[^"\\]|\\.)*")/.exec(text);
    return found ? JSON.parse(found[1]!) : null;
  } finally { closeSync(file); }
}

/** Folders the user has worked in with Claude Code or Codex, the latest first. Only ever called when they ask for it. */
export function findProjects(most = 12, notProjects = [realpathSync(tmpdir()), '/private/tmp', '/tmp', dataDir(), join(homedir(), 'Library')]): string[] {
  const { claude, codex } = logFolders();
  const logs = [...claude, ...codex].flatMap((folder) => readdirSync(folder, { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.jsonl') && !f.includes('subagents')).map((f) => join(folder, f)))
    .flatMap((path) => { try { return [{ path, at: statSync(path).mtimeMs }]; } catch { return []; } }).sort((a, b) => b.at - a.at).slice(0, 400);
  const home = realpathSync(homedir());
  const found = new Set<string>();
  for (const { path } of logs) {
    if (found.size >= most) break;
    try {
      const dir = folderOf(path);
      if (!dir || !existsSync(dir)) continue;
      const real = realpathSync(dir);
      if (real === home || home.startsWith(`${real}/`) || real === '/' || notProjects.some((n) => real === n || real.startsWith(`${n}/`))) continue;
      found.add(real);
    } catch { /* not a log we can read */ }
  }
  return [...found];
}
