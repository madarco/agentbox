// Per-box resource history (docs/sandbox-benchmark-plan.md, Phase 2): folds the
// `resources` sample each box's ctl puts on `box-status` into one bucket per box
// per UTC minute, keeps them for `perf.retentionDays`, and reads them back for
// `GET /api/v1/boxes/{id}/perf`. Numbers only: nothing personal is stored.
//
// `PerfRepo` is the storage seam (sqlite in `../perf-sqlite.ts`); this file
// holds no SQL.
import {
  DEFAULT_TENANT_SCOPE,
  MAX_SAMPLE_WINDOW_MS,
  parseBoxResources,
  type BoxResources,
  type TenantFilter,
  type TenantScope,
} from '@agentbox/core';
import type { BoxPlacement } from '../../(history)/lib/history';

/** min / sum / max over a bucket's samples; the view turns sum into avg. */
export interface Agg {
  min: number;
  sum: number;
  max: number;
}

/** What a bucket stores. Counts let a reader keep only fully idle minutes. */
export interface PerfBucketData {
  /** Samples folded in. */
  n: number;
  /** The newest sample time folded in: a resent sample (same `t`) is dropped, even after a restart. */
  lastT?: number;
  /** Sum of the samples' windows, ms. */
  dtMs: number;
  cpus: number;
  cpuSrc: 'quota' | 'nproc';
  busy: Agg;
  steal: Agg;
  iow: Agg;
  use?: Agg;
  /** Sums over the minute. */
  cpuMs: number;
  /** cgroup periods, and how many were throttled: `thr / periods` is the stall share. */
  periods?: number;
  /** Samples that carried `periods`: the ratio is shown only when all of them did. */
  periodsN?: number;
  thr?: number;
  /** Summed over every CPU the cgroup ran on, so it can exceed `dtMs`. */
  thrMs?: number;
  psi?: Partial<Record<'cpu' | 'io' | 'mem', { some: Agg; full: Agg }>>;
  disk?: { dev: string | null; rB: number; wB: number; rOps: number; wOps: number };
  load1: Agg;
  memAvail?: Agg;
  memTotal?: number;
  memSrc?: 'cgroup' | 'meminfo';
  swapUsed?: Agg;
  swapTotal?: number;
  tasks: Record<string, number>;
  agent: Record<string, number>;
  /** Samples whose window had the work score running. */
  scoreSamples?: number;
  costUs: Agg;
}

export interface PerfBucketRow {
  boxId: string;
  /** Start of the UTC minute, epoch ms. */
  minute: number;
  data: PerfBucketData;
}

export interface PerfScoreRow {
  boxId: string;
  at: number;
  score: number;
  ms: number;
}

/** One disk probe a box reported (benchmark Phase 6b): MB/s. */
export interface PerfIoRow {
  boxId: string;
  at: number;
  w: number;
  r?: number;
}

export interface PerfBoxSummaryRow {
  latest: PerfBucketRow;
  minutes: number;
  /** Minutes with any flag. */
  stalled: number;
  /** Minutes per flag bit (`flagBits` order). */
  byBit: number[];
  score?: PerfScoreRow;
}

/**
 * Tenancy, as the relay store has it: a write that adds a row stamps the
 * trailing `scope`, a read returns `filter`'s organization only; both default
 * to the default organization. Retention spans every organization.
 */
export interface PerfRepo {
  getBucket(boxId: string, minute: number, filter?: TenantFilter): PerfBucketRow | null;
  putBucket(row: PerfBucketRow, scope?: TenantScope): void;
  listBuckets(
    boxId: string,
    sinceMs: number,
    untilMs: number,
    filter?: TenantFilter,
  ): PerfBucketRow[];
  /**
   * Each box with a bucket in the window, newest first: its newest bucket, the
   * window's minute count and the minutes per stored flag bit, and its latest
   * score. Bounded: no bucket but the newest is read back.
   */
  boxSummaries(sinceMs: number, untilMs: number, filter?: TenantFilter): PerfBoxSummaryRow[];
  /** Insert unless a score with the same box and `at` exists. */
  putScore(row: PerfScoreRow, scope?: TenantScope): void;
  /** Every score the box reported, oldest first. */
  listScores(boxId: string, filter?: TenantFilter): PerfScoreRow[];
  /** Insert unless a probe with the same box and `at` exists. */
  putIo(row: PerfIoRow, scope?: TenantScope): void;
  /** Every disk probe the box reported, oldest first. */
  listIo(boxId: string, filter?: TenantFilter): PerfIoRow[];
  /**
   * Delete buckets older than `beforeMs`, and the scores of boxes with no bucket
   * left; the count of buckets removed. Every organization's.
   */
  prune(beforeMs: number): number;
}

