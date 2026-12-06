import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { isProcessAlive, spawnHelper } from '../src/helper-client.js';
import { countedMemoryMiB, vzBoxMemory, vzMemoryReport } from '../src/memory.js';
import { vzBoxDir } from '../src/paths.js';
import { writeFakeBinary } from './fake-helper.js';

describe('countedMemoryMiB', () => {
  it('counts a cold-booted VM at its footprint, capped at size + overhead', () => {
    expect(countedMemoryMiB({ configuredMiB: 8192, footprintMiB: 3710 }, 'cold')).toBe(3710);
    expect(countedMemoryMiB({ configuredMiB: 8192, footprintMiB: 15834 }, 'cold')).toBe(8792);
  });

  it('counts a restored VM at size + overhead whatever its footprint says', () => {
    expect(countedMemoryMiB({ configuredMiB: 8192, footprintMiB: 4080 }, 'restore')).toBe(8792);
  });

  it('has no count before the VM started', () => {
    expect(countedMemoryMiB({ configuredMiB: 8192 }, 'cold')).toBeNull();
  });
});

describe('reading a box (fake binary, no VM)', () => {
  const ID = 'vzo-mem123';
  let home: string;
  const spawned: number[] = [];

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'vzm-'));
    await mkdir(vzBoxDir(ID, home), { recursive: true });
  });

  afterEach(async () => {
    for (const pid of spawned.splice(0)) {
      if (isProcessAlive(pid)) process.kill(pid, 'SIGKILL');
    }
    await rm(home, { recursive: true, force: true });
  });

  async function start(opts: { restore?: boolean } = {}): Promise<void> {
    const box = vzBoxDir(ID, home);
    if (opts.restore) await writeFile(join(box, 'state.vzvmsave'), 'x');
    const bin = await writeFakeBinary(box, 'ok');
    const c = await spawnHelper({ binary: bin, boxDir: box, readyTimeoutMs: 5_000 });
    spawned.push(c.pid);
  }

  it('reads a running box', async () => {
    await start();
    expect(await vzBoxMemory(ID, { home })).toEqual({ usedMiB: 3710, sizeMiB: 8192 });
  });

  it('counts a restored box at its size plus overhead', async () => {
    await start({ restore: true });
    expect(await vzBoxMemory(ID, { home })).toEqual({ usedMiB: 8792, sizeMiB: 8192 });
  });

  it('is null for a box with no helper, and for an id that is not one', async () => {
    expect(await vzBoxMemory(ID, { home })).toBeNull();
    expect(await vzBoxMemory('../etc', { home })).toBeNull();
  });

  it('reports every running VM with the host and reserve', async () => {
    await start();
    const r = await vzMemoryReport({
      home,
      hostBytes: 64 * 1024 ** 3,
      reserveBytes: (h) => h / 5,
    });
    expect(r.vms).toEqual([{ id: ID, bake: false, paused: false, usedMiB: 3710, sizeMiB: 8192 }]);
    expect(r.unreadable).toEqual([]);
    expect(r.reserveBytes).toBe((64 * 1024 ** 3) / 5);
  });
});
