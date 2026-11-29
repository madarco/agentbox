import { describe, expect, it } from 'vitest';
import { parseBoxResources } from '@agentbox/core';
import {
  diskCounters,
  diskSources,
  mountDevice,
  parseBlockStat,
  parseMeminfo,
  parseCpuMax,
  parseProcStat,
  parsePsi,
  ResourceSampler,
  type FileReader,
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
  it('reports boot while a task or a service is still coming up', () => {
    expect(resourceContext([], [{ state: 'running' }], {}).tasks).toBe('boot');
    expect(resourceContext([{ state: 'starting' }], [{ state: 'done' }], {}).tasks).toBe('boot');
    expect(resourceContext([{ state: 'ready' }], [{ state: 'done' }], {}).tasks).toBe('idle');
    expect(resourceContext([], [{ state: 'failed' }], {}).tasks).toBe('failed');
    expect(resourceContext([{ state: 'backoff' }], [{ state: 'done' }], {}).tasks).toBe('failed');
  });

  it('reports whether an agent is working', () => {
    const entry = (state: string, sessionRunning = true) =>
      ({ state, updatedAt: null, sessionRunning }) as never;
    expect(resourceContext([], [], {}).agent).toBe('none');
    expect(resourceContext([], [], { claude: entry('idle', false) }).agent).toBe('none');
    expect(resourceContext([], [], { claude: entry('idle') }).agent).toBe('idle');
    expect(resourceContext([], [], { claude: entry('working') }).agent).toBe('working');
  });
});

/** A fake /proc whose counters the test advances. */
function fakeProc() {
  const state = {
    stat: [1000, 0, 500, 8000, 100, 0, 0, 0],
    usage: 10_000_000,
    thr: 5,
    thrUs: 1_000_000,
    disk: { rOps: 100, rSect: 1000, wOps: 50, wSect: 2000 },
    cpuMax: '200000 100000',
    psi: true,
    fail: new Set<string>(),
  };
  const read: FileReader = (path) => {
    if (state.fail.has(path)) return null;
    switch (path) {
      case '/proc/stat':
        return `cpu  ${state.stat.join(' ')} 0 0\n`;
      case '/sys/fs/cgroup/cpu.stat':
        return `usage_usec ${state.usage}\nnr_throttled ${state.thr}\nthrottled_usec ${state.thrUs}\n`;
      case '/sys/fs/cgroup/cpu.max':
        return state.cpuMax;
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
    const s = new ResourceSampler({ read, now: () => now, nproc: () => 48, runWorkScore: null });
    s.prime();
    expect(s.sample(ctx)).toBeNull();

    now += 15_000;
    // 15 s on 2 quota CPUs; /proc/stat sees the host: 300 busy, 600 idle, 100 iowait.
    state.stat = [1200, 0, 600, 8600, 200, 0, 0, 0];
    state.usage += 7_500_000; // 7.5 CPU-s in 15 s = 50% of one CPU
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
      thr: 3,
      thrMs: 250,
      psi: { cpu: [1, 0.5], io: [1, 0.5], mem: [1, 0.5] },
      disk: { dev: 'vdb', rB: 200 * 512, wB: 400 * 512, rOps: 10, wOps: 20 },
      load: [0.5, 0.4, 0.3],
      mem: { total: 4096, avail: 2048, swapT: 1024, swapU: 512 },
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
    const s = new ResourceSampler({ read, now: () => now, nproc: () => 4, runWorkScore: null });
    s.prime();
    now += 15_000;
    state.stat[0]! += 100;
    const r = s.sample(ctx)!;
    expect(r.cpus).toBe(4);
    expect(r.cpuSrc).toBe('nproc');
    expect(r.psi).toBeUndefined();
  });

  it('retries a file that failed once, within a minute', () => {
    let now = 0;
    const { state, read } = fakeProc();
    const s = new ResourceSampler({ read, now: () => now, runWorkScore: null });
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
    s.sample(ctx);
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

  it('reads the real /proc in well under a millisecond per sample', () => {
    let now = 0;
    const s = new ResourceSampler({ now: () => now, runWorkScore: null, minIntervalMs: 0 });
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
