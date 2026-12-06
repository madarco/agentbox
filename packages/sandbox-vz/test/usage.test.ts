import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  natLeaseCount,
  orphanCheckpoints,
  vzColdBoots,
  vzDiskUsage,
  vzFailedExits,
} from '../src/index.js';

let home: string | null = null;

afterEach(async () => {
  if (home) await rm(home, { recursive: true, force: true });
  home = null;
});

async function scratch(): Promise<string> {
  home = await mkdtemp(join(tmpdir(), 'vzu-'));
  return home;
}

describe('vzDiskUsage', () => {
  it('sums each kind and lists checkpoint dirs, skipping in-flight ones', async () => {
    const h = await scratch();
    const vz = join(h, '.agentbox', 'vz');
    await mkdir(join(vz, 'bases', 'vz', 'f00d'), { recursive: true });
    await writeFile(join(vz, 'bases', 'vz', 'f00d', 'disk.raw'), Buffer.alloc(64 * 1024, 1));
    await mkdir(join(vz, 'boxes', 'vz-aaaaaaaaaa'), { recursive: true });
    await writeFile(join(vz, 'boxes', 'vz-aaaaaaaaaa', 'disk.raw'), Buffer.alloc(8192, 1));
    await writeFile(join(vz, 'boxes', 'vz-aaaaaaaaaa', 'state.vzvmsave'), Buffer.alloc(8192, 1));
    await mkdir(join(vz, 'boxes', 'vz-bbbbbbbbbb'), { recursive: true });
    await mkdir(join(vz, 'checkpoints', 'cp1'), { recursive: true });
    await mkdir(join(vz, 'checkpoints', 'cp2.tmp-abc'), { recursive: true });

    const u = await vzDiskUsage(h);
    expect(u.bases.count).toBe(1);
    expect(u.bases.bytes).toBeGreaterThanOrEqual(64 * 1024);
    expect(u.boxes.count).toBe(2);
    expect(u.saves.count).toBe(1);
    expect(u.saves.bytes).toBeGreaterThanOrEqual(8192);
    expect(u.boxes.bytes).toBeGreaterThanOrEqual(16384);
    expect(u.checkpointNames).toEqual(['cp1']);
    expect(u.images).toEqual({ count: 0, bytes: 0 });
    expect(orphanCheckpoints(u.checkpointNames, new Set(['cp1']))).toEqual([]);
    expect(orphanCheckpoints(['cp1', 'cp9'], new Set(['cp1']))).toEqual(['cp9']);
  });
});

describe('vzColdBoots / vzFailedExits / natLeaseCount', () => {
  it('reports only boxes whose last start came back cold', async () => {
    const h = await scratch();
    const boxes = join(h, '.agentbox', 'vz', 'boxes');
    const write = async (id: string, lines: string[]) => {
      await mkdir(join(boxes, id), { recursive: true });
      await writeFile(join(boxes, id, 'lifecycle.log'), lines.map((l) => `T ${l}\n`).join(''));
    };
    await write('vz-cold000001', [
      'saved 1 GB',
      'came back COLD: the restore failed (x)',
      'cold boot to ssh in 5 s',
    ]);
    await write('vz-warm000001', [
      'came back COLD: old',
      'cold boot to ssh in 5 s',
      'saved 1 GB',
      'restored from the save file in 1 s',
    ]);
    await write('vz-plain00001', [
      'came back COLD: old',
      'cold boot to ssh in 5 s',
      'stopped by guest in 3 s',
      'cold boot to ssh in 7 s',
    ]);
    await write('vz-stuck00001', ['saved 1 GB', 'came back COLD: the restore failed (y)']);
    const cold = (await vzColdBoots(h)).map((c) => c.sandboxId).sort();
    expect(cold).toEqual(['vz-cold000001', 'vz-stuck00001']);

    await writeFile(
      join(boxes, 'vz-stuck00001', 'helper.exit.json'),
      JSON.stringify({
        pid: 1,
        reason: 'error',
        error: { code: 'vm_limit_exceeded', message: 'two' },
        at: 'x',
        helperVersion: 'h',
      }),
    );
    expect(await vzFailedExits(h)).toEqual([
      { sandboxId: 'vz-stuck00001', error: 'vm_limit_exceeded: two' },
    ]);
  });

  it('counts NAT leases, null when the file cannot be read', async () => {
    const h = await scratch();
    const f = join(h, 'leases');
    await writeFile(f, '{\n\tname=a\n}\n{\n\tname=b\n}\n');
    expect(await natLeaseCount(f)).toBe(2);
    expect(await natLeaseCount(join(h, 'none'))).toBeNull();
  });
});
