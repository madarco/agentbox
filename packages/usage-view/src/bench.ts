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

/**
 * Community provider plugins the benchmark knows by name. Any other plugin is
 * sent as `other`, with no size or location. Not in `PROVIDER_IDS`: usage shares
 * do not know them.
 */
export const BENCH_PLUGIN_PROVIDERS = ['islo', 'sprites', 'tenki'] as const;

/** Every provider a submission may name: the built-ins, the known plugins, `host` and `other`. */
export const BENCH_PROVIDERS = [...PROVIDER_IDS, ...BENCH_PLUGIN_PROVIDERS] as const;
export type BenchProvider = (typeof BENCH_PROVIDERS)[number];

export const BENCH_VERSION = 1 as const;
/** Largest body the receiver reads; a realistic busy day is a small fraction of it (tested). */
export const BENCH_MAX_BYTES = 256 * 1024;
/** Rows per section per day, and days per submission. */
export const BENCH_LIMITS = { rows: 100, days: 8 } as const;
/**
 * The site's public page hides a row seen from fewer distinct submitters than this.
 * 1 while few hubs share (owner's call, 2026-12-14): a row can show one hub's day.
 * Raise it back to 3 once more hubs contribute.
 */
export const BENCH_MIN_SUBMITTERS = 1;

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
  /** The CPU work score (sha256 kernel, about 1000 = one modern server core). */
  score: [50, 100, 150, 200, 250, 300, 350, 400, 500, 600, 800, 1000, 1300, 1600, 2000],
  /** Disk throughput, MB/s. */
  mbps: [10, 25, 50, 75, 100, 150, 200, 300, 400, 600, 800, 1000, 1500, 2000, 3000, 5000],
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

/**
 * What a docker engine runs on (docker and remote-docker rows only, both
 * optional so a hub from before them stays valid): the container `runtime`, and
 * the `host` class, `local` for a desktop runtime or bare metal and `datacenter`
 * for a Linux VM whose DMI vendor is a cloud (the vendor is never sent). The
 * chip family is in the docker row's size label (`apple-m3-8c-8g`).
 */
export const BENCH_RUNTIMES = [
  'docker-desktop',
  'orbstack',
  'colima',
  'rancher-desktop',
  'podman',
  'wsl2',
  'native',
  'native-vm',
] as const;
export const BENCH_HOSTS = ['local', 'datacenter'] as const;
export type BenchRuntime = (typeof BENCH_RUNTIMES)[number];
export type BenchHost = (typeof BENCH_HOSTS)[number];

const engine = {
  runtime: z.enum(BENCH_RUNTIMES).optional(),
  host: z.enum(BENCH_HOSTS).optional(),
};

const placement = {
  provider: z.enum(BENCH_PROVIDERS),
  size: z.string().regex(BENCH_SIZE_RE).nullable(),
  location: z.string().regex(BENCH_LOCATION_RE).nullable(),
  ...engine,
  agent: z.enum(BENCH_AGENTS),
  work: z.enum(WORK_BUCKETS),
};

/** `runtime` and `host` describe a docker engine: no other provider carries them. */
const engineOnlyOnDocker = (r: { provider: string; runtime?: string; host?: string }) =>
  (r.runtime === undefined && r.host === undefined) ||
  r.provider === 'docker' ||
  r.provider === 'remote-docker';

/**
 * Plausibility caps for one hub's row of one day. Generous for a real hub, and
 * what keeps a single post from carrying millions of fake samples.
 */
export const BENCH_ROW_CAPS = {
  creates: 2000,
  turns: 200_000,
  /** 1440 minutes a day for each of up to 200 boxes. */
  minutes: 1440 * 200,
  boxes: 500,
} as const;

/** A row's size and location only mean something for a known provider. */
const otherHasNoPlace = (r: { provider: string; size: string | null; location: string | null }) =>
  r.provider !== 'other' || (r.size === null && r.location === null);

/** No histogram may hold more samples than the count it describes. */
const within = (h: readonly number[] | undefined, n: number): boolean =>
  h === undefined || histCount(h) <= n;

type RowCaps = { readonly [K in keyof typeof BENCH_ROW_CAPS]: number };

