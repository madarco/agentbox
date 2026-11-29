// The anonymous sandbox benchmark submission (docs/sandbox-benchmark-plan.md,
// Phases 5 and 6): what a hub posts to agent-box.sh/api/bench when
// `bench.share` is on, and what the site stores and merges into /bench.
//
// Shared by the sender (apps/hub) and the receiver (apps/web), so one schema
// decides both what may leave a hub and what the site accepts. Everything is a
// count, a histogram over fixed edges, an enum or a short catalog id (size,
// location, model): no box, project, repo, branch, session or host names, no
// ids, no paths, no time finer than the day.
import { z } from 'zod';
import { AGENT_IDS, PROVIDER_IDS } from './schema.js';

export const BENCH_VERSION = 1 as const;
/** Largest body the receiver reads; a realistic busy day is a small fraction of it (tested). */
export const BENCH_MAX_BYTES = 256 * 1024;
/** Rows per section per day, and days per submission. */
export const BENCH_LIMITS = { rows: 300, days: 8 } as const;
/** The site's public page hides a row seen from fewer distinct submitters than this. */
export const BENCH_MIN_SUBMITTERS = 3;

export const BENCH_AGENTS = [...AGENT_IDS, 'none'] as const;

/** Copy of `LIFECYCLE_STEPS` (create steps only) from @agentbox/core; a hub test pins them equal. */
export const BENCH_STEPS = [
  'preflight',
  'image',
  'prepare-workspace',
  'provision',
  'seed-workspace',
  'install-agents',
  'push-credentials',
  'carry',
  'bootstrap',
  'register',
  'clone-repo',
  'agent-login',
  'agent-relogin',
  'agent-start',
  'restore',
  'finalize',
] as const;

/** Copy of `LIFECYCLE_ERROR_CATEGORIES` from @agentbox/core. */
export const BENCH_LIFECYCLE_ERRORS = [
  'capacity',
  'config',
  'quota',
  'auth',
  'network',
  'timeout',
  'image',
  'provider-5xx',
  'agent-login',
  'oom',
  'unknown',
] as const;

/** Copy of `API_ERROR_CATEGORIES` from @agentbox/core. */
export const BENCH_API_ERRORS = [
  'plan-limit',
  'rate-limit',
  'overloaded',
  'server-error',
  'connection',
  'timeout',
  'auth',
  'invalid-request',
  'unknown',
] as const;

/** The box's CPU work score (Phase 2: sha256 kernel, about 1000 = one modern server core), bucketed. */
export const WORK_BUCKETS = ['unknown', '0-99', '100-199', '200-399', '400-799', '800+'] as const;

/** What the box was doing in a resource minute. */
export const BENCH_STATES = ['boot', 'agent', 'idle'] as const;

export type BenchStep = (typeof BENCH_STEPS)[number];
export type BenchLifecycleError = (typeof BENCH_LIFECYCLE_ERRORS)[number];
export type BenchApiError = (typeof BENCH_API_ERRORS)[number];
export type WorkBucket = (typeof WORK_BUCKETS)[number];
export type BenchState = (typeof BENCH_STATES)[number];
export type BenchAgent = (typeof BENCH_AGENTS)[number];

export function workBucket(score: number | null | undefined): WorkBucket {
  if (score === null || score === undefined || !Number.isFinite(score) || score <= 0) {
    return 'unknown';
  }
  if (score < 100) return '0-99';
  if (score < 200) return '100-199';
  if (score < 400) return '200-399';
  if (score < 800) return '400-799';
  return '800+';
}

// ── histograms ──

/**
 * Fixed upper edges per metric. A histogram is `edges.length + 1` counts: bin 0
 * holds values below `edges[0]`, bin i values in `[edges[i-1], edges[i])`, the last
 * bin everything from the last edge up.
 */
