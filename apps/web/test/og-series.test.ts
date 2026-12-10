import { describe, expect, it } from 'vitest';
import { UsageShare, encodeDaily, toShare, usageFixture } from '@agentbox/usage-view';
import type { DailyStats } from '@agentbox/usage-view';
import {
  MAX_BARS,
  MAX_PLOT_W,
  MIN_PLOT_W,
  ROW_GAP,
  ROW_W,
  SLOT_W,
  axisTop,
  barWidth,
  chartLayout,
  dailySeries,
  dayProfile,
} from '@/lib/share/og-series';
import { periodText, shareMeta } from '@/lib/share/format';

const split = (h: number) => ({ tokens: 1000, agentHours: h, commits: 1 });

function day(date: string, peak: number, byAgent: DailyStats['byAgent']): DailyStats {
  const hours = Object.values(byAgent).reduce((a, s) => a + (s?.agentHours ?? 0), 0);
  return {
    date,
    tokens: 1000,
    agentHours: hours,
    wallHours: hours,
    boxHours: hours,
    peak,
    avgAtOnce: 1,
    commits: 1,
    prsMerged: 0,
    additions: 1,
    deletions: 0,
    files: 1,
    byAgent,
    byProvider: {},
  };
}

function withDays(days: DailyStats[]): UsageShare {
  const s = toShare(usageFixture(), 'test');
  const first = days[0]!.date;
  const last = days.at(-1)!.date;
  return UsageShare.parse({
    ...s,
    range: { ...s.range, id: '90d', since: first, today: last, until: last },
    daily: encodeDaily(days, first),
    cost: undefined,
  });
}

const iso = (i: number): string => new Date(Date.UTC(2026, 0, 1 + i)).toISOString().slice(0, 10);