/** The four row schemas under one set of plausibility caps (user data and lab each have theirs). */
function rowSchemas(caps: RowCaps) {
  const boot = z
    .strictObject({
      ...placement,
      ok: count.max(caps.creates),
      failed: count.max(caps.creates),
      failedBy: counts(BENCH_LIFECYCLE_ERRORS),
      failedAt: counts(BENCH_STEPS),
      /** Successful creates' boot time (steps summed, minus `agent-relogin`). */
      total: hist('ms').optional(),
      steps: z.partialRecord(z.enum(BENCH_STEPS), hist('ms')),
    })
    .refine(otherHasNoPlace, 'provider other carries no size or location')
    .refine(engineOnlyOnDocker, 'only docker rows carry runtime or host')
    .refine(
      (r) =>
        within(r.total, r.ok) &&
        Object.values(r.steps).every((h) => within(h, r.ok)) &&
        Object.values(r.failedBy).reduce<number>((n, v) => n + (v ?? 0), 0) <= r.failed &&
        Object.values(r.failedAt).reduce<number>((n, v) => n + (v ?? 0), 0) <= r.failed,
      'counts are not consistent',
    );

  const turns = z
    .strictObject({
      ...placement,
      model: z.string().regex(BENCH_MODEL_RE),
      turns: count.max(caps.turns),
      /** Turns with 200+ output tokens: what `tps` is over. */
      measured: count.max(caps.turns),
      tps: hist('tps').optional(),
      ttft: hist('ttft').optional(),
      errors: counts(BENCH_API_ERRORS),
      fatal: count.max(caps.turns),
    })
    .refine(otherHasNoPlace, 'provider other carries no size or location')
    .refine(engineOnlyOnDocker, 'only docker rows carry runtime or host')
    .refine(
      (r) => r.measured <= r.turns && within(r.tps, r.measured) && within(r.ttft, r.turns),
      'counts are not consistent',
    );

  const resources = z
    .strictObject({
      ...placement,
      state: z.enum(BENCH_STATES),
      minutes: count.min(1).max(caps.minutes),
      steal: hist('pct'),
      iow: hist('pct'),
      throttle: hist('pct').optional(),
      psiCpu: hist('pct').optional(),
      psiIo: hist('pct').optional(),
      psiMem: hist('pct').optional(),
    })
    .refine(otherHasNoPlace, 'provider other carries no size or location')
    .refine(engineOnlyOnDocker, 'only docker rows carry runtime or host')
    .refine(
      (r) =>
        (['steal', 'iow', 'throttle', 'psiCpu', 'psiIo', 'psiMem'] as const).every((k) =>
          within(r[k], r.minutes),
        ),
      'counts are not consistent',
    );

  /**
   * One sample per box per day: the box's median work score and its latest disk
   * probe (write+fsync and O_DIRECT read MB/s). What the CPU and I/O rankings read.
   */
  const machines = z
    .strictObject({
      provider: z.enum(BENCH_PROVIDERS),
      size: z.string().regex(BENCH_SIZE_RE).nullable(),
      location: z.string().regex(BENCH_LOCATION_RE).nullable(),
      ...engine,
      boxes: count.min(1).max(caps.boxes),
      score: hist('score').optional(),
      ioW: hist('mbps').optional(),
      ioR: hist('mbps').optional(),
    })
    .refine(otherHasNoPlace, 'provider other carries no size or location')
    .refine(engineOnlyOnDocker, 'only docker rows carry runtime or host')
    .refine(
      (r) => within(r.score, r.boxes) && within(r.ioW, r.boxes) && within(r.ioR, r.boxes),
      'counts are not consistent',
    );

  return { boot, turns, resources, machines };
}

const USER_ROWS = rowSchemas(BENCH_ROW_CAPS);
export const BenchBootRow = USER_ROWS.boot;
export const BenchTurnRow = USER_ROWS.turns;
export const BenchResourceRow = USER_ROWS.resources;
export const BenchMachineRow = USER_ROWS.machines;

/**
 * A rollup cell: the sum of many hubs' capped rows, so none of the per-hub caps
 * or consistency checks apply (capping rounds, and a busy cell passes any one
 * hub's maximum). Only shape and non-negative integers are checked: what the
 * page reads back from the site's own table.
 */
const nn = z.number().int().min(0);
const lhist = (kind: HistKind) => z.array(nn).length(BENCH_EDGES[kind].length + 1);
const lcounts = <T extends readonly [string, ...string[]]>(keys: T) =>
  z.partialRecord(z.enum(keys), nn);