export const BENCH_EDGES = {
  /** Durations (boot, a step), ms. */
  ms: [
    100, 250, 500, 1000, 2000, 3000, 5000, 7500, 10_000, 15_000, 20_000, 30_000, 45_000, 60_000,
    90_000, 120_000, 180_000, 300_000, 600_000,
  ],
  /** Output tokens per second. */
  tps: [10, 20, 30, 40, 50, 60, 70, 80, 90, 100, 110, 120, 140, 160, 200, 250, 300],
  /** Time to first token, ms. */
  ttft: [250, 500, 750, 1000, 1500, 2000, 3000, 5000, 7500, 10_000, 20_000, 60_000],
  /** A percentage (steal, throttling, PSI, iowait). */
  pct: [0.1, 0.5, 1, 2, 3, 5, 7.5, 10, 15, 20, 30, 40, 60, 80],
} as const;

export type HistKind = keyof typeof BENCH_EDGES;

export function emptyHist(kind: HistKind): number[] {
  return new Array<number>(BENCH_EDGES[kind].length + 1).fill(0);
}

export function histBin(kind: HistKind, value: number): number {
  const edges = BENCH_EDGES[kind];
  let i = 0;
  while (i < edges.length && value >= edges[i]!) i++;
  return i;
}

/** Add one value (in place) and return the histogram. */
export function histAdd(h: number[], kind: HistKind, value: number): number[] {
  if (Number.isFinite(value)) h[histBin(kind, value)]! += 1;
  return h;
}

export function histMerge(a: readonly number[], b: readonly number[]): number[] {
  return a.map((v, i) => v + (b[i] ?? 0));
}

export const histCount = (h: readonly number[]): number => h.reduce((n, v) => n + v, 0);

/**
 * The approximate `p` quantile (0-1): linear inside the bin that holds it, the
 * first bin starting at 0 and the open last bin read as its lower edge. Null for
 * an empty histogram.
 */
export function histQuantile(h: readonly number[], kind: HistKind, p: number): number | null {
  const n = histCount(h);
  if (n === 0) return null;
  const edges = BENCH_EDGES[kind];
  const target = p * n;
  let seen = 0;
  for (let i = 0; i < h.length; i++) {
    const c = h[i]!;
    if (c === 0) continue;
    if (seen + c >= target) {
      const lo = i === 0 ? 0 : edges[i - 1]!;
      if (i >= edges.length) return lo;
      const hi = edges[i]!;
      return lo + (hi - lo) * Math.min(1, Math.max(0, (target - seen) / c));
    }
    seen += c;
  }
  return edges[edges.length - 1]!;
}

// ── schema ──

const count = z.number().int().min(0).max(10_000_000);
const hist = (kind: HistKind) =>
  z
    .array(count)
    .length(BENCH_EDGES[kind].length + 1)
    .refine((h) => histCount(h) > 0, 'empty histogram');
const counts = <T extends readonly [string, ...string[]]>(keys: T) =>
  z.partialRecord(z.enum(keys), count.min(1));

/** A provider's catalog id for a size (`cx23`, `s-2vcpu-4gb`). */
export const BENCH_SIZE_RE = /^[a-z0-9][a-z0-9._-]{0,39}$/;
/** A region or zone (`nbg1`, `iad1`, `us-east-1`), or `local` for docker. */
export const BENCH_LOCATION_RE = /^[a-z0-9][a-z0-9._-]{0,31}$/;
/** A public model id (`claude-opus-5-5`, `gpt-6-astra`): no routing prefix, no fine-tune suffix. */
export const BENCH_MODEL_RE = /^[a-z0-9][a-z0-9.-]{0,63}$/;
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
export const BENCH_SUBMITTER_RE = /^[A-Za-z0-9_-]{22}$/;

const placement = {
  provider: z.enum(PROVIDER_IDS),
  size: z.string().regex(BENCH_SIZE_RE).nullable(),
  location: z.string().regex(BENCH_LOCATION_RE).nullable(),
  agent: z.enum(BENCH_AGENTS),
  work: z.enum(WORK_BUCKETS),
};

