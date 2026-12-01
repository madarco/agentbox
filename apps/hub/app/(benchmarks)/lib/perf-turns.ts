// Agent throughput and model API errors (docs/sandbox-benchmark-plan.md,
// Phase 3): reads the per-turn rows the history repo derives from transcripts
// (`perf_turns`, `perf_api_errors`) for `GET /api/v1/perf/turns` and the box
// perf route, and drops them past `perf.retentionDays`. Numbers, model ids,
// placement and categories only.
//
// `PerfTurnsRepo` is the storage seam (sqlite in `../perf-turns-sqlite.ts`);
// this file holds no SQL.
import { API_ERROR_CATEGORIES, type ApiErrorCategory, type TenantFilter } from '@agentbox/core';
import type { PerfBucketView } from './perf';
import type { PerfErrorRow } from './perf-report';

export interface PerfTurnFilter {
  sinceMs: number;
  untilMs: number;
  agent?: string;
  model?: string;
  provider?: string;
  location?: string;
  boxId?: string;
  /** Whose rows: the default organization when omitted, as everywhere in the hub. */
  tenant?: TenantFilter;
}

export interface PerfTurnRow {
  boxId: string | null;
  agent: string;
  model: string | null;
  provider: string | null;
  size: string | null;
  location: string | null;
  outputTokens: number;
  startMs: number;
  endMs: number;
  ttftMs: number | null;
}

export interface PerfErrorCount {
  agent: string;
  model: string | null;
  provider: string | null;
  location: string | null;
  category: string;
  fatal: boolean;
  count: number;
}

export interface PerfTurnsRepo {
  /** Turns whose generation started in `[sinceMs, untilMs)`, oldest first. */
  listTurns(f: PerfTurnFilter): PerfTurnRow[];
  /** The newest `limit` turns of box `boxId` started in `[sinceMs, untilMs)`, oldest first. */
  recentBoxTurns(
    boxId: string,
    sinceMs: number,
    untilMs: number,
    limit: number,
    filter?: TenantFilter,
  ): PerfTurnRow[];
  /** Turns of box `boxId` whose generation overlaps `[sinceMs, untilMs)`, oldest first. */
  boxSpans(
    boxId: string,
    sinceMs: number,
    untilMs: number,
    filter?: TenantFilter,
  ): Array<[number, number]>;
  /** Error counts in `[sinceMs, untilMs)`, by agent, model, provider, location, category, fatal. */
  countErrors(f: PerfTurnFilter): PerfErrorCount[];
  /** Error rows in `[sinceMs, untilMs)` with their time, oldest first. */
  listErrors(f: PerfTurnFilter): PerfErrorRow[];
  /** Turns per model in the window, most first; a model with only API errors has 0. */
  modelCounts(f: PerfTurnFilter): Array<{ model: string; turns: number }>;
  /** Delete rows older than `beforeMs`, in every organization; how many. */
  prune(beforeMs: number): number;
}

export interface Percentiles {
  p10: number;
  p50: number;
  p90: number;
}

export interface PerfTurnGroup {
  agent: string;
  model: string | null;
  provider: string | null;
  location: string | null;
  /** Every turn in the window. */
  turns: number;
  /** Turns with at least `minTokens` output: what the percentiles are over. */
  measured: number;
  outputTokens: number;
  /** Output tokens per second of generation; null with no measured turn. */
  tps: Percentiles | null;
  /** Time to first token, where the agent records it (codex). */
  ttftMs: { p50: number; n: number } | null;
  errors: Partial<Record<ApiErrorCategory, number>>;
  /** Errors that ended the turn (the rest were retried). */
  fatalErrors: number;
}

export interface PerfTurnsReport {
  since: string;
  until: string;
  retentionDays: number;
  minTokens: number;
  groups: PerfTurnGroup[];
}

/** One turn on the box route: no session, no text. */
export interface PerfTurnView {
  minute: string;
  agent: string;
  model: string | null;
  outputTokens: number;
  durationMs: number;
  tps: number;
  ttftMs?: number;
}

/** A Phase 2 bucket with the agent's split of the minute (shares, 0-1). */
export type PerfBucketWithShare = PerfBucketView & {
  agentShare?: { working: number; model: number; tools: number; idle: number };
};

/** Phase 0 counted turns of 200+ output tokens: below that the wait for the first token dominates. */
export const DEFAULT_MIN_TOKENS = 200;
export const BOX_TURNS_MAX = 200;