const rollupPlace = {
  provider: z.enum(BENCH_PROVIDERS),
  size: z.string().regex(BENCH_SIZE_RE).nullable(),
  location: z.string().regex(BENCH_LOCATION_RE).nullable(),
  ...engine,
};
export const BENCH_ROLLUP_ROWS = {
  boot: z.strictObject({
    ...placement,
    ok: nn,
    failed: nn,
    failedBy: lcounts(BENCH_LIFECYCLE_ERRORS),
    failedAt: lcounts(BENCH_STEPS),
    total: lhist('ms').optional(),
    steps: z.partialRecord(z.enum(BENCH_STEPS), lhist('ms')),
  }),
  turns: z.strictObject({
    ...placement,
    model: z.string().regex(BENCH_MODEL_RE),
    turns: nn,
    measured: nn,
    tps: lhist('tps').optional(),
    ttft: lhist('ttft').optional(),
    errors: lcounts(BENCH_API_ERRORS),
    fatal: nn,
  }),
  resources: z.strictObject({
    ...placement,
    state: z.enum(BENCH_STATES),
    minutes: nn,
    steal: lhist('pct'),
    iow: lhist('pct'),
    throttle: lhist('pct').optional(),
    psiCpu: lhist('pct').optional(),
    psiIo: lhist('pct').optional(),
    psiMem: lhist('pct').optional(),
  }),
  machines: z.strictObject({
    ...rollupPlace,
    boxes: nn,
    score: lhist('score').optional(),
    ioW: lhist('mbps').optional(),
    ioR: lhist('mbps').optional(),
  }),
} as const;

export type BenchBootRow = z.infer<typeof BenchBootRow>;
export type BenchTurnRow = z.infer<typeof BenchTurnRow>;
export type BenchResourceRow = z.infer<typeof BenchResourceRow>;
export type BenchMachineRow = z.infer<typeof BenchMachineRow>;

type Keyed = {
  provider: string;
  size: string | null;
  location: string | null;
  runtime?: string;
  host?: string;
  agent: string;
};

/** The engine fields join a key only when set, so every key from before them is unchanged. */
const eng = (r: { runtime?: string; host?: string }): unknown[] =>
  r.runtime === undefined && r.host === undefined ? [] : [r.runtime ?? null, r.host ?? null];

export const bootKey = (r: Keyed & { work: string }): string =>
  JSON.stringify([r.provider, r.size, r.location, r.agent, r.work, ...eng(r)]);
export const turnKey = (r: Keyed & { work: string; model: string }): string =>
  JSON.stringify([r.provider, r.size, r.location, r.agent, r.work, r.model, ...eng(r)]);
export const resourceKey = (r: Keyed & { work: string; state: string }): string =>
  JSON.stringify([r.provider, r.size, r.location, r.agent, r.work, r.state, ...eng(r)]);
export const machineKey = (r: Omit<Keyed, 'agent'>): string =>
  JSON.stringify([r.provider, r.size, r.location, ...eng(r)]);

function unique<T extends z.ZodType>(
  row: T,
  key: (r: z.infer<T>) => string,
  what: string,
  max: number = BENCH_LIMITS.rows,
) {
  return z
    .array(row)
    .max(max)
    .superRefine((rows, ctx) => {
      const seen = new Set<string>();
      for (const r of rows) {
        const k = key(r);
        if (seen.has(k)) ctx.addIssue({ code: 'custom', message: `duplicate ${what} row ${k}` });
        seen.add(k);
      }
    });
}

const dayString = z
  .string()
  .regex(DAY_RE)
  .refine((d) => new Date(`${d}T00:00:00Z`).toISOString().startsWith(d), 'invalid date');