export const BenchBootRow = z.strictObject({
  ...placement,
  ok: count,
  failed: count,
  failedBy: counts(BENCH_LIFECYCLE_ERRORS),
  failedAt: counts(BENCH_STEPS),
  /** Successful creates' boot time (steps summed, minus `agent-relogin`). */
  total: hist('ms').optional(),
  steps: z.partialRecord(z.enum(BENCH_STEPS), hist('ms')),
});

export const BenchTurnRow = z.strictObject({
  ...placement,
  model: z.string().regex(BENCH_MODEL_RE),
  turns: count,
  /** Turns with 200+ output tokens: what `tps` is over. */
  measured: count,
  tps: hist('tps').optional(),
  ttft: hist('ttft').optional(),
  errors: counts(BENCH_API_ERRORS),
  fatal: count,
});

export const BenchResourceRow = z.strictObject({
  ...placement,
  state: z.enum(BENCH_STATES),
  minutes: count.min(1),
  steal: hist('pct'),
  iow: hist('pct'),
  throttle: hist('pct').optional(),
  psiCpu: hist('pct').optional(),
  psiIo: hist('pct').optional(),
  psiMem: hist('pct').optional(),
});

export type BenchBootRow = z.infer<typeof BenchBootRow>;
export type BenchTurnRow = z.infer<typeof BenchTurnRow>;
export type BenchResourceRow = z.infer<typeof BenchResourceRow>;

type Keyed = { provider: string; size: string | null; location: string | null; agent: string };

export const bootKey = (r: Keyed & { work: string }): string =>
  JSON.stringify([r.provider, r.size, r.location, r.agent, r.work]);
export const turnKey = (r: Keyed & { work: string; model: string }): string =>
  JSON.stringify([r.provider, r.size, r.location, r.agent, r.work, r.model]);
export const resourceKey = (r: Keyed & { work: string; state: string }): string =>
  JSON.stringify([r.provider, r.size, r.location, r.agent, r.work, r.state]);

function unique<T extends z.ZodType>(row: T, key: (r: z.infer<T>) => string, what: string) {
  return z
    .array(row)
    .max(BENCH_LIMITS.rows)
    .superRefine((rows, ctx) => {
      const seen = new Set<string>();
      for (const r of rows) {
        const k = key(r);
        if (seen.has(k)) ctx.addIssue({ code: 'custom', message: `duplicate ${what} row ${k}` });
        seen.add(k);
      }
    });
}

export const BenchDay = z.strictObject({
  day: z
    .string()
    .regex(DAY_RE)
    .refine((d) => new Date(`${d}T00:00:00Z`).toISOString().startsWith(d), 'invalid date'),
  boot: unique(BenchBootRow, bootKey, 'boot'),
  turns: unique(BenchTurnRow, turnKey, 'turn'),
  resources: unique(BenchResourceRow, resourceKey, 'resource'),
});
export type BenchDay = z.infer<typeof BenchDay>;

export const BenchSubmission = z.strictObject({
  v: z.literal(BENCH_VERSION),
  submitter: z.string().regex(BENCH_SUBMITTER_RE),
  days: z
    .array(BenchDay)
    .min(1)
    .max(BENCH_LIMITS.days)
    .superRefine((days, ctx) => {
      if (new Set(days.map((d) => d.day)).size !== days.length) {
        ctx.addIssue({ code: 'custom', message: 'duplicate day' });
      }
    }),
});
export type BenchSubmission = z.infer<typeof BenchSubmission>;

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/**
 * Parse a submission body. Refuses more than BENCH_MAX_BYTES and any
 * `__proto__` / `constructor` / `prototype` key. Store the returned value
 * re-serialized, never the raw text.
 */
