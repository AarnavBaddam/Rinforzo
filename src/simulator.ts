import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { asJson, clip, type Json } from './adapters/base.ts';
import { capture } from './proc.ts';

export interface Device { name: string; id: string; system: string; on: boolean }

async function simctl(args: string[], signal?: AbortSignal, timeoutMs = 60_000): Promise<string> {
  const { code, stdout, stderr } = await capture('/usr/bin/xcrun', ['simctl', ...args], { timeoutMs, ...(signal ? { signal } : {}) });
  if (code !== 0) throw new Error(clip(stderr || stdout || 'The simulator tool failed.', 500));
  return stdout;
}

export async function devices(): Promise<Device[]> {
  const list = asJson(JSON.parse(await simctl(['list', 'devices', 'available', '-j']))).devices as Record<string, Json[]>;
  return Object.entries(list).flatMap(([runtime, found]) => found.map((d) => ({
    name: String(d.name), id: String(d.udid), on: d.state !== 'Shutdown',
    system: (runtime.split('.').at(-1) ?? '').replace('-', ' ').replaceAll('-', '.'),
  })));
}

/** One simulator, started by an agent and switched off again when its task ends. */
export class Simulator {
  readonly device: Device;
  private constructor(device: Device) { this.device = device; }

  static async start(wanted: string, signal: AbortSignal): Promise<Simulator> {
    const all = await devices();
    const match = all.filter((d) => d.id === wanted || d.name.toLowerCase() === wanted.trim().toLowerCase());
    if (!match.length) throw new Error(`There is no simulator called ${wanted}. Available: ${all.map((d) => d.name).join(', ') || 'none'}.`);
    // One that is already on belongs to the user or to another program.
    const device = match.find((d) => !d.on);
    if (!device) throw new Error(`${match[0]!.name} is already running and in use by something else. Choose one that is off: ${all.filter((d) => !d.on).map((d) => d.name).join(', ')}.`);
    await simctl(['boot', device.id], signal);
    const sim = new Simulator(device);
    try { await simctl(['bootstatus', device.id], signal, 240_000); } catch (error) { await sim.close(); throw error; }
    return sim;
  }
  install(app: string, signal: AbortSignal): Promise<string> { return simctl(['install', this.device.id, app], signal, 180_000); }
  launch(bundleId: string, signal: AbortSignal): Promise<string> { return simctl(['launch', '--terminate-running-process', this.device.id, bundleId], signal); }
  /** Right after switching on, a simulator can be too busy to answer, so a time-out is tried again. */
  async openUrl(url: string, signal: AbortSignal): Promise<void> {
    for (let left = 4; ; left--) {
      try { await simctl(['openurl', this.device.id, url], signal); return; } catch (error) { if (!left || signal.aborted || !/timed out/i.test((error as Error).message)) throw error; }
    }
  }
  async screenshot(tmp: string, signal: AbortSignal): Promise<Buffer> {
    const file = join(tmp, `sim-${process.hrtime.bigint()}.jpg`);
    try {
      await simctl(['io', this.device.id, 'screenshot', '--type=jpeg', file], signal);
      return readFileSync(file);
    } finally { rmSync(file, { force: true }); }
  }
  async close(): Promise<void> { await simctl(['shutdown', this.device.id]).catch(() => {}); }
}