export const BenchDay = z.strictObject({
  day: dayString,
  boot: unique(BenchBootRow, bootKey, 'boot'),
  turns: unique(BenchTurnRow, turnKey, 'turn'),
  resources: unique(BenchResourceRow, resourceKey, 'resource'),
  machines: unique(BenchMachineRow, machineKey, 'machine'),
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

/** JSON text at most BENCH_MAX_BYTES, refusing any `__proto__` / `constructor` / `prototype` key. */
function parseCappedJson(rawText: string, what: string): unknown {
  if (new TextEncoder().encode(rawText).length > BENCH_MAX_BYTES) {
    throw new Error(`${what} body over ${BENCH_MAX_BYTES} bytes`);
  }
  return JSON.parse(rawText, (key, value: unknown) => {
    if (FORBIDDEN_KEYS.has(key)) throw new Error(`forbidden key in ${what} body: ${key}`);
    return value;
  });
}

/**
 * Parse a submission body. Refuses more than BENCH_MAX_BYTES and any
 * `__proto__` / `constructor` / `prototype` key. Store the returned value
 * re-serialized, never the raw text.
 */
export function parseBenchBody(rawText: string): BenchSubmission {
  return BenchSubmission.parse(parseCappedJson(rawText, 'bench'));
}

// ── lab runs (docs/bench-lab-plan.md, Phase 3) ──
//
// The contract between the hub's lab sender and the site's POST /api/bench/lab.
// A lab run is one batch of short-lived boxes AgentBox itself schedules across
// providers, sizes and locations; the hub sends each run once (and again, whole,
// on a retry: the site replaces a run by its id). The rows are exactly
// BenchDay's, with the same enums, histogram edges and catalog rules, so the
// site adds lab rows to user-data rows; only the caps are lab-sized.
//
//   { v: 1,
//     run: { id, day },               // the hub's run id, the UTC day the run started
//     day: { boot, turns, resources, machines } }
//
// Lab data is ours: no submitter, no secret per run (the bearer is the site's
// BENCH_LAB_TOKEN), and it never counts as a hub toward a user-data threshold.

/** A hub's lab run id: random, meaningless outside the lab, safe in a URL path. */
export const BENCH_LAB_RUN_RE = /^[A-Za-z0-9_-]{8,64}$/;

/**
 * Lab-sized caps: per row, a run has at most a few dozen boxes of one placement
 * (one per matrix cell), each alive for minutes; per section, a `full` matrix's
 * cells times agents, work buckets, models and states stays well under `rows`.
 */
export const BENCH_LAB_ROW_CAPS = {
  creates: 50,
  turns: 1000,
  /** Ten box-days: a stuck box is destroyed at the cell deadline long before. */
  minutes: 1440 * 10,
  boxes: 50,
} as const satisfies RowCaps;
export const BENCH_LAB_LIMITS = { rows: 200 } as const;

const LAB_ROWS = rowSchemas(BENCH_LAB_ROW_CAPS);

export const BenchLabDay = z.strictObject({
  boot: unique(LAB_ROWS.boot, bootKey, 'boot', BENCH_LAB_LIMITS.rows),
  turns: unique(LAB_ROWS.turns, turnKey, 'turn', BENCH_LAB_LIMITS.rows),
  resources: unique(LAB_ROWS.resources, resourceKey, 'resource', BENCH_LAB_LIMITS.rows),
  machines: unique(LAB_ROWS.machines, machineKey, 'machine', BENCH_LAB_LIMITS.rows),
});
export type BenchLabDay = z.infer<typeof BenchLabDay>;

export const BenchLabSubmission = z.strictObject({
  v: z.literal(BENCH_VERSION),
  run: z.strictObject({
    id: z.string().regex(BENCH_LAB_RUN_RE),
    /** UTC day (`YYYY-MM-DD`) the run started; the site takes the last 35 days. */
    day: dayString,
  }),
  day: BenchLabDay,
});
export type BenchLabSubmission = z.infer<typeof BenchLabSubmission>;

/** Parse a lab run body, with the same size and key guards as `parseBenchBody`. */
export function parseBenchLabBody(rawText: string): BenchLabSubmission {
  return BenchLabSubmission.parse(parseCappedJson(rawText, 'bench lab'));
}

// ── model ids ──

/** Families whose public model ids the benchmark keeps. */
const MODEL_FAMILIES = new Set([
  'claude',
  'gpt',
  'codex',
  'chatgpt',
  'gemini',
  'gemma',
  'grok',
  'deepseek',
  'qwen',
  'qwq',
  'llama',
  'mistral',
  'mixtral',
  'codestral',
  'devstral',
  'magistral',
  'kimi',
  'glm',
  'minimax',
  'command',
  'sonar',
  'nova',
  'phi',
]);
/** Words a public id carries after its family: tiers and editions, never an org. */
const MODEL_WORDS = new Set([
  'opus',
  'sonnet',
  'haiku',
  'mini',
  'nano',
  'pro',
  'flash',
  'lite',
  'turbo',
  'codex',
  'max',
  'instant',
  'coder',
  'thinking',
  'chat',
  'reasoner',
  'astra',
  'k2',
  'air',
  'large',
  'medium',
  'small',
  'plus',
  'high',
  'low',
  'fast',
  'oss',
  'r1',
  'v3',
]);
/** A version part: `5`, `4o`, `3.5`, `1.5b` style; never a date (more than 3 digits). */
const VERSION_RE = /^\d{1,3}(\.\d{1,3})?[a-z]?$/;

/**
 * A model id cut to its public family, tiers and version, or `other`. The
 * routing prefix (`anthropic/`, `openrouter/openai/`) is dropped, a fine-tune
 * (any `:`) refused, and the id stops at the first part that is neither a
 * version nor a known tier word, so `gpt-4o-acme-prod` is `gpt-4o`,
 * `claude-opus-4-1-20250805` is `claude-opus-4-1`, and `acme-model` is `other`.
 * Shared by the hub (what it sends) and the site (what it shows).
 */
export function canonicalModel(raw: string | null | undefined): string {
  if (!raw) return 'unknown';
  const id = raw.trim().toLowerCase();
  if (id.includes(':')) return 'other';
  const parts = id.slice(id.lastIndexOf('/') + 1).split('-');
  const head = parts[0] ?? '';
  // `o3`, `o4-mini`: OpenAI's reasoning series is family and version in one.
  const oSeries = /^o[1-9]$/.test(head);
  if (!MODEL_FAMILIES.has(head) && !oSeries) return 'other';
  const out = [head];
  let versioned = oSeries;
  for (const p of parts.slice(1)) {
    if (VERSION_RE.test(p)) versioned = true;
    else if (!MODEL_WORDS.has(p)) break;
    out.push(p);
  }
  const canon = out.join('-');
  return versioned && BENCH_MODEL_RE.test(canon) ? canon : 'other';
}

// ── merging (the site's rollup, and the page across days) ──

export type BenchSection = 'boot' | 'turns' | 'resources' | 'machines';
export const BENCH_SECTION_NAMES: readonly BenchSection[] = [
  'boot',
  'turns',
  'resources',
  'machines',
];

type AnyRow = Record<string, unknown>;

/**
 * `a + sign * b`, number by number: counts add, histograms add bin by bin,
 * count maps add key by key; strings (the row's key fields) are `a`'s. The
 * rollup adds a hub's row with sign 1 and takes its previous one out with -1.
 */
export function addRows<R>(a: R, b: R, sign: 1 | -1 = 1): R {
  const add = (x: unknown, y: unknown): unknown => {
    if (typeof x === 'number' || typeof y === 'number') {
      return (typeof x === 'number' ? x : 0) + sign * (typeof y === 'number' ? y : 0);
    }
    if (Array.isArray(x) || Array.isArray(y)) {
      const xs = (x as number[] | undefined) ?? [];
      const ys = (y as number[] | undefined) ?? [];
      const n = Math.max(xs.length, ys.length);
      return Array.from({ length: n }, (_, i) => (xs[i] ?? 0) + sign * (ys[i] ?? 0));
    }
    if ((x && typeof x === 'object') || (y && typeof y === 'object')) {
      const xo = (x ?? {}) as AnyRow;
      const yo = (y ?? {}) as AnyRow;
      const out: AnyRow = {};
      for (const k of new Set([...Object.keys(xo), ...Object.keys(yo)])) out[k] = add(xo[k], yo[k]);
      return out;
    }
    return x ?? y;
  };
  return normalizeRow(add(a, b) as R);
}

/** Drop zero counts from count maps and all-zero histograms, as the schema writes them. */
export function normalizeRow<R>(row: R): R {
  const out: AnyRow = {};
  for (const [k, v] of Object.entries(row as AnyRow)) {
    if (Array.isArray(v)) {
      if (v.some((x) => x !== 0) || k === 'steal' || k === 'iow') out[k] = v;
    } else if (v && typeof v === 'object') {
      out[k] = normalizeRow(v);
      // Nested histograms (`steps`): drop the empty ones.
      for (const [kk, vv] of Object.entries(out[k] as AnyRow)) {
        if ((Array.isArray(vv) && !vv.some((x) => x !== 0)) || vv === 0) {
          delete (out[k] as AnyRow)[kk];
        }
      }
    } else {
      out[k] = v;
    }
  }
  return out as R;
}

const WEIGHT_FIELDS = new Set(['ok', 'failed', 'turns', 'minutes', 'boxes']);

/**
 * What one network address (and, inside it, one submitter id) may put into one
 * displayed cell per day, however many ids and rows it sends: above it the
 * part is scaled down. Set so a busy honest hub is not cut (the heaviest hub
 * measured creates a few dozen boxes and runs a few thousand turns a day), and
 * so a single address counts as at most one busy hub in any cell.
 */
export const BENCH_WEIGHT = {
  boot: { cap: 100, of: (r: AnyRow) => Number(r.ok) + Number(r.failed) },
  turns: { cap: 5000, of: (r: AnyRow) => Number(r.turns) },
  /** Ten box-days of minutes. */
  resources: { cap: 14_400, of: (r: AnyRow) => Number(r.minutes) },
  machines: { cap: 20, of: (r: AnyRow) => Number(r.boxes) },
} as const;

/**
 * One hub's row scaled down to the section's weight cap, so no single hub can
 * outweigh the others in a cell (a flood of fake creates cannot push a
 * provider's failure rate to 100% on its own). Rows under the cap pass as they are.
 */
export function capRow<R>(section: BenchSection, row: R): R {
  const { cap, of } = BENCH_WEIGHT[section];
  const w = of(row as AnyRow);
  if (!(w > cap)) return row;
  const f = cap / w;
  // The weight counts round; everything they bound (histogram bins, category
  // counts, `measured`, `fatal`) floors, so the scaled row keeps the schema's
  // invariants: a sum of floors never exceeds the rounded total.
  const floor = (v: unknown): unknown => {
    if (typeof v === 'number') return Math.floor(v * f);
    if (Array.isArray(v)) return v.map((x: number) => Math.floor(x * f));
    if (v && typeof v === 'object') {
      return Object.fromEntries(Object.entries(v as AnyRow).map(([k, x]) => [k, floor(x)]));
    }
    return v;
  };
  const out: AnyRow = {};
  for (const [k, v] of Object.entries(row as AnyRow)) {
    out[k] = WEIGHT_FIELDS.has(k) && typeof v === 'number' ? Math.round(v * f) : floor(v);
  }
  return normalizeRow(out as R);
}

export const mergeBoot = (a: BenchBootRow, b: BenchBootRow): BenchBootRow => addRows(a, b);
export const mergeTurn = (a: BenchTurnRow, b: BenchTurnRow): BenchTurnRow => addRows(a, b);
export const mergeResource = (a: BenchResourceRow, b: BenchResourceRow): BenchResourceRow =>
  addRows(a, b);
export const mergeMachine = (a: BenchMachineRow, b: BenchMachineRow): BenchMachineRow =>
  addRows(a, b);

export const BENCH_SECTIONS = {
  boot: { key: bootKey, merge: mergeBoot, schema: BenchBootRow },
  turns: { key: turnKey, merge: mergeTurn, schema: BenchTurnRow },
  resources: { key: resourceKey, merge: mergeResource, schema: BenchResourceRow },
  machines: { key: machineKey, merge: mergeMachine, schema: BenchMachineRow },
} as const;

/** Merge days' rows section by section: one row per key. Pure. */
export function mergeBenchDays(days: readonly Pick<BenchDay, BenchSection>[]): {
  boot: Map<string, BenchBootRow>;
  turns: Map<string, BenchTurnRow>;
  resources: Map<string, BenchResourceRow>;
  machines: Map<string, BenchMachineRow>;
} {
  const into = <R>(m: Map<string, R>, rows: readonly R[], key: (r: R) => string) => {
    for (const r of rows) {
      const k = key(r);
      const cur = m.get(k);
      m.set(k, cur ? addRows(cur, r) : structuredClone(r));
    }
  };
  const out = {
    boot: new Map<string, BenchBootRow>(),
    turns: new Map<string, BenchTurnRow>(),
    resources: new Map<string, BenchResourceRow>(),
    machines: new Map<string, BenchMachineRow>(),
  };
  for (const d of days) {
    into(out.boot, d.boot, bootKey);
    into(out.turns, d.turns, turnKey);
    into(out.resources, d.resources, resourceKey);
    into(out.machines, d.machines, machineKey);
  }
  return out;
}
