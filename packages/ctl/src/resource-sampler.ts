// The in-box resource sampler (docs/sandbox-benchmark-plan.md, Phase 2). Reads
// the Phase 0 signals as deltas between samples and hands the status reporter a
// compact `resources` object for `box-status`. The files are kernel-generated
// and tiny, so they are read synchronously; the work score is the one expensive
// probe and runs in a niced child process, never on the 15 s cadence.
import { spawn } from 'node:child_process';
import {
  accessSync,
  closeSync,
  constants,
  existsSync,
  openSync,
  readFileSync,
  readSync,
  statSync,
  unlinkSync,
} from 'node:fs';
import { availableParallelism, homedir, setPriority, tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  BOX_RESOURCES_VERSION,
  MAX_SAMPLE_WINDOW_MS,
  type BoxResources,
  type DiskProbe,
  type PsiPair,
  type ResourceAgentState,
  type ResourceTaskState,
  type WorkScore,
} from '@agentbox/core';
import { darwinProcReader } from './darwin-stats.js';

/** Reads a file as text, or null when it is missing or unreadable. */
export type FileReader = (path: string) => string | null;

const readText: FileReader = (path) => {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return null;
  }
};

/**
 * Keeps each file open and re-reads it with `pread` at offset 0, which makes
 * the kernel regenerate a proc/cgroup file without an open/fstat/close per read:
 * half the cost of `readFileSync` (about 100 vs 200 us for the whole sample).
 * A file bigger than the buffer falls back to a plain read. A failed read
 * closes the descriptor, so the next one reopens the file.
 */
export function procReader(): FileReader {
  const fds = new Map<string, number>();
  const buf = Buffer.alloc(64 * 1024);
  return (path) => {
    let fd = fds.get(path);
    try {
      if (fd === undefined) {
        fd = openSync(path, 'r');
        fds.set(path, fd);
      }
      const n = readSync(fd, buf, 0, buf.length, 0);
      return n < buf.length ? buf.toString('utf8', 0, n) : readText(path);
    } catch {
      if (fd !== undefined) {
        fds.delete(path);
        try {
          closeSync(fd);
        } catch {
          // already gone
        }
      }
      return null;
    }
  };
}

const CGROUP = '/sys/fs/cgroup';
const SECTOR = 512;
/** `/proc/stat` jiffies are USER_HZ, 100 on every Linux build we ship to. */
const USER_HZ = 100;

interface ProcStat {
  total: number;
  idle: number;
  iowait: number;
  steal: number;
}

interface DiskCounters {
  rOps: number;
  rSect: number;
  wOps: number;
  wSect: number;
}

interface Raw {
  at: number;
  stat: ProcStat | null;
  usageUs: number | null;
  nrPeriods: number | null;
  nrThrottled: number | null;
  throttledUs: number | null;
  disk: DiskCounters | null;
}

export function parseProcStat(text: string | null): ProcStat | null {
  const line = text?.split('\n', 1)[0];
  if (!line?.startsWith('cpu ')) return null;
  const f = line.trim().split(/\s+/).slice(1).map(Number);
  // user nice system idle iowait irq softirq steal guest guest_nice. guest time
  // is already counted inside user/nice, so it is left out of the total.
  const [user = 0, nice = 0, system = 0, idle = 0, iowait = 0, irq = 0, softirq = 0, steal = 0] = f;
  return {
    total: user + nice + system + idle + iowait + irq + softirq + steal,
    idle,
    iowait,
    steal,
  };
}

/** `key value` lines (cgroup `cpu.stat`, `/proc/meminfo` with its `kB`). */
export function parseKeyValues(text: string | null): Map<string, number> {
  const out = new Map<string, number>();
  for (const line of text?.split('\n') ?? []) {
    const m = /^([\w().]+):?\s+(\d+)/.exec(line);
    if (m) out.set(m[1]!, Number(m[2]));
  }
  return out;
}

/** cgroup `cpu.max` (`<quota> <period>` or `max <period>`) as a CPU count, or null. */
export function parseCpuMax(text: string | null): number | null {
  const [quota, period] = text?.trim().split(/\s+/) ?? [];
  const q = Number(quota);
  const p = Number(period);
  if (!quota || quota === 'max' || !Number.isFinite(q) || !Number.isFinite(p) || p <= 0) {
    return null;
  }
  return Math.round((q / p) * 100) / 100;
}

