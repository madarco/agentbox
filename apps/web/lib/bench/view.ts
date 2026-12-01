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
//
// Lab runs (docs/bench-lab-plan.md Phase 4) are a second source: AgentBox's own
// scheduled boxes, never a hub, no threshold. User-data cells are thresholded
// BEFORE they meet a lab cell, so a cell on /bench is lab + passed user data and
// /bench minus /bench/lab never reveals a sub-threshold hub. Every cell and bar
// carries its sources and sample counts.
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
  costBars,
  isDefaultSize,
  displayLocation,
  displayModel,
  displaySize,
  pricedProvider,
  rank,
  rankedProvider,
  type BenchSources,
  type RankBar,
  type RankMetric,
  type Ranking,
} from '@agentbox/usage-view';
import { BENCH_MAX_AGE_DAYS } from './post';
import type { LabRun, RollupRow } from './store';

export type { BenchSources, RankBar, RankMetric, Ranking };

/** Which data a page shows: `/bench` (all), `/bench/users`, `/bench/lab`. */
export type BenchSource = 'all' | 'users' | 'lab';

export type { LabRun } from './store';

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

/**
 * The lab days the page reads: the 30 ending today, so a run posted today shows
 * on the rebuild its post triggers. Lab data has no hub to
 * protect, so it need not wait for days to close.
 */
export function labWindow(nowMs: number): { sinceDay: string; untilDay: string } {
  const untilDay = dayOf(nowMs);
  const sinceDay = dayOf(nowMs - (BENCH_WINDOW_DAYS - 1) * DAY_MS);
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
  sources: BenchSources;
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
  sources: BenchSources;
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
  sources: BenchSources;
  minutes: number;
  steal: Spread | null;
  throttle: Spread | null;
  psiCpu: Spread | null;
  psiIo: Spread | null;
  psiMem: Spread | null;
}

/** Work score and disk probe per provider, size and location (one sample per box). */
export interface MachineCell {
  provider: string;
  size: string | null;
  location: string | null;
  sources: BenchSources;
  boxes: number;
  score: Spread | null;
  ioW: Spread | null;
  ioR: Spread | null;
}

