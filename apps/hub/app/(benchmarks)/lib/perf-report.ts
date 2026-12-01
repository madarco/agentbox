// The Performance view's aggregates (docs/sandbox-benchmark-plan.md, Phase 4):
// boot time and failure rates from the activity ledger, lifecycle op timings,
// and per-hour throughput by placement for one model. Pure: the routes hand in
// rows, and Phase 5's daily submission builds its payload from the same
// functions. Nothing returned names a box, project, repo or session.
import type { ApiErrorCategory, LifecycleErrorCategory, StepTiming } from '@agentbox/core';
import type { ActivityEvent } from '@agentbox/relay';
import {
  bucketFlags,
  bucketState,
  PERF_FLAGS,
  throttledShare,
  type PerfFlag,
  type PerfState,
} from '../../../lib/perf-flags';
import type { LocalRankGroup } from '@agentbox/usage-view';
import type { PerfBucketView, PerfMachine } from './perf';
import { percentile, tokensPerSecond, type PerfTurnRow } from './perf-turns';

/** Below this many samples a percentile is noise: it is returned as null, the count stays. */
export const MIN_SAMPLES = 5;

export interface Spread {
  n: number;
  p50: number | null;
  p90: number | null;
}

export function spread(values: readonly number[], min = MIN_SAMPLES): Spread {
  const sorted = [...values].sort((a, b) => a - b);
  if (sorted.length < min) return { n: sorted.length, p50: null, p90: null };
  return {
    n: sorted.length,
    p50: Math.round(percentile(sorted, 0.5)),
    p90: Math.round(percentile(sorted, 0.9)),
  };
}

// ── boot ──

export interface BootStepStat extends Spread {
  step: StepTiming['step'];
}

/** Boot time of the creates that came up, per provider, size and landed location. */
export interface BootGroup {
  provider: string;
  size: string | null;
  location: string | null;
  ready: number;
  /** Job start to ready, minus a browser re-login (a human's wait), ms. */
  totalMs: Spread;
  /** In first-seen order (the providers' create order). */
  steps: BootStepStat[];
}

/**
 * Create failures per provider. Not per placement: a failed create often has no
 * landed size or location (it never got a server), so a placement split would
 * file its failures apart from the successes they should be counted against.
 */
export interface FailureGroup {
  provider: string;
  ready: number;
  /** Failures the rate counts (every category but `config`). */
  failed: number;
  /** The user's own configuration (a size or location that does not exist): not the provider's. */
  configFailed: number;
  /** `failed / (ready + failed)`; null with no attempt counted. */
  failureRate: number | null;
  errors: Partial<Record<LifecycleErrorCategory, number>>;
  /** The step each failed create ended on. */
  steps: Partial<Record<StepTiming['step'], number>>;
}

const placementKey = (
  e: Pick<ActivityEvent, 'provider' | 'size' | 'location' | 'landedLocation'>,
) =>
  JSON.stringify([e.provider ?? 'unknown', e.size ?? null, e.landedLocation ?? e.location ?? null]);

/** Boot time: the create's duration without the human part of it. */
export function bootMs(e: Pick<ActivityEvent, 'durationMs' | 'steps'>): number | undefined {
  if (e.durationMs === undefined) return undefined;
  const relogin = (e.steps ?? [])
    .filter((s) => s.step === 'agent-relogin')
    .reduce((n, s) => n + s.ms, 0);
  return Math.max(0, e.durationMs - relogin);
}

/** `box.ready` rows → boot time per provider, size and location. Pure. */
export function aggregateBoot(events: readonly ActivityEvent[]): BootGroup[] {
  const acc = new Map<string, BootGroup & { totals: number[]; stepMs: Map<string, number[]> }>();
  for (const e of events) {
    if (e.type !== 'box.ready') continue;
    const key = placementKey(e);
    let g = acc.get(key);
    if (!g) {
      g = {
        provider: e.provider ?? 'unknown',
        size: e.size ?? null,
        location: e.landedLocation ?? e.location ?? null,
        ready: 0,
        totalMs: { n: 0, p50: null, p90: null },
        steps: [],
        totals: [],
        stepMs: new Map(),
      };
      acc.set(key, g);
    }
    g.ready++;
    const ms = bootMs(e);
    if (ms !== undefined) g.totals.push(ms);
    for (const s of e.steps ?? []) {
      if (!s.ok) continue;
      const list = g.stepMs.get(s.step) ?? [];
      list.push(s.ms);
      g.stepMs.set(s.step, list);
    }
  }
  return [...acc.values()]
    .map(({ totals, stepMs, ...g }) => ({
      ...g,
      totalMs: spread(totals),
      steps: [...stepMs.entries()].map(([step, ms]) => ({
        step: step as StepTiming['step'],
        ...spread(ms),
      })),
    }))
    .sort((a, b) => b.ready - a.ready || a.provider.localeCompare(b.provider));
}

