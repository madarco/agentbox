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
  /**
   * The one cell the bar is: the provider's busiest size and location that
   * passed the threshold. Every number on the bar is that size's, never a mix.
   */
  size: string | null;
  location: string | null;
  value: number;
  /** p10-p90 whisker; absent for list prices. */
  spread?: { p10: number; p90: number };
  submitters: number;
  samples: number;
  /** `io`: the O_DIRECT read median, MB/s. `cost`: the idle price where CPU bills only when busy. */
  extra?: { readMBs?: number; idleUsdPerHour?: number };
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
}

interface Cell<R> {
  row: R;
  submitters: number;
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
  project: (r: R) => { key: string; row: R } | null,
  min: number,
): { cells: Array<Cell<R>>; hidden: number } {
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
      part = { row: p.row, contributors: new Map() };
      byDay.set(raw.day, part);
    } else {
      part.row = addRows(part.row, p.row);
    }
    for (const [id, ip] of Object.entries(raw.contributors)) part.contributors.set(id, ip);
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
        merged = { row: part.row, submitters: hubs };
      } else {
        merged.row = addRows(merged.row, part.row);
        merged.submitters = Math.max(merged.submitters, hubs);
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

  // ── the ranking: one bar per provider, from one displayed cell each ──
  //
  // Each bar is the provider's busiest size and location among the cells that
  // passed the threshold, so the price, the score and the boot time on a bar
  // are all that size's. A provider with data but no passing cell is hidden.

  const machineTable = cells<BenchMachineRow>(
    rows,
    'machines',
    (r) => {
      const p = place(r);
      return { key: JSON.stringify([r.provider, p.size, p.location]), row: { ...r, ...p } };
    },
    minSubmitters,
  );
  // Which providers have any data, per section: one pass over the rows.
  const present = new Map<string, Set<string>>();
  for (const r of rows) {
    let set = present.get(r.section);
    if (!set) present.set(r.section, (set = new Set()));
    set.add((r.data as { provider: string }).provider);
  }
  const providersWith = (section: BenchSection): Set<string> => present.get(section) ?? new Set();

  /** The busiest passing cell per ranked provider, among those `usable` accepts. */
  function topCells<R extends { provider: string }>(
    list: Array<{ row: R; submitters: number }>,
    weight: (r: R) => number,
    usable: (r: R) => boolean,
  ): Map<string, { row: R; submitters: number }> {
    const top = new Map<string, { row: R; submitters: number }>();
    for (const c of list) {
      if (!RANKED(c.row.provider) || !usable(c.row)) continue;
      const cur = top.get(c.row.provider);
      if (!cur || weight(c.row) > weight(cur.row)) top.set(c.row.provider, c);
    }
    return top;
  }
  const hiddenOf = (section: BenchSection, shown: Map<string, unknown>): number =>
    [...providersWith(section)].filter((p) => RANKED(p) && !shown.has(p)).length;

  const bootTop = topCells(
    bootTable.cells,
    (r) => r.ok,
    (r) => !!r.total && histCount(r.total) > 0,
  );
  const bootBars: RankBar[] = [...bootTop.values()].map(({ row, submitters }) => {
    const s = spread(row.total, 'ms')!;
    return {
      provider: row.provider,
      size: row.size,
      location: row.location,
      value: s.p50,
      spread: { p10: s.p10, p90: s.p90 },
      submitters,
      samples: row.ok,
    };
  });

  const machineBars = (h: 'score' | 'ioW', kind: HistKind): Map<string, RankBar> => {
    const top = topCells(
      machineTable.cells,
      (r) => r.boxes,
      (r) => !!r[h] && histCount(r[h]) > 0,
    );
    const out = new Map<string, RankBar>();
    for (const [p, { row, submitters }] of top) {
      const s = spread(row[h], kind)!;
      const read = h === 'ioW' ? spread(row.ioR, 'mbps') : null;
      out.set(p, {
        provider: p,
        size: row.size,
        location: row.location,
        value: s.p50,
        spread: { p10: s.p10, p90: s.p90 },
        submitters,
        samples: histCount(row[h]!),
        ...(read ? { extra: { readMBs: read.p50 } } : {}),
      });
    }
    return out;
  };
  const cpuTop = machineBars('score', 'score');
  const ioTop = machineBars('ioW', 'mbps');

  // Cost: the busiest passing cell whose size has a list price at its exact
  // location (a size off the allowlist, `other`, or a location without its own
  // price is never priced), from either the creates or the machines.
  const costTop = new Map<string, RankBar>();
  const priced = [
    ...machineTable.cells.map((c) => ({ ...c, w: c.row.boxes })),
    ...bootTable.cells.map((c) => ({ ...c, w: c.row.ok })),
  ].sort((a, b) => b.w - a.w);
  for (const c of priced) {
    const { provider, size, location } = c.row;
    if (!RANKED(provider) || !PRICED(provider) || costTop.has(provider)) continue;
    const price = listPrice(provider, size, location);
    if (!price) continue;
    costTop.set(provider, {
      provider,
      size: price.size,
      location,
      value: price.usdPerHour,
      submitters: c.submitters,
      samples: c.w,
      ...(price.idleUsdPerHour !== undefined
        ? { extra: { idleUsdPerHour: price.idleUsdPerHour } }
        : {}),
    });
  }
  const costHidden = [...new Set([...providersWith('boot'), ...providersWith('machines')])].filter(
    (p) => RANKED(p) && PRICED(p) && !costTop.has(p),
  ).length;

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
      boot: rank('boot', bootBars, hiddenOf('boot', bootTop), true),
      cpu: rank('cpu', [...cpuTop.values()], hiddenOf('machines', cpuTop), false),
      io: rank('io', [...ioTop.values()], hiddenOf('machines', ioTop), false),
      cost: rank('cost', [...costTop.values()], costHidden, true),
    },
    boot,
    turns,
    resources,
    hidden,
  };
}