const agg = (v: number): Agg => ({ min: v, sum: v, max: v });
const addAgg = (a: Agg | undefined, v: number): Agg =>
  a ? { min: Math.min(a.min, v), sum: a.sum + v, max: Math.max(a.max, v) } : agg(v);

export function minuteOf(ms: number): number {
  return ms - (ms % 60_000);
}

/** Fold one sample into a bucket (or start one). Pure. */
export function foldSample(prev: PerfBucketData | null, s: BoxResources): PerfBucketData {
  const b: PerfBucketData = prev
    ? structuredClone(prev)
    : {
        n: 0,
        dtMs: 0,
        cpus: s.cpus,
        cpuSrc: s.cpuSrc,
        busy: agg(s.busy),
        steal: agg(s.steal),
        iow: agg(s.iow),
        cpuMs: 0,
        load1: agg(s.load[0]),
        tasks: {},
        agent: {},
        costUs: agg(s.costUs),
      };
  if (prev) {
    b.busy = addAgg(b.busy, s.busy);
    b.steal = addAgg(b.steal, s.steal);
    b.iow = addAgg(b.iow, s.iow);
    b.load1 = addAgg(b.load1, s.load[0]);
    b.costUs = addAgg(b.costUs, s.costUs);
  }
  b.n += 1;
  b.lastT = Math.max(b.lastT ?? 0, s.t);
  b.dtMs += s.dt;
  b.cpus = s.cpus;
  b.cpuSrc = s.cpuSrc;
  b.cpuMs += s.cpuMs;
  if (s.use !== undefined) b.use = addAgg(b.use, s.use);
  if (s.periods !== undefined) {
    b.periods = (b.periods ?? 0) + s.periods;
    b.periodsN = (b.periodsN ?? 0) + 1;
  }
  if (s.thr !== undefined) b.thr = (b.thr ?? 0) + s.thr;
  if (s.thrMs !== undefined) b.thrMs = (b.thrMs ?? 0) + s.thrMs;
  if (s.psi) {
    b.psi ??= {};
    for (const k of ['cpu', 'io', 'mem'] as const) {
      const p = s.psi[k];
      if (!p) continue;
      const cur = b.psi[k];
      b.psi[k] = { some: addAgg(cur?.some, p[0]), full: addAgg(cur?.full, p[1]) };
    }
  }
  if (s.disk) {
    const d = b.disk ?? { dev: s.disk.dev, rB: 0, wB: 0, rOps: 0, wOps: 0 };
    b.disk = {
      dev: s.disk.dev,
      rB: d.rB + s.disk.rB,
      wB: d.wB + s.disk.wB,
      rOps: d.rOps + s.disk.rOps,
      wOps: d.wOps + s.disk.wOps,
    };
  }
  if (s.mem) {
    b.memAvail = addAgg(b.memAvail, s.mem.avail);
    b.memTotal = s.mem.total;
    if (s.memSrc) b.memSrc = s.memSrc;
    b.swapUsed = addAgg(b.swapUsed, s.mem.swapU);
    b.swapTotal = s.mem.swapT;
  }
  b.tasks[s.st.tasks] = (b.tasks[s.st.tasks] ?? 0) + 1;
  b.agent[s.st.agent] = (b.agent[s.st.agent] ?? 0) + 1;
  if (s.st.score) b.scoreSamples = (b.scoreSamples ?? 0) + 1;
  return b;
}

export interface MinMaxAvg {
  min: number;
  avg: number;
  max: number;
}

/** A bucket on the wire: aggregates as min/avg/max, sums as they are. */
export interface PerfBucketView {
  minute: string;
  /** The minute is still being filled: `n` will grow. */
  open?: true;
  n: number;
  dtMs: number;
  cpus: number;
  cpuSrc: 'quota' | 'nproc';
  busy: MinMaxAvg;
  steal: MinMaxAvg;
  iow: MinMaxAvg;
  use?: MinMaxAvg;
  cpuMs: number;
  periods?: number;
  thr?: number;
  thrMs?: number;
  psi?: Partial<Record<'cpu' | 'io' | 'mem', { some: MinMaxAvg; full: MinMaxAvg }>>;
  disk?: PerfBucketData['disk'];
  load1: MinMaxAvg;
  memAvailMiB?: MinMaxAvg;
  memTotalMiB?: number;
  memSrc?: 'cgroup' | 'meminfo';
  swapUsedMiB?: MinMaxAvg;
  swapTotalMiB?: number;
  tasks: Record<string, number>;
  agent: Record<string, number>;
  scoreSamples?: number;
  costUs: MinMaxAvg;
}