export function parseBenchBody(rawText: string): BenchSubmission {
  if (new TextEncoder().encode(rawText).length > BENCH_MAX_BYTES) {
    throw new Error(`bench body over ${BENCH_MAX_BYTES} bytes`);
  }
  const json: unknown = JSON.parse(rawText, (key, value: unknown) => {
    if (FORBIDDEN_KEYS.has(key)) throw new Error(`forbidden key in bench body: ${key}`);
    return value;
  });
  return BenchSubmission.parse(json);
}

// ── merging (the site's rollup, and the page across days) ──

const addCounts = <K extends string>(
  a: Partial<Record<K, number>>,
  b: Partial<Record<K, number>>,
): Partial<Record<K, number>> => {
  const out: Partial<Record<K, number>> = { ...a };
  for (const k of Object.keys(b) as K[]) out[k] = (out[k] ?? 0) + (b[k] ?? 0);
  return out;
};
const addHist = (a: number[] | undefined, b: number[] | undefined): number[] | undefined =>
  a && b ? histMerge(a, b) : (a ?? b)?.slice();

export function mergeBoot(a: BenchBootRow, b: BenchBootRow): BenchBootRow {
  const steps: BenchBootRow['steps'] = { ...a.steps };
  for (const k of Object.keys(b.steps) as BenchStep[]) steps[k] = addHist(steps[k], b.steps[k]);
  const total = addHist(a.total, b.total);
  return {
    ...a,
    ok: a.ok + b.ok,
    failed: a.failed + b.failed,
    failedBy: addCounts(a.failedBy, b.failedBy),
    failedAt: addCounts(a.failedAt, b.failedAt),
    ...(total ? { total } : {}),
    steps,
  };
}

export function mergeTurn(a: BenchTurnRow, b: BenchTurnRow): BenchTurnRow {
  const tps = addHist(a.tps, b.tps);
  const ttft = addHist(a.ttft, b.ttft);
  return {
    ...a,
    turns: a.turns + b.turns,
    measured: a.measured + b.measured,
    ...(tps ? { tps } : {}),
    ...(ttft ? { ttft } : {}),
    errors: addCounts(a.errors, b.errors),
    fatal: a.fatal + b.fatal,
  };
}

export function mergeResource(a: BenchResourceRow, b: BenchResourceRow): BenchResourceRow {
  const opt = (k: 'throttle' | 'psiCpu' | 'psiIo' | 'psiMem') => {
    const v = addHist(a[k], b[k]);
    return v ? { [k]: v } : {};
  };
  return {
    ...a,
    minutes: a.minutes + b.minutes,
    steal: histMerge(a.steal, b.steal),
    iow: histMerge(a.iow, b.iow),
    ...opt('throttle'),
    ...opt('psiCpu'),
    ...opt('psiIo'),
    ...opt('psiMem'),
  };
}

export type BenchSection = 'boot' | 'turns' | 'resources';

export const BENCH_SECTIONS = {
  boot: { key: bootKey, merge: mergeBoot },
  turns: { key: turnKey, merge: mergeTurn },
  resources: { key: resourceKey, merge: mergeResource },
} as const;

/** Merge days' rows section by section: one row per key. Pure. */
export function mergeBenchDays(days: readonly Pick<BenchDay, BenchSection>[]): {
  boot: Map<string, BenchBootRow>;
  turns: Map<string, BenchTurnRow>;
  resources: Map<string, BenchResourceRow>;
} {
  const boot = new Map<string, BenchBootRow>();
  const turns = new Map<string, BenchTurnRow>();
  const resources = new Map<string, BenchResourceRow>();
  const into = <R>(
    m: Map<string, R>,
    rows: readonly R[],
    key: (r: R) => string,
    merge: (a: R, b: R) => R,
  ) => {
    for (const r of rows) {
      const k = key(r);
      const cur = m.get(k);
      m.set(k, cur ? merge(cur, r) : structuredClone(r));
    }
  };
  for (const d of days) {
    into(boot, d.boot, bootKey, mergeBoot);
    into(turns, d.turns, turnKey, mergeTurn);
    into(resources, d.resources, resourceKey, mergeResource);
  }
  return { boot, turns, resources };
}
