import { peakOverlap } from './aggregate.js';
import { encodeDaily, encodeWall } from './columns.js';
import {
  SHARE_LIMITS,
  SHARE_NAME_RE,
  SHARE_MAX_BYTES,
  USAGE_VERSION,
  UsageShare,
} from './schema.js';
import type { DailyColumns, LaneStats, UsageStats, WallColumns } from './schema.js';

/** Clamp into [0, max] and round to one decimal: the share's precision for hours. */
const h1 = (v: number, max: number): number => Math.round(Math.min(Math.max(v, 0), max) * 10) / 10;
/** Clamp into [0, max] and round to a whole number. */
const int = (v: number, max: number): number => Math.round(Math.min(Math.max(v, 0), max));

type Split = { tokens: number[]; agentHours: number[]; commits: number[] };
const fitSplits = <K extends string>(rec: Partial<Record<K, Split>>): Partial<Record<K, Split>> => {
  const out: Partial<Record<K, Split>> = {};
  for (const k of Object.keys(rec) as K[]) {
    const v = rec[k]!;
    out[k] = {
      tokens: v.tokens.map((x) => int(x, 1e10)),
      agentHours: v.agentHours.map((x) => h1(x, 2000)),
      commits: v.commits.map((x) => int(x, 99_999)),
    };
  }
  return out;
};

function fitDaily(d: DailyColumns): DailyColumns {
  return {
    start: d.start,
    tokens: d.tokens.map((x) => int(x, 1e10)),
    agentHours: d.agentHours.map((x) => h1(x, 2000)),
    wallHours: d.wallHours.map((x) => h1(x, 2000)),
    boxHours: d.boxHours.map((x) => h1(x, 2000)),
    peak: d.peak.map((x) => int(x, 999)),
    avgAtOnce: d.avgAtOnce.map((x) => h1(x, 999)),
    commits: d.commits.map((x) => int(x, 99_999)),
    prsMerged: d.prsMerged.map((x) => int(x, 99_999)),
    additions: d.additions.map((x) => int(x, 9_999_999)),
    deletions: d.deletions.map((x) => int(x, 9_999_999)),
    files: d.files.map((x) => int(x, 99_999)),
    byAgent: fitSplits(d.byAgent),
    byProvider: fitSplits(d.byProvider),
  };
}

function fitWall(w: WallColumns): WallColumns {
  return {
    start: w.start,
    all: w.all.map((x) => int(x, 99_999)),
    peak: w.peak.map((x) => int(x, 999)),
    commits: w.commits.map((x) => int(x, 99_999)),
    prs: w.prs.map((x) => int(x, 99_999)),
    agentHours: w.agentHours.map((x) => h1(x, 2000)),
    tokens: w.tokens.map((x) => int(x, 1e10)),
  };
}

/** Merge the closest neighbours until at most `max` intervals are left. */
function fitIntervals(intervals: LaneStats['intervals'], max: number): [number, number][] {
  const out = intervals.map(([a, b]) => [h1(a, 48), h1(b, 48)] as [number, number]);
  while (out.length > max) {
    let at = 0;
    for (let i = 1; i < out.length - 1; i++) {
      if (out[i + 1]![0] - out[i]![1] < out[at + 1]![0] - out[at]![1]) at = i;
    }
    out.splice(at, 2, [out[at]![0], out[at + 1]![1]]);
  }
  return out;
}

const laneHours = (l: LaneStats): number => l.intervals.reduce((a, [s, e]) => a + e - s, 0);

/** The share's Gantt days: the busiest (most at once, then agent-hours), in date order. */
function busiestDays(gantt: UsageStats['gantt']): UsageStats['gantt'] {
  const ranked = gantt.map((g) => {
    const spans = g.lanes.flatMap((l) => l.intervals.map(([start, end]) => ({ start, end })));
    return {
      g,
      peak: peakOverlap(spans).peak,
      hours: g.lanes.reduce((a, l) => a + laneHours(l), 0),
    };
  });
  return ranked
    .sort((a, b) => b.peak - a.peak || b.hours - a.hours)
    .slice(0, SHARE_LIMITS.ganttDays)
    .map((r) => r.g)
    .sort((a, b) => (a.date < b.date ? -1 : 1));
}

/**
 * The public subset of `stats`: numbers, dates and enum ids. Box, project, branch,
 * PR and session names stay behind; lanes and sessions keep only agent + provider.
 * Numbers are rounded and clamped to the share's bounds and arrays cut to its limits,
 * so the result always parses and stays under SHARE_MAX_BYTES.
 */
