// The public /bench page's numbers, from the rollup rows (pure).
//
// Privacy, against fake submitters as much as possible for an anonymous opt-in:
// - Rows are re-keyed to what the page may show (public sizes, locations and
//   model ids; anything else is "other", see catalog.ts) and merged into the
//   page's coarser cells.
// - The threshold is applied per cell and per DAY: a day counts toward a cell
//   only when at least BENCH_MIN_SUBMITTERS distinct submitter ids AND as many
//   distinct IP hashes (keyed per day) fed it, so ids minted from one address
//   do not unlock a cell, and a day never mixes into one that passed without it.
// - Only closed days are read (older than the site's accept window), so two
//   rebuilds never differ by one hub's post.
// A cell no day passes for never reaches the browser.
import {
  BENCH_MIN_SUBMITTERS,
  BENCH_ROLLUP_ROWS,
  BENCH_STEPS,
  type BenchBootRow,
  type BenchMachineRow,
  type BenchResourceRow,
  type BenchTurnRow,
  addRows,
  histCount,
  histQuantile,
  type BenchApiError,
  type BenchLifecycleError,
  type BenchSection,
  type BenchState,
  type BenchStep,
  type HistKind,
} from '@agentbox/usage-view';
import { BENCH_MAX_AGE_DAYS } from './post';
import { listPrice } from './prices';
import type { RollupRow } from './store';
import { displayLocation, displayModel, displaySize } from './catalog';

/** Days the page merges. */
export const BENCH_WINDOW_DAYS = 30;

const DAY_MS = 86_400_000;
const dayOf = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

/**
 * The closed days the page reads: the newest is the first day the site no
 * longer accepts posts for, so nothing on the page changes after it is built.
 */
export function benchWindow(nowMs: number): { sinceDay: string; untilDay: string } {
  const untilDay = dayOf(nowMs - (BENCH_MAX_AGE_DAYS + 1) * DAY_MS);
  const sinceDay = dayOf(Date.parse(`${untilDay}T00:00:00Z`) - (BENCH_WINDOW_DAYS - 1) * DAY_MS);
  return { sinceDay, untilDay };
}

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
  boot: Spread | null;
  steps: Array<{ step: BenchStep; p50: number; n: number }>;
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
  errorRate: number;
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

export type RankMetric = 'boot' | 'cpu' | 'io' | 'cost';

/** One bar of the ranking chart. */
export interface RankBar {
  provider: string;
  /** The size and location most of the provider's samples came from. */
  size: string | null;
  location: string | null;
  value: number;
  /** p10-p90 whisker; absent for list prices. */
  spread?: { p10: number; p90: number };
  submitters: number;
  samples: number;
  /** `io`: the O_DIRECT read median, MB/s. `cost`: idle price, and price per 1000 work score. */
  extra?: {
    readMBs?: number;
    idleUsdPerHour?: number;
    usdPerScoreHour?: number;
    /** `cost`: no size the hubs ran has a list price here; the provider's default size is priced. */
    defaultSize?: true;
  };
}

export interface Ranking {
  metric: RankMetric;
  bars: RankBar[];
  /** Providers with data that did not reach the threshold. */
  hidden: number;
}