/** `/proc/pressure/<x>` avg10 as `[some, full]`; null when the file is absent. */
const PSI_SOME = /^some avg10=([\d.]+)/m;
const PSI_FULL = /^full avg10=([\d.]+)/m;

export function parsePsi(text: string | null): PsiPair | null {
  if (!text) return null;
  const some = PSI_SOME.exec(text);
  const full = PSI_FULL.exec(text);
  return [some ? Number(some[1]) : 0, full ? Number(full[1]) : 0];
}

/**
 * The `major:minor` of the mount that holds `path`: the longest mount point
 * that covers it. Mount points in mountinfo escape spaces as `\040`.
 */
export function mountDevice(mountinfo: string | null, path: string): string | null {
  let best: { point: string; dev: string } | null = null;
  for (const line of mountinfo?.split('\n') ?? []) {
    const f = line.split(' ');
    const dev = f[2];
    const point = f[4]?.replace(/\\040/g, ' ');
    if (!dev || !point) continue;
    const covers = point === '/' || path === point || path.startsWith(`${point}/`);
    if (covers && (!best || point.length >= best.point.length)) best = { point, dev };
  }
  return best?.dev ?? null;
}

/** A whole disk, not a partition, loop, ram or device-mapper node. */
const WHOLE_DISK = /^(?:[sv]d[a-z]+|xvd[a-z]+|nvme\d+n\d+|mmcblk\d+)$/;

/**
 * The workspace device's counters, matched by `major:minor`; when it has no row
 * (an overlay, tmpfs or virtiofs root has major 0) the sum of the whole disks,
 * named `null`.
 */
export function diskCounters(
  diskstats: string | null,
  devId: string | null,
): { dev: string | null; c: DiskCounters } | null {
  if (!diskstats) return null;
  const rows = diskstats
    .split('\n')
    .map((l) => l.trim().split(/\s+/))
    .filter((f) => f.length >= 10);
  const counters = (f: string[]): DiskCounters => ({
    rOps: Number(f[3]),
    rSect: Number(f[5]),
    wOps: Number(f[7]),
    wSect: Number(f[9]),
  });
  if (devId) {
    const [maj, min] = devId.split(':');
    const row = maj !== '0' ? rows.find((f) => f[0] === maj && f[1] === min) : undefined;
    if (row) return { dev: row[2]!, c: counters(row) };
  }
  const sum: DiskCounters = { rOps: 0, rSect: 0, wOps: 0, wSect: 0 };
  for (const f of rows) {
    if (!WHOLE_DISK.test(f[2]!)) continue;
    const c = counters(f);
    sum.rOps += c.rOps;
    sum.rSect += c.rSect;
    sum.wOps += c.wOps;
    sum.wSect += c.wSect;
  }
  return { dev: null, c: sum };
}

/** The block devices whose `/sys/.../stat` a sample sums: the workspace's, or every whole disk. */
export interface DiskSources {
  dev: string | null;
  paths: string[];
}

/**
 * Resolve once, from `/proc/diskstats`, which per-device `stat` files carry the
 * workspace's counters: one line each, a fraction of the cost of re-reading
 * and splitting the whole table (every loop device included) every sample.
 */
export function diskSources(diskstats: string | null, devId: string | null): DiskSources | null {
  const found = diskCounters(diskstats, devId);
  if (!found) return null;
  if (found.dev !== null) return { dev: found.dev, paths: [`/sys/dev/block/${devId!}/stat`] };
  const names = (diskstats ?? '')
    .split('\n')
    .map((l) => l.trim().split(/\s+/)[2])
    .filter((n): n is string => !!n && WHOLE_DISK.test(n));
  return { dev: null, paths: names.map((n) => `/sys/block/${n}/stat`) };
}

/** A block device `stat` line: reads, merges, sectors, ticks, writes, merges, sectors, ... */
export function parseBlockStat(text: string | null): DiskCounters | null {
  const f = text?.trim().split(/\s+/);
  if (!f || f.length < 7) return null;
  return { rOps: Number(f[0]), rSect: Number(f[2]), wOps: Number(f[4]), wSect: Number(f[6]) };
}