export function toShare(stats: UsageStats, name?: string): UsageShare {
  if (name !== undefined && !SHARE_NAME_RE.test(name)) throw new Error(`invalid name: ${name}`);
  // Projects and manager sessions as 1, 2, … in order of appearance: the grouping
  // without the names. 0 is none.
  // Numbered per day, as the page groups one day at a time: a day has at most
  // SHARE_LIMITS.lanes lanes, so its numbers never pass the schema's bound.
  const days = busiestDays(stats.gantt);
  const number = (m: Map<string, number>, k: string | null | undefined): number => {
    if (!k) return 0;
    if (!m.has(k)) m.set(k, m.size + 1);
    return m.get(k)!;
  };
  const grouped = days.some((g) => g.lanes.some((l) => l.project !== null || l.manager !== null));
  return UsageShare.parse({
    version: USAGE_VERSION,
    ...(name !== undefined ? { name } : {}),
    range: stats.range,
    hero: stats.hero,
    // Boxes running and PRs waiting at publish time are live state, not a result.
    // hoursSaved is left out: the share derives it from the hero (see StatsKpis).
    kpis: {
      peak: { ...stats.kpis.peak, runningNow: 0 },
      speedup: stats.kpis.speedup,
      prs: { ...stats.kpis.prs, waitingReview: 0 },
      boxHours: stats.kpis.boxHours,
    },
    daily: fitDaily(encodeDaily(stats.daily.slice(-SHARE_LIMITS.dailyDays), stats.range.since)),
    wall: fitWall(encodeWall(stats.wall, stats.range.since)),
    streaks: stats.streaks,
    gantt: days.map((g) => {
      const projects = new Map<string, number>();
      const managers = new Map<string, number>();
      return {
        date: g.date,
        // The busiest lanes, back in the order they started.
        lanes: [...g.lanes]
          .sort((a, b) => laneHours(b) - laneHours(a))
          .slice(0, SHARE_LIMITS.lanes)
          .sort((a, b) => a.intervals[0]![0] - b.intervals[0]![0])
          .map((l) => ({
            agent: l.agent,
            provider: l.provider,
            intervals: fitIntervals(l.intervals, SHARE_LIMITS.intervalsPerLane),
            merged: l.pr !== null,
            ...(grouped
              ? {
                  group: [number(projects, l.project), number(managers, l.manager?.id)] as [
                    number,
                    number,
                  ],
                }
              : {}),
          })),
      };
    }),
    sessions: stats.sessions.slice(0, SHARE_LIMITS.sessions).map((s) => ({
      agent: s.agent,
      provider: s.provider,
      boxes: int(s.boxes, 99_999),
      peak: int(s.peak, 999),
      prsMerged: int(s.prsMerged, 99_999),
      minutes: int(s.minutes, 9_999_999),
    })),
    punchcard: stats.punchcard.map((row) => row.map((v) => h1(v, 99_999))),
    cost: shareCost(stats),
    providers: stats.providers.map((p) => ({
      id: p.id,
      hours: h1(p.hours, 999_999),
      boxes: int(p.boxes, 99_999),
    })),
  });
}

/**
 * A share in the current version's meaning. A version 1 share's multiplier was agent
 * hours over wall hours across the whole window; the 2+ box one is derived from its hero
 * (hours saved is the same in both, and `parallelHours` is the 2+ box wall time), to the
 * hero's 0.1 h rounding. Its change from the previous window cannot be derived and is
 * dropped. Its Gantt days, stored busiest first, go into date order.
 */
export function upgradeShare(share: UsageShare): UsageShare {
  if (share.version === USAGE_VERSION) return share;
  const h = share.hero;
  const parallelAgent = h.agentHours - h.wallHours + h.parallelHours;
  const speedup =
    h.parallelHours > 0
      ? Math.max(0, Math.round((parallelAgent / h.parallelHours) * 100) / 100)
      : 0;
  return {
    ...share,
    version: USAGE_VERSION,
    hero: { ...h, speedup },
    kpis: { ...share.kpis, speedup: { value: speedup, delta: null } },
    gantt: [...share.gantt].sort((a, b) => (a.date < b.date ? -1 : 1)),
  };
}

const c2 = (v: number): number => Math.round(Math.min(Math.max(v, 0), 1e9) * 100) / 100;
const kinds2 = (k: UsageStats['cost']['byKind']): UsageStats['cost']['byKind'] => ({
  input: c2(k.input),
  output: c2(k.output),
  cacheRead: c2(k.cacheRead),
  cacheWrite: c2(k.cacheWrite),
});

/**
 * The estimate at API prices, without the unpriced models' names (free text) or any
 * subscription. Its daily column follows the share's daily columns (the last days).
 */
function shareCost(stats: UsageStats): UsageShare['cost'] {
  const c = stats.cost;
  return {
    asOf: c.asOf,
    total: c2(c.total),
    reported: c2(c.reported),
    estimated: c2(c.estimated),
    byKind: kinds2(c.byKind),
    pricedTokens: Math.round(c.pricedTokens),
    unpricedTokens: Math.round(c.unpricedTokens),
    byModel: c.byModel.slice(0, SHARE_LIMITS.costModels).map((m) => ({
      model: m.model,
      tokens: Math.round(m.tokens),
      usd: c2(m.usd),
      reported: c2(m.reported),
      byKind: kinds2(m.byKind),
    })),
    byAgent: Object.fromEntries(
      Object.entries(c.byAgent).map(([a, v]) => [a, c2(v)]),
    ) as UsageStats['cost']['byAgent'],
    daily: c.daily.slice(-SHARE_LIMITS.dailyDays).map(c2),
  };
}

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/**
 * Parse a share POST body for storage. Refuses more than SHARE_MAX_BYTES of raw text
 * and any `__proto__` / `constructor` / `prototype` key (zod would drop it from the
 * output but it is still in the raw text). Store the returned value re-serialized,
 * never the raw body: only the parsed output is known to hold nothing but numbers,
 * dates, enum ids and the optional display name.
 */
export function parseShareBody(rawText: string): UsageShare {
  if (new TextEncoder().encode(rawText).length > SHARE_MAX_BYTES) {
    throw new Error(`share body over ${SHARE_MAX_BYTES} bytes`);
  }
  const json: unknown = JSON.parse(rawText, (key, value: unknown) => {
    if (FORBIDDEN_KEYS.has(key)) throw new Error(`forbidden key in share body: ${key}`);
    return value;
  });
  return UsageShare.parse(json);
}