const r1 = (n: number): number => Math.round(n * 10) / 10;
const r2 = (n: number): number => Math.round(n * 100) / 100;

/** Linear-interpolated percentile of an ascending array. */
export function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return NaN;
  const i = (sorted.length - 1) * p;
  const lo = Math.floor(i);
  const hi = Math.ceil(i);
  return sorted[lo]! + (sorted[hi]! - sorted[lo]!) * (i - lo);
}

export function tokensPerSecond(
  t: Pick<PerfTurnRow, 'outputTokens' | 'startMs' | 'endMs'>,
): number {
  const s = (t.endMs - t.startMs) / 1000;
  return s > 0 ? t.outputTokens / s : 0;
}

const groupKey = (g: {
  agent: string;
  model: string | null;
  provider: string | null;
  location: string | null;
}): string => JSON.stringify([g.agent, g.model, g.provider, g.location]);

/** Turns and error counts → one group per agent, model, provider and location. Pure. */
export function aggregateTurns(
  turns: readonly PerfTurnRow[],
  errors: readonly PerfErrorCount[],
  minTokens: number,
): PerfTurnGroup[] {
  const acc = new Map<string, PerfTurnGroup & { rates: number[]; ttfts: number[] }>();
  const get = (k: {
    agent: string;
    model: string | null;
    provider: string | null;
    location: string | null;
  }): PerfTurnGroup & { rates: number[]; ttfts: number[] } => {
    const key = groupKey(k);
    let g = acc.get(key);
    if (!g) {
      g = {
        agent: k.agent,
        model: k.model,
        provider: k.provider,
        location: k.location,
        turns: 0,
        measured: 0,
        outputTokens: 0,
        tps: null,
        ttftMs: null,
        errors: {},
        fatalErrors: 0,
        rates: [],
        ttfts: [],
      };
      acc.set(key, g);
    }
    return g;
  };
  for (const t of turns) {
    const g = get(t);
    g.turns++;
    g.outputTokens += t.outputTokens;
    if (t.outputTokens >= minTokens && t.endMs > t.startMs) {
      g.measured++;
      g.rates.push(tokensPerSecond(t));
    }
    if (t.ttftMs !== null && t.ttftMs > 0) g.ttfts.push(t.ttftMs);
  }
  const known = new Set<string>(API_ERROR_CATEGORIES);
  for (const e of errors) {
    const g = get(e);
    const cat = (known.has(e.category) ? e.category : 'unknown') as ApiErrorCategory;
    g.errors[cat] = (g.errors[cat] ?? 0) + e.count;
    if (e.fatal) g.fatalErrors += e.count;
  }
  return [...acc.values()]
    .map(({ rates, ttfts, ...g }) => {
      rates.sort((a, b) => a - b);
      ttfts.sort((a, b) => a - b);
      return {
        ...g,
        tps: rates.length
          ? {
              p10: r1(percentile(rates, 0.1)),
              p50: r1(percentile(rates, 0.5)),
              p90: r1(percentile(rates, 0.9)),
            }
          : null,
        ttftMs: ttfts.length ? { p50: Math.round(percentile(ttfts, 0.5)), n: ttfts.length } : null,
      };
    })
    .sort((a, b) => b.turns - a.turns || a.agent.localeCompare(b.agent));
}

/** Merge overlapping spans. Pure; input in any order. */
export function mergeSpans(
  spans: ReadonlyArray<readonly [number, number]>,
): Array<[number, number]> {
  const sorted = spans.filter(([a, b]) => b > a).sort((x, y) => x[0] - y[0]);
  const out: Array<[number, number]> = [];
  for (const [a, b] of sorted) {
    const last = out[out.length - 1];
    if (last && a <= last[1]) last[1] = Math.max(last[1], b);
    else out.push([a, b]);
  }
  return out;
}

/**
 * Each bucket's agent split: `working` from the sampler's agent state counts,
 * `model` the share of the minute inside a turn's generation, `tools` the rest
 * of the working time (the agent busy, not waiting on the model). Pure.
 */
