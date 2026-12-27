/**
 * A QR code from text, after ISO/IEC 18004: byte mode, error correction level M (it survives 15% damage), versions 1 to 20.
 * That is up to 666 bytes, and a pairing link has about 300. test/qr.swift reads the result back with Apple's own readers.
 */

/** For level M, by version: check bytes in each block, and how many blocks. */
const CHECK = [10, 16, 26, 18, 24, 16, 18, 22, 22, 26, 30, 22, 22, 24, 24, 28, 28, 26, 26, 26];
const BLOCKS = [1, 1, 1, 2, 2, 4, 4, 4, 5, 5, 5, 8, 9, 9, 10, 10, 11, 13, 14, 16];
/** The two bits that stand for level M. */
const LEVEL = 0b00;

/** How many modules are left for data and check bits once all fixed patterns are drawn. */
function room(version: number): number {
  let bits = (16 * version + 128) * version + 64;
  if (version >= 2) { const n = Math.floor(version / 7) + 2; bits -= (25 * n - 10) * n - 55; }
  if (version >= 7) bits -= 36;
  return bits;
}
const dataBytes = (version: number) => Math.floor(room(version) / 8) - CHECK[version - 1]! * BLOCKS[version - 1]!;
/** The length of the text takes one byte up to version 9, and two after that. */
const lengthBits = (version: number) => (version < 10 ? 8 : 16);
export const mostBytes = (version: number) => dataBytes(version) - (4 + lengthBits(version) + 4) / 8;

// --- Reed-Solomon, in the field of 256 elements with the polynomial 0x11d ---

function times(a: number, b: number): number {
  let out = 0;
  for (let i = 7; i >= 0; i--) out = (out << 1) ^ ((out >>> 7) * 0x11d) ^ (((b >>> i) & 1) * a);
  return out;
}
/** The factors of (x - 1)(x - 2)(x - 4)…, highest power first and without its leading 1. */
function divisor(degree: number): number[] {
  const out = Array<number>(degree).fill(0);
  out[degree - 1] = 1;
  let root = 1;
  for (let i = 0; i < degree; i++) {
    for (let j = 0; j < degree; j++) out[j] = times(out[j]!, root) ^ (out[j + 1] ?? 0);
    root = times(root, 2);
  }
  return out;
}
function checkBytes(data: number[], by: number[]): number[] {
  const rest = Array<number>(by.length).fill(0);
  for (const byte of data) {
    const factor = byte ^ rest.shift()!;
    rest.push(0);
    by.forEach((b, i) => { rest[i]! ^= times(b, factor); });
  }
  return rest;
}

/** The text as the bytes that go into the code: header, text, end, padding, then check bytes, all blocks interleaved. */
function codewords(text: Uint8Array, version: number): number[] {
  const bits: number[] = [];
  const put = (value: number, count: number) => { for (let i = count - 1; i >= 0; i--) bits.push((value >>> i) & 1); };
  put(0b0100, 4);
  put(text.length, lengthBits(version));
  for (const byte of text) put(byte, 8);
  // The end marker makes whole bytes again: 4 bits of header and 4 of end around a length and a text of whole bytes.
  put(0, 4);
  const most = dataBytes(version);
  const data: number[] = [];
  for (let i = 0; i < bits.length; i += 8) data.push(bits.slice(i, i + 8).reduce((n, bit) => (n << 1) | bit, 0));
  for (let pad = 0xec; data.length < most; pad ^= 0xec ^ 0x11) data.push(pad);

  const count = BLOCKS[version - 1]!;
  const by = divisor(CHECK[version - 1]!);
  // Not every length divides evenly. The later blocks are then one byte longer.
  const short = Math.floor(most / count);
  const longer = most % count;
  const blocks: number[][] = [];
  for (let i = 0, at = 0; i < count; i++) { const size = short + (i >= count - longer ? 1 : 0); blocks.push(data.slice(at, at + size)); at += size; }
  const checks = blocks.map((block) => checkBytes(block, by));
  const out: number[] = [];
  for (let i = 0; i <= short; i++) for (const block of blocks) if (i < block.length) out.push(block[i]!);
  for (let i = 0; i < by.length; i++) for (const check of checks) out.push(check[i]!);
  return out;
}

/** Bits that carry their own check: `value`, then the rest of its division by `by`, which has the degree `degree`. */
function withRest(value: number, by: number, degree: number): number {
  let rest = value;
  for (let i = 0; i < degree; i++) rest = (rest << 1) ^ ((rest >>> (degree - 1)) * by);
  return (value << degree) | rest;
}

const MASKS: ((x: number, y: number) => boolean)[] = [
  (x, y) => (x + y) % 2 === 0,
  (_x, y) => y % 2 === 0,
  (x) => x % 3 === 0,
  (x, y) => (x + y) % 3 === 0,
  (x, y) => (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0,
  (x, y) => ((x * y) % 2) + ((x * y) % 3) === 0,
  (x, y) => (((x * y) % 2) + ((x * y) % 3)) % 2 === 0,
  (x, y) => (((x + y) % 2) + ((x * y) % 3)) % 2 === 0,
];

/** How hard a code is to read: long runs, solid squares, shapes that look like a corner, and too much of one colour. */
function penalty(dark: boolean[][]): number {
  const size = dark.length;
  let points = 0;
  let count = 0;
  const lines = [dark, dark.map((_, x) => dark.map((row) => row[x]!))];
  for (const line of lines.flat()) {
    let run = 0;
    for (let i = 0; i < size; i++) {
      run = i && line[i] === line[i - 1] ? run + 1 : 1;
      if (run === 5) points += 3; else if (run > 5) points++;
    }
    const text = line.map((d) => (d ? '1' : '0')).join('');
    for (const shape of ['10111010000', '00001011101']) for (let at = text.indexOf(shape); at >= 0; at = text.indexOf(shape, at + 1)) points += 40;
  }
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    const d = dark[y]![x]!;
    if (d) count++;
    if (x && y && d === dark[y - 1]![x] && d === dark[y]![x - 1] && d === dark[y - 1]![x - 1]) points += 3;
  }
  return points + Math.floor(Math.abs(count * 20 - size * size * 10) / (size * size)) * 10;
}