const r1 = (n: number): number => Math.round(n * 10) / 10;

function mma(a: Agg, n: number): MinMaxAvg {
  return { min: a.min, avg: r1(a.sum / Math.max(1, n)), max: a.max };
}

export function bucketView(row: PerfBucketRow, open = false): PerfBucketView {
  const d = row.data;
  // Every average divides by n. `use`, PSI and memory are present on all of a
  // box's samples or on none (they depend on its kernel), so none reads low.
  const n = d.n;
  return {
    minute: new Date(row.minute).toISOString(),
    ...(open ? { open: true as const } : {}),
    n,
    dtMs: d.dtMs,
    cpus: d.cpus,
    cpuSrc: d.cpuSrc,
    busy: mma(d.busy, n),
    steal: mma(d.steal, n),
    iow: mma(d.iow, n),
    ...(d.use ? { use: mma(d.use, n) } : {}),
    cpuMs: d.cpuMs,
    // A minute that mixes an older ctl (no `periods`) would overstate thr/periods.
    ...(d.periods !== undefined && d.periodsN === n ? { periods: d.periods } : {}),
    ...(d.thr !== undefined ? { thr: d.thr } : {}),
    ...(d.thrMs !== undefined ? { thrMs: d.thrMs } : {}),
    ...(d.psi
      ? {
          psi: Object.fromEntries(
            Object.entries(d.psi).map(([k, v]) => [
              k,
              { some: mma(v.some, n), full: mma(v.full, n) },
            ]),
          ),
        }
      : {}),
    ...(d.disk ? { disk: d.disk } : {}),
    load1: mma(d.load1, n),
    ...(d.memAvail ? { memAvailMiB: mma(d.memAvail, n) } : {}),
    ...(d.memTotal !== undefined ? { memTotalMiB: d.memTotal } : {}),
    ...(d.memSrc ? { memSrc: d.memSrc } : {}),
    ...(d.swapUsed ? { swapUsedMiB: mma(d.swapUsed, n) } : {}),
    ...(d.swapTotal !== undefined ? { swapTotalMiB: d.swapTotal } : {}),
    tasks: d.tasks,
    agent: d.agent,
    ...(d.scoreSamples ? { scoreSamples: d.scoreSamples } : {}),
    costUs: mma(d.costUs, n),
  };
}

export interface PerfServiceOptions {
  repo: PerfRepo;
  retentionDays: number;
  /** Where a box ran (its record, else its ledger create row), for `machines`. */
  placeOf?: (boxId: string) => Promise<BoxPlacement | null>;
  now?: () => number;
  log?: (line: string) => void;
}

export interface PerfReport {
  boxId: string;
  since: string;
  until: string;
  retentionDays: number;
  buckets: PerfBucketView[];
  /** Every work score the box reported, whatever the window. */
  scores: Array<{ at: string; score: number; ms: number }>;
  /** Every disk probe the box reported (write+fsync and O_DIRECT read MB/s). */
  io: Array<{ at: string; w: number; r?: number }>;
}

/** One box's CPU and disk numbers over a window, with where it ran (the Benchmarks ranking). */
export interface PerfMachine {
  boxId: string;
  /** Null when the hub no longer knows where the box ran. */
  place: BoxPlacement | null;
  /** The median of its work scores. */
  score: number | null;
  /** Its latest disk probe, MB/s. */
  io: { w: number; r?: number } | null;
}

/** Scopes and filters as on {@link PerfRepo}: default organization when omitted. */
export interface PerfService {
  readonly retentionDays: number;
  /** Fold a `box-status` snapshot's `resources`; ignores a snapshot without one. */
  ingest(boxId: string, snapshot: Record<string, unknown>, scope?: TenantScope): void;
  read(boxId: string, sinceMs: number, untilMs: number, filter?: TenantFilter): PerfReport;
  /** `PerfRepo.boxSummaries` with the newest bucket as a view. */
  boxSummaries(
    sinceMs: number,
    untilMs: number,
    filter?: TenantFilter,
  ): Array<
    Omit<PerfBoxSummaryRow, 'latest' | 'score'> & {
      boxId: string;
      latest: PerfBucketView;
      score?: { at: string; score: number; ms: number };
    }
  >;
  /**
   * Every box with a bucket in the window that reported a work score or a disk
   * probe by its end (measured once per boot, so possibly before the window).
   */
  machines(sinceMs: number, untilMs: number, filter?: TenantFilter): Promise<PerfMachine[]>;
  /**
   * The guest's own memory in use (total minus available) from the box's newest
   * sample, or null when it sent none in the last {@link GUEST_MEMORY_FRESH_MS}.
   */
  guestMemory(boxId: string): { usedMiB: number; totalMiB: number } | null;
  /** Delete what is past retention. */
  sweep(): number;
  /** Retry the writes that failed (every minute while started). */
  flushDirty(): void;
  start(): void;
  stop(): void;
}

