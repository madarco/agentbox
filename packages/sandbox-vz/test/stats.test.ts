import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { isProcessAlive, spawnHelper } from '../src/helper-client.js';
import { vzBoxDir } from '../src/paths.js';
import { vzBoxStats } from '../src/stats.js';
import { writeFakeBinary } from './fake-helper.js';

const ID = 'vzo-stat123';
const MIB = 1024 ** 2;
let home: string;
const spawned: number[] = [];

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'vzs-'));
  const box = vzBoxDir(ID, home);
  await mkdir(box, { recursive: true });
  await writeFile(
    join(box, 'vm.json'),
    JSON.stringify({
      version: 1,
      kind: 'linux',
      cpus: 4,
      memoryMiB: 8192,
      disks: [{ path: 'disk.raw' }, { path: 'seed.iso', readOnly: true }],
    }),
  );
  await writeFile(join(box, 'disk.raw'), Buffer.alloc(64 * 1024, 1));
});

afterEach(async () => {
  for (const pid of spawned.splice(0)) {
    if (isProcessAlive(pid)) process.kill(pid, 'SIGKILL');
  }
  await rm(home, { recursive: true, force: true });
});

describe('vzBoxStats (fake binary, no VM)', () => {
  it('a stopped box: disk and limits from the box dir, no memory or cpu', async () => {
    const s = await vzBoxStats(ID, 'vz-omarchy', { home, cpuOf: () => Promise.resolve(1) });
    expect(s.live).toBe(false);
    expect(s.limits.cpus).toBe(4);
    expect(s.memLimitBytes).toBe(8192 * MIB);
    expect(s.memUsedBytes).toBeNull();
    expect(s.cpuPercent).toBeNull();
    expect(s.diskUsedBytes).toBeGreaterThanOrEqual(64 * 1024);
  });

  it('a running box: memory as counted, cpu of the VM process', async () => {
    const box = vzBoxDir(ID, home);
    const bin = await writeFakeBinary(box, 'ok');
    const c = await spawnHelper({ binary: bin, boxDir: box, readyTimeoutMs: 5_000 });
    spawned.push(c.pid);
    const s = await vzBoxStats(ID, 'vz-omarchy', {
      home,
      cpuOf: (pid) => Promise.resolve(pid === c.pid ? 42.5 : null),
    });
    expect(s.live).toBe(true);
    expect(s.source).toBe('vz-omarchy');
    expect(s.memUsedBytes).toBe(3710 * MIB);
    expect(s.memPercent).toBeCloseTo((3710 / 8192) * 100);
    expect(s.cpuPercent).toBe(42.5);
    expect(s.pids).toBeNull();
  });
});