/** cgroup `memory.max` / `memory.swap.max` in bytes; null for `max` or a missing file. */
export function parseCgroupBytes(text: string | null): number | null {
  const v = text?.trim();
  if (!v || v === 'max') return null;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

/** The four `/proc/meminfo` keys a sample needs, in kB, without splitting the whole file. */
export function parseMeminfo(
  text: string | null,
): { total: number; avail: number; swapTotal: number; swapFree: number } | null {
  if (!text) return null;
  const kb = (key: string): number => {
    const i = text.indexOf(`${key}:`);
    if (i === -1) return 0;
    return Number.parseInt(text.slice(i + key.length + 1, text.indexOf('\n', i)).trim(), 10) || 0;
  };
  const total = kb('MemTotal');
  if (!total) return null;
  return {
    total,
    avail: kb('MemAvailable'),
    swapTotal: kb('SwapTotal'),
    swapFree: kb('SwapFree'),
  };
}

const round1 = (n: number): number => Math.round(n * 10) / 10;
const pct = (part: number, whole: number): number =>
  whole > 0 ? round1(Math.max(0, Math.min(100, (part / whole) * 100))) : 0;
const delta = (a: number | null, b: number | null): number | null =>
  a !== null && b !== null && a >= b ? a - b : null;

export interface SampleContext {
  tasks: ResourceTaskState;
  agent: ResourceAgentState;
  /** A service is crashing or backing off: no work score, its restarts come in bursts. */
  serviceTrouble?: boolean;
}

export interface ResourceSamplerOptions {
  read?: FileReader;
  now?: () => number;
  /** Visible CPUs when the cgroup sets no quota. Default `os.availableParallelism()`. */
  nproc?: () => number;
  /** Path whose device is reported. Default `/workspace`. */
  workspace?: string;
  /** Minimum window between two samples; younger asks get the cached one. Default 10 s. */
  minIntervalMs?: number;
  /**
   * A longer window means the box was paused: the sampler takes a new baseline
   * and emits nothing for it. Default 60 s ({@link MAX_SAMPLE_WINDOW_MS}); a
   * larger value only makes the hub drop the long windows instead.
   */
  maxWindowMs?: number;
  /** Runs the work score; default a niced child `node`. Null disables it (tests). */
  runWorkScore?: (() => Promise<number>) | null;
  /** Earliest first score, from the sampler's start. Default 60 s. */
  workScoreDelayMs?: number;
  /** Minimum gap between two score runs. Default 1 h. */
  workScoreEveryMs?: number;
  /**
   * Runs the disk probe; default a niced child writing and reading 64 MiB on
   * the workspace's filesystem. Null disables it (tests). Same gate as the
   * work score, never while the score runs.
   */
  runDiskProbe?: ((signal: AbortSignal) => Promise<{ w: number; r?: number }>) | null;
}

export class ResourceSampler {
  private readonly read: FileReader;
  /** Plain reads for the one-shot files (mountinfo), the injected reader in tests. */
  private readonly readOnce: FileReader;
  private readonly now: () => number;
  private readonly nproc: () => number;
  private readonly workspace: string;
  private readonly minIntervalMs: number;
  private readonly maxWindowMs: number;
  private readonly runWorkScore: (() => Promise<number>) | null;
  private readonly workScoreEveryMs: number;
  private readonly startedAt: number;
  private readonly workScoreDelayMs: number;
  /**
   * Paths that failed to read, skipped until the once-a-minute refresh: a
   * missing file (PSI on E2B, `cpu.max` on a VM) costs more to fail on than
   * every present file costs to read, and a transient failure only loses a
   * minute of that signal.
   */
  private readonly missing = new Set<string>();
  /** `cpu.max` and `memory.max` re-read once a minute, with the missing-file retry. */
  private quota: { at: number; cpus: number | null; memBytes: number | null } | null = null;
  /** CPUs `/proc/stat` covers (its `cpuN` lines): what `busy` is a share of. */
  private statCpus = 0;
  private prev: Raw | null = null;
  private latest: BoxResources | null = null;
  /** The workspace's block `stat` files, resolved once; null when unreadable. */
  private disk: DiskSources | null | undefined;
  private work: WorkScore | undefined;
  private scoreRunning = false;
  private scoreInWindow = false;
  private lastScoreRun = 0;
  private readonly runDiskProbe:
    | ((signal: AbortSignal) => Promise<{ w: number; r?: number }>)
    | null;
  private io: DiskProbe | undefined;
  private ioRunning = false;
  /** A probe is owed: once per boot, and again when a re-run score moved a lot. */
  private ioWanted = true;
  /** After a failed probe, the earliest retry. */
  private ioRetryAt = 0;
  private ioAbort: AbortController | null = null;

  constructor(opts: ResourceSamplerOptions = {}) {
    this.readOnce = opts.read ?? readText;
    const read = opts.read ?? (process.platform === 'darwin' ? darwinProcReader() : procReader());
    this.read = (path) => {
      if (this.missing.has(path)) return null;
      const text = read(path);
      if (text === null) this.missing.add(path);
      return text;
    };
    this.now = opts.now ?? Date.now;
    this.nproc = opts.nproc ?? availableParallelism;
    this.workspace = opts.workspace ?? '/workspace';
    this.minIntervalMs = opts.minIntervalMs ?? 10_000;
    this.maxWindowMs = opts.maxWindowMs ?? MAX_SAMPLE_WINDOW_MS;
    this.runWorkScore = opts.runWorkScore === undefined ? runWorkScoreChild : opts.runWorkScore;
    this.workScoreDelayMs = opts.workScoreDelayMs ?? 60_000;
    this.workScoreEveryMs = opts.workScoreEveryMs ?? 3_600_000;
    if (opts.runDiskProbe === undefined) {
      // No scratch directory on the workspace's disk: no probe (never in the repo).
      const dir = probeDir(this.workspace);
      if (dir) removeProbeFile(dir); // a leftover from a killed run before a restart
      this.runDiskProbe = dir ? (signal) => runDiskProbeChild(dir, signal) : null;
    } else {
      this.runDiskProbe = opts.runDiskProbe;
    }
    this.startedAt = this.now();
  }

  /** Read the baseline the first window starts from. */
  prime(): void {
    this.prev = this.readRaw();
  }

  private visibleCpus(): number {
    if (!this.statCpus) {
      this.statCpus = (this.readOnce('/proc/stat') ?? '').match(/^cpu\d+ /gm)?.length ?? 0;
    }
    return this.statCpus || this.nproc();
  }

  /** The latest work score, once one ran. */
  workScore(): WorkScore | undefined {
    return this.work;
  }

  /** The latest disk probe, once one ran. */
  diskProbe(): DiskProbe | undefined {
    return this.io;
  }

  /**
   * A fresh sample when the last one is at least `minIntervalMs` old, else the
   * cached one (the hub drops a `t` it has already folded). Null until the
   * first window is long enough, and when `/proc/stat` cannot be read.
   */
  sample(ctx: SampleContext): BoxResources | null {
    const now = this.now();
    if (!this.prev) {
      this.prev = this.readRaw();
      return null;
    }
    if (now - this.prev.at < this.minIntervalMs) {
      return this.latest;
    }
    const t0 = process.hrtime.bigint();
    const cur = this.readRaw();
    const extra = this.readGauges();
    const costUs = Number((process.hrtime.bigint() - t0) / 1000n);
    if (cur.at - this.prev.at > this.maxWindowMs) {
      // The box was paused (docker pause, a cloud pause/resume, host sleep):
      // one window covering it would smear hours into one minute. Start over.
      // Gated on the window the sample would report, so ctl never emits a `dt`
      // the hub's identical cap drops.
      this.prev = cur;
      this.latest = null;
      return null;
    }
    const sample = this.build(this.prev, cur, extra, ctx, costUs);
    this.prev = cur;
    // The box got busy (the agent, boot tasks, a restarting service): the probe's
    // I/O would slow that down, and its numbers would include the contention.
    if (this.ioRunning && (ctx.agent === 'working' || ctx.tasks === 'boot' || ctx.serviceTrouble)) {
      this.ioAbort?.abort();
    }
    if (sample) {
      this.latest = sample;
      this.maybeScore(sample, ctx);
      this.maybeProbeDisk(sample, ctx);
    }
    return sample ?? this.latest;
  }

  private readRaw(): Raw {
    const cg = parseKeyValues(this.read(`${CGROUP}/cpu.stat`));
    if (this.disk === undefined) {
      const devId = mountDevice(this.readOnce('/proc/self/mountinfo'), this.workspace);
      this.disk = diskSources(this.readOnce('/proc/diskstats'), devId);
    }
    return {
      at: this.now(),
      stat: parseProcStat(this.read('/proc/stat')),
      usageUs: cg.get('usage_usec') ?? null,
      nrPeriods: cg.get('nr_periods') ?? null,
      nrThrottled: cg.get('nr_throttled') ?? null,
      throttledUs: cg.get('throttled_usec') ?? null,
      disk: this.readDisk(),
    };
  }

  private readDisk(): DiskCounters | null {
    if (!this.disk) return null;
    const sum: DiskCounters = { rOps: 0, rSect: 0, wOps: 0, wSect: 0 };
    for (const path of this.disk.paths) {
      const c = parseBlockStat(this.read(path));
      if (!c) return null;
      sum.rOps += c.rOps;
      sum.rSect += c.rSect;
      sum.wOps += c.wOps;
      sum.wSect += c.wSect;
    }
    return sum;
  }

  private readGauges(): {
    quota: number | null;
    psi: NonNullable<BoxResources['psi']>;
    load: [number, number, number];
    mem: BoxResources['mem'];
    memSrc?: 'cgroup' | 'meminfo';
  } {
    const psi: NonNullable<BoxResources['psi']> = {};
    for (const [k, file] of [
      ['cpu', 'cpu'],
      ['io', 'io'],
      ['mem', 'memory'],
    ] as const) {
      const p = parsePsi(this.read(`/proc/pressure/${file}`));
      if (p) psi[k] = p;
    }
    const la = (this.read('/proc/loadavg') ?? '').trim().split(/\s+/).map(Number);
    const load: [number, number, number] = [la[0] || 0, la[1] || 0, la[2] || 0];
    const now = this.now();
    if (!this.quota || now - this.quota.at >= 60_000) {
      this.missing.clear();
      this.quota = {
        at: now,
        cpus: parseCpuMax(this.read(`${CGROUP}/cpu.max`)),
        memBytes: parseCgroupBytes(this.read(`${CGROUP}/memory.max`)),
      };
    }
    const { mem, memSrc } = this.readMemory(this.quota.memBytes);
    return { quota: this.quota.cpus, psi, load, mem, memSrc };
  }

  /**
   * The box's memory. Under a cgroup limit (`memory.max` set) it is the
   * cgroup's: total = the limit (capped by the machine's RAM), used =
   * `memory.current` minus `inactive_file` (reclaimable page cache, the
   * `docker stats` formula), swap from `memory.swap.max` (capped by the swap
   * that exists) and `memory.swap.current`, or the host's without swap
   * accounting. A container sees the host's `/proc/meminfo`, so it
   * is used only without a limit: a VM, or a container with none.
   */
  private readMemory(limit: number | null): {
    mem: BoxResources['mem'];
    memSrc?: 'cgroup' | 'meminfo';
  } {
    const mib = (b: number): number => Math.round(b / 1048576);
    const mi = parseMeminfo(this.read('/proc/meminfo'));
    if (limit !== null) {
      const current = parseCgroupBytes(this.read(`${CGROUP}/memory.current`));
      if (current !== null) {
        const stat = parseKeyValues(this.read(`${CGROUP}/memory.stat`));
        const used = Math.max(0, current - (stat.get('inactive_file') ?? 0));
        // A limit above the machine's RAM is not memory the box can have.
        const total = mi ? Math.min(limit, mi.total * 1024) : limit;
        const hostSwapT = mi ? mi.swapTotal * 1024 : 0;
        const hostSwapU = mi ? Math.max(0, mi.swapTotal - mi.swapFree) * 1024 : 0;
        const swapMaxText = this.read(`${CGROUP}/memory.swap.max`);
        // No swap accounting (no `memory.swap.*`): the host's swap is the best
        // figure there is, never "swap exists and is unused".
        const swapMax = swapMaxText === null ? hostSwapT : parseCgroupBytes(swapMaxText);
        const swapT = swapMax === null ? hostSwapT : Math.min(swapMax, hostSwapT);
        const swapCur = parseCgroupBytes(this.read(`${CGROUP}/memory.swap.current`));
        const swapU = swapMaxText === null || swapCur === null ? hostSwapU : swapCur;
        return {
          mem: {
            total: mib(total),
            avail: mib(Math.max(0, total - used)),
            swapT: mib(swapT),
            swapU: mib(Math.min(swapU, swapT)),
          },
          memSrc: 'cgroup',
        };
      }
    }
    if (!mi) return { mem: undefined };
    const kib = (kb: number): number => Math.round(kb / 1024);
    return {
      mem: {
        total: kib(mi.total),
        avail: kib(mi.avail),
        swapT: kib(mi.swapTotal),
        swapU: Math.max(0, kib(mi.swapTotal - mi.swapFree)),
      },
      memSrc: 'meminfo',
    };
  }

  private build(
    prev: Raw,
    cur: Raw,
    g: ReturnType<ResourceSampler['readGauges']>,
    ctx: SampleContext,
    costUs: number,
  ): BoxResources | null {
    if (!prev.stat || !cur.stat) return null;
    const dt = cur.at - prev.at;
    if (dt <= 0) return null;
    const total = cur.stat.total - prev.stat.total;
    const idle = cur.stat.idle - prev.stat.idle;
    const iowait = cur.stat.iowait - prev.stat.iowait;
    const steal = cur.stat.steal - prev.stat.steal;
    const busyJiffies = Math.max(0, total - idle - iowait - steal);
    const usageUs = delta(cur.usageUs, prev.usageUs);
    const cpuMs =
      usageUs !== null ? Math.round(usageUs / 1000) : Math.round((busyJiffies * 1000) / USER_HZ);
    const periods = delta(cur.nrPeriods, prev.nrPeriods);
    const thr = delta(cur.nrThrottled, prev.nrThrottled);
    const thrUs = delta(cur.throttledUs, prev.throttledUs);
    const score = this.scoreInWindow;
    // A probe that outlasts the window marks the next one too: its own CPU and
    // I/O must not read as the box's.
    this.scoreInWindow = this.scoreRunning || this.ioRunning;
    const out: BoxResources = {
      v: BOX_RESOURCES_VERSION,
      t: cur.at,
      dt,
      cpus: g.quota ?? this.nproc(),
      cpuSrc: g.quota !== null ? 'quota' : 'nproc',
      busy: pct(busyJiffies, total),
      steal: pct(steal, total),
      iow: pct(iowait, total),
      ...(usageUs !== null ? { use: round1((usageUs / 1000 / dt) * 100) } : {}),
      cpuMs,
      ...(periods !== null ? { periods } : {}),
      ...(thr !== null ? { thr } : {}),
      ...(thrUs !== null ? { thrMs: Math.round(thrUs / 1000) } : {}),
      ...(Object.keys(g.psi).length ? { psi: g.psi } : {}),
      load: g.load,
      ...(g.mem ? { mem: g.mem, ...(g.memSrc ? { memSrc: g.memSrc } : {}) } : {}),
      st: { tasks: ctx.tasks, agent: ctx.agent, ...(score ? { score: true as const } : {}) },
      ...(this.work ? { work: this.work } : {}),
      ...(this.io ? { io: this.io } : {}),
      costUs,
    };
    if (prev.disk && cur.disk) {
      const d = (a: number, b: number): number => Math.max(0, a - b);
      out.disk = {
        dev: this.disk?.dev ?? null,
        rB: d(cur.disk.rSect, prev.disk.rSect) * SECTOR,
        wB: d(cur.disk.wSect, prev.disk.wSect) * SECTOR,
        rOps: d(cur.disk.rOps, prev.disk.rOps),
        wOps: d(cur.disk.wOps, prev.disk.wOps),
      };
    }
    return out;
  }

  /**
   * Run the work score when the box is idle: boot tasks settled (idle or
   * failed), no agent working, and under a quarter of one CPU used in the last window. The first
   * waits `workScoreDelayMs` from start; reruns are at most hourly and replace
   * the reported score only when it moved by more than 20%.
   */
  /** The box is quiet enough for a probe (see `maybeScore`), and no probe is running. */
  private idleForProbe(s: BoxResources, ctx: SampleContext, last: number): boolean {
    if (this.scoreRunning || this.ioRunning) return false;
    const now = this.now();
    if (now - this.startedAt < this.workScoreDelayMs) return false;
    if (last && now - last < this.workScoreEveryMs) return false;
    // A failed task leaves the box quiet; a crash loop does not (a backoff sleep
    // can look idle for one window, then the restart rebuilds mid-score).
    if (ctx.tasks === 'boot' || ctx.serviceTrouble || ctx.agent === 'working') return false;
    // Without cgroup usage, `busy` is a share of every CPU /proc/stat counts
    // (the host's, in a container): scaled to one CPU, that errs toward busy.
    const ownCpu = s.use ?? s.busy * this.visibleCpus();
    return ownCpu < 25;
  }

  /**
   * The disk probe, under the work score's gate and never beside it. It writes
   * 64 MiB, so it runs once per boot (the first quiet window after the first
   * score), and again only when a re-run work score moved by more than 20% (the
   * box landed on different hardware). A failed run is retried after
   * `workScoreEveryMs`; one aborted because the box got busy, after 15 minutes.
   */
  private maybeProbeDisk(s: BoxResources, ctx: SampleContext): void {
    if (!this.runDiskProbe || !this.ioWanted) return;
    // After the score was tried (not only after it succeeded: a box whose score
    // always fails still gets its disk measured).
    if (this.runWorkScore && !this.lastScoreRun) return;
    if (this.now() < this.ioRetryAt) return;
    if (!this.idleForProbe(s, ctx, 0)) return;
    this.ioRunning = true;
    this.scoreInWindow = true;
    const abort = new AbortController();
    this.ioAbort = abort;
    void this.runDiskProbe(abort.signal)
      .then((r) => {
        if (!(r.w > 0)) throw new Error('no write rate');
        this.io = {
          w: round1(r.w),
          ...(r.r && r.r > 0 ? { r: round1(r.r) } : {}),
          at: this.now(),
        };
        this.ioWanted = false;
      })
      .catch(() => {
        // Aborted: back off a while, so a box that is busy in bursts does not
        // start (and kill) a 64 MiB write in every quiet gap.
        this.ioRetryAt =
          this.now() + (abort.signal.aborted ? PROBE_ABORT_BACKOFF_MS : this.workScoreEveryMs);
      })
      .finally(() => {
        this.ioRunning = false;
        this.ioAbort = null;
      });
  }

  private maybeScore(s: BoxResources, ctx: SampleContext): void {
    if (!this.runWorkScore) return;
    if (!this.idleForProbe(s, ctx, this.lastScoreRun)) return;
    const now = this.now();
    this.scoreRunning = true;
    this.scoreInWindow = true;
    this.lastScoreRun = now;
    void this.runWorkScore()
      .then((ms) => {
        if (!(ms > 0)) return;
        const next: WorkScore = { s: Math.round(256_000 / ms), ms: Math.round(ms), at: this.now() };
        if (!this.work || Math.abs(next.s - this.work.s) / this.work.s > 0.2) {
          // A big move on a re-run means other hardware: measure the disk again too.
          if (this.work) this.ioWanted = true;
          this.work = next;
        }
      })
      .catch(() => {
        // A failed run leaves the last score; the next idle hour tries again.
      })
      .finally(() => {
        this.scoreRunning = false;
      });
  }
}

/** The Phase 0 kernel: sha256 over 256 MiB of zeros, timed inside the child. */
const WORK_SCORE_SCRIPT = `
const { createHash } = require('node:crypto');
const buf = Buffer.alloc(1 << 20);
const t0 = process.hrtime.bigint();
const h = createHash('sha256');
for (let i = 0; i < 256; i++) h.update(buf);
h.digest();
process.stdout.write(String(Number(process.hrtime.bigint() - t0) / 1e6));
`;

/** Times the kernel in a child `node` at the lowest priority; resolves its ms. */
export function runWorkScoreChild(timeoutMs = 120_000): Promise<number> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['-e', WORK_SCORE_SCRIPT], {
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    if (child.pid) {
      try {
        setPriority(child.pid, 19);
      } catch {
        // Unprivileged lowering always works; anything else just runs at normal priority.
      }
    }
    let out = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    timer.unref();
    child.stdout.on('data', (b: Buffer) => (out += b.toString('utf8')));
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      const ms = Number(out);
      if (code === 0 && ms > 0) resolve(ms);
      else reject(new Error(`work score exited ${String(code)}`));
    });
  });
}