export interface BenchView {
  source: BenchSource;
  windowDays: number;
  /** The user-data window (closed days). */
  sinceDay: string;
  untilDay: string;
  /** The lab window (the 30 days ending today). */
  lab: { sinceDay: string; untilDay: string; runs: number };
  minSubmitters: number;
  rankings: Record<RankMetric, Ranking>;
  boot: BootCell[];
  turns: TurnCell[];
  resources: ResourceCell[];
  machines: MachineCell[];
  /** User-data cells no day passed the threshold for (the same on /bench and /bench/users). */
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

/** A passed user-data cell: its merged row and its distinct hubs. */
interface UserCell<R> {
  row: R;
  hubs: number;
}

/** A displayed cell: the sum of its sources' rows, and each source's own row. */
interface Cell<R> {
  row: R;
  users?: UserCell<R>;
  lab?: R;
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
): { cells: Map<string, UserCell<R>>; hidden: number } {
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
  const out = new Map<string, UserCell<R>>();
  let hidden = 0;
  for (const [key, byDay] of parts) {
    let merged: UserCell<R> | null = null;
    for (const part of byDay.values()) {
      const ids = part.contributors.size;
      const ips = new Set(part.contributors.values()).size;
      if (ids < min || ips < min) continue;
      const hubs = Math.min(ids, ips);
      if (!merged) {
        merged = { row: part.row, hubs };
      } else {
        merged.row = addRows(merged.row, part.row);
        merged.hubs = Math.max(merged.hubs, hubs);
      }
    }
    if (merged) out.set(key, merged);
    else hidden++;
  }
  return { cells: out, hidden };
}

/** Lab runs' rows of `section`, re-keyed with the same `project`, merged per cell. No threshold. */
function labCells<R>(
  runs: readonly LabRun[],
  section: BenchSection,
  project: (r: R) => { key: string; row: R } | null,
): Map<string, R> {
  const out = new Map<string, R>();
  for (const run of runs) {
    const list = (run.data as Record<string, unknown> | null)?.[section];
    if (!Array.isArray(list)) continue;
    for (const raw of list) {
      const parsed = PARSERS[section].safeParse(raw);
      if (!parsed.success) continue;
      const p = project(parsed.data as R);
      if (!p) continue;
      const cur = out.get(p.key);
      out.set(p.key, cur ? addRows(cur, p.row) : p.row);
    }
  }
  return out;
}

/**
 * The cells a page shows. `users` are already thresholded: a sub-threshold
 * user-data cell never gets here, so it can never join a lab cell.
 */
function combine<R>(
  users: Map<string, UserCell<R>>,
  lab: Map<string, R>,
  source: BenchSource,
): Array<Cell<R>> {
  const out: Array<Cell<R>> = [];
  const useUsers = source !== 'lab';
  const useLab = source !== 'users';
  const keys = new Set([...(useUsers ? users.keys() : []), ...(useLab ? lab.keys() : [])]);
  for (const k of keys) {
    const u = useUsers ? users.get(k) : undefined;
    const l = useLab ? lab.get(k) : undefined;
    const row = u && l ? addRows(u.row, l) : (u?.row ?? l)!;
    out.push({ row, ...(u ? { users: u } : {}), ...(l ? { lab: l } : {}) });
  }
  return out;
}

/** Each source's sample count for a cell, by the measure `samples` reads. */
function sourcesOf<R>(c: Cell<R>, samples: (r: R) => number): BenchSources {
  return {
    ...(c.lab ? { lab: { samples: samples(c.lab) } } : {}),
    ...(c.users ? { users: { samples: samples(c.users.row), hubs: c.users.hubs } } : {}),
  };
}

const place = (r: { size: string | null; location: string | null; provider: string }) => ({
  size: displaySize(r.provider, r.size),
  location: displayLocation(r.provider, r.location),
});

/** Creates a boot row counts: successes and failures not caused by the user's configuration. */
const bootCreates = (r: BenchBootRow): number =>
  r.ok + Math.max(0, r.failed - (r.failedBy.config ?? 0));

export interface BenchViewOptions {
  source?: BenchSource;
  /** Lab runs of the lab window. */
  lab?: readonly LabRun[];
  labWindow?: { sinceDay: string; untilDay: string };
  minSubmitters?: number;
}

export function benchView(
  rows: readonly RollupRow[],
  window: { sinceDay: string; untilDay: string },
  opts: BenchViewOptions = {},
): BenchView {
  const source = opts.source ?? 'all';
  const minSubmitters = opts.minSubmitters ?? BENCH_MIN_SUBMITTERS;
  const labRuns = source === 'users' ? [] : (opts.lab ?? []);
  // The lab-only page reads no user data at all, not even to count what is hidden.
  const userRows = source === 'lab' ? [] : rows;
  /** Threshold the user data, then merge the lab cells in. */
  function section<R>(
    name: BenchSection,
    project: (r: R) => { key: string; row: R } | null,
  ): { cells: Array<Cell<R>>; hidden: number } {
    const users = cells<R>(userRows, name, project, minSubmitters);
    return {
      cells: combine(users.cells, labCells<R>(labRuns, name, project), source),
      hidden: users.hidden,
    };
  }
  let hidden = 0;

  // ── tables ──

  const bootTable = section<BenchBootRow>('boot', (r) => {
    const p = place(r);
    return {
      key: JSON.stringify([r.provider, p.size, p.location]),
      row: { ...r, ...p, agent: 'none', work: 'unknown' },
    };
  });
  hidden += bootTable.hidden;
  const boot = bootTable.cells.map((c): BootCell => {
    const r = c.row;
    const creates = bootCreates(r);
    const failures = creates - r.ok;
    const failedBy = Object.fromEntries(
      Object.entries(r.failedBy).filter(([k]) => k !== 'config'),
    ) as typeof r.failedBy;
    return {
      provider: r.provider,
      size: r.size,
      location: r.location,
      sources: sourcesOf(c, bootCreates),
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

  const turnTable = section<BenchTurnRow>('turns', (r) => {
    const location = displayLocation(r.provider, r.location);
    const model = displayModel(r.model);
    return {
      key: JSON.stringify([r.agent, model, r.provider, location]),
      row: { ...r, model, location, size: null, work: 'unknown' },
    };
  });
  hidden += turnTable.hidden;
  const turns = turnTable.cells.map((c): TurnCell => {
    const r = c.row;
    const errors = Object.values(r.errors).reduce<number>((n, v) => n + (v ?? 0), 0);
    const throttled = (r.errors['rate-limit'] ?? 0) + (r.errors.overloaded ?? 0);
    return {
      agent: r.agent,
      model: r.model,
      provider: r.provider,
      location: r.location,
      sources: sourcesOf(c, (x) => x.turns),
      turns: r.turns,
      measured: r.measured,
      tps: spread(r.tps, 'tps'),
      ttftP50: r.ttft ? histQuantile(r.ttft, 'ttft', 0.5) : null,
      errorRate: r.turns > 0 ? errors / r.turns : 0,
      throttleRate: r.turns > 0 ? throttled / r.turns : 0,
      errorsBy: sorted(r.errors),
    };
  });

  const resTable = section<BenchResourceRow>('resources', (r) => {
    const p = place(r);
    return {
      key: JSON.stringify([r.provider, p.size, p.location, r.state]),
      row: { ...r, ...p, agent: 'none', work: 'unknown' },
    };
  });
  hidden += resTable.hidden;
  const resources = resTable.cells.map((c): ResourceCell => {
    const r = c.row;
    return {
      provider: r.provider,
      size: r.size,
      location: r.location,
      state: r.state,
      sources: sourcesOf(c, (x) => x.minutes),
      minutes: r.minutes,
      steal: spread(r.steal, 'pct'),
      throttle: spread(r.throttle, 'pct'),
      psiCpu: spread(r.psiCpu, 'pct'),
      psiIo: spread(r.psiIo, 'pct'),
      psiMem: spread(r.psiMem, 'pct'),
    };
  });

  // ── the ranking: one bar per provider, from one displayed cell each ──
  //
  // Each bar is one size and location, so the price, the score and the boot
  // time on a bar are all that size's: the provider's default size where it has
  // data (a lab-only `ccx63` never becomes Hetzner's bar), else its busiest.

  const machineTable = section<BenchMachineRow>('machines', (r) => {
    const p = place(r);
    return { key: JSON.stringify([r.provider, p.size, p.location]), row: { ...r, ...p } };
  });
  const machines = machineTable.cells.map(
    (c): MachineCell => ({
      provider: c.row.provider,
      size: c.row.size,
      location: c.row.location,
      sources: sourcesOf(c, (x) => x.boxes),
      boxes: c.row.boxes,
      score: spread(c.row.score, 'score'),
      ioW: spread(c.row.ioW, 'mbps'),
      ioR: spread(c.row.ioR, 'mbps'),
    }),
  );
  // Providers with user data, passed or not, per section: what `hidden` counts.
  // From user data only, so it is the same number on /bench and /bench/users.
  const present = new Map<string, Set<string>>();
  for (const r of userRows) {
    let set = present.get(r.section);
    if (!set) present.set(r.section, (set = new Set()));
    set.add((r.data as { provider: string }).provider);
  }
  const providersWith = (name: BenchSection): Set<string> => present.get(name) ?? new Set();

  /** Per ranked provider: its busiest default-size cell, else its busiest, among `usable` ones. */
  function topCells<R extends { provider: string; size: string | null }>(
    list: Array<Cell<R>>,
    weight: (r: R) => number,
    usable: (r: R) => boolean,
  ): Map<string, Cell<R>> {
    const top = new Map<string, Cell<R>>();
    const rankOf = (r: R): [number, number] => [
      isDefaultSize(r.provider, r.size) ? 1 : 0,
      weight(r),
    ];
    for (const c of list) {
      if (!rankedProvider(c.row.provider) || !usable(c.row)) continue;
      const cur = top.get(c.row.provider);
      const [d, w] = rankOf(c.row);
      const [cd, cw] = cur ? rankOf(cur.row) : [-1, -1];
      if (d > cd || (d === cd && w > cw)) top.set(c.row.provider, c);
    }
    return top;
  }
  /** Providers with user data but no passed user-data cell usable for the metric. */
  const hiddenOf = <R extends { provider: string }>(
    name: BenchSection,
    list: Array<Cell<R>>,
    usable: (r: R) => boolean,
  ): number => {
    const passed = new Set(
      list.filter((c) => c.users && usable(c.users.row)).map((c) => c.row.provider),
    );
    return [...providersWith(name)].filter((p) => rankedProvider(p) && !passed.has(p)).length;
  };

  const bootUsable = (r: BenchBootRow): boolean => !!r.total && histCount(r.total) > 0;
  const bootTop = topCells(bootTable.cells, (r) => r.ok, bootUsable);
  const bootBars: RankBar[] = [...bootTop.values()].map((c) => {
    const row = c.row;
    const s = spread(row.total, 'ms')!;
    return {
      provider: row.provider,
      size: row.size,
      location: row.location,
      value: s.p50,
      spread: { p10: s.p10, p90: s.p90 },
      ...(c.users ? { submitters: c.users.hubs } : {}),
      samples: row.ok,
      sources: sourcesOf(c, (x) => x.ok),
    };
  });

  const machineUsable =
    (h: 'score' | 'ioW') =>
    (r: BenchMachineRow): boolean =>
      !!r[h] && histCount(r[h]) > 0;
  const machineBars = (h: 'score' | 'ioW', kind: HistKind): Map<string, RankBar> => {
    const top = topCells(machineTable.cells, (r) => r.boxes, machineUsable(h));
    const out = new Map<string, RankBar>();
    for (const [p, c] of top) {
      const row = c.row;
      const s = spread(row[h], kind)!;
      const read = h === 'ioW' ? spread(row.ioR, 'mbps') : null;
      out.set(p, {
        provider: p,
        size: row.size,
        location: row.location,
        value: s.p50,
        spread: { p10: s.p10, p90: s.p90 },
        ...(c.users ? { submitters: c.users.hubs } : {}),
        samples: histCount(row[h]!),
        sources: sourcesOf(c, (x) => (x[h] ? histCount(x[h]) : 0)),
        ...(read ? { extra: { readMBs: read.p50 } } : {}),
      });
    }
    return out;
  };
  const cpuTop = machineBars('score', 'score');
  const ioTop = machineBars('ioW', 'mbps');

  // Cost: the default size where it has a list price at its exact location,
  // else the busiest priced cell, from either the creates or the machines.
  const costCandidates = (only: 'users' | null) => [
    ...machineTable.cells
      .filter((c) => !only || c.users)
      .map((c) => ({
        ...c.row,
        weight: c.row.boxes,
        ...(c.users ? { submitters: c.users.hubs } : {}),
        sources: sourcesOf(c, (x) => x.boxes),
      })),
    ...bootTable.cells
      .filter((c) => !only || c.users)
      .map((c) => ({
        ...c.row,
        weight: c.row.ok,
        ...(c.users ? { submitters: c.users.hubs } : {}),
        sources: sourcesOf(c, (x) => x.ok),
      })),
  ];
  const costTop = costBars(costCandidates(null), { preferDefault: true });
  const costPassed = costBars(costCandidates('users'));
  const costHidden = [...new Set([...providersWith('boot'), ...providersWith('machines')])].filter(
    (p) => rankedProvider(p) && pricedProvider(p) && !costPassed.has(p),
  ).length;

  const byPlace = (a: { provider: string; size?: string | null; location: string | null }) =>
    `${a.provider}\n${a.size ?? ''}\n${a.location ?? ''}`;
  boot.sort((a, b) => byPlace(a).localeCompare(byPlace(b)));
  turns.sort((a, b) => b.turns - a.turns);
  machines.sort((a, b) => byPlace(a).localeCompare(byPlace(b)));
  const STATE_ORDER: BenchState[] = ['agent', 'idle', 'boot'];
  resources.sort(
    (a, b) =>
      byPlace(a).localeCompare(byPlace(b)) ||
      STATE_ORDER.indexOf(a.state) - STATE_ORDER.indexOf(b.state),
  );
  return {
    source,
    windowDays: BENCH_WINDOW_DAYS,
    sinceDay: window.sinceDay,
    untilDay: window.untilDay,
    lab: {
      sinceDay: opts.labWindow?.sinceDay ?? window.sinceDay,
      untilDay: opts.labWindow?.untilDay ?? window.untilDay,
      runs: labRuns.length,
    },
    minSubmitters,
    rankings: {
      boot: rank('boot', bootBars, hiddenOf('boot', bootTable.cells, bootUsable)),
      cpu: rank(
        'cpu',
        [...cpuTop.values()],
        hiddenOf('machines', machineTable.cells, machineUsable('score')),
      ),
      io: rank(
        'io',
        [...ioTop.values()],
        hiddenOf('machines', machineTable.cells, machineUsable('ioW')),
      ),
      cost: rank('cost', [...costTop.values()], costHidden),
    },
    boot,
    turns,
    resources,
    machines,
    hidden,
  };
}
