import { createHash, randomBytes, timingSafeEqual, X509Certificate, createPrivateKey } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { hostname, networkInterfaces } from 'node:os';
import { join } from 'node:path';
import { dataDir } from './config.ts';
import { ManifestError } from './files.ts';
import { capture } from './proc.ts';

/** What Rinforzo keeps for the phones: its certificate, the code to pair with, and which phones may come in. src/remote.ts serves them. */

const folder = (): string => {
  const dir = join(dataDir(), 'remote');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  return dir;
};
const sha256 = (value: string | Buffer) => createHash('sha256').update(value).digest();
/** Whether two hashes are the same, in a time that does not depend on where they differ. */
const same = (a: Buffer, b: Buffer) => a.length === b.length && timingSafeEqual(a, b);

// --- The certificate ---

export interface Identity { key: string; cert: string; /** SHA-256 of the DER certificate, in lowercase hex. */ pin: string }

const TEN_YEARS = 3653;
function readIdentity(dir: string): Identity | null {
  try {
    const key = readFileSync(join(dir, 'key.pem'), 'utf8');
    const cert = readFileSync(join(dir, 'cert.pem'), 'utf8');
    const x509 = new X509Certificate(cert);
    if (!x509.checkPrivateKey(createPrivateKey(key)) || Date.parse(x509.validTo) < Date.now()) return null;
    chmodSync(join(dir, 'key.pem'), 0o600);
    return { key, cert, pin: sha256(x509.raw).toString('hex') };
  } catch { return null; }
}
/** The certificate of this Mac. Made once: a phone trusts this one and no other, so with a new one every phone has to pair again. */
export async function identity(): Promise<Identity> {
  const dir = folder();
  const kept = readIdentity(dir);
  if (kept) return kept;
  // Made in a folder of its own and moved over whole, so that a half-made pair is never used.
  const made = join(dir, `new-${randomBytes(4).toString('hex')}`);
  mkdirSync(made, { mode: 0o700 });
  try {
    // Not the one on the PATH, which may be anything.
    const openssl = async (...args: string[]) => {
      const { code, stderr } = await capture('/usr/bin/openssl', args, { cwd: made, timeoutMs: 20_000 });
      if (code !== 0) throw new Error(`The certificate for the phone connection could not be made. ${stderr.split('\n').at(-1)}`);
    };
    await openssl('ecparam', '-name', 'prime256v1', '-genkey', '-noout', '-out', 'key.pem');
    chmodSync(join(made, 'key.pem'), 0o600);
    // Anyone on the network can read a certificate, so it does not say whose Mac this is.
    await openssl('req', '-new', '-x509', '-sha256', '-key', 'key.pem', '-days', String(TEN_YEARS), '-subj', '/CN=Rinforzo', '-addext', 'subjectAltName=DNS:rinforzo.local', '-addext', 'extendedKeyUsage=serverAuth', '-out', 'cert.pem');
    for (const name of ['key.pem', 'cert.pem']) renameSync(join(made, name), join(dir, name));
  } finally { rmSync(made, { recursive: true, force: true }); }
  const fresh = readIdentity(dir);
  if (!fresh) throw new Error('The certificate for the phone connection could not be read back.');
  return fresh;
}

// --- Where this Mac is ---

const numbers = (address: string) => address.split('.').map(Number) as [number, number, number, number];
const isHome = (address: string) => { const [a, b] = numbers(address); return a === 10 || (a === 172 && b >= 16 && b < 32) || (a === 192 && b === 168); };
/** The range private networks such as Tailscale give out, which also works away from home. */
export const isAway = (address: string) => { const [a, b] = numbers(address); return a === 100 && b >= 64 && b < 128; };

const scutil = async (what: string) => (await capture('/usr/sbin/scutil', ['--get', what], { timeoutMs: 5000 })).stdout.trim();
export interface Place { name: string; hosts: string[]; away: boolean }
/** What this Mac is called, and the addresses a phone can find it at. Looked up each time: a laptop moves around. */
export async function place(found = networkInterfaces()): Promise<Place> {
  const [name, local] = await Promise.all([scutil('ComputerName'), scutil('LocalHostName')]);
  const own = Object.values(found).flatMap((list) => list ?? []).filter((n) => n.family === 'IPv4' && !n.internal).map((n) => n.address);
  const bonjour = local ? `${local}.local` : hostname();
  // A Mac with virtual machines has many, and all of them have to fit in one QR code.
  return { name: name || hostname().replace(/\.local$/, ''), hosts: [...new Set([bonjour, ...own.filter(isHome).slice(0, 6), ...own.filter(isAway).slice(0, 1)])], away: own.some(isAway) };
}