const PROBE_MIB = 64;
const PROBE_ABORT_BACKOFF_MS = 15 * 60_000;

/** The probe's one file name: a run killed before it could clean up is found and removed next start. */
export const PROBE_FILE = '.agentbox-disk-probe';

/**
 * Where the probe writes: the first writable scratch directory on the same
 * filesystem as the workspace (`/var/tmp`, the temp dir, home), so the numbers
 * are the workspace disk's. Null when there is none: the probe is skipped
 * rather than writing 64 MiB into the user's repo.
 */
export function probeDir(workspace: string): string | null {
  let dev: number;
  try {
    dev = statSync(workspace).dev;
  } catch {
    return null;
  }
  for (const dir of ['/var/tmp', tmpdir(), homedir()]) {
    try {
      if (statSync(dir).dev !== dev) continue;
      accessSync(dir, constants.W_OK);
      return dir;
    } catch {
      // not there, or not writable
    }
  }
  return null;
}

function removeProbeFile(dir: string): void {
  try {
    unlinkSync(join(dir, PROBE_FILE));
  } catch {
    // none left over
  }
}

/** `ionice`, to run the probe in the idle I/O class where the box has it. */
function ioniceBin(): string | null {
  for (const p of ['/usr/bin/ionice', '/bin/ionice']) if (existsSync(p)) return p;
  return null;
}