/** `box.ready` / `box.failed` rows → the create failure rate per provider. Pure. */
export function aggregateFailures(events: readonly ActivityEvent[]): FailureGroup[] {
  const acc = new Map<string, FailureGroup>();
  for (const e of events) {
    if (e.type !== 'box.ready' && e.type !== 'box.failed') continue;
    const provider = e.provider ?? 'unknown';
    let g = acc.get(provider);
    if (!g) {
      g = {
        provider,
        ready: 0,
        failed: 0,
        configFailed: 0,
        failureRate: null,
        errors: {},
        steps: {},
      };
      acc.set(provider, g);
    }
    if (e.type === 'box.ready') {
      g.ready++;
      continue;
    }
    const cat = e.errorCategory ?? 'unknown';
    g.errors[cat] = (g.errors[cat] ?? 0) + 1;
    if (cat === 'config') g.configFailed++;
    else g.failed++;
    const last = e.steps?.[e.steps.length - 1];
    if (last && !last.ok) g.steps[last.step] = (g.steps[last.step] ?? 0) + 1;
  }
  return [...acc.values()]
    .map((g) => {
      const attempts = g.ready + g.failed;
      return {
        ...g,
        failureRate: attempts > 0 ? Math.round((g.failed / attempts) * 1000) / 1000 : null,
      };
    })
    .sort(
      (a, b) =>
        b.ready + b.failed + b.configFailed - (a.ready + a.failed + a.configFailed) ||
        a.provider.localeCompare(b.provider),
    );
}

// ── the Benchmarks ranking ──

/**
 * A ledger row's provider as `canonicalActivityProvider` (`@agentbox/relay`,
 * which a route must not bundle) names a box's placement: `docker:<host>` is
 * remote Docker, none is local Docker.
 */
export function ledgerProvider(p: string | undefined): string {
  const raw = p?.trim() || 'docker';
  return raw.includes(':') ? 'remote-docker' : raw;
}

/**
 * `box.ready` rows and the boxes' CPU and disk numbers → one sample group per
 * provider, size and location, for `localRankings` (`@agentbox/usage-view`).
 * A box the hub no longer places is left out. Pure.
 */
export function rankingGroups(
  events: readonly ActivityEvent[],
  machines: readonly PerfMachine[],
): LocalRankGroup[] {
  const acc = new Map<string, LocalRankGroup>();
  const groupOf = (provider: string, size: string | null, location: string | null) => {
    const key = JSON.stringify([provider, size, location]);
    let g = acc.get(key);
    if (!g) {
      g = { provider, size, location, boots: [], boxes: 0, scores: [], ioW: [], ioR: [] };
      acc.set(key, g);
    }
    return g;
  };
  for (const e of events) {
    if (e.type !== 'box.ready') continue;
    const ms = bootMs(e);
    if (ms === undefined) continue;
    groupOf(
      ledgerProvider(e.provider),
      e.size ?? null,
      e.landedLocation ?? e.location ?? null,
    ).boots.push(ms);
  }
  for (const m of machines) {
    if (!m.place) continue;
    const g = groupOf(m.place.provider, m.place.size ?? null, m.place.location ?? null);
    g.boxes++;
    if (m.score !== null && m.score > 0) g.scores.push(m.score);
    if (m.io) {
      g.ioW.push(m.io.w);
      if (m.io.r !== undefined) g.ioR.push(m.io.r);
    }
  }
  return [...acc.values()];
}

// ── lifecycle ops ──

export const OP_OF_TYPE: Partial<Record<ActivityEvent['type'], string>> = {
  'box.started': 'start',
  'box.stopped': 'stop',
  'box.paused': 'pause',
  'box.resumed': 'resume',
  'box.checkpointed': 'checkpoint',
};

export interface OpGroup {
  provider: string;
  op: string;
  ok: number;
  failed: number;
  errors: Partial<Record<LifecycleErrorCategory, number>>;
  ms: Spread;
}

