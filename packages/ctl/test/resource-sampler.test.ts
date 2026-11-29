import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseBoxResources } from '@agentbox/core';
import {
  diskCounters,
  diskSources,
  mountDevice,
  parseBlockStat,
  parseCgroupBytes,
  parseKeyValues,
  parseMeminfo,
  parseCpuMax,
  parseProcStat,
  parsePsi,
  ResourceSampler,
  probeDir,
  runDiskProbeChild,
  type FileReader,
  type SampleContext,
} from '../src/resource-sampler.js';
import { resourceContext } from '../src/status-reporter.js';

const MOUNTINFO_VM = [
  '24 1 8:1 / / rw,relatime shared:1 - ext4 /dev/root rw',
  '30 24 0:26 / /sys/fs/cgroup rw - cgroup2 cgroup2 rw',
  '31 24 8:16 / /workspace rw,relatime - ext4 /dev/vdb rw',
].join('\n');

const MOUNTINFO_OVERLAY = [
  '500 400 0:55 / / rw,relatime - overlay overlay rw,lowerdir=/x',
  '501 500 0:60 / /proc rw - proc proc rw',
].join('\n');

const DISKSTATS = [
  '   7       0 loop0 10 0 100 0 0 0 0 0 0 0 0',
  '   8       0 sda 1000 0 8000 0 500 0 4000 0 0 0 0',
  '   8       1 sda1 900 0 7000 0 400 0 3000 0 0 0 0',
  '   8      16 vdb 200 0 1600 0 100 0 800 0 0 0 0',
  ' 253       0 dm-0 50 0 400 0 50 0 400 0 0 0 0',
].join('\n');

describe('resource sampler parsers', () => {
  it('reads /proc/stat without double counting guest time', () => {
    const s = parseProcStat('cpu  100 5 50 800 20 1 2 3 40 0\ncpu0 1 2 3');
    expect(s).toEqual({ total: 981, idle: 800, iowait: 20, steal: 3 });
    expect(parseProcStat(null)).toBeNull();
  });

  it('turns cpu.max into a CPU count', () => {
    expect(parseCpuMax('200000 100000\n')).toBe(2);
    expect(parseCpuMax('150000 100000')).toBe(1.5);
    expect(parseCpuMax('max 100000')).toBeNull();
    expect(parseCpuMax(null)).toBeNull();
  });

  it('reads PSI avg10 and treats a missing file as absent', () => {
    const text =
      'some avg10=3.51 avg60=29.21 avg300=25.88 total=1\nfull avg10=0.25 avg60=0 avg300=0 total=0\n';
    expect(parsePsi(text)).toEqual([3.51, 0.25]);
    expect(parsePsi(null)).toBeNull();
  });

  it('finds the workspace mount, longest mount point first', () => {
    expect(mountDevice(MOUNTINFO_VM, '/workspace')).toBe('8:16');
    expect(mountDevice(MOUNTINFO_VM, '/workspace/src/a')).toBe('8:16');
    expect(mountDevice(MOUNTINFO_VM, '/home/vscode')).toBe('8:1');
    expect(mountDevice(MOUNTINFO_OVERLAY, '/workspace')).toBe('0:55');
  });

  it('maps the device by major:minor, partitions included', () => {
    expect(diskCounters(DISKSTATS, '8:1')).toEqual({
      dev: 'sda1',
      c: { rOps: 900, rSect: 7000, wOps: 400, wSect: 3000 },
    });
  });

  it('falls back to whole-disk totals on an overlay', () => {
    // sda + vdb; never the partition, loop or device-mapper rows.
    expect(diskCounters(DISKSTATS, '0:55')).toEqual({
      dev: null,
      c: { rOps: 1200, rSect: 9600, wOps: 600, wSect: 4800 },
    });
  });
});