/**
 * The disk probe, in the child: 64 MiB of random bytes written in 1 MiB blocks
 * and fsynced (random, so a compressing or deduplicating store cannot shortcut
 * it), then read back by `dd iflag=direct` so the page cache does not answer.
 * When the filesystem refuses `O_DIRECT` the read is left out, never measured
 * through the cache. Prints `{"wMs":..,"rMs":..|null}`.
 */
const DISK_PROBE_SCRIPT = `
const fs = require('node:fs');
const { randomBytes } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const file = process.argv[1];
const mib = Number(process.argv[2]);
const block = randomBytes(1 << 20);
// Every 4 KiB page of every block differs, so neither compression nor
// block-level dedup can shortcut the write.
const stamp = (i) => { for (let off = 0; off < block.length; off += 4096) block.writeUInt32LE(i, off); };
let rMs = null;
let wMs;
try {
  const fd = fs.openSync(file, 'w', 0o600);
  const t0 = process.hrtime.bigint();
  for (let i = 0; i < mib; i++) { stamp(i); fs.writeSync(fd, block); }
  fs.fsyncSync(fd);
  wMs = Number(process.hrtime.bigint() - t0) / 1e6;
  fs.closeSync(fd);
  const t1 = process.hrtime.bigint();
  const r = spawnSync('dd', ['if=' + file, 'of=/dev/null', 'bs=1M', 'iflag=direct', 'status=none'], { stdio: 'ignore' });
  if (r.status === 0) rMs = Number(process.hrtime.bigint() - t1) / 1e6;
} finally {
  try { fs.unlinkSync(file); } catch {}
}
process.stdout.write(JSON.stringify({ wMs, rMs }));
`;