describe('dailySeries', () => {
  it('draws one day as one bar', () => {
    const s = dailySeries(withDays([day('2026-11-26', 1, { claude: split(0.4) })]));
    expect(s.bars).toEqual([{ peak: 1, hours: [0.4], wall: 0.4, spend: 0 }]);
    expect(s).toMatchObject({
      bucketDays: 1,
      agents: ['claude'],
      maxPeak: 1,
      peakDay: '2026-11-26',
      peakIndex: 0,
      partial: false,
      firstDay: '2026-11-26',
      lastDay: '2026-11-26',
    });
    const later = withDays([day('2026-11-26', 1, { claude: split(0.4) })]);
    const since = { ...later, range: { ...later.range, since: '2026-11-01' } };
    expect(dailySeries(since).partial).toBe(true);
  });

  it('cuts the days with no work at either end, keeping the ones between', () => {
    const idle = (d: string) => day(d, 0, {});
    const work = (d: string, peak: number) => day(d, peak, { claude: split(2) });
    // Work only in the last days of the window.
    const late = dailySeries(
      withDays([
        ...Array.from({ length: 20 }, (_, i) => idle(iso(i))),
        work(iso(20), 3),
        idle(iso(21)),
        work(iso(22), 5),
      ]),
    );
    expect(late.bars.map((b) => b.peak)).toEqual([3, 0, 5]);
    expect(late).toMatchObject({
      firstDay: iso(20),
      lastDay: iso(22),
      peakIndex: 2,
      partial: true,
    });
    // Only in the middle.
    const mid = dailySeries(
      withDays([
        idle(iso(0)),
        idle(iso(1)),
        work(iso(2), 2),
        work(iso(3), 4),
        idle(iso(4)),
        idle(iso(5)),
      ]),
    );
    expect(mid.bars.map((b) => b.peak)).toEqual([2, 4]);
    expect(mid).toMatchObject({ firstDay: iso(2), lastDay: iso(3), days: 2 });
    // None at all.
    expect(dailySeries(withDays([idle(iso(0)), idle(iso(1))]))).toMatchObject({
      bars: [],
      firstDay: null,
      peakDay: null,
    });
  });

  it('draws the longest share window (62 days) per day', () => {
    const days = Array.from({ length: 62 }, (_, i) =>
      day(iso(i), (i % 7) + 1, { claude: split(1) }),
    );
    const s = dailySeries(withDays(days));
    expect(s).toMatchObject({ bucketDays: 1, maxPeak: 7, days: 62, partial: false });
    expect(s.bars).toHaveLength(62);
  });

  it('groups days into buckets past MAX_BARS, should the share limit grow', () => {
    const days = Array.from({ length: 366 }, (_, i) =>
      day(iso(i), (i % 7) + 1, { claude: split(1) }),
    );
    const base = toShare(usageFixture(), 'test');
    // Unparsed on purpose: today's schema refuses more than 62 days.
    const s = dailySeries({
      ...base,
      range: { ...base.range, since: iso(0), today: iso(365), until: iso(365) },
      daily: encodeDaily(days, iso(0)),
      cost: undefined,
    } as UsageShare);
    expect(s.bars.length).toBeLessThanOrEqual(MAX_BARS);
    expect(s.bucketDays).toBe(4);
    // 366 = 2 + 91 * 4: the short bucket is the oldest one.
    expect(s.bars[0]).toEqual({ peak: 2, hours: [2], wall: 2, spend: 0 });
    expect(s.bars.at(-1)!.hours).toEqual([4]);
  });

  it('highlights only the first busiest day', () => {
    const s = dailySeries(
      withDays([
        day('2026-11-24', 5, { claude: split(1) }),
        day('2026-11-25', 2, { claude: split(1) }),
        day('2026-11-26', 5, { claude: split(1) }),
      ]),
    );
    expect(s.peakDay).toBe('2026-11-24');
    expect(s.peakIndex).toBe(0);
  });

  it('names the top three agents and sums the rest as other', () => {
    const s = dailySeries(
      withDays([
        day('2026-11-25', 2, {
          claude: split(5),
          codex: split(4),
          pi: split(3),
          opencode: split(2),
        }),
        day('2026-11-26', 3, { openclaw: split(1) }),
      ]),
    );
    expect(s.agents).toEqual(['claude', 'codex', 'pi', 'other']);
    expect(s.bars.at(-2)!.hours).toEqual([5, 4, 3, 2]);
    expect(s.bars.at(-1)!.hours).toEqual([0, 0, 0, 1]);
    expect(s.peakDay).toBe('2026-11-26');
    expect(s.peakIndex).toBe(s.bars.length - 1);
    expect(s.maxHours).toBe(14);
  });

  it('keeps four agents when that is all there is', () => {
    const s = dailySeries(
      withDays([
        day('2026-11-26', 1, {
          claude: split(4),
          codex: split(3),
          pi: split(2),
          opencode: split(1),
        }),
      ]),
    );
    expect(s.agents).toEqual(['claude', 'codex', 'pi', 'opencode']);
  });
});

describe('the cost line and the Today chart', () => {
  it("sums each bar's API cost from the day it follows, past the cut idle days", () => {
    const days = [
      day('2026-11-20', 0, {}),
      day('2026-11-21', 2, { claude: split(2) }),
      day('2026-11-22', 3, { claude: split(3) }),
    ];
    const base = withDays(days);
    const cost = toShare(usageFixture(), 'test').cost!;
    const share = { ...base, cost: { ...cost, daily: [9, 1.5, 4.25] } };
    const s = dailySeries(share);
    expect(s.bars.map((b) => b.spend)).toEqual([1.5, 4.25]);
    expect(s.maxSpend).toBe(4.25);
    expect(dailySeries(base).maxSpend).toBe(0);
  });

  it('draws a Today share as boxes at once through the day', () => {
    const base = toShare(usageFixture(), 'test');
    const g = base.gantt[0]!;
    const lane = (a: number, b: number) => ({
      ...g.lanes[0]!,
      intervals: [[a, b]] as [number, number][],
    });
    const range = { ...base.range, id: '1d' as const, since: g.date, today: g.date, until: g.date };
    const share = {
      ...base,
      range,
      gantt: [{ date: g.date, lanes: [lane(9.5, 12), lane(10, 11.25), lane(10.5, 14.2)] }],
    };
    expect(dayProfile(share)).toMatchObject({
      peak: 3,
      peakStart: 10.5,
      peakEnd: 11.25,
      from: 9,
      to: 15,
    });
    expect(dayProfile(base)).toBeNull();
    expect(dayProfile({ ...share, gantt: [] })).toBeNull();
  });
});

