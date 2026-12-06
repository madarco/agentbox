import { describe, expect, it } from 'vitest';
import { parseBoxResources } from '@agentbox/core';
import {
  darwinAvailableBytes,
  darwinProcReader,
  meminfoText,
  parseSwapUsage,
  parseVmStat,
  procStatText,
} from '../src/darwin-stats.js';
import { parseMeminfo, parseProcStat, ResourceSampler } from '../src/resource-sampler.js';

// `vm_stat` in a macOS 27.2.1 guest (4 vCPU, 8 GiB; hw.memsize 8589934592).
const VM_STAT = `Mach Virtual Memory Statistics: (page size of 16384 bytes)
Pages free:                                     6171.
Pages active:                                 223199.
Pages inactive:                               220956.
Pages speculative:                              1743.
Pages throttled:                                   0.
Pages wired down:                              63335.
Pages purgeable:                                5541.
"Translation faults":                        2625599.
Pages copy-on-write:                          106845.
Pages zero filled:                           1141358.
Pages reactivated:                             43331.
Pages purged:                                   2278.
File-backed pages:                            222895.
Anonymous pages:                              223003.
Pages stored in compressor:                    27400.
Pages occupied by compressor:                   8194.
Decompressions:                                 8437.
Compressions:                                  53035.
Pageins:                                      241177.
Pageouts:                                        295.
Swapins:                                           0.
Swapouts:                                          0.
`;

const GIB8 = 8589934592;

// The same guest (no swap file yet), and a host that has swapped.
const SWAP_NONE = 'vm.swapusage: total = 0.00M  used = 0.00M  free = 0.00M  (encrypted)\n';
const SWAP_USED = 'vm.swapusage: total = 2048.00M  used = 512.50M  free = 1535.50M  (encrypted)\n';

describe('darwin memory parsers', () => {
  it('reads vm_stat page counts and the page size', () => {
    expect(parseVmStat(VM_STAT)).toEqual({
      pageSize: 16384,
      free: 6171,
      inactive: 220956,
      speculative: 1743,
      wired: 63335,
      purgeable: 5541,
      anonymous: 223003,
      compressor: 8194,
    });
    expect(parseVmStat(null)).toBeNull();
    expect(parseVmStat('Pages free: 12.')).toBeNull();
  });

  it('reads sysctl vm.swapusage in bytes', () => {
    expect(parseSwapUsage(SWAP_NONE)).toEqual({ total: 0, used: 0 });
    expect(parseSwapUsage(SWAP_USED)).toEqual({ total: 2048 * 1048576, used: 512.5 * 1048576 });
    expect(parseSwapUsage('garbage')).toBeNull();
  });

  it('counts available memory as Activity Monitor does', () => {
    const vm = parseVmStat(VM_STAT)!;
    // app (anonymous - purgeable) + wired + compressed = 288991 pages in use.
    expect(darwinAvailableBytes(vm, GIB8)).toBe(GIB8 - 288991 * 16384);
    // Without the anonymous counter: free + inactive + speculative + purgeable.
    expect(darwinAvailableBytes({ ...vm, anonymous: null }, GIB8)).toBe(234411 * 16384);
  });

  it('renders /proc/meminfo that the Linux parser reads back', () => {
    const vm = parseVmStat(VM_STAT)!;
    const mi = parseMeminfo(meminfoText(GIB8, vm, parseSwapUsage(SWAP_USED)));
    expect(mi).toEqual({
      total: 8388608,
      avail: Math.round((GIB8 - 288991 * 16384) / 1024),
      swapTotal: 2097152,
      swapFree: 2097152 - 524800,
    });
  });
});

describe('darwin /proc/stat', () => {
  it('sums os.cpus() times into 10 ms ticks, one line per CPU', () => {
    // os.cpus() times in the same guest.
    const list = [
      { times: { user: 36450, nice: 0, sys: 23010, idle: 66010, irq: 0 } },
      { times: { user: 34850, nice: 0, sys: 19650, idle: 71000, irq: 0 } },
    ];
    const text = procStatText(list);
    expect(text.split('\n')[1]).toBe('cpu0 3645 0 2301 6601 0 0 0 0');
    expect(text.match(/^cpu\d+ /gm)).toHaveLength(2);
    expect(parseProcStat(text)).toEqual({ total: 25097, idle: 13701, iowait: 0, steal: 0 });
  });
});

describe('darwinProcReader in the sampler', () => {
  it('yields CPU, load and memory, and no Linux-only signal', async () => {
    const t = { user0: 1000, idle0: 10_000, idle1: 10_000 };
    let now = 0;
    const read = darwinProcReader({
      cpus: () => [
        { times: { user: t.user0, nice: 0, sys: 0, idle: t.idle0, irq: 0 } },
        { times: { user: 0, nice: 0, sys: 0, idle: t.idle1, irq: 0 } },
      ],
      loadavg: () => [1.5, 0.75, 0.25],
      totalmem: () => GIB8,
      vmStat: async () => VM_STAT,
      swapUsage: async () => SWAP_NONE,
    });
    expect(read('/sys/fs/cgroup/cpu.stat')).toBeNull();
    expect(read('/proc/pressure/cpu')).toBeNull();
    // The memory refresh started with the reader settles before the first sample.
    await new Promise((r) => setTimeout(r, 0));
    const s = new ResourceSampler({
      read,
      now: () => now,
      nproc: () => 2,
      runWorkScore: null,
      runDiskProbe: null,
    });
    s.prime();
    // 15 s on two CPUs: one half busy, the other idle.
    now += 15_000;
    t.user0 += 7_500;
    t.idle0 += 7_500;
    t.idle1 += 15_000;
    const r = s.sample({ tasks: 'idle', agent: 'none' })!;
    expect(r.busy).toBe(25);
    expect(r.cpuMs).toBe(7500);
    expect(r.load).toEqual([1.5, 0.75, 0.25]);
    expect(r.memSrc).toBe('meminfo');
    expect(r.mem).toEqual({
      total: 8192,
      avail: Math.round((GIB8 - 288991 * 16384) / 1048576),
      swapT: 0,
      swapU: 0,
    });
    expect(r.psi).toBeUndefined();
    expect(r.disk).toBeUndefined();
    expect(r.cpuSrc).toBe('nproc');
    expect(parseBoxResources(JSON.parse(JSON.stringify(r)))).toEqual(r);
  });
});
