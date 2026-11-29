// The public /bench page's numbers, from the rollup rows (pure). Rows are merged
// into the page's coarser cells, and a cell seen from fewer than
// BENCH_MIN_SUBMITTERS distinct submitters is dropped here, on the server, so it
// never reaches the browser.
import {
  BENCH_MIN_SUBMITTERS,
  BENCH_SECTIONS,
  BENCH_STEPS,
  BenchBootRow,
  BenchResourceRow,
  BenchTurnRow,
  histCount,
  histQuantile,
  type BenchApiError,
  type BenchLifecycleError,
  type BenchSection,
  type BenchState,
  type BenchStep,
  type HistKind,
} from '@agentbox/usage-view';
import type { RollupRow } from './store';

/** How far back the page reads. */
export const BENCH_WINDOW_DAYS = 30;

export interface Spread {
  p10: number;
  p50: number;
  p90: number;
}

export interface BootCell {
  provider: string;
  size: string | null;
  location: string | null;
  submitters: number;
  creates: number;
  /** Successful creates' boot time, ms. */
  boot: Spread | null;
  /** Median of each step that ran, ms, in step order. */
  steps: Array<{ step: BenchStep; p50: number; n: number }>;
  /** Failed creates over all creates, both without the user's own `config` errors. */
  failureRate: number;
  failures: number;
  failedBy: Array<{ category: BenchLifecycleError; n: number }>;
}

export interface TurnCell {
  agent: string;
  model: string;
  provider: string;
  location: string | null;
  submitters: number;
  turns: number;
  measured: number;
  tps: Spread | null;
  ttftP50: number | null;
  /** Errors per turn, retried ones included. */
  errorRate: number;
  /** `rate-limit` + `overloaded` per turn: the throttling signal. */
  throttleRate: number;
  errorsBy: Array<{ category: BenchApiError; n: number }>;
}

export interface ResourceCell {
  provider: string;
  size: string | null;
  location: string | null;
  state: BenchState;
  submitters: number;
  minutes: number;
  steal: Spread | null;
  throttle: Spread | null;
  psiCpu: Spread | null;
  psiIo: Spread | null;
  psiMem: Spread | null;
}

export interface BenchView {
  windowDays: number;
  sinceDay: string;
  minSubmitters: number;
  boot: BootCell[];
  turns: TurnCell[];
  resources: ResourceCell[];
  /** Rows the threshold hid, so the page can say how much is withheld. */
  hidden: number;
}

const spread = (h: readonly number[] | undefined, kind: HistKind): Spread | null => {
  if (!h || histCount(h) === 0) return null;
  return {
    p10: histQuantile(h, kind, 0.1)!,
    p50: histQuantile(h, kind, 0.5)!,
    p90: histQuantile(h, kind, 0.9)!,
  };
};

const sorted = <K extends string>(rec: Partial<Record<K, number>>) =>
  (Object.entries(rec) as Array<[K, number]>)
    .filter(([, n]) => n > 0)
    .sort((a, b) => b[1] - a[1])
    .map(([category, n]) => ({ category, n }));

interface Group<R> {
  row: R;
  /** Submitter ids per calendar month (ids rotate monthly). */
  months: Map<string, Set<string>>;
}

/** Distinct submitters: the largest month's count, so a hub across a month boundary counts once. */
const submittersOf = (g: Group<unknown>): number =>
  Math.max(0, ...[...g.months.values()].map((s) => s.size));

function group<R>(
  rows: readonly RollupRow[],
  section: BenchSection,
  parse: (d: unknown) => R | null,
  cellKey: (r: R) => string,
  project: (r: R) => R,
): Map<string, Group<R>> {
  const merge = BENCH_SECTIONS[section].merge as unknown as (a: R, b: R) => R;
  const out = new Map<string, Group<R>>();
  for (const raw of rows) {
    if (raw.section !== section) continue;
    const r = parse(raw.data);
    if (!r) continue;
    const p = project(r);
    const k = cellKey(p);
    const month = raw.day.slice(0, 7);
    let g = out.get(k);
    if (!g) {
      g = { row: p, months: new Map() };
      out.set(k, g);
    } else {
      g.row = merge(g.row, p);
    }
    let ids = g.months.get(month);
    if (!ids) g.months.set(month, (ids = new Set()));
    for (const id of raw.submitters) ids.add(id);
  }
  return out;
}

const parser =
  <R>(schema: { safeParse(d: unknown): { success: true; data: R } | { success: false } }) =>
  (d: unknown): R | null => {
    const p = schema.safeParse(d);
    return p.success ? p.data : null;
  };

