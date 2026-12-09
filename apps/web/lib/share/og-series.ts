import { AGENT_IDS, decodeDaily } from '@agentbox/usage-view';
import type { AgentId, UsageShare } from '@agentbox/usage-view';

/** At most this many bars: a long window is grouped into buckets of whole days. */
export const MAX_BARS = 92;
/** Widest slot a bar gets: two or three days stay bars, not slabs, centred in the chart. */
export const MAX_SLOT_W = 46;
/** Agents named in the legend; the rest are summed as `other`. */
const TOP_AGENTS = 3;

export interface Bar {
  /** Most agents at once on any day of the bucket. */
  peak: number;
  /** Agent-hours by legend agent, in `agents` order. */
  hours: number[];
  /** Hours with at least one agent busy: `hours[k] / wall` is agent k's share of the boxes at once. */
  wall: number;
}

export interface DailySeries {
  /** Oldest first, from the first day with work to the last. */
  bars: Bar[];
  /** Days per bar. */
  bucketDays: number;
  agents: AgentId[];
  maxPeak: number;
  maxHours: number;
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
  const first = all.findIndex(worked);
  const last = all.findLastIndex(worked);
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
    const bar: Bar = { peak: 0, hours: agents.map(() => 0), wall: 0 };
    for (const d of days.slice(i, i === 0 ? head : i + bucketDays)) {
      bar.peak = Math.max(bar.peak, d.peak);
      bar.wall += d.wallHours;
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

/** Where the bars sit: slots as wide as the chart allows, up to MAX_SLOT_W, centred. */
export function slotLayout(n: number, plotW: number): { step: number; left: number } {
  const step = n > 0 ? Math.min(plotW / n, MAX_SLOT_W) : plotW;
  return { step, left: (plotW - step * n) / 2 };
}