export interface BenchView {
  windowDays: number;
  sinceDay: string;
  untilDay: string;
  minSubmitters: number;
  rankings: Record<RankMetric, Ranking>;
  boot: BootCell[];
  turns: TurnCell[];
  resources: ResourceCell[];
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

interface DayPart<R> {
  row: R;
  /** Submitter id → IP hash (under that day's key). */
  contributors: Map<string, string>;
  /** Weight per `size · location`, for the ranking label. */
  labels: Map<string, number>;
}

interface Cell<R> {
  row: R;
  submitters: number;
  labels: Map<string, number>;
}

/** Cells are sums over hubs: read with the rollup shapes, not one hub's caps. */
const PARSERS = BENCH_ROLLUP_ROWS;

/**
 * Re-key the section's rows with `project` (a display row, or null to skip),
 * merge them per cell and day, keep only the days that pass the threshold, and
 * merge those. Returns the passing cells and how many cells had none.
 */
function cells<R>(
  rows: readonly RollupRow[],
  section: BenchSection,
  project: (r: R) => { key: string; row: R; label?: string } | null,
  min: number,
): { cells: Array<Cell<R>>; hidden: number } {
  const weightOf = (r: unknown): number =>
    (
      ({
        boot: (x: BenchBootRow) => x.ok + x.failed,
        turns: (x: BenchTurnRow) => x.turns,
        resources: (x: BenchResourceRow) => x.minutes,
        machines: (x: BenchMachineRow) => x.boxes,
      }) as Record<BenchSection, (x: never) => number>
    )[section](r as never);
  const parts = new Map<string, Map<string, DayPart<R>>>();
  for (const raw of rows) {
    if (raw.section !== section) continue;
    const parsed = PARSERS[section].safeParse(raw.data);
    if (!parsed.success) continue;
    const p = project(parsed.data as R);
    if (!p) continue;
    let byDay = parts.get(p.key);
    if (!byDay) parts.set(p.key, (byDay = new Map()));
    let part = byDay.get(raw.day);
    if (!part) {
      part = { row: p.row, contributors: new Map(), labels: new Map() };
      byDay.set(raw.day, part);
    } else {
      part.row = addRows(part.row, p.row);
    }
    for (const [id, ip] of Object.entries(raw.contributors)) part.contributors.set(id, ip);
    if (p.label !== undefined) {
      part.labels.set(p.label, (part.labels.get(p.label) ?? 0) + weightOf(p.row));
    }
  }
  const out: Array<Cell<R>> = [];
  let hidden = 0;
  for (const byDay of parts.values()) {
    let merged: Cell<R> | null = null;
    for (const part of byDay.values()) {
      const ids = part.contributors.size;
      const ips = new Set(part.contributors.values()).size;
      if (ids < min || ips < min) continue;
      const hubs = Math.min(ids, ips);
      if (!merged) {
        merged = { row: part.row, submitters: hubs, labels: new Map(part.labels) };
      } else {
        merged.row = addRows(merged.row, part.row);
        merged.submitters = Math.max(merged.submitters, hubs);
        for (const [l, w] of part.labels) merged.labels.set(l, (merged.labels.get(l) ?? 0) + w);
      }
    }
    if (merged) out.push(merged);
    else hidden++;
  }
  return { cells: out, hidden };
}

const place = (r: { size: string | null; location: string | null; provider: string }) => ({
  size: displaySize(r.provider, r.size),
  location: displayLocation(r.provider, r.location),
});
const labelOf = (p: { size: string | null; location: string | null }): string =>
  JSON.stringify([p.size, p.location]);
const topLabel = (
  labels: Map<string, number>,
): { size: string | null; location: string | null } => {
  let best: [string, number] | null = null;
  for (const e of labels) if (!best || e[1] > best[1]) best = e;
  if (!best) return { size: null, location: null };
  const [size, location] = JSON.parse(best[0]) as [string | null, string | null];
  return { size, location };
};

/** Not a sandbox: a PC's own sessions are a baseline in the tables, never ranked. */
const RANKED = (p: string): boolean => p !== 'host' && p !== 'other';
/** Bring-your-own machines have no list price. */
const PRICED = (p: string): boolean => p !== 'docker' && p !== 'remote-docker';

export function benchView(
  rows: readonly RollupRow[],
  window: { sinceDay: string; untilDay: string },
  minSubmitters = BENCH_MIN_SUBMITTERS,
): BenchView {
  let hidden = 0;

  // ── tables ──

  const bootTable = cells<BenchBootRow>(
    rows,
    'boot',
    (r) => {
      const p = place(r);
      return {
        key: JSON.stringify([r.provider, p.size, p.location]),
        row: { ...r, ...p, agent: 'none', work: 'unknown' },
      };
    },
    minSubmitters,
  );
  hidden += bootTable.hidden;
  const boot = bootTable.cells.map(({ row: r, submitters }): BootCell => {
    const config = r.failedBy.config ?? 0;
    const failures = Math.max(0, r.failed - config);
    const creates = r.ok + failures;
    const failedBy = Object.fromEntries(
      Object.entries(r.failedBy).filter(([k]) => k !== 'config'),
    ) as typeof r.failedBy;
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

  const turnTable = cells<BenchTurnRow>(
    rows,
    'turns',
    (r) => {
      const location = displayLocation(r.provider, r.location);
      const model = displayModel(r.model);
      return {
        key: JSON.stringify([r.agent, model, r.provider, location]),
        row: { ...r, model, location, size: null, work: 'unknown' },
      };
    },
    minSubmitters,
  );
  hidden += turnTable.hidden;
  const turns = turnTable.cells.map(({ row: r, submitters }): TurnCell => {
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

  const resTable = cells<BenchResourceRow>(
    rows,
    'resources',
    (r) => {
      const p = place(r);
      return {
        key: JSON.stringify([r.provider, p.size, p.location, r.state]),
        row: { ...r, ...p, agent: 'none', work: 'unknown' },
      };
    },
    minSubmitters,
  );
  hidden += resTable.hidden;
  const resources = resTable.cells.map(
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

  // ── the ranking: one bar per provider, every size and location merged ──

  const byProvider = <R extends { provider: string; size: string | null; location: string | null }>(
    section: BenchSection,
  ) =>
    cells<R>(
      rows,
      section,
      (r) => {
        if (!RANKED(r.provider)) return null;
        const p = place(r);
        return {
          key: r.provider,
          row: { ...r, size: null, location: null } as R,
          label: labelOf(p),
        };
      },
      minSubmitters,
    );
  const bootRank = byProvider<BenchBootRow>('boot');
  const machineRank = byProvider<BenchMachineRow>('machines');

  const bootBars: RankBar[] = bootRank.cells.flatMap((c) => {
    const s = spread(c.row.total, 'ms');
    if (!s) return [];
    return [
      {
        provider: c.row.provider,
        ...topLabel(c.labels),
        value: s.p50,
        spread: { p10: s.p10, p90: s.p90 },
        submitters: c.submitters,
        samples: c.row.ok,
      },
    ];
  });
  const cpuBars: RankBar[] = machineRank.cells.flatMap((c) => {
    const s = spread(c.row.score, 'score');
    if (!s) return [];
    return [
      {
        provider: c.row.provider,
        ...topLabel(c.labels),
        value: s.p50,
        spread: { p10: s.p10, p90: s.p90 },
        submitters: c.submitters,
        samples: histCount(c.row.score!),
      },
    ];
  });
  const ioBars: RankBar[] = machineRank.cells.flatMap((c) => {
    const s = spread(c.row.ioW, 'mbps');
    if (!s) return [];
    const r = spread(c.row.ioR, 'mbps');
    return [
      {
        provider: c.row.provider,
        ...topLabel(c.labels),
        value: s.p50,
        spread: { p10: s.p10, p90: s.p90 },
        submitters: c.submitters,
        samples: histCount(c.row.ioW!),
        ...(r ? { extra: { readMBs: r.p50 } } : {}),
      },
    ];
  });
  // Cost: the list price of the priced size most of the provider's boxes ran
  // at. A size with no price (or shown as other) is skipped for the next one;
  // only when none has a price is the default size priced, and the bar says so.
  const costBars: RankBar[] = [];
  const costSeen = new Set<string>();
  for (const c of [...machineRank.cells, ...bootRank.cells]) {
    const provider = c.row.provider;
    if (!PRICED(provider) || costSeen.has(provider)) continue;
    const labels = [...c.labels.entries()]
      .sort((a, b) => b[1] - a[1])
      .map(([l]) => JSON.parse(l) as [string | null, string | null]);
    let price: ReturnType<typeof listPrice> = null;
    let location: string | null = null;
    for (const [size, loc] of labels) {
      if (size === 'other') continue;
      price = listPrice(provider, size, loc);
      location = loc;
      if (price) break;
    }
    const assumed = !price;
    price ??= listPrice(provider, null, labels[0]?.[1] ?? null);
    if (!price) continue;
    costSeen.add(provider);
    const cpu = cpuBars.find((b) => b.provider === provider);
    costBars.push({
      provider,
      size: price.size,
      location: assumed ? (labels[0]?.[1] ?? null) : location,
      value: price.usdPerHour,
      submitters: c.submitters,
      samples: 'boxes' in c.row ? (c.row as BenchMachineRow).boxes : (c.row as BenchBootRow).ok,
      extra: {
        ...(price.idleUsdPerHour !== undefined ? { idleUsdPerHour: price.idleUsdPerHour } : {}),
        ...(cpu ? { usdPerScoreHour: price.usdPerHour / (cpu.value / 1000) } : {}),
        ...(assumed ? { defaultSize: true } : {}),
      },
    });
  }
  const rank = (metric: RankMetric, bars: RankBar[], hiddenN: number, asc: boolean): Ranking => ({
    metric,
    bars: bars.sort((a, b) => (asc ? a.value - b.value : b.value - a.value)),
    hidden: hiddenN,
  });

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
    sinceDay: window.sinceDay,
    untilDay: window.untilDay,
    minSubmitters,
    rankings: {
      boot: rank('boot', bootBars, bootRank.hidden, true),
      cpu: rank('cpu', cpuBars, machineRank.hidden, false),
      io: rank('io', ioBars, machineRank.hidden, false),
      cost: rank('cost', costBars, 0, true),
    },
    boot,
    turns,
    resources,
    hidden,
  };
}
