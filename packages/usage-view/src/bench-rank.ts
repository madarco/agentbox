// The benchmark ranking (docs/sandbox-benchmark-plan.md, Phase 6b): one bar per
// sandbox provider for boot time, CPU speed, I/O speed or cost, the best first.
// Shared by agent-box.sh/bench, which builds its bars from the thresholded
// rollup of many hubs, and the hub's Benchmarks page, which builds them from
// that hub's own samples (`localRankings`). Pure.
import { isDefaultSize, listPrice } from './bench-prices.js';
import { providerPriced } from './bench-providers.js';

export type RankMetric = 'boot' | 'cpu' | 'io' | 'cost';

export const RANK_METRICS: readonly RankMetric[] = ['boot', 'cpu', 'io', 'cost'];

/** Lower is better for boot time and cost, higher for CPU and I/O speed. */
export const RANK_ASCENDING: Record<RankMetric, boolean> = {
  boot: true,
  cpu: false,
  io: false,
  cost: true,
};

/**
 * Where a public bar's or row's numbers come from (docs/bench-lab-plan.md
 * Phase 4): AgentBox's own lab runs, opted-in hubs' user data, or both, each
 * with its sample count (and, for user data, its distinct hubs).
 */
export interface BenchSources {
  lab?: { samples: number };
  users?: { samples: number; hubs: number };
}

/** The source line a bar or row carries: `lab`, `user data` or `lab + user data`. */
export function sourcesLabel(s: BenchSources): string {
  return s.lab && s.users ? 'lab + user data' : s.lab ? 'lab' : 'user data';
}

/** One bar of the ranking chart. */
export interface RankBar {
  provider: string;
  /**
   * The one cell the bar is: the provider's busiest size and location. Every
   * number on the bar is that size's, never a mix.
   */
  size: string | null;
  location: string | null;
  value: number;
  /** p10-p90 whisker; absent for list prices and for too few samples. */
  spread?: { p10: number; p90: number };
  /** Distinct hubs behind the bar (the public page); absent for one hub's own data. */
  submitters?: number;
  samples: number;
  /** The public page: which sources the bar's numbers come from, and how many samples each. */
  sources?: BenchSources;
  /** `io`: the O_DIRECT read median, MB/s. `cost`: the idle price where CPU bills only when busy. */
  extra?: { readMBs?: number; idleUsdPerHour?: number };
}

export interface Ranking {
  metric: RankMetric;
  bars: RankBar[];
  /** Providers with data that have no bar for this metric. */
  hidden: number;
}

export type Rankings = Record<RankMetric, Ranking>;

/** Not a sandbox: a PC's own sessions are a baseline in the tables, never ranked. */
export const rankedProvider = (p: string): boolean =>
  p !== 'host' && p !== 'other' && p !== 'unknown';

/**
 * Providers a box has a list price on: what each provider page's billing says
 * (not docker or remote-docker, islo or Sprites). Unknown names are priced only
 * if `listPrice` knows them.
 */
export const pricedProvider = (p: string): boolean => providerPriced(p);

/** Sort the bars best first for `metric`. */
export function rank(metric: RankMetric, bars: RankBar[], hidden: number): Ranking {
  const asc = RANK_ASCENDING[metric];
  return {
    metric,
    bars: [...bars].sort((a, b) => (asc ? a.value - b.value : b.value - a.value)),
    hidden,
  };
}

export interface CostCandidate {
  provider: string;
  size: string | null;
  location: string | null;
  /** How busy the cell is: the busiest priced one wins. */
  weight: number;
  submitters?: number;
  sources?: BenchSources;
}

/**
 * Cost: per ranked, priced provider, the busiest candidate (with
 * `preferDefault`, the busiest of the provider's default size first) whose size has a
 * list price at its exact location (a size off the allowlist, `other`, or a
 * location without its own price is never priced).
 */
export function costBars(
  candidates: readonly CostCandidate[],
  opts: { preferDefault?: boolean } = {},
): Map<string, RankBar> {
  const top = new Map<string, RankBar>();
  const dflt = (c: CostCandidate): number =>
    opts.preferDefault && isDefaultSize(c.provider, c.size) ? 1 : 0;
  for (const c of [...candidates].sort((a, b) => dflt(b) - dflt(a) || b.weight - a.weight)) {
    const { provider, size, location } = c;
    if (!rankedProvider(provider) || !pricedProvider(provider) || top.has(provider)) continue;
    const price = listPrice(provider, size, location);
    if (!price) continue;
    top.set(provider, {
      provider,
      size: price.size,
      location,
      value: price.usdPerHour,
      ...(c.submitters !== undefined ? { submitters: c.submitters } : {}),
      samples: c.weight,
      ...(c.sources ? { sources: c.sources } : {}),
      ...(price.idleUsdPerHour !== undefined
        ? { extra: { idleUsdPerHour: price.idleUsdPerHour } }
        : {}),
    });
  }
  return top;
}