describe('the OG chart geometry', () => {
  it('fits the axis to the most at once, on a gridline', () => {
    expect(axisTop(9)).toEqual({ top: 9, grid: 1 });
    expect(axisTop(3)).toEqual({ top: 3, grid: 1 });
    expect(axisTop(0)).toEqual({ top: 1, grid: 1 });
    expect(axisTop(13)).toEqual({ top: 14, grid: 2 });
    expect(axisTop(37)).toEqual({ top: 40, grid: 8 });
  });

  it('fills the plot with the bars: a short window narrows the chart for the numbers', () => {
    for (const n of [1, 2, 4, 7, 26, 62]) {
      const l = chartLayout(n);
      // The bars cover the whole plot, edge to edge: no empty margins.
      expect(l.step * n).toBeCloseTo(l.plotW, 6);
      expect(l.leftW + ROW_GAP + l.chartW).toBe(ROW_W);
      expect(barWidth(l.step)).toBeGreaterThan(l.step * 0.8);
    }
    expect(chartLayout(1).plotW).toBe(MIN_PLOT_W);
    expect(chartLayout(2).plotW).toBe(2 * SLOT_W);
    expect(chartLayout(4).plotW).toBe(4 * SLOT_W);
    expect(chartLayout(7).plotW).toBe(MAX_PLOT_W);
    expect(chartLayout(26).plotW).toBe(MAX_PLOT_W);
    // The width a short chart frees goes to the numbers.
    expect(chartLayout(2).leftW).toBeGreaterThan(chartLayout(26).leftW + 300);
  });
});

describe('share wording', () => {
  const share = toShare(usageFixture(), 'example');

  it('names a calendar month, else the dates', () => {
    // The fixture's November ends on the 26th: dates, since a share is frozen.
    expect(periodText(share)).toBe('1 Nov - 26 Nov 2026');
    const full = { ...share.range, since: '2026-11-01', today: '2026-11-30', until: '2026-11-30' };
    expect(periodText({ ...share, range: full })).toBe('November 2026');
    const febLeap = {
      ...share.range,
      since: '2028-02-01',
      today: '2028-02-29',
      until: '2028-02-29',
    };
    expect(periodText({ ...share, range: febLeap })).toBe('February 2028');
    const spill = { ...share.range, since: '2026-11-01', today: '2026-12-01', until: '2026-12-01' };
    expect(periodText({ ...share, range: spill })).toBe('1 Nov - 1 Dec 2026');
    expect(periodText({ ...share, range: { ...share.range, id: '7d', since: '2026-11-20' } })).toBe(
      '20 Nov - 26 Nov 2026',
    );
    expect(periodText({ ...share, range: { ...share.range, id: '7d', since: '2026-11-26' } })).toBe(
      '26 Nov 2026',
    );
  });

  it('labels the numbers in the metadata', () => {
    const m = shareMeta(share);
    expect(m.title).toBe("example's coding sessions · 1 Nov - 26 Nov 2026");
    expect(shareMeta({ ...share, name: undefined }).title).toBe(
      'Coding sessions · 1 Nov - 26 Nov 2026',
    );
    expect(m.description).toContain('64 boxes, up to 9 running at the same time.');
    expect(m.description).toContain(
      '612 hours of agent work in 211 hours, 3.4x the work of one agent, while 2+ ran.',
    );
    expect(m.description).toContain('401 hours saved vs. running one agent at a time.');
    expect(m.description).not.toMatch(/—/);
  });

  it('claims no hours saved without a real speed-up', () => {
    const hero = { ...share.hero, agentHours: 3, wallHours: 3, parallelHours: 0, speedup: 0 };
    expect(shareMeta({ ...share, hero }).description).not.toContain('saved');
    expect(shareMeta({ ...share, hero }).description).not.toContain('while 2+ ran');
    const one = { ...share.hero, agentHours: 2.2, wallHours: 1.2, parallelHours: 1, speedup: 2 };
    expect(shareMeta({ ...share, hero: one }).description).toContain('1 hour saved');
  });
});
