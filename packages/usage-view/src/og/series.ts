import { AGENT_IDS, decodeDaily, overlapProfile } from '../index.js';
import type { AgentId, UsageShare } from '../index.js';

/** At most this many bars: a long window is grouped into buckets of whole days. */
export const MAX_BARS = 92;
/** The card's content row: the numbers on the left, the chart on the right. */
export const ROW_W = 1072;
export const ROW_GAP = 40;
export const AXIS_W = 30;
/** The plot at its widest (a long window) and narrowest (one day). */
export const MAX_PLOT_W = 622;
export const MIN_PLOT_W = 160;
/** Width one day may take: a short window narrows the chart instead of leaving it half empty. */
export const SLOT_W = 110;
/** Agents named in the legend; the rest are summed as `other`. */
const TOP_AGENTS = 3;

export interface Bar {
  /** Most agents at once on any day of the bucket. */
  peak: number;
  /** Agent-hours by legend agent, in `agents` order. */
  hours: number[];
  /** Hours with at least one agent busy: `hours[k] / wall` is agent k's share of the boxes at once. */
  wall: number;
  /** USD the bucket's tokens would cost at API prices (0 on a share without cost). */
  spend: number;
}

export interface DailySeries {
  /** Oldest first, from the first day with work to the last. */
  bars: Bar[];
  /** Days per bar. */
  bucketDays: number;
  agents: AgentId[];
  maxPeak: number;
  maxHours: number;
  /** The most any bar would cost at API prices; 0 without cost. */
  maxSpend: number;
  /** The date of the day with the most agents at once, or null with no activity. */
  peakDay: string | null;
  /** The slot of `peakDay`'s bar (the one highlighted), or -1. */
  peakIndex: number;
  /** Days drawn, and whether they start after the range does (cut, or a share's last 62). */
  days: number;
  partial: boolean;
  /** The first and last day drawn, for the axis; null with no activity. */
  firstDay: string | null;
  lastDay: string | null;
}

/** A day any agent worked. */
const worked = (d: { peak: number; agentHours: number }): boolean => d.peak > 0 || d.agentHours > 0;

/**
 * The daily columns as chart bars, from the first day with work to the last: empty days
 * at either end would leave half the chart blank, so they are cut (the ones between stay,
 * so the bars still read as days).
 */
export function dailySeries(share: UsageShare): DailySeries {
  const all = decodeDaily(share.daily).filter((d) => d.date <= share.range.today);
  // The cost follows the daily columns day for day, and `all` keeps their order.
  const spendOf = (i: number): number => share.cost?.daily[i] ?? 0;
  const first = all.findIndex(worked);
  const last = all.length - 1 - [...all].reverse().findIndex(worked);
  const days = first < 0 ? [] : all.slice(first, last + 1);

  const totals = new Map<AgentId, number>();
  for (const d of days) {
    for (const id of AGENT_IDS)
      totals.set(id, (totals.get(id) ?? 0) + (d.byAgent[id]?.agentHours ?? 0));
  }
  const ranked = AGENT_IDS.filter((id) => (totals.get(id) ?? 0) > 0).sort(
    (a, b) => totals.get(b)! - totals.get(a)!,
  );
  const named = ranked.length > TOP_AGENTS + 1 ? ranked.slice(0, TOP_AGENTS) : ranked;
  const agents: AgentId[] =
    named.length < ranked.length && !named.includes('other') ? [...named, 'other'] : named;
  const slotOf = (id: AgentId): number => {
    const i = agents.indexOf(id);
    return i >= 0 ? i : agents.indexOf('other');
  };

  const bucketDays = Math.max(1, Math.ceil(days.length / MAX_BARS));
  const bars: Bar[] = [];
  let peakDay: string | null = null;
  let peakBest = 0;
  let peakBar = -1;
  // Buckets end on the newest day, so a short remainder is the oldest bar, not today's.
  const head = days.length % bucketDays || bucketDays;
  for (let i = 0; i < days.length; i = i === 0 ? head : i + bucketDays) {
    const bar: Bar = { peak: 0, hours: agents.map(() => 0), wall: 0, spend: 0 };
    const end = i === 0 ? head : i + bucketDays;
    for (let j = i; j < end && j < days.length; j++) {
      const d = days[j]!;
      bar.peak = Math.max(bar.peak, d.peak);
      bar.wall += d.wallHours;
      bar.spend += spendOf(first + j);
      if (d.peak > peakBest) {
        peakBest = d.peak;
        peakDay = d.date;
        peakBar = bars.length;
      }
      for (const id of AGENT_IDS) {
        const h = d.byAgent[id]?.agentHours ?? 0;
        const at = slotOf(id);
        if (h > 0 && at >= 0) bar.hours[at]! += h;
      }
    }
    bars.push(bar);
  }
  return {
    bars,
    bucketDays,
    agents,
    maxPeak: Math.max(0, ...bars.map((b) => b.peak)),
    maxHours: Math.max(0, ...bars.map((b) => b.hours.reduce((a, v) => a + v, 0))),
    maxSpend: Math.max(0, ...bars.map((b) => b.spend)),
    peakDay,
    peakIndex: peakBar,
    days: days.length,
    partial: days.length > 0 && days[0]!.date > share.range.since,
    firstDay: days[0]?.date ?? null,
    lastDay: days[days.length - 1]?.date ?? null,
  };
}