/** How old a box's last memory sample may be for {@link PerfService.guestMemory}. */
export const GUEST_MEMORY_FRESH_MS = 3 * 60_000;

interface OpenMinute {
  minute: number;
  /** The box's organization and team, stamped on every row it writes. */
  scope: TenantScope;
  data: PerfBucketData;
  /** The last write of this minute failed; re-put before moving on. */
  dirty: boolean;
  /** The work score already stored. */
  workAt?: number;
  /** The disk probe already stored. */
  ioAt?: number;
}

/** A sample claiming a time this far ahead of the hub's clock is dropped, not filed in the future. */
const MAX_SKEW_MS = 10 * 60_000;

export function createPerfService(opts: PerfServiceOptions): PerfService {
  const { repo } = opts;
  const now = opts.now ?? Date.now;
  const retentionMs = opts.retentionDays * 86_400_000;
  /**
   * Each box's open minute, so a heartbeat folds without reading its bucket
   * back. The stored bucket is still written on every sample: a restart loses
   * nothing, and its `lastT` keeps a resent sample out after one.
   */
  const open = new Map<string, OpenMinute>();
  /** Each box's newest memory sample, at the hub's clock. */
  const lastMem = new Map<string, { at: number; usedMiB: number; totalMiB: number }>();
  let timer: NodeJS.Timeout | null = null;
  const fail = (boxId: string, e: unknown): void =>
    opts.log?.(`perf ingest failed box=${boxId}: ${e instanceof Error ? e.message : String(e)}`);
  /** Run one write; false (and a log line) when it threw. */
  const attempt = (boxId: string, write: () => void): boolean => {
    try {
      write();
      return true;
    } catch (e) {
      fail(boxId, e);
      return false;
    }
  };
  const stored = (boxId: string, minute: number, scope: TenantScope): PerfBucketData | null =>
    repo.getBucket(boxId, minute, scope)?.data ?? null;

  /** Re-put every open minute whose last write failed, so a box that stops reporting keeps it. */
  function flushDirty(): void {
    for (const [boxId, o] of open) {
      if (
        o.dirty &&
        attempt(boxId, () => repo.putBucket({ boxId, minute: o.minute, data: o.data }, o.scope))
      ) {
        o.dirty = false;
      }
    }
  }

  function sweep(): number {
    const cutoff = now() - retentionMs;
    for (const [boxId, o] of open) if (o.minute < cutoff) open.delete(boxId);
    try {
      return repo.prune(cutoff);
    } catch (e) {
      opts.log?.(`perf sweep failed: ${e instanceof Error ? e.message : String(e)}`);
      return 0;
    }
  }

  return {
    retentionDays: opts.retentionDays,
    guestMemory(boxId) {
      const m = lastMem.get(boxId);
      if (!m) return null;
      if (now() - m.at > GUEST_MEMORY_FRESH_MS) {
        lastMem.delete(boxId);
        return null;
      }
      return { usedMiB: m.usedMiB, totalMiB: m.totalMiB };
    },
    ingest(boxId, snapshot, scope = DEFAULT_TENANT_SCOPE) {
      const s = parseBoxResources(snapshot.resources);
      if (!s) return;
      const t = now();
      if (s.t > t + MAX_SKEW_MS || s.t < t - retentionMs) return;
      // A window over the cap spans a pause; a current ctl never sends one.
      if (s.dt > MAX_SAMPLE_WINDOW_MS) return;
      const minute = minuteOf(s.t);
      const cur = open.get(boxId);
      // A debounced push resends the cached sample, and a cloud poller can
      // fetch the same snapshot twice. Samples from one box only move forward
      // (the poller hands over the latest snapshot, never a backlog), so
      // anything not newer than what was folded is a resend.
      if (cur && (cur.data.lastT ?? 0) >= s.t) return;
      // The minute rolls over: its last write failed, so this is its last chance.
      if (cur && cur.minute !== minute && cur.dirty) {
        attempt(boxId, () =>
          repo.putBucket({ boxId, minute: cur.minute, data: cur.data }, cur.scope),
        );
      }
      let base: PerfBucketData | null;
      try {
        base = cur?.minute === minute ? cur.data : stored(boxId, minute, scope);
      } catch (e) {
        // Without the stored row, folding would overwrite it: skip this sample.
        fail(boxId, e);
        return;
      }
      if (base && (base.lastT ?? 0) >= s.t) return;
      if (s.mem) {
        lastMem.set(boxId, {
          at: t,
          usedMiB: Math.max(0, s.mem.total - s.mem.avail),
          totalMiB: s.mem.total,
        });
      }
      const entry: OpenMinute = {
        minute,
        scope,
        data: foldSample(base, s),
        dirty: true,
        ...(cur?.workAt !== undefined ? { workAt: cur.workAt } : {}),
        ...(cur?.ioAt !== undefined ? { ioAt: cur.ioAt } : {}),
      };
      // Held before the write: a write that loses the lock is carried by the
      // next sample's, which rewrites the whole minute.
      open.set(boxId, entry);
      if (attempt(boxId, () => repo.putBucket({ boxId, minute, data: entry.data }, scope))) {
        entry.dirty = false;
      }
      const w = s.work;
      if (w && w.at !== entry.workAt) {
        if (attempt(boxId, () => repo.putScore({ boxId, at: w.at, score: w.s, ms: w.ms }, scope))) {
          entry.workAt = w.at;
        }
      }
      const io = s.io;
      if (io && io.at !== entry.ioAt) {
        if (
          attempt(boxId, () =>
            repo.putIo(
              { boxId, at: io.at, w: io.w, ...(io.r !== undefined ? { r: io.r } : {}) },
              scope,
            ),
          )
        ) {
          entry.ioAt = io.at;
        }
      }
    },
    read(boxId, sinceMs, untilMs, filter = DEFAULT_TENANT_SCOPE) {
      const t = now();
      return {
        boxId,
        since: new Date(sinceMs).toISOString(),
        until: new Date(untilMs).toISOString(),
        retentionDays: opts.retentionDays,
        // The minute holding `since` overlaps the window, so it is included.
        buckets: repo
          .listBuckets(boxId, minuteOf(sinceMs), untilMs, filter)
          .map((row) => bucketView(row, row.minute + 60_000 > t)),
        scores: repo
          .listScores(boxId, filter)
          .map((r) => ({ at: new Date(r.at).toISOString(), score: r.score, ms: r.ms })),
        io: repo.listIo(boxId, filter).map((r) => ({
          at: new Date(r.at).toISOString(),
          w: r.w,
          ...(r.r !== undefined ? { r: r.r } : {}),
        })),
      };
    },
    boxSummaries(sinceMs, untilMs, filter = DEFAULT_TENANT_SCOPE) {
      const t = now();
      return repo
        .boxSummaries(minuteOf(sinceMs), untilMs, filter)
        .map(({ latest, score, ...r }) => ({
          ...r,
          boxId: latest.boxId,
          latest: bucketView(latest, latest.minute + 60_000 > t),
          ...(score
            ? { score: { at: new Date(score.at).toISOString(), score: score.score, ms: score.ms } }
            : {}),
        }));
    },
    async machines(sinceMs, untilMs, filter = DEFAULT_TENANT_SCOPE) {
      // A box measures its score and disk once per boot, so a box still up in
      // the window carries the numbers it measured before it, as the box list does.
      const rows = repo.boxSummaries(minuteOf(sinceMs), untilMs, filter).flatMap(({ latest }) => {
        const boxId = latest.boxId;
        const scores = repo
          .listScores(boxId, filter)
          .filter((r) => r.at < untilMs)
          .map((r) => r.score)
          .sort((a, b) => a - b);
        const io = repo
          .listIo(boxId, filter)
          .filter((r) => r.at < untilMs)
          .at(-1);
        if (scores.length === 0 && !io) return [];
        const mid = Math.floor(scores.length / 2);
        const score =
          scores.length === 0
            ? null
            : scores.length % 2
              ? scores[mid]!
              : (scores[mid - 1]! + scores[mid]!) / 2;
        return [
          { boxId, score, io: io ? { w: io.w, ...(io.r !== undefined ? { r: io.r } : {}) } : null },
        ];
      });
      return Promise.all(
        rows.map(
          async (r): Promise<PerfMachine> => ({
            boxId: r.boxId,
            place: opts.placeOf ? await opts.placeOf(r.boxId).catch(() => null) : null,
            score: r.score,
            io: r.io,
          }),
        ),
      );
    },
    sweep,
    flushDirty,
    start() {
      sweep();
      let ticks = 0;
      timer = setInterval(() => {
        flushDirty();
        if (++ticks % 60 === 0) sweep();
      }, 60_000);
      timer.unref();
    },
    stop() {
      if (timer) clearInterval(timer);
      timer = null;
    },
  };
}