// ── one hub's own samples ──

/** Below this many samples a bar has its median but no p10-p90 whisker. */
export const RANK_MIN_SPREAD = 5;

/** One hub's raw samples for one provider, size and location. */
export interface LocalRankGroup {
  provider: string;
  size: string | null;
  location: string | null;
  /** Successful creates' boot times, ms. */
  boots: number[];
  /** Boxes that reported a work score or a disk probe. */
  boxes: number;
  /** One work score per box (its median). */
  scores: number[];
  /** One disk probe per box (its latest): write+fsync and O_DIRECT read, MB/s. */
  ioW: number[];
  ioR: number[];
}

/** Linear-interpolated quantile of an ascending list. */
function quantile(sorted: readonly number[], q: number): number {
  const i = (sorted.length - 1) * q;
  const lo = Math.floor(i);
  const hi = Math.ceil(i);
  return sorted[lo]! + (sorted[hi]! - sorted[lo]!) * (i - lo);
}

function stat(values: readonly number[]): { p50: number; spread?: { p10: number; p90: number } } {
  const s = [...values].sort((a, b) => a - b);
  const p50 = quantile(s, 0.5);
  if (s.length < RANK_MIN_SPREAD) return { p50 };
  return { p50, spread: { p10: quantile(s, 0.1), p90: quantile(s, 0.9) } };
}

/**
 * The ranking from one hub's samples: per provider, the size and location
 * with the most samples for that metric; the median as the bar, the p10-p90
 * whisker from `RANK_MIN_SPREAD` samples. No threshold of hubs: the data is
 * the hub's own. A provider with samples elsewhere but none for a metric
 * counts in that metric's `hidden`.
 */
export function localRankings(groups: readonly LocalRankGroup[]): Rankings {
  const ranked = groups.filter((g) => rankedProvider(g.provider));
  const present = new Set(
    ranked
      .filter((g) => g.boots.length > 0 || g.boxes > 0 || g.scores.length > 0 || g.ioW.length > 0)
      .map((g) => g.provider),
  );

  const busiest = (pick: (g: LocalRankGroup) => readonly number[]): Map<string, LocalRankGroup> => {
    const top = new Map<string, LocalRankGroup>();
    for (const g of ranked) {
      const n = pick(g).length;
      if (n === 0) continue;
      const cur = top.get(g.provider);
      if (!cur || n > pick(cur).length) top.set(g.provider, g);
    }
    return top;
  };

  const bars = (
    pick: (g: LocalRankGroup) => readonly number[],
    extra?: (g: LocalRankGroup) => RankBar['extra'] | undefined,
  ): RankBar[] =>
    [...busiest(pick).values()].map((g) => {
      const s = stat(pick(g));
      const x = extra?.(g);
      return {
        provider: g.provider,
        size: g.size,
        location: g.location,
        value: s.p50,
        ...(s.spread ? { spread: s.spread } : {}),
        samples: pick(g).length,
        ...(x ? { extra: x } : {}),
      };
    });

  const hiddenOf = (shown: readonly RankBar[], only?: (p: string) => boolean): number => {
    const has = new Set(shown.map((b) => b.provider));
    return [...present].filter((p) => (only ? only(p) : true) && !has.has(p)).length;
  };

  const boot = bars((g) => g.boots);
  const cpu = bars((g) => g.scores);
  const io = bars(
    (g) => g.ioW,
    (g) => (g.ioR.length > 0 ? { readMBs: stat(g.ioR).p50 } : undefined),
  );
  const cost = [
    ...costBars(
      ranked.map((g) => ({
        provider: g.provider,
        size: g.size,
        location: g.location,
        weight: Math.max(g.boots.length, g.boxes),
      })),
    ).values(),
  ];
  return {
    boot: rank('boot', boot, hiddenOf(boot)),
    cpu: rank('cpu', cpu, hiddenOf(cpu)),
    io: rank('io', io, hiddenOf(io)),
    cost: rank('cost', cost, hiddenOf(cost, pricedProvider)),
  };
}
