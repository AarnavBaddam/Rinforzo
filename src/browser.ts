import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import type { Readable, Writable } from 'node:stream';
import { asJson, clip, type Json } from './adapters/base.ts';
import { killGroup } from './proc.ts';

/** Marks the browser agents drive. Rinforzo's own server turns it away, so no agent can answer for the user. */
export const AGENT_BROWSER = 'RinforzoAgentBrowser';

export const isLocalHost = (host: string): boolean => /^(localhost|127\.0\.0\.1|\[::1\]|[\w.-]+\.localhost)$/i.test(host);

/** `hosts`: the sites it may reach, or null for all of them. */
interface Options { bin: string; dir: string; show: boolean; hosts: Set<string> | null; notPort: number }

/** Runs in the page: a short text version of it, with a number for everything that can be used. */
const OUTLINE = `(() => {
  const refs = [];
  window.__rinforzoFind = (t) => {
    const said = (el) => (el.getAttribute('aria-label') || el.labels?.[0]?.innerText || el.innerText || el.value || el.placeholder || '').replace(/\\s+/g, ' ').trim().toLowerCase();
    const el = /^\\[?\\d+\\]?$/.test(t) ? refs[parseInt(t.replace('[', ''), 10) - 1] : refs.find((e) => said(e) === t.toLowerCase());
    return el?.isConnected ? el : null;
  };
  const out = [];
  let line = '';
  const flush = () => { const t = line.replace(/\\s+/g, ' ').trim(); if (t) out.push(t); line = ''; };
  const USE = 'a[href],button,input,select,textarea,summary,[role=button],[role=link],[role=tab],[role=checkbox],[role=radio],[role=switch],[role=menuitem],[role=option],[onclick],[contenteditable=""],[contenteditable=true]';
  const words = (t) => String(t ?? '').replace(/\\s+/g, ' ').trim().slice(0, 120);
  const label = (el) => words(el.getAttribute('aria-label')) || words(el.labels?.[0]?.innerText) || words(el.placeholder) || words(el.innerText) || words(el.title) || words(el.querySelector?.('img')?.alt) || words(el.name);
  window.__rinforzoLabel = label;
  const walk = (node) => {
    if (node.nodeType === 3) { line += node.data; return; }
    if (node.nodeType !== 1 || /^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE|HEAD)$/.test(node.tagName)) return;
    const style = getComputedStyle(node);
    if (style.display === 'none' || style.visibility === 'hidden') return;
    const tag = node.tagName.toLowerCase();
    if (node.matches(USE)) {
      if (tag === 'input' && node.type === 'hidden') return;
      const box = node.getBoundingClientRect();
      if (!box.width && !box.height) return;
      const kind = node.getAttribute('role') || (tag === 'a' ? 'link' : tag === 'input' ? (node.type === 'text' ? 'input' : node.type + ' input') : tag);
      const state = [
        'value' in node && !/^(BUTTON|LI)$/.test(node.tagName) && !/^(checkbox|radio|submit|button)$/.test(node.type) ? 'value=' + JSON.stringify(node.type === 'password' ? '*'.repeat(node.value.length) : words(node.value)) : '',
        node.checked || node.getAttribute('aria-checked') === 'true' ? 'checked' : '', node.disabled ? 'disabled' : '',
        tag === 'select' ? 'options=' + JSON.stringify([...node.options].slice(0, 20).map((o) => words(o.text))) : '',
      ].filter(Boolean).join(' ');
      line += ' [' + refs.push(node) + '] ' + kind + ' ' + JSON.stringify(label(node)) + (state ? ' ' + state : '') + ' ';
      return;
    }
    if (tag === 'img') { if (node.alt) line += ' (picture: ' + words(node.alt) + ') '; return; }
    if (tag === 'br') { flush(); return; }
    if (tag === 'canvas' || tag === 'video') { line += ' (' + tag + ') '; return; }
    const block = !/^(inline|contents)/.test(style.display);
    if (block) flush();
    if (/^h[1-6]$/.test(tag)) line += '#'.repeat(+tag[1]) + ' ';
    if (tag === 'li') line += '- ';
    for (const child of (node.shadowRoot ?? node).childNodes) walk(child);
    if (block) flush();
  };
  if (document.body) walk(document.body);
  flush();
  return { title: document.title, url: location.href, text: out.join('\\n') };
})()`;

