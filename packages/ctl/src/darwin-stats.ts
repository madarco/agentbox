// macOS has no /proc. The resource sampler reads three of its files, so on a
// darwin box (vz-macos) this answers those three, in their Linux format, from
// what macOS offers: `os.cpus()` for /proc/stat, `os.loadavg()` for
// /proc/loadavg, and `vm_stat` + `sysctl vm.swapusage` for /proc/meminfo. Every
// other path (cgroups, PSI, diskstats, mountinfo) reads as absent, which the
// sampler already treats as "this box has no such signal".
import { execFile } from 'node:child_process';
import { cpus, loadavg, totalmem, type CpuInfo } from 'node:os';
import type { FileReader } from './resource-sampler.js';

/** The `vm_stat` counters a memory figure needs, in pages, plus the page size. */
export interface VmStat {
  pageSize: number;
  free: number;
  inactive: number;
  speculative: number;
  wired: number;
  purgeable: number;
  /** `Anonymous pages`; null on a macOS that does not print it. */
  anonymous: number | null;
  /** `Pages occupied by compressor`. */
  compressor: number;
}

export function parseVmStat(text: string | null): VmStat | null {
  if (!text) return null;
  const size = /page size of (\d+) bytes/.exec(text);
  if (!size) return null;
  const pages = (label: string): number | null => {
    const m = new RegExp(`^"?${label}"?:\\s+(\\d+)\\.?\\s*$`, 'm').exec(text);
    return m ? Number(m[1]) : null;
  };
  const free = pages('Pages free');
  if (free === null) return null;
  return {
    pageSize: Number(size[1]),
    free,
    inactive: pages('Pages inactive') ?? 0,
    speculative: pages('Pages speculative') ?? 0,
    wired: pages('Pages wired down') ?? 0,
    purgeable: pages('Pages purgeable') ?? 0,
    anonymous: pages('Anonymous pages'),
    compressor: pages('Pages occupied by compressor') ?? 0,
  };
}

const UNIT: Record<string, number> = { K: 1024, M: 1024 ** 2, G: 1024 ** 3, T: 1024 ** 4 };

/** `vm.swapusage: total = 2048.00M  used = 1.25M  free = 2046.75M  (encrypted)`, in bytes. */
export function parseSwapUsage(text: string | null): { total: number; used: number } | null {
  if (!text) return null;
  const field = (name: string): number | null => {
    const m = new RegExp(`${name} = ([\\d.]+)([KMGT])`).exec(text);
    return m ? Number(m[1]) * UNIT[m[2]!]! : null;
  };
  const total = field('total');
  const used = field('used');
  return total === null || used === null ? null : { total, used };
}

/**
 * Bytes available without swapping, as Activity Monitor counts it: everything
 * but app memory (anonymous minus purgeable), wired and compressed pages. A
 * macOS without the anonymous counter falls back to free + inactive +
 * speculative + purgeable.
 */
export function darwinAvailableBytes(vm: VmStat, totalBytes: number): number {
  const page = vm.pageSize;
  if (vm.anonymous !== null) {
    const used = (Math.max(0, vm.anonymous - vm.purgeable) + vm.wired + vm.compressor) * page;
    return Math.max(0, totalBytes - used);
  }
  return Math.min(totalBytes, (vm.free + vm.inactive + vm.speculative + vm.purgeable) * page);
}

/** `/proc/meminfo` lines (kB) for the keys `parseMeminfo` reads. */
export function meminfoText(
  totalBytes: number,
  vm: VmStat,
  swap: { total: number; used: number } | null,
): string {
  const kb = (b: number): number => Math.round(b / 1024);
  const swapT = swap?.total ?? 0;
  const swapU = Math.min(swap?.used ?? 0, swapT);
  return [
    `MemTotal: ${String(kb(totalBytes))} kB`,
    `MemAvailable: ${String(kb(darwinAvailableBytes(vm, totalBytes)))} kB`,
    `SwapTotal: ${String(kb(swapT))} kB`,
    `SwapFree: ${String(kb(swapT - swapU))} kB`,
    '',
  ].join('\n');
}

/**
 * `/proc/stat` from `os.cpus()` times (ms): the aggregate `cpu` line and one
 * `cpuN` line per CPU, in 10 ms ticks (USER_HZ 100). macOS reports no iowait
 * or steal, so those columns are 0.
 */
export function procStatText(list: readonly Pick<CpuInfo, 'times'>[]): string {
  const tick = (ms: number): number => Math.round(ms / 10);
  const line = (name: string, t: CpuInfo['times']): string =>
    [name, tick(t.user), tick(t.nice), tick(t.sys), tick(t.idle), 0, tick(t.irq), 0, 0].join(' ');
  const sum = { user: 0, nice: 0, sys: 0, idle: 0, irq: 0 };
  for (const c of list) {
    sum.user += c.times.user;
    sum.nice += c.times.nice;
    sum.sys += c.times.sys;
    sum.idle += c.times.idle;
    sum.irq += c.times.irq;
  }
  return [line('cpu ', sum), ...list.map((c, i) => line(`cpu${String(i)}`, c.times)), ''].join(
    '\n',
  );
}

function execText(cmd: string, args: string[]): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(cmd, args, { encoding: 'utf8', timeout: 5000 }, (err, stdout) => {
      resolve(err ? null : stdout);
    });
  });
}

export interface DarwinReaderOptions {
  cpus?: () => readonly Pick<CpuInfo, 'times'>[];
  loadavg?: () => number[];
  totalmem?: () => number;
  vmStat?: () => Promise<string | null>;
  swapUsage?: () => Promise<string | null>;
}

/**
 * The sampler's {@link FileReader} on darwin. Memory comes from two child
 * processes, so it is refreshed in the background and each read answers the
 * last result (one sample period old at most): the sampler reads synchronously
 * and must never block the daemon on a fork.
 */
export function darwinProcReader(opts: DarwinReaderOptions = {}): FileReader {
  const readCpus = opts.cpus ?? cpus;
  const readLoad = opts.loadavg ?? loadavg;
  const readTotal = opts.totalmem ?? totalmem;
  const vmStat = opts.vmStat ?? (() => execText('vm_stat', []));
  const swapUsage = opts.swapUsage ?? (() => execText('sysctl', ['vm.swapusage']));
  let meminfo: string | null = null;
  let refreshing = false;
  const refresh = (): void => {
    if (refreshing) return;
    refreshing = true;
    void Promise.all([vmStat(), swapUsage()])
      .then(([vm, swap]) => {
        const parsed = parseVmStat(vm);
        if (parsed) meminfo = meminfoText(readTotal(), parsed, parseSwapUsage(swap));
      })
      .catch(() => {
        // Keep the last figure; the next read tries again.
      })
      .finally(() => {
        refreshing = false;
      });
  };
  // Started now, so the first sample (one period after the daemon starts) has it.
  refresh();
  return (path) => {
    switch (path) {
      case '/proc/stat':
        return procStatText(readCpus());
      case '/proc/loadavg': {
        const [a = 0, b = 0, c = 0] = readLoad();
        return `${a.toFixed(2)} ${b.toFixed(2)} ${c.toFixed(2)} 0/0 0\n`;
      }
      case '/proc/meminfo':
        refresh();
        return meminfo;
      default:
        return null;
    }
  };
}