describe('disk sources and meminfo', () => {
  it('reads the mapped device from its own stat file', () => {
    expect(diskSources(DISKSTATS, '8:1')).toEqual({
      dev: 'sda1',
      paths: ['/sys/dev/block/8:1/stat'],
    });
  });

  it('sums every whole disk when the workspace device has no row', () => {
    expect(diskSources(DISKSTATS, '0:55')).toEqual({
      dev: null,
      paths: ['/sys/block/sda/stat', '/sys/block/vdb/stat'],
    });
  });

  it('parses a block stat line', () => {
    expect(
      parseBlockStat('   15470  6281 1238095  6378 14865 131281 7174286 50553 0 8551 57117\n'),
    ).toEqual({
      rOps: 15470,
      rSect: 1238095,
      wOps: 14865,
      wSect: 7174286,
    });
  });

  it('pulls the four meminfo keys', () => {
    const text =
      'MemTotal:        7937200 kB\nMemFree: 1 kB\nMemAvailable:    5088464 kB\nSwapCached: 0 kB\nSwapTotal:       7937020 kB\nSwapFree:        7936508 kB\n';
    expect(parseMeminfo(text)).toEqual({
      total: 7937200,
      avail: 5088464,
      swapTotal: 7937020,
      swapFree: 7936508,
    });
    expect(parseMeminfo('')).toBeNull();
  });
});

describe('resourceContext', () => {
  it('passes the supervisor state through and reports whether an agent is working', () => {
    const entry = (state: string, sessionRunning = true) =>
      ({ state, updatedAt: null, sessionRunning }) as never;
    expect(resourceContext('boot', {})).toEqual({ tasks: 'boot', agent: 'none' });
    expect(resourceContext('idle', { claude: entry('idle', false) }).agent).toBe('none');
    expect(resourceContext('idle', { claude: entry('idle') }).agent).toBe('idle');
    expect(resourceContext('failed', { claude: entry('working') }).agent).toBe('working');
  });
});

describe('cgroup memory parsers', () => {
  it('reads memory.max, treating max as no limit', () => {
    expect(parseCgroupBytes('2147483648\n')).toBe(2147483648);
    expect(parseCgroupBytes('max\n')).toBeNull();
    expect(parseCgroupBytes(null)).toBeNull();
  });

  it('reads memory.stat keys by whole name', () => {
    const stat = parseKeyValues('anon 100\nactive_file 5\ninactive_file 300\nfile 900\n');
    expect(stat.get('inactive_file')).toBe(300);
    expect(stat.get('file')).toBe(900);
  });
});

/** A fake /proc whose counters the test advances. */
function fakeProc() {
  const state = {
    stat: [1000, 0, 500, 8000, 100, 0, 0, 0],
    usage: 10_000_000,
    periods: 100,
    thr: 5,
    thrUs: 1_000_000,
    disk: { rOps: 100, rSect: 1000, wOps: 50, wSect: 2000 },
    cpuMax: '200000 100000',
    psi: true,
    fail: new Set<string>(),
    /** null = no cgroup memory limit (`max`). */
    memMax: null as number | null,
    memCurrent: 1536 * 1048576,
    inactiveFile: 512 * 1048576,
  };
  const read: FileReader = (path) => {
    if (state.fail.has(path)) return null;
    switch (path) {
      case '/proc/stat':
        return `cpu  ${state.stat.join(' ')} 0 0\n`;
      case '/sys/fs/cgroup/cpu.stat':
        return `usage_usec ${state.usage}\nnr_periods ${state.periods}\nnr_throttled ${state.thr}\nthrottled_usec ${state.thrUs}\n`;
      case '/sys/fs/cgroup/cpu.max':
        return state.cpuMax;
      case '/sys/fs/cgroup/memory.max':
        return state.memMax === null ? 'max\n' : `${state.memMax}\n`;
      case '/sys/fs/cgroup/memory.current':
        return `${state.memCurrent}\n`;
      case '/sys/fs/cgroup/memory.stat':
        return `anon 1\ninactive_file ${state.inactiveFile}\n`;
      case '/sys/fs/cgroup/memory.swap.max':
        return 'max\n';
      case '/sys/fs/cgroup/memory.swap.current':
        return `${64 * 1048576}\n`;
      case '/proc/self/mountinfo':
        return MOUNTINFO_VM;
      case '/proc/diskstats': {
        const d = state.disk;
        return `   8      16 vdb ${d.rOps} 0 ${d.rSect} 0 ${d.wOps} 0 ${d.wSect} 0 0 0 0\n`;
      }
      case '/sys/dev/block/8:16/stat': {
        const d = state.disk;
        return `${d.rOps} 0 ${d.rSect} 0 ${d.wOps} 0 ${d.wSect} 0 0 0 0\n`;
      }
      case '/proc/loadavg':
        return '0.50 0.40 0.30 1/200 999\n';
      case '/proc/meminfo':
        return 'MemTotal: 4194304 kB\nMemAvailable: 2097152 kB\nSwapTotal: 1048576 kB\nSwapFree: 524288 kB\n';
      default:
        if (path.startsWith('/proc/pressure/')) {
          return state.psi
            ? 'some avg10=1.00 avg60=0 avg300=0 total=1\nfull avg10=0.50 avg60=0 avg300=0 total=1\n'
            : null;
        }
        return null;
    }
  };
  return { state, read };
}