/** One Chrome window with its own empty profile, driven over a private pipe. No port is opened, so nothing else can steer it. */
export class Browser {
  private child: ChildProcess;
  private to: Writable;
  private next = 0;
  private waiting = new Map<number, { resolve: (v: Json) => void; reject: (e: Error) => void }>();
  private session = '';
  private loading = false;
  private news: string[] = [];
  private gone = false;
  private dir: string;
  private limited: boolean;

  private constructor(o: Options) {
    this.dir = o.dir;
    this.limited = o.hosts !== null;
    mkdirSync(o.dir, { recursive: true, mode: 0o700 });
    // Tried in order, for pages, scripts and sockets alike. Rinforzo itself comes first, and names
    // that are not on the list lead nowhere.
    const rules = [
      ...['localhost', '*.localhost', '127.0.0.1', '[::1]'].map((h) => `MAP ${h}:${o.notPort} ~NOTFOUND`),
      ...(o.hosts ? ['MAP localhost localhost', 'MAP *.localhost 127.0.0.1', 'MAP 127.0.0.1 127.0.0.1', 'MAP ::1 [::1]', 'MAP * ~NOTFOUND', ...[...o.hosts].flatMap((h) => [`EXCLUDE ${h}`, `EXCLUDE *.${h}`])] : []),
    ].join(', ');
    this.child = spawn(o.bin, [
      '--remote-debugging-pipe', `--user-data-dir=${o.dir}`, `--host-resolver-rules=${rules}`, '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
      '--no-first-run', '--no-default-browser-check', '--disable-extensions', '--disable-sync', '--disable-background-networking', '--disable-component-update',
      '--use-mock-keychain', '--password-store=basic', '--mute-audio', '--window-size=1280,860', ...(o.show ? [] : ['--headless=new']), 'about:blank',
    ], { detached: true, stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] });
    this.to = this.child.stdio[3] as Writable;
    this.to.on('error', () => {});
    let buffer = '';
    const from = this.child.stdio[4] as Readable;
    from.setEncoding('utf8');
    from.on('data', (chunk: string) => {
      buffer += chunk;
      const parts = buffer.split('\0');
      buffer = parts.pop()!;
      for (const part of parts) this.receive(asJson(JSON.parse(part)));
    });
    const end = (why: string) => { this.gone = true; for (const w of this.waiting.values()) w.reject(new Error(why)); this.waiting.clear(); };
    this.child.once('error', (e) => end(`Chrome did not start: ${e.message}`));
    this.child.once('exit', () => end('Chrome has closed.'));
  }

  get closed(): boolean { return this.gone; }

  static async open(o: Options): Promise<Browser> {
    if (!existsSync(o.bin)) throw new Error('Google Chrome is not installed, so there is no browser to use.');
    const b = new Browser(o);
    try {
      const { targetInfos } = await b.send('Target.getTargets', {}, null);
      let id = targetInfos.find((t: Json) => t.type === 'page')?.targetId;
      id ??= (await b.send('Target.createTarget', { url: 'about:blank' }, null)).targetId;
      b.session = (await b.send('Target.attachToTarget', { targetId: id, flatten: true }, null)).sessionId;
      const agent = (await b.send('Browser.getVersion', {}, null)).userAgent.replace('Headless', '');
      await Promise.all([
        b.send('Page.enable'), b.send('Runtime.enable'), b.send('Log.enable'),
        b.send('Browser.setDownloadBehavior', { behavior: 'deny' }, null), b.send('Emulation.setUserAgentOverride', { userAgent: `${agent} ${AGENT_BROWSER}` }),
      ]);
      return b;
    } catch (error) { await b.close(); throw error; }
  }

  private send(method: string, params: Json = {}, session: string | null = this.session): Promise<Json> {
    if (this.gone) return Promise.reject(new Error('Chrome has closed.'));
    const id = ++this.next;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.waiting.delete(id); reject(new Error('The page did not respond in time.')); }, 25_000);
      this.waiting.set(id, { resolve: (v) => { clearTimeout(timer); resolve(v); }, reject: (e) => { clearTimeout(timer); reject(e); } });
      this.to.write(`${JSON.stringify({ id, method, params, ...(session ? { sessionId: session } : {}) })}\0`);
    });
  }
  private receive(m: Json): void {
    if (m.id) {
      const w = this.waiting.get(m.id);
      this.waiting.delete(m.id);
      if (m.error) w?.reject(new Error(m.error.message)); else w?.resolve(asJson(m.result));
      return;
    }
    const p = asJson(m.params);
    const tell = (text: string) => { const t = clip(text, 300); if (this.news.length < 30 && !this.news.includes(t)) this.news.push(t); };
    switch (m.method) {
      case 'Page.frameStartedLoading': this.loading = true; break;
      case 'Page.loadEventFired': case 'Page.frameStoppedLoading': this.loading = false; break;
      case 'Runtime.exceptionThrown': tell(`error: ${asJson(p.exceptionDetails.exception).description ?? p.exceptionDetails.text}`); break;
      case 'Runtime.consoleAPICalled': if (p.type === 'error' || p.type === 'warning') tell(`${p.type}: ${p.args.map((a: Json) => a.value ?? a.description ?? '').join(' ')}`); break;
      case 'Log.entryAdded':
        if (this.limited && /ERR_NAME_NOT_RESOLVED/.test(p.entry.text)) tell(`not loaded, because the user has not allowed that site: ${p.entry.url}`);
        else if (p.entry.level === 'error') tell(`error: ${p.entry.text} ${p.entry.url ?? ''}`);
        break;
      case 'Page.javascriptDialogOpening':
        tell(`the page showed a box saying ${JSON.stringify(p.message)}, answered OK`);
        void this.send('Page.handleJavaScriptDialog', { accept: true }).catch(() => {});
        break;
      case 'Page.windowOpen': tell(`the page opened ${p.url} in a new tab. Use browser_open to look at it`); break;
    }
  }
  private async run<T = any>(expression: string): Promise<T> {
    const { result, exceptionDetails } = await this.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (exceptionDetails) throw new Error(clip(asJson(exceptionDetails.exception).description ?? exceptionDetails.text));
    return result.value;
  }
  private async settle(): Promise<void> {
    await new Promise((r) => setTimeout(r, 250));
    for (let i = 0; this.loading && i < 80; i++) await new Promise((r) => setTimeout(r, 100));
    await new Promise((r) => setTimeout(r, 150));
  }

  async goto(url: string, size?: { width: number; height: number }): Promise<string> {
    if (size) await this.send('Emulation.setDeviceMetricsOverride', { ...size, deviceScaleFactor: 1, mobile: size.width < 600 });
    this.news = [];
    this.loading = true;
    const { errorText } = await this.send('Page.navigate', { url });
    if (errorText) { this.loading = false; throw new Error(`${url} did not open: ${errorText}.`); }
    await this.settle();
    return this.look();
  }
  async look(): Promise<string> {
    const page = await this.run<{ title: string; url: string; text: string }>(OUTLINE);
    const news = this.news.splice(0);
    const text = page.text.length > 12_000 ? `${page.text.slice(0, 12_000)}\n[cut: ${page.text.length - 12_000} more characters]` : page.text;
    return [`${page.title || '(no title)'} at ${page.url}`, news.length ? `The page reported:\n${news.map((n) => `- ${n}`).join('\n')}` : '', text || '(the page shows no text)'].filter(Boolean).join('\n\n');
  }
  /** Find something on the page by its number, or by its exact label, and bring it into view. */
  private async point(target: string): Promise<{ at: { x: number; y: number }; name: string }> {
    const spot = await this.run(`(() => {
      const el = window.__rinforzoFind?.(${JSON.stringify(target.trim())});
      if (!el) return null;
      el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
      const box = el.getBoundingClientRect();
      return { at: { x: box.x + box.width / 2, y: box.y + box.height / 2 }, name: window.__rinforzoLabel(el) };
    })()`);
    if (!spot) throw new Error(`There is no ${JSON.stringify(target)} on the page. Use browser_look for the current numbers.`);
    return spot;
  }
  /** This and `type` give the page as it is afterwards, and the name of what was used. */
  async click(target: string): Promise<{ page: string; name: string }> {
    const { at, name } = await this.point(target);
    await this.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...at });
    await this.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...at, button: 'left', clickCount: 1 });
    await this.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...at, button: 'left', clickCount: 1 });
    await this.settle();
    return { page: await this.look(), name };
  }
  async type(target: string, text: string, enter: boolean): Promise<{ page: string; name: string }> {
    const { name } = await this.point(target);
    const kind = await this.run(`(() => {
      const el = window.__rinforzoFind(${JSON.stringify(target.trim())});
      const text = ${JSON.stringify(text)};
      if (el.tagName === 'SELECT') {
        const option = [...el.options].find((o) => o.text.trim() === text || o.value === text);
        if (!option) return 'no option';
        el.value = option.value;
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        return 'chosen';
      }
      el.focus();
      if (el.select) el.select(); else document.getSelection().selectAllChildren(el);
      return 'text';
    })()`);
    if (kind === 'no option') throw new Error(`That list has no option called ${JSON.stringify(text)}.`);
    if (kind === 'text') {
      if (text) await this.send('Input.insertText', { text });
      else await this.key('Backspace', 8);
    }
    if (enter) await this.key('Enter', 13, '\r');
    await this.settle();
    return { page: await this.look(), name };
  }
  private async key(key: string, code: number, text?: string): Promise<void> {
    const event = { key, code: key, windowsVirtualKeyCode: code, nativeVirtualKeyCode: code };
    await this.send('Input.dispatchKeyEvent', { type: text ? 'keyDown' : 'rawKeyDown', ...event, ...(text ? { text } : {}) });
    await this.send('Input.dispatchKeyEvent', { type: 'keyUp', ...event });
  }
  async screenshot(whole = false): Promise<Buffer> {
    let clip: Json | undefined;
    if (whole) {
      const { cssContentSize: size } = await this.send('Page.getLayoutMetrics');
      clip = { x: 0, y: 0, width: size.width, height: Math.min(size.height, 6000), scale: 1 };
    }
    const { data } = await this.send('Page.captureScreenshot', { format: 'jpeg', quality: 72, ...(clip ? { clip, captureBeyondViewport: true } : {}) });
    return Buffer.from(data, 'base64');
  }
  title(): Promise<string> { return this.run<string>('document.title || location.href'); }
  /** With `keep`, its profile stays for the next one to use. */
  async close(keep = false): Promise<void> {
    if (!this.gone) {
      await Promise.race([this.send('Browser.close', {}, null).catch(() => {}), new Promise((r) => setTimeout(r, 1500))]);
      if (this.child.pid) killGroup(this.child.pid, 'SIGKILL');
    }
    // Chrome may still be letting go of its files.
    for (let i = 0; !keep && i < 10 && existsSync(this.dir); i++) {
      try { rmSync(this.dir, { recursive: true, force: true }); } catch { await new Promise((r) => setTimeout(r, 200)); }
    }
  }
}