/** The code as rows of modules, true for dark. The quiet edge around it is not included. */
export function qrModules(text: string): boolean[][] {
  const bytes = new TextEncoder().encode(text);
  const version = CHECK.findIndex((_, i) => mostBytes(i + 1) >= bytes.length) + 1;
  if (!version) throw new Error(`A QR code here holds at most ${mostBytes(CHECK.length)} bytes.`);
  const size = version * 4 + 17;
  const dark = Array.from({ length: size }, () => Array<boolean>(size).fill(false));
  /** Modules that data may not use, and a mask does not touch. */
  const fixed = Array.from({ length: size }, () => Array<boolean>(size).fill(false));
  const set = (x: number, y: number, on: boolean) => { if (x < 0 || y < 0 || x >= size || y >= size) return; dark[y]![x] = on; fixed[y]![x] = true; };

  for (let i = 0; i < size; i++) { set(6, i, i % 2 === 0); set(i, 6, i % 2 === 0); }
  for (const [cx, cy] of [[3, 3], [size - 4, 3], [3, size - 4]] as const) for (let dy = -4; dy <= 4; dy++) for (let dx = -4; dx <= 4; dx++) {
    const ring = Math.max(Math.abs(dx), Math.abs(dy));
    set(cx + dx, cy + dy, ring !== 2 && ring !== 4);
  }
  const marks: number[] = [];
  if (version > 1) {
    const many = Math.floor(version / 7) + 2;
    const step = Math.ceil((version * 4 + 4) / (many * 2 - 2)) * 2;
    marks.push(6);
    for (let i = many - 2; i >= 0; i--) marks.push(size - 7 - i * step);
  }
  for (const y of marks) for (const x of marks) {
    // The three corners have a bigger mark already.
    if ((x === 6 && y === 6) || (x === 6 && y === size - 7) || (x === size - 7 && y === 6)) continue;
    for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) set(x + dx, y + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
  }
  if (version >= 7) {
    const bits = withRest(version, 0x1f25, 12);
    for (let i = 0; i < 18; i++) { const on = ((bits >>> i) & 1) === 1; const a = size - 11 + (i % 3); const b = Math.floor(i / 3); set(a, b, on); set(b, a, on); }
  }
  /** Which level and mask this is, twice, so that one can be damaged. */
  const drawFormat = (mask: number) => {
    const bits = withRest((LEVEL << 3) | mask, 0x537, 10) ^ 0x5412;
    const bit = (i: number) => ((bits >>> i) & 1) === 1;
    for (let i = 0; i <= 5; i++) set(8, i, bit(i));
    set(8, 7, bit(6)); set(8, 8, bit(7)); set(7, 8, bit(8));
    for (let i = 9; i < 15; i++) set(14 - i, 8, bit(i));
    for (let i = 0; i < 8; i++) set(size - 1 - i, 8, bit(i));
    for (let i = 8; i < 15; i++) set(8, size - 15 + i, bit(i));
    set(8, size - 8, true);
  };
  drawFormat(0);

  // Two columns at a time from the right, up and down in turn, past the column of the timing pattern.
  const words = codewords(bytes, version);
  let at = 0;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    const up = ((right + 1) & 2) === 0;
    for (let i = 0; i < size; i++) for (const x of [right, right - 1]) {
      const y = up ? size - 1 - i : i;
      if (fixed[y]![x] || at >= words.length * 8) continue;
      dark[y]![x] = ((words[at >>> 3]! >>> (7 - (at & 7))) & 1) === 1;
      at++;
    }
  }
  const flip = (mask: number) => { for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) if (!fixed[y]![x] && MASKS[mask]!(x, y)) dark[y]![x] = !dark[y]![x]; };
  let best = 0;
  let least = Infinity;
  for (let mask = 0; mask < 8; mask++) {
    flip(mask);
    drawFormat(mask);
    const points = penalty(dark);
    if (points < least) { least = points; best = mask; }
    flip(mask);
  }
  flip(best);
  drawFormat(best);
  return dark;
}

/** The code as an SVG picture: black on white whatever is around it, with the quiet edge of 4 modules that readers need. */
export function qrSvg(text: string): string {
  const EDGE = 4;
  const rows = qrModules(text);
  const side = rows.length + EDGE * 2;
  let path = '';
  rows.forEach((row, y) => {
    for (let x = 0; x < row.length; x++) {
      if (!row[x]) continue;
      const from = x;
      while (row[x + 1]) x++;
      const wide = x - from + 1;
      path += `M${from + EDGE} ${y + EDGE}h${wide}v1h-${wide}z`;
    }
  });
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${side} ${side}" width="${side * 8}" height="${side * 8}" shape-rendering="crispEdges"><path fill="#fff" d="M0 0h${side}v${side}H0z"/><path fill="#000" d="${path}"/></svg>`;
}
