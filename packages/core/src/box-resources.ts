// The in-box resource sample (docs/sandbox-benchmark-plan.md, Phase 2): what
// ctl's sampler adds to `box-status` as `resources`, and what the hub folds into
// per-box minute buckets. Numbers and short keys only: it rides every 15 s
// heartbeat. Additive (box-status schema stays 1); keys are appended, never renamed.

export const BOX_RESOURCES_VERSION = 1 as const;

/**
 * The longest window a sample may cover. ctl samples every ~15 s; a longer gap
 * means the box was paused (docker pause, a cloud pause/resume, host sleep), so
 * ctl takes a new baseline instead of emitting it and the hub drops one if it
 * arrives anyway.
 */
export const MAX_SAMPLE_WINDOW_MS = 60_000;

/** What the supervisor was doing beside the sample. A benchmark compares idle boxes only. */
export const RESOURCE_TASK_STATES = ['boot', 'idle', 'failed'] as const;
export type ResourceTaskState = (typeof RESOURCE_TASK_STATES)[number];

export const RESOURCE_AGENT_STATES = ['working', 'idle', 'none'] as const;
export type ResourceAgentState = (typeof RESOURCE_AGENT_STATES)[number];

/** `[some, full]` avg10, in %. */
export type PsiPair = [number, number];

export interface WorkScore {
  /** 256000 / ms for sha256 over 256 MiB, single thread. */
  s: number;
  ms: number;
  /** When it ran, epoch ms. */
  at: number;
}

/**
 * The one-time disk probe (benchmark Phase 6b), run beside the work score: 64 MiB
 * written to a file on the workspace's filesystem with fsync, then read back
 * with `O_DIRECT` so the page cache does not answer.
 */
export interface DiskProbe {
  /** Write + fsync throughput, MB/s (10^6 bytes). */
  w: number;
  /** `O_DIRECT` read throughput, MB/s; absent when the filesystem refused `O_DIRECT`. */
  r?: number;
  /** When it ran, epoch ms. */
  at: number;
}

export interface BoxResources {
  v: typeof BOX_RESOURCES_VERSION;
  /** Sample time, epoch ms. */
  t: number;
  /** The window the deltas cover, ms. */
  dt: number;
  /** Effective CPU count: the cgroup quota when set, else nproc. */
  cpus: number;
  cpuSrc: 'quota' | 'nproc';
  /** `/proc/stat` deltas, % of every visible CPU (a container sees the host's). */
  busy: number;
  steal: number;
  iow: number;
  /** The box's own CPU (cgroup `usage_usec`), % of one CPU, the `docker stats` scale. */
  use?: number;
  /** CPU ms used in the window (cgroup usage, else `/proc/stat` busy). */
  cpuMs: number;
  /**
   * cgroup `nr_periods` / `nr_throttled` / `throttled_usec` deltas; absent
   * without the fields. `thr / periods` is the share of quota periods the box
   * was throttled in: the stall signal to compare. `thrMs` is NOT wall time:
   * the kernel adds each CPU run queue's throttled time, so it sums across
   * every CPU the cgroup ran on and can exceed `dt` (Daytona: 280 s in a 16 s
   * window on a 64-CPU host).
   */
  periods?: number;
  thr?: number;
  thrMs?: number;
  /** PSI avg10; absent where the kernel exposes none (E2B). */
  psi?: { cpu?: PsiPair; io?: PsiPair; mem?: PsiPair };
  /** `dev: null` = the workspace device had no diskstats row; whole-disk totals. */
  disk?: { dev: string | null; rB: number; wB: number; rOps: number; wOps: number };
  load: [number, number, number];
  /**
   * MiB. Under a cgroup memory limit (`memSrc: cgroup`): total = `memory.max`,
   * avail = total - (`memory.current` - `inactive_file`), the `docker stats`
   * formula; swap from `memory.swap.max`/`memory.swap.current`. Otherwise
   * `/proc/meminfo` (`memSrc: meminfo`), which a container sees as the host's.
   */
  mem?: { total: number; avail: number; swapT: number; swapU: number };
  memSrc?: 'cgroup' | 'meminfo';
  st: { tasks: ResourceTaskState; agent: ResourceAgentState; score?: true };
  work?: WorkScore;
  /** The latest disk probe, carried on every sample once known (like `work`). */
  io?: DiskProbe;
  /** Cost of reading the files for this sample, microseconds. */
  costUs: number;
}

