// What a minute of a box's resource history says (docs/sandbox-benchmark-plan.md,
// Phase 4): the stalls worth marking on a timeline, and what the box was doing,
// so a building box never reads as a slow one. No imports: the Performance page
// (client bundle) and the routes share it.

/** The fields of a `PerfBucketView` these read; structural, so the page can pass its own type. */
export interface FlaggableBucket {
  n: number;
  steal: { avg: number };
  periods?: number;
  thr?: number;
  psi?: Partial<Record<'cpu' | 'io' | 'mem', { some: { avg: number } }>>;
  tasks: Record<string, number>;
  agent: Record<string, number>;
}

export const PERF_FLAGS = ['steal', 'throttled', 'io-stall', 'mem-pressure'] as const;
export type PerfFlag = (typeof PERF_FLAGS)[number];

/** Per-minute thresholds. Phase 0/2 saw 0-2% steal and 0 throttling on healthy boxes. */
export const PERF_FLAG_THRESHOLDS = {
  /** Average steal, % of all visible CPUs. */
  steal: 10,
  /** cgroup throttled periods over periods, %. */
  throttled: 20,
  /** PSI io `some` avg10, %. */
  ioStall: 20,
  /** PSI memory `some` avg10, %. */
  memPressure: 10,
} as const;

/** One bit per flag, in `PERF_FLAGS` order: how the hub stores a minute's flags. */
export function flagBits(flags: readonly PerfFlag[]): number {
  let bits = 0;
  for (const f of flags) bits |= 1 << PERF_FLAGS.indexOf(f);
  return bits;
}

export const PERF_FLAG_LABELS: Record<PerfFlag, string> = {
  steal: 'CPU steal',
  throttled: 'CPU throttled',
  'io-stall': 'I/O stall',
  'mem-pressure': 'Memory pressure',
};

/** Throttled periods as a % of the minute's periods; undefined when not every sample carried them. */
export function throttledShare(b: Pick<FlaggableBucket, 'periods' | 'thr'>): number | undefined {
  if (b.periods === undefined || b.thr === undefined) return undefined;
  return b.periods > 0 ? (b.thr / b.periods) * 100 : 0;
}

export function bucketFlags(b: FlaggableBucket): PerfFlag[] {
  const out: PerfFlag[] = [];
  const t = PERF_FLAG_THRESHOLDS;
  if (b.steal.avg >= t.steal) out.push('steal');
  const thr = throttledShare(b);
  if (thr !== undefined && thr >= t.throttled) out.push('throttled');
  if ((b.psi?.io?.some.avg ?? 0) >= t.ioStall) out.push('io-stall');
  if ((b.psi?.mem?.some.avg ?? 0) >= t.memPressure) out.push('mem-pressure');
  return out;
}

export const PERF_STATES = ['boot', 'failed', 'agent', 'idle'] as const;
export type PerfState = (typeof PERF_STATES)[number];

export const PERF_STATE_LABELS: Record<PerfState, string> = {
  boot: 'Boot tasks',
  failed: 'Task failed',
  agent: 'Agent working',
  idle: 'Idle',
};

/**
 * What the box was doing that minute, by precedence: any boot sample makes it a
 * boot minute (its load is the build), then a failed task, then the agent.
 */
export function bucketState(b: Pick<FlaggableBucket, 'tasks' | 'agent'>): PerfState {
  if ((b.tasks.boot ?? 0) > 0) return 'boot';
  if ((b.tasks.failed ?? 0) > 0) return 'failed';
  if ((b.agent.working ?? 0) > 0) return 'agent';
  return 'idle';
}