/**
 * Runs the disk probe in a child `node` at the lowest CPU priority and, with
 * `ionice`, in the idle I/O class; resolves MB/s. `signal` kills it.
 */
export function runDiskProbeChild(
  dir: string,
  signal?: AbortSignal,
  timeoutMs = 120_000,
): Promise<{ w: number; r?: number }> {
  const file = join(dir, PROBE_FILE);
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('aborted'));
      return;
    }
    const args = ['-e', DISK_PROBE_SCRIPT, file, String(PROBE_MIB)];
    const ionice = ioniceBin();
    // ionice execs node, so the pid below is node's either way.
    const child = ionice
      ? // -t: where the runtime refuses an I/O class (gVisor), run anyway.
        spawn(ionice, ['-t', '-c3', process.execPath, ...args], {
          stdio: ['ignore', 'pipe', 'ignore'],
        })
      : spawn(process.execPath, args, { stdio: ['ignore', 'pipe', 'ignore'] });
    const onAbort = (): void => {
      child.kill('SIGKILL');
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    if (child.pid) {
      try {
        setPriority(child.pid, 19);
      } catch {
        // Unprivileged lowering always works; anything else runs at normal priority.
      }
    }
    let out = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    timer.unref();
    child.stdout.on('data', (b: Buffer) => (out += b.toString('utf8')));
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      // The child removes it, unless it was killed (a stalled disk, an abort).
      removeProbeFile(dir);
      if (signal?.aborted) {
        reject(new Error('aborted'));
        return;
      }
      try {
        const j = JSON.parse(out) as { wMs?: unknown; rMs?: unknown };
        const mb = (PROBE_MIB * 1_048_576) / 1e6;
        const wMs = Number(j.wMs);
        const rMs = j.rMs === null ? null : Number(j.rMs);
        if (code !== 0 || !(wMs > 0)) throw new Error('no write time');
        resolve({ w: mb / (wMs / 1000), ...(rMs && rMs > 0 ? { r: mb / (rMs / 1000) } : {}) });
      } catch {
        reject(new Error(`disk probe exited ${String(code)}`));
      }
    });
  });
}