const num = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const obj = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

function psiPair(v: unknown): PsiPair | undefined {
  return Array.isArray(v) && v.length === 2 && num(v[0]) && num(v[1]) ? [v[0], v[1]] : undefined;
}

/**
 * Validate a `resources` value from a box (an untrusted payload) and return a
 * clean copy holding only the known keys, or null when the required ones are
 * missing or malformed. Optional keys that are malformed are dropped.
 */
export function parseBoxResources(raw: unknown): BoxResources | null {
  if (!obj(raw) || raw.v !== BOX_RESOURCES_VERSION) return null;
  const { t, dt, cpus, busy, steal, iow, cpuMs, costUs, load, st } = raw;
  if (![t, dt, cpus, busy, steal, iow, cpuMs, costUs].every(num)) return null;
  if (!Array.isArray(load) || load.length !== 3 || !load.every(num)) return null;
  if (!obj(st)) return null;
  const tasks = RESOURCE_TASK_STATES.find((s) => s === st.tasks);
  const agent = RESOURCE_AGENT_STATES.find((s) => s === st.agent);
  if (!tasks || !agent) return null;
  const out: BoxResources = {
    v: BOX_RESOURCES_VERSION,
    t: t as number,
    dt: dt as number,
    cpus: cpus as number,
    cpuSrc: raw.cpuSrc === 'quota' ? 'quota' : 'nproc',
    busy: busy as number,
    steal: steal as number,
    iow: iow as number,
    cpuMs: cpuMs as number,
    load: [load[0] as number, load[1] as number, load[2] as number],
    st: { tasks, agent, ...(st.score === true ? { score: true as const } : {}) },
    costUs: costUs as number,
  };
  if (num(raw.use)) out.use = raw.use;
  if (num(raw.periods)) out.periods = raw.periods;
  if (num(raw.thr)) out.thr = raw.thr;
  if (num(raw.thrMs)) out.thrMs = raw.thrMs;
  if (obj(raw.psi)) {
    const psi: NonNullable<BoxResources['psi']> = {};
    for (const k of ['cpu', 'io', 'mem'] as const) {
      const p = psiPair(raw.psi[k]);
      if (p) psi[k] = p;
    }
    if (Object.keys(psi).length) out.psi = psi;
  }
  const d = raw.disk;
  if (obj(d) && [d.rB, d.wB, d.rOps, d.wOps].every(num)) {
    out.disk = {
      dev: typeof d.dev === 'string' && d.dev.length <= 64 ? d.dev : null,
      rB: d.rB as number,
      wB: d.wB as number,
      rOps: d.rOps as number,
      wOps: d.wOps as number,
    };
  }
  const m = raw.mem;
  if (obj(m) && [m.total, m.avail, m.swapT, m.swapU].every(num)) {
    out.mem = {
      total: m.total as number,
      avail: m.avail as number,
      swapT: m.swapT as number,
      swapU: m.swapU as number,
    };
    if (raw.memSrc === 'cgroup' || raw.memSrc === 'meminfo') out.memSrc = raw.memSrc;
  }
  const w = raw.work;
  if (obj(w) && num(w.s) && num(w.ms) && num(w.at)) out.work = { s: w.s, ms: w.ms, at: w.at };
  const io = raw.io;
  if (obj(io) && num(io.w) && io.w > 0 && num(io.at)) {
    out.io = { w: io.w, at: io.at, ...(num(io.r) && io.r > 0 ? { r: io.r } : {}) };
  }
  return out;
}