/** Lifecycle op rows → duration and failures per provider and op. Pure. */
export function aggregateOps(events: readonly ActivityEvent[]): OpGroup[] {
  const acc = new Map<string, OpGroup & { durations: number[] }>();
  for (const e of events) {
    const op = e.type === 'box.op-failed' ? e.op : OP_OF_TYPE[e.type];
    if (!op) continue;
    const provider = e.provider ?? 'unknown';
    const key = JSON.stringify([provider, op]);
    let g = acc.get(key);
    if (!g) {
      g = { provider, op, ok: 0, failed: 0, errors: {}, ms: spread([]), durations: [] };
      acc.set(key, g);
    }
    if (e.type === 'box.op-failed') {
      g.failed++;
      const cat = e.errorCategory ?? 'unknown';
      g.errors[cat] = (g.errors[cat] ?? 0) + 1;
    } else {
      g.ok++;
      // A lifecycle row written before Phase 1 has no duration.
      if (e.durationMs !== undefined) g.durations.push(e.durationMs);
    }
  }
  return [...acc.values()]
    .map(({ durations, ...g }) => ({ ...g, ms: spread(durations) }))
    .sort((a, b) => a.provider.localeCompare(b.provider) || a.op.localeCompare(b.op));
}

/** The ledger types `aggregateBoot` and `aggregateOps` read. */
export const BOOT_EVENT_TYPES = [
  'box.ready',
  'box.failed',
  'box.started',
  'box.stopped',
  'box.paused',
  'box.resumed',
  'box.checkpointed',
  'box.op-failed',
] as const satisfies ReadonlyArray<ActivityEvent['type']>;

// ── throughput by placement ──

export interface PerfErrorRow {
  agent: string;
  model: string | null;
  provider: string | null;
  location: string | null;
  category: string;
  fatal: boolean;
  tsMs: number;
}

export interface ThroughputPoint {
  /** Start of the bucket, ISO-8601. */
  t: string;
  turns: number;
  /** Turns with at least `minTokens` output: what `tpsP50` is over. */
  measured: number;
  /** Null below `MIN_SAMPLES` measured turns. */
  tpsP50: number | null;
  /** Every API error in the bucket. */
  errors: number;
  /** The subscription's own usage limit: counted, but not throttling. */
  planLimit: number;
  /** Errors other than the plan limit per 100 turns; null with no turn. */
  errorRate: number | null;
}

export interface ThroughputSeries {
  provider: string | null;
  location: string | null;
  turns: number;
  measured: number;
  tps: Spread;
  errors: number;
  points: ThroughputPoint[];
}

const PLAN_LIMIT: ApiErrorCategory = 'plan-limit';

/**
 * One model's turns and errors → one series per provider and location, bucketed
 * by `bucketMs` from `sinceMs`. Only buckets with a turn or an error are listed. Pure.
 */
export function throughputSeries(
  turns: readonly PerfTurnRow[],
  errors: readonly PerfErrorRow[],
  opts: { sinceMs: number; bucketMs: number; minTokens: number },
): ThroughputSeries[] {
  type Cell = { turns: number; rates: number[]; errors: number; planLimit: number };
  const acc = new Map<
    string,
    { provider: string | null; location: string | null; cells: Map<number, Cell>; all: number[] }
  >();
  const cellOf = (provider: string | null, location: string | null, ms: number): Cell => {
    const key = JSON.stringify([provider, location]);
    let s = acc.get(key);
    if (!s) {
      s = { provider, location, cells: new Map(), all: [] };
      acc.set(key, s);
    }
    const b = opts.sinceMs + Math.floor((ms - opts.sinceMs) / opts.bucketMs) * opts.bucketMs;
    let c = s.cells.get(b);
    if (!c) {
      c = { turns: 0, rates: [], errors: 0, planLimit: 0 };
      s.cells.set(b, c);
    }
    return c;
  };
  for (const t of turns) {
    const c = cellOf(t.provider, t.location, t.startMs);
    c.turns++;
    if (t.outputTokens >= opts.minTokens && t.endMs > t.startMs) {
      const r = tokensPerSecond(t);
      c.rates.push(r);
      acc.get(JSON.stringify([t.provider, t.location]))!.all.push(r);
    }
  }
  for (const e of errors) {
    const c = cellOf(e.provider, e.location, e.tsMs);
    c.errors++;
    if (e.category === PLAN_LIMIT) c.planLimit++;
  }
  const r1 = (n: number): number => Math.round(n * 10) / 10;
  return [...acc.values()]
    .map((s) => {
      const points = [...s.cells.entries()]
        .sort((a, b) => a[0] - b[0])
        .map(([b, c]): ThroughputPoint => {
          const rates = [...c.rates].sort((x, y) => x - y);
          return {
            t: new Date(b).toISOString(),
            turns: c.turns,
            measured: rates.length,
            tpsP50: rates.length >= MIN_SAMPLES ? r1(percentile(rates, 0.5)) : null,
            errors: c.errors,
            planLimit: c.planLimit,
            errorRate: c.turns > 0 ? r1(((c.errors - c.planLimit) / c.turns) * 100) : null,
          };
        });
      const sorted = [...s.all].sort((a, b) => a - b);
      return {
        provider: s.provider,
        location: s.location,
        turns: points.reduce((n, p) => n + p.turns, 0),
        measured: sorted.length,
        tps:
          sorted.length >= MIN_SAMPLES
            ? {
                n: sorted.length,
                p50: r1(percentile(sorted, 0.5)),
                p90: r1(percentile(sorted, 0.9)),
              }
            : { n: sorted.length, p50: null, p90: null },
        errors: points.reduce((n, p) => n + p.errors, 0),
        points,
      };
    })
    .sort((a, b) => b.turns - a.turns);
}