/**
 * The axis fitted to the data: its top is the highest "most at once" tick rounded up to
 * a gridline. One gridline per agent up to 10, then 2, then a fifth of the top.
 */
export function axisTop(peak: number): { top: number; grid: number } {
  const grid = peak <= 10 ? 1 : peak <= 20 ? 2 : Math.ceil(peak / 5);
  return { top: Math.max(1, Math.ceil(peak / grid) * grid), grid };
}

/**
 * The card's split for `n` bars. The bars always fill the plot: a long window gets the
 * whole chart width, a short one a narrower chart (up to SLOT_W per day), and the width
 * it frees goes to the numbers on the left.
 */
export function chartLayout(
  n: number,
  maxPlotW: number = MAX_PLOT_W,
): {
  plotW: number;
  step: number;
  chartW: number;
  leftW: number;
} {
  const plotW = Math.min(maxPlotW, Math.max(MIN_PLOT_W, n * SLOT_W));
  const chartW = AXIS_W + plotW;
  return { plotW, step: n > 0 ? plotW / n : plotW, chartW, leftW: ROW_W - ROW_GAP - chartW };
}

/** A bar in its slot: the gap between bars grows with the slot, up to 16 px. */
export function barWidth(step: number): number {
  const gap = step > 8 ? Math.min(16, Math.max(2, step * 0.16)) : step > 3 ? 1 : 0;
  return Math.max(1, step - gap);
}

/** One day's boxes at once as a step function, in hours since that day's midnight. */
export interface DayProfile {
  date: string;
  steps: { start: number; end: number; n: number }[];
  peak: number;
  /** When the peak was first reached and last held. */
  peakStart: number;
  peakEnd: number;
  /** The whole hours the chart spans. */
  from: number;
  to: number;
}

/**
 * A Today share's day, from its Gantt lanes: the time-of-day chart the page draws.
 * Null for a longer window or a day with no lanes. A share keeps the day's busiest
 * lanes only, so on a very busy day its peak can read below the hero's.
 */
export function dayProfile(share: UsageShare): DayProfile | null {
  if (share.range.id !== '1d') return null;
  const g = share.gantt.find((d) => d.date === share.range.today) ?? share.gantt.at(-1);
  if (!g) return null;
  const steps = overlapProfile(
    g.lanes.flatMap((l) => l.intervals.map(([start, end]) => ({ start, end }))),
  );
  if (steps.length === 0) return null;
  const peak = Math.max(...steps.map((p) => p.n));
  const at = steps.filter((p) => p.n === peak);
  const from = Math.floor(steps[0]!.start);
  return {
    date: g.date,
    steps,
    peak,
    peakStart: at[0]!.start,
    peakEnd: at[at.length - 1]!.end,
    from,
    to: Math.max(from + 1, Math.ceil(steps[steps.length - 1]!.end)),
  };
}