export function benchView(
  rows: readonly RollupRow[],
  sinceDay: string,
  minSubmitters = BENCH_MIN_SUBMITTERS,
): BenchView {
  let hidden = 0;
  const keep = <R>(m: Map<string, Group<R>>): Array<{ row: R; submitters: number }> => {
    const out: Array<{ row: R; submitters: number }> = [];
    for (const g of m.values()) {
      const n = submittersOf(g);
      if (n >= minSubmitters) out.push({ row: g.row, submitters: n });
      else hidden++;
    }
    return out;
  };

  // Boot: one cell per provider, size and location (agents and work buckets merged).
  const boot = keep(
    group(
      rows,
      'boot',
      parser(BenchBootRow),
      (r) => JSON.stringify([r.provider, r.size, r.location]),
      (r) => ({ ...r, agent: 'none' as const, work: 'unknown' as const }),
    ),
  ).map(({ row: r, submitters }): BootCell => {
    const config = r.failedBy.config ?? 0;
    const failures = Math.max(0, r.failed - config);
    const creates = r.ok + failures;
    const { config: _drop, ...failedBy } = r.failedBy;
    return {
      provider: r.provider,
      size: r.size,
      location: r.location,
      submitters,
      creates,
      boot: spread(r.total, 'ms'),
      steps: BENCH_STEPS.flatMap((step) => {
        const h = r.steps[step];
        if (!h || step === 'agent-relogin') return [];
        return [{ step, p50: histQuantile(h, 'ms', 0.5)!, n: histCount(h) }];
      }),
      failureRate: creates > 0 ? failures / creates : 0,
      failures,
      failedBy: sorted(failedBy),
    };
  });

  // Turns: one cell per agent, model, provider and location.
  const turns = keep(
    group(
      rows,
      'turns',
      parser(BenchTurnRow),
      (r) => JSON.stringify([r.agent, r.model, r.provider, r.location]),
      (r) => ({ ...r, size: null, work: 'unknown' as const }),
    ),
  ).map(({ row: r, submitters }): TurnCell => {
    const errors = Object.values(r.errors).reduce<number>((n, v) => n + (v ?? 0), 0);
    const throttled = (r.errors['rate-limit'] ?? 0) + (r.errors.overloaded ?? 0);
    return {
      agent: r.agent,
      model: r.model,
      provider: r.provider,
      location: r.location,
      submitters,
      turns: r.turns,
      measured: r.measured,
      tps: spread(r.tps, 'tps'),
      ttftP50: r.ttft ? histQuantile(r.ttft, 'ttft', 0.5) : null,
      errorRate: r.turns > 0 ? errors / r.turns : 0,
      throttleRate: r.turns > 0 ? throttled / r.turns : 0,
      errorsBy: sorted(r.errors),
    };
  });

  // Resources: one cell per provider, size, location and state.
  const resources = keep(
    group(
      rows,
      'resources',
      parser(BenchResourceRow),
      (r) => JSON.stringify([r.provider, r.size, r.location, r.state]),
      (r) => ({ ...r, agent: 'none' as const, work: 'unknown' as const }),
    ),
  ).map(
    ({ row: r, submitters }): ResourceCell => ({
      provider: r.provider,
      size: r.size,
      location: r.location,
      state: r.state,
      submitters,
      minutes: r.minutes,
      steal: spread(r.steal, 'pct'),
      throttle: spread(r.throttle, 'pct'),
      psiCpu: spread(r.psiCpu, 'pct'),
      psiIo: spread(r.psiIo, 'pct'),
      psiMem: spread(r.psiMem, 'pct'),
    }),
  );

  const byPlace = (a: { provider: string; size?: string | null; location: string | null }) =>
    `${a.provider}\n${a.size ?? ''}\n${a.location ?? ''}`;
  boot.sort((a, b) => byPlace(a).localeCompare(byPlace(b)));
  turns.sort((a, b) => b.turns - a.turns);
  const STATE_ORDER: BenchState[] = ['agent', 'idle', 'boot'];
  resources.sort(
    (a, b) =>
      byPlace(a).localeCompare(byPlace(b)) ||
      STATE_ORDER.indexOf(a.state) - STATE_ORDER.indexOf(b.state),
  );
  return {
    windowDays: BENCH_WINDOW_DAYS,
    sinceDay,
    minSubmitters,
    boot,
    turns,
    resources,
    hidden,
  };
}