// --- The code to pair with ---

export const CODE_MS = 10 * 60_000;
const MOST_TRIES = 5;

/** One code at a time. It works once, for ten minutes, and not at all after five wrong tries. */
export class Pairing {
  private open: { hash: Buffer; until: number; wrong: number } | null = null;

  make(): { code: string; expiresAt: number } {
    const code = randomBytes(16).toString('hex');
    const until = Date.now() + CODE_MS;
    this.open = { hash: sha256(code), until, wrong: 0 };
    return { code, expiresAt: until };
  }
  drop(): void { this.open = null; }
  /** Is this the code? If it is, it is used up. */
  use(code: string): boolean {
    const { open } = this;
    if (!open) return false;
    if (Date.now() >= open.until) { this.open = null; return false; }
    if (!same(sha256(code), open.hash)) { if (++open.wrong >= MOST_TRIES) this.open = null; return false; }
    this.open = null;
    return true;
  }
}

// --- The phones ---

export interface Phone { id: string; name: string; added: number; lastSeen: number }
interface Kept extends Phone { /** SHA-256 of its token. The token itself is only on the phone. */ token: string }

const MOST_PHONES = 20;
/** Each request is a sign of life, but not worth a write to the disk. */
const SAVE_EVERY_MS = 60_000;
/** A name to show in a list: one line, without anything that could turn it into something else. */
const tidyName = (name: unknown) => (typeof name === 'string' ? name.replace(/[\p{C}\p{Zl}\p{Zp}]+/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, 60) : '') || 'iPhone';

export class Phones {
  private list: Kept[];
  private savedAt = 0;
  private unsaved = false;

  constructor() {
    this.list = [];
    if (!existsSync(join(dataDir(), 'remote', 'devices.json'))) return;
    try {
      const saved: unknown = JSON.parse(readFileSync(join(folder(), 'devices.json'), 'utf8'));
      // One that cannot be read lets nobody in: the phones then have to pair again.
      if (Array.isArray(saved)) this.list = saved.filter((d) => /^[0-9a-f]{64}$/.test(d?.token) && typeof d.id === 'string' && typeof d.name === 'string').map(({ id, name, added, lastSeen, token }) => ({ id, name, added: Number(added) || 0, lastSeen: Number(lastSeen) || 0, token }));
    } catch { /* as above */ }
  }

  phones(): Phone[] { return this.list.map(({ id, name, added, lastSeen }) => ({ id, name, added, lastSeen })); }
  has(id: string): boolean { return this.list.some((d) => d.id === id); }

  add(name: unknown): { token: string; phone: Phone } {
    if (this.list.length >= MOST_PHONES) throw new ManifestError(`There are ${MOST_PHONES} phones already. Remove one first.`);
    const token = randomBytes(32).toString('hex');
    const now = Date.now();
    const phone = { id: randomBytes(6).toString('hex'), name: tidyName(name), added: now, lastSeen: now };
    this.list.push({ ...phone, token: sha256(token).toString('hex') });
    try { this.save(); } catch (error) { this.list.pop(); throw error; }
    return { token, phone };
  }
  /** The phone this token belongs to. Every one is compared, so the time it takes tells nothing. */
  find(token: string): Phone | null {
    const hash = sha256(token);
    let found: Kept | null = null;
    for (const d of this.list) if (same(hash, Buffer.from(d.token, 'hex'))) found = d;
    return found;
  }
  seen(id: string): void {
    const phone = this.list.find((d) => d.id === id);
    if (!phone) return;
    phone.lastSeen = Date.now();
    this.unsaved = true;
    if (phone.lastSeen - this.savedAt >= SAVE_EVERY_MS) this.flush();
  }
  remove(id: string): boolean {
    if (!this.has(id)) return false;
    // Out before the file is written, so that a full disk does not keep it in.
    this.list = this.list.filter((d) => d.id !== id);
    this.save();
    return true;
  }
  /** Write down when they were last seen. It is no reason to fail anything. */
  flush(): void { if (this.unsaved) try { this.save(); } catch { /* the next one may work */ } }

  private save(): void {
    const path = join(folder(), 'devices.json');
    const tmp = `${path}.${process.pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(this.list, null, 2)}\n`, { mode: 0o600 });
    renameSync(tmp, path);
    this.savedAt = Date.now();
    this.unsaved = false;
  }
}