describe('ResourceSampler', () => {
  const ctx = { tasks: 'idle', agent: 'none' } as const;

  it('reports deltas over the window and caches until the next one', () => {
    let now = 1_000_000;
    const { state, read } = fakeProc();
    const s = new ResourceSampler({
      read,
      now: () => now,
      nproc: () => 48,
      runWorkScore: null,
      runDiskProbe: null,
    });
    s.prime();
    expect(s.sample(ctx)).toBeNull();

    now += 15_000;
    // 15 s on 2 quota CPUs; /proc/stat sees the host: 300 busy, 600 idle, 100 iowait.
    state.stat = [1200, 0, 600, 8600, 200, 0, 0, 0];
    state.usage += 7_500_000; // 7.5 CPU-s in 15 s = 50% of one CPU
    state.periods += 150;
    state.thr += 3;
    state.thrUs += 250_000;
    state.disk = { rOps: 110, rSect: 1200, wOps: 70, wSect: 2400 };
    const r = s.sample(ctx)!;
    expect(r).toMatchObject({
      v: 1,
      t: now,
      dt: 15_000,
      cpus: 2,
      cpuSrc: 'quota',
      busy: 30,
      steal: 0,
      iow: 10,
      use: 50,
      cpuMs: 7500,
      periods: 150,
      thr: 3,
      thrMs: 250,
      psi: { cpu: [1, 0.5], io: [1, 0.5], mem: [1, 0.5] },
      disk: { dev: 'vdb', rB: 200 * 512, wB: 400 * 512, rOps: 10, wOps: 20 },
      load: [0.5, 0.4, 0.3],
      mem: { total: 4096, avail: 2048, swapT: 1024, swapU: 512 },
      memSrc: 'meminfo',
      st: { tasks: 'idle', agent: 'none' },
    });
    // What the hub accepts is exactly what was sent.
    expect(parseBoxResources(JSON.parse(JSON.stringify(r)))).toEqual(r);

    now += 3_000;
    expect(s.sample(ctx)).toBe(r);
  });

  it('falls back to nproc and drops PSI where the kernel has none', () => {
    let now = 0;
    const { state, read } = fakeProc();
    state.cpuMax = 'max 100000';
    state.psi = false;
    const s = new ResourceSampler({
      read,
      now: () => now,
      nproc: () => 4,
      runWorkScore: null,
      runDiskProbe: null,
    });
    s.prime();
    now += 15_000;
    state.stat[0]! += 100;
    const r = s.sample(ctx)!;
    expect(r.cpus).toBe(4);
    expect(r.cpuSrc).toBe('nproc');
    expect(r.psi).toBeUndefined();
  });

  it('reads memory from the cgroup when memory.max is set', () => {
    let now = 0;
    const { state, read } = fakeProc();
    state.memMax = 2048 * 1048576;
    const s = new ResourceSampler({ read, now: () => now, runWorkScore: null, runDiskProbe: null });
    s.prime();
    now += 15_000;
    state.stat[0]! += 100;
    const r = s.sample(ctx)!;
    // used = current 1536 - inactive_file 512 = 1024 of a 2048 limit; swap capped by
    // the host's 1024 MiB (memory.swap.max is `max`), 64 MiB used.
    expect(r.memSrc).toBe('cgroup');
    expect(r.mem).toEqual({ total: 2048, avail: 1024, swapT: 1024, swapU: 64 });
  });

  it('caps a cgroup memory limit at the machine RAM', () => {
    let now = 0;
    const { state, read } = fakeProc();
    state.memMax = 64 * 1024 * 1048576; // 64 GiB on a 4 GiB machine
    const s = new ResourceSampler({ read, now: () => now, runWorkScore: null, runDiskProbe: null });
    s.prime();
    now += 15_000;
    state.stat[0]! += 100;
    expect(s.sample(ctx)!.mem).toMatchObject({ total: 4096, avail: 3072 });
  });

  it('emits nothing for a window that spans a pause, then starts over', () => {
    let now = 0;
    const { state, read } = fakeProc();
    const s = new ResourceSampler({ read, now: () => now, runWorkScore: null, runDiskProbe: null });
    s.prime();
    now += 15_000;
    state.stat[0]! += 100;
    expect(s.sample(ctx)).not.toBeNull();
    // Paused for an hour.
    now += 3_600_000;
    state.stat[0]! += 100;
    expect(s.sample(ctx)).toBeNull();
    now += 15_000;
    state.stat[0]! += 100;
    expect(s.sample(ctx)?.dt).toBe(15_000);
  });

  it('retries a file that failed once, within a minute', () => {
    let now = 0;
    const { state, read } = fakeProc();
    const s = new ResourceSampler({ read, now: () => now, runWorkScore: null, runDiskProbe: null });
    s.prime();
    state.fail.add('/proc/stat');
    now += 15_000;
    state.stat[0]! += 100;
    const stale = s.sample(ctx);
    expect(stale).toBeNull();
    state.fail.clear();
    // Skipped until the minute refresh, then read again.
    now += 15_000;
    s.sample(ctx);
    now += 60_000;
    state.stat[0]! += 100;
    s.sample(ctx);
    now += 15_000;
    state.stat[0]! += 100;
    const r = s.sample(ctx);
    expect(r?.t).toBe(now);
  });

  it('runs the work score once idle, and carries it on later samples', async () => {
    let now = 0;
    const { state, read } = fakeProc();
    let runs = 0;
    const s = new ResourceSampler({
      read,
      now: () => now,
      runWorkScore: () => {
        runs++;
        return Promise.resolve(250);
      },
      runDiskProbe: null,
      workScoreDelayMs: 0,
    });
    s.prime();
    now += 15_000;
    state.stat[0]! += 10;
    // Booting: no score.
    s.sample({ tasks: 'boot', agent: 'none' });
    expect(runs).toBe(0);
    now += 15_000;
    state.stat[0]! += 10;
    // A crash-looping service: no score.
    s.sample({ tasks: 'failed', agent: 'none', serviceTrouble: true });
    expect(runs).toBe(0);
    now += 15_000;
    state.stat[0]! += 10;
    // A failed task leaves the box quiet: the score runs (the CPU gate still applies).
    s.sample({ tasks: 'failed', agent: 'none' });
    expect(runs).toBe(1);
    await new Promise((r) => setImmediate(r));
    now += 15_000;
    state.stat[0]! += 10;
    const r = s.sample(ctx)!;
    expect(r.work).toEqual({ s: 1024, ms: 250, at: expect.any(Number) });
    // The window the score ran in is marked.
    expect(r.st.score).toBe(true);
    expect(runs).toBe(1);
  });

  it('runs the disk probe after the score, never beside it, and carries it', async () => {
    let now = 0;
    const { state, read } = fakeProc();
    let score: (ms: number) => void = () => undefined;
    let probes = 0;
    const s = new ResourceSampler({
      read,
      now: () => now,
      runWorkScore: () => new Promise<number>((r) => (score = r)),
      runDiskProbe: () => {
        probes++;
        return Promise.resolve({ w: 123.456, r: 456.7 });
      },
      workScoreDelayMs: 0,
    });
    const tick = (): ReturnType<ResourceSampler['sample']> => {
      now += 15_000;
      state.stat[0]! += 10;
      return s.sample(ctx);
    };
    s.prime();
    tick(); // the score starts
    tick(); // still running: no probe beside it
    expect(probes).toBe(0);
    score(250);
    await new Promise((r) => setImmediate(r));
    tick(); // the score is done: the probe runs
    expect(probes).toBe(1);
    await new Promise((r) => setImmediate(r));
    const r = tick()!;
    expect(r.io).toEqual({ w: 123.5, r: 456.7, at: expect.any(Number) });
    // The hub's parser keeps it, and drops a malformed one.
    expect(parseBoxResources(JSON.parse(JSON.stringify(r)))?.io).toEqual(r.io);
    expect(parseBoxResources({ ...r, io: { w: 'fast', at: 1 } })?.io).toBeUndefined();
    expect(r.work?.s).toBe(1024);
    tick();
    expect(probes).toBe(1); // at most hourly
  });

  it('probes the disk once per boot, again only after the score moved a lot, and aborts for the agent', async () => {
    let now = 0;
    const { state, read } = fakeProc();
    let scoreMs = 250;
    const scores: Array<(ms: number) => void> = [];
    const probes: AbortSignal[] = [];
    let finish: (() => void) | null = null;
    const s = new ResourceSampler({
      read,
      now: () => now,
      runWorkScore: () => new Promise<number>((r) => scores.push(r)),
      runDiskProbe: (signal) => {
        probes.push(signal);
        return new Promise((resolve, reject) => {
          finish = () => resolve({ w: 500 });
          signal.addEventListener('abort', () => reject(new Error('aborted')));
        });
      },
      workScoreDelayMs: 0,
      workScoreEveryMs: 3_600_000,
    });
    const settle = () => new Promise((r) => setImmediate(r));
    const tick = (c: SampleContext = ctx) => {
      now += 15_000;
      state.stat[0]! += 10;
      return s.sample(c);
    };
    s.prime();
    tick();
    scores.at(-1)!(scoreMs);
    await settle();
    tick(); // the probe starts
    expect(probes).toHaveLength(1);
    // The agent starts working: the probe is killed, and owed again.
    tick({ tasks: 'idle', agent: 'working' });
    expect(probes[0]!.aborted).toBe(true);
    await settle();
    tick();
    expect(probes).toHaveLength(1); // backs off: no new 64 MiB write in the next quiet gap
    for (let i = 0; i < 60; i++) tick(); // 15 minutes
    expect(probes).toHaveLength(2);
    finish!();
    await settle();
    expect(tick()!.io?.w).toBe(500);
    // An hour later the score re-runs: the same score, no new probe.
    const hour = () => {
      for (let i = 0; i < 240; i++) tick();
    };
    hour();
    scores.at(-1)!(scoreMs);
    await settle();
    tick();
    tick();
    expect(probes).toHaveLength(2);
    // The next hour it moves by more than 20% (other hardware): one more probe.
    scoreMs = 125;
    hour();
    scores.at(-1)!(scoreMs);
    await settle();
    tick();
    expect(probes).toHaveLength(3);
  });

  it('never writes the probe file into the workspace', () => {
    expect(probeDir('/nonexistent-workspace')).toBeNull();
    // A workspace on its own filesystem (a tmpfs) has no scratch directory beside it.
    const dir = probeDir('/proc');
    expect(dir === null || dir !== '/proc').toBe(true);
  });

  it('the real disk probe writes and reads 64 MiB and leaves no file behind', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'disk-probe-'));
    try {
      const r = await runDiskProbeChild(dir);
      expect(r.w).toBeGreaterThan(0);
      // tmpfs refuses O_DIRECT; a disk-backed temp dir reads.
      if (r.r !== undefined) expect(r.r).toBeGreaterThan(0);
      expect(readdirSync(dir)).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it('reads the real /proc in well under a millisecond per sample', () => {
    let now = 0;
    const s = new ResourceSampler({
      now: () => now,
      runWorkScore: null,
      runDiskProbe: null,
      minIntervalMs: 0,
    });
    s.prime();
    const costs: number[] = [];
    for (let i = 0; i < 50; i++) {
      now += 15_000;
      const r = s.sample(ctx);
      if (r) costs.push(r.costUs);
    }
    if (costs.length === 0) return; // not Linux
    costs.sort((a, b) => a - b);
    const median = costs[Math.floor(costs.length / 2)]!;
    console.log(`resource sample cost: median ${median} us, max ${costs.at(-1)} us`);
    expect(median).toBeLessThan(1000);
  });
});