export function withAgentShare(
  buckets: readonly PerfBucketView[],
  spans: ReadonlyArray<readonly [number, number]>,
): PerfBucketWithShare[] {
  const merged = mergeSpans(spans);
  let j = 0;
  return buckets.map((b) => {
    const start = Date.parse(b.minute);
    const end = start + 60_000;
    while (j < merged.length && merged[j]![1] <= start) j++;
    let covered = 0;
    for (let k = j; k < merged.length && merged[k]![0] < end; k++) {
      covered += Math.min(end, merged[k]![1]) - Math.max(start, merged[k]![0]);
    }
    const samples = Object.values(b.agent).reduce((n, v) => n + v, 0);
    if (samples === 0) return b;
    const model = Math.min(1, covered / 60_000);
    // A 15 s sampler can miss a short turn the transcript has.
    const working = Math.max((b.agent.working ?? 0) / samples, model);
    return {
      ...b,
      agentShare: {
        working: r2(working),
        model: r2(model),
        tools: r2(working - model),
        idle: r2(1 - working),
      },
    };
  });
}

export interface PerfTurnsService {
  readonly retentionDays: number;
  report(f: PerfTurnFilter, minTokens: number): PerfTurnsReport;
  /** Raw rows for the Phase 4 aggregates (`perf-report.ts`); pass `model` to keep it bounded. */
  rows(f: PerfTurnFilter): { turns: PerfTurnRow[]; errors: PerfErrorRow[] };
  /** Turns per model in the window, most first. */
  models(f: PerfTurnFilter): Array<{ model: string; turns: number }>;
  /** The box route's additions: its throughput groups and its latest turns. */
  boxThroughput(
    boxId: string,
    sinceMs: number,
    untilMs: number,
    minTokens: number,
    filter?: TenantFilter,
  ): { throughput: PerfTurnGroup[]; turns: PerfTurnView[] };
  /** Phase 2 buckets of box `boxId` with each minute's agent split. */
  withShares(
    boxId: string,
    buckets: readonly PerfBucketView[],
    filter?: TenantFilter,
  ): PerfBucketWithShare[];
  sweep(): number;
  start(): void;
  stop(): void;
}

export function createPerfTurnsService(opts: {
  repo: PerfTurnsRepo;
  retentionDays: number;
  now?: () => number;
  log?: (line: string) => void;
}): PerfTurnsService {
  const { repo } = opts;
  const now = opts.now ?? Date.now;
  let timer: NodeJS.Timeout | null = null;
  const sweep = (): number => {
    try {
      return repo.prune(now() - opts.retentionDays * 86_400_000);
    } catch (e) {
      opts.log?.(`perf turns sweep failed: ${e instanceof Error ? e.message : String(e)}`);
      return 0;
    }
  };
  return {
    retentionDays: opts.retentionDays,
    report(f, minTokens) {
      return {
        since: new Date(f.sinceMs).toISOString(),
        until: new Date(f.untilMs).toISOString(),
        retentionDays: opts.retentionDays,
        minTokens,
        groups: aggregateTurns(repo.listTurns(f), repo.countErrors(f), minTokens),
      };
    },
    rows(f) {
      return { turns: repo.listTurns(f), errors: repo.listErrors(f) };
    },
    models(f) {
      return repo.modelCounts(f);
    },
    boxThroughput(boxId, sinceMs, untilMs, minTokens, filter) {
      const f = { sinceMs, untilMs, boxId, ...(filter ? { tenant: filter } : {}) };
      return {
        throughput: aggregateTurns(repo.listTurns(f), repo.countErrors(f), minTokens),
        turns: repo.recentBoxTurns(boxId, sinceMs, untilMs, BOX_TURNS_MAX, filter).map((t) => ({
          minute: new Date(t.startMs - (t.startMs % 60_000)).toISOString(),
          agent: t.agent,
          model: t.model,
          outputTokens: t.outputTokens,
          durationMs: t.endMs - t.startMs,
          tps: r1(tokensPerSecond(t)),
          ...(t.ttftMs !== null ? { ttftMs: t.ttftMs } : {}),
        })),
      };
    },
    withShares(boxId, buckets, filter) {
      if (buckets.length === 0) return [];
      const since = Date.parse(buckets[0]!.minute);
      const until = Date.parse(buckets[buckets.length - 1]!.minute) + 60_000;
      return withAgentShare(buckets, repo.boxSpans(boxId, since, until, filter));
    },
    sweep,
    start() {
      sweep();
      timer = setInterval(sweep, 60 * 60_000);
      timer.unref();
    },
    stop() {
      if (timer) clearInterval(timer);
      timer = null;
    },
  };
}