// ── box summaries ──

export interface BoxPerfSummary {
  /** The newest minute in the window, ISO-8601. */
  minute: string;
  /** Samples folded into that minute. */
  n: number;
  cpus: number;
  /** Own CPU (cgroup) % of one CPU, minute average; absent without cgroup v2. */
  use?: number;
  /** `/proc/stat` busy, % of every visible CPU (in a container, the host's view). */
  busy: number;
  steal: number;
  /** Throttled periods %, when every sample carried them. */
  throttled?: number;
  psi?: { cpu?: number; io?: number; mem?: number };
  /** Memory in use, % of the box's total (cgroup limit or RAM). */
  memUsed?: number;
  /** What the box was doing that minute. */
  activity: PerfState;
  flags: PerfFlag[];
  /** Minutes in the window, how many carried any flag, and how many carried each. */
  minutes: number;
  stalledMinutes: number;
  flagged: Partial<Record<PerfFlag, number>>;
  /** The latest work score (sha256 kernel, higher is faster). */
  score?: { score: number; at: string };
}

const r1b = (n: number): number => Math.round(n * 10) / 10;

/**
 * A box's newest minute plus the window's counts (minutes, minutes with any
 * flag, minutes per flag bit in `PERF_FLAGS` order) → its summary. Pure; the
 * counts come from the store, so no other bucket is read.
 */
export function summarizeBox(
  b: PerfBucketView,
  counts: { minutes: number; stalled: number; byBit: readonly number[] },
  score?: { at: string; score: number },
): BoxPerfSummary {
  const flagged: Partial<Record<PerfFlag, number>> = {};
  PERF_FLAGS.forEach((f, i) => {
    const n = counts.byBit[i] ?? 0;
    if (n > 0) flagged[f] = n;
  });
  const stalledMinutes = counts.stalled;
  const thr = throttledShare(b);
  const psi = b.psi
    ? {
        ...(b.psi.cpu ? { cpu: b.psi.cpu.some.avg } : {}),
        ...(b.psi.io ? { io: b.psi.io.some.avg } : {}),
        ...(b.psi.mem ? { mem: b.psi.mem.some.avg } : {}),
      }
    : undefined;
  return {
    minute: b.minute,
    n: b.n,
    cpus: b.cpus,
    ...(b.use ? { use: b.use.avg } : {}),
    busy: b.busy.avg,
    steal: b.steal.avg,
    ...(thr !== undefined ? { throttled: r1b(thr) } : {}),
    ...(psi ? { psi } : {}),
    ...(b.memAvailMiB && b.memTotalMiB
      ? { memUsed: r1b((1 - b.memAvailMiB.avg / b.memTotalMiB) * 100) }
      : {}),
    activity: bucketState(b),
    flags: bucketFlags(b),
    minutes: counts.minutes,
    stalledMinutes,
    flagged,
    ...(score ? { score: { score: score.score, at: score.at } } : {}),
  };
}
