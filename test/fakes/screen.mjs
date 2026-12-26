#!/usr/bin/env node
// Stands in for the native helper that sees and works the screen. Touches nothing real.
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
const out = (o) => console.log(JSON.stringify(o));
if (process.argv[2] === 'status') { out({ accessibility: true, screen: true }); process.exit(0); }
const log = (line) => { if (process.env.SCREEN_LOG) appendFileSync(process.env.SCREEN_LOG, `${line}\n`); };
const lines = createInterface({ input: process.stdin });
lines.on('close', () => { log('gone'); process.exit(0); });
for await (const line of lines) {
  const r = JSON.parse(line);
  log(`${r.do} ${r.name ?? r.app ?? r.steps?.join('; ') ?? ''}`.trim());
  if (r.steps?.includes('press esc twice')) { out({ event: 'stopped' }); out({ id: r.id, ok: false, text: 'The user pressed Esc twice to stop.' }); continue; }
  if (r.steps?.includes('wait 30')) continue;
  out({ id: r.id, ok: !r.steps?.includes('click nothing'), text: r.do === 'begin' ? '' : 'In front: Notes.\n[1] button "Save"', label: 'Notes', ...(r.do === 'begin' ? {} : { image: Buffer.from('JPEG').toString('base64') }) });
}
