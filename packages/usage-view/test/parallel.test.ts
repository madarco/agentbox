import { describe, expect, it } from 'vitest';
import {
  MIN_SPEEDUP,
  USAGE_VERSION,
  UsageShare,
  UsageStats,
  buildUsageStats,
  claimsHoursSaved,
  concurrency,
  dayStart,
  hoursSaved,
  overlapAtLeast,
  parallelSpeedup,
  toShare,
  upgradeShare,
  usageFixture,
} from '../src/index.js';
import type { BuildInput, Lane, SessionTurns, Span } from '../src/index.js';

const HOUR = 3_600_000;
/** 2026-11-19T00:00Z plus `h` hours. */
const at = (h: number): number => Date.UTC(2026, 10, 19) + h * HOUR;
const span = (a: number, b: number): Span => ({ start: at(a), end: at(b) });
const lane = (key: string, spans: Span[]): Lane => ({
  key,
  boxId: key,
  agent: 'claude',
  provider: 'docker',
  managerId: null,
  spans,
});
const sess = (box: string, spans: Span[], extra: Partial<SessionTurns> = {}): SessionTurns => ({
  sessionId: `s-${box}-${spans[0]!.start}`,
  boxId: box,
  agent: 'claude',
  provider: 'docker',
  turns: [],
  spans,
  ...extra,
});
const range = (since: string, until: string, tz = 'UTC'): BuildInput['range'] => ({
  id: '7d',
  since,
  until,
  today: until,
  tz,
});
const build = (sessions: SessionTurns[], r = range('2026-11-17', '2026-11-23')): UsageStats =>
  buildUsageStats({ range: r, now: at(200), sessions, events: [] });

describe('the parallel multiplier', () => {
  it('counts only the time with 2+ boxes, from the overlap profile', () => {
    // 0-2: one box, 2-4: two, 4-6: three, 6-10: one.
    const c = concurrency([
      lane('a', [span(0, 10)]),
      lane('b', [span(2, 6)]),
      lane('c', [span(4, 6)]),
    ]);
    expect(c.parallelMs).toBe(4 * HOUR);
    expect(c.parallelAgentMs).toBe(10 * HOUR);
    expect(parallelSpeedup(c)).toBe(2.5);
    // The whole-window ratio one-box time dilutes: 16 h / 10 h.
    expect(c.agentMs / c.wallMs).toBe(1.6);
  });

  it('is in the hero and the KPI of a built window', () => {
    const stats = build([sess('a', [span(0, 10)]), sess('b', [span(2, 6)])]);
    expect(stats.version).toBe(USAGE_VERSION);
    expect(stats.hero.speedup).toBe(2);
    expect(stats.kpis.speedup.value).toBe(2);
    expect(stats.hero.parallelHours).toBe(4);
  });

  it('is 0 when no boxes overlapped, and claims nothing', () => {
    const stats = build([sess('a', [span(0, 3)]), sess('b', [span(3, 5)])]);
    expect(stats.hero.speedup).toBe(0);
    expect(stats.hero.parallelHours).toBe(0);
    expect(hoursSaved(stats.hero)).toBe(0);
    expect(claimsHoursSaved(stats.hero)).toBe(false);
  });

  it('is the box count when every box ran the whole time', () => {
    expect(build([sess('a', [span(1, 4)]), sess('b', [span(1, 4)])]).hero.speedup).toBe(2);
    const three = build([
      sess('a', [span(1, 4)]),
      sess('b', [span(1, 4)]),
      sess('c', [span(1, 4)]),
    ]);
    expect(three.hero.speedup).toBe(3);
    expect(three.hero.agentHours / three.hero.wallHours).toBe(3);
  });

  it('is never below 2 once boxes overlapped', () => {
    const stats = build([sess('a', [span(0, 20)]), sess('b', [span(5, 5.2)])]);
    expect(stats.hero.speedup).toBe(2);
    expect(stats.hero.speedup).toBeGreaterThanOrEqual(MIN_SPEEDUP);
  });

  it('leaves hours saved as it was: one-box time cancels', () => {
    const lanes = [lane('a', [span(0, 10)]), lane('b', [span(2, 6)]), lane('c', [span(4, 6)])];
    const c = concurrency(lanes);
    const spans = lanes.flatMap((l) => l.spans);
    const one = overlapAtLeast(spans, 1);
    const two = overlapAtLeast(spans, 2);
    expect(one).toEqual({ agentMs: c.agentMs, wallMs: c.wallMs });
    expect(one.agentMs - one.wallMs).toBe(two.agentMs - two.wallMs);
    const stats = build(lanes.map((l) => sess(l.key, l.spans)));
    expect(hoursSaved(stats.hero)).toBe(6);
    expect(stats.kpis.hoursSaved.value).toBe(6);
  });

  it('measures real time on a 23-hour DST day', () => {
    // Europe/Rome springs forward at 01:00 UTC on 29 Mar 2026; both boxes run across it.
    const d0 = dayStart('2026-03-29', 'Europe/Rome');
    const a: Span = { start: d0, end: d0 + 4 * HOUR };
    const b: Span = { start: d0 + 0.5 * HOUR, end: d0 + 2.5 * HOUR };
    const stats = buildUsageStats({
      range: range('2026-03-27', '2026-03-30', 'Europe/Rome'),
      now: d0 + 48 * HOUR,
      sessions: [sess('a', [a]), sess('b', [b])],
      events: [],
    });
    expect(stats.hero.parallelHours).toBe(2);
    expect(stats.hero.speedup).toBe(2);
    expect(hoursSaved(stats.hero)).toBe(2);
    // The Gantt reads the local clock: 00:30 to 03:30 (02:00 does not exist that night).
    const day = stats.gantt.find((g) => g.date === '2026-03-29')!;
    const lb = day.lanes.find((l) => l.box === 'b')!;
    expect(lb.intervals[0]).toEqual([0.5, 3.5]);
  });
});

describe('the multiplier at the edges', () => {
  it('is 0 when boxes overlapped too briefly to show any 2+ box hours', () => {
    // Two minutes of overlap: parallelHours rounds to 0.0, so no multiplier beside it.
    const stats = build([sess('a', [span(0, 5)]), sess('b', [span(4.97, 6)])]);
    expect(stats.hero.parallelHours).toBe(0);
    expect(stats.hero.speedup).toBe(0);
  });

  it('has no change against a window without overlap', () => {
    const input = {
      range: range('2026-11-17', '2026-11-23'),
      now: at(200),
      sessions: [sess('a', [span(0, 4)]), sess('b', [span(1, 3)])],
      events: [],
    };
    const base = { peak: 1, hoursSaved: 0, prsMerged: 0, boxHours: 0 };
    expect(
      buildUsageStats({ ...input, previous: { ...base, speedup: 0 } }).kpis.speedup.delta,
    ).toBe(null);
    expect(
      buildUsageStats({ ...input, previous: { ...base, speedup: 2.5 } }).kpis.speedup.delta,
    ).toBe(-0.5);
  });
});

describe('the Gantt days', () => {
  const days = [
    sess('a', [span(-48 + 9, -48 + 11)]), // 17th, one box
    sess('b', [span(9, 12)]), // 19th, three at once
    sess('c', [span(10, 11)]),
    sess('d', [span(10.5, 11.5)]),
    sess('e', [span(24 + 14, 24 + 15)]), // 20th
    sess('f', [span(72 + 8, 72 + 9)]), // 22nd
    sess('g', [span(96 + 8, 96 + 9)]), // 23rd
    sess('h', [span(-24 * 9, -24 * 9 + 1)]), // the 10th, before the window
  ];

  it('list every day with work in the window, in date order', () => {
    const stats = build(days);
    expect(stats.ganttDays).toEqual([
      { date: '2026-11-17', peak: 1, agentHours: 2 },
      { date: '2026-11-19', peak: 3, agentHours: 5 },
      { date: '2026-11-20', peak: 1, agentHours: 1 },
      { date: '2026-11-22', peak: 1, agentHours: 1 },
      { date: '2026-11-23', peak: 1, agentHours: 1 },
    ]);
    expect(() => UsageStats.parse(stats)).not.toThrow();
  });

  it('carry the lanes of the busiest three, plus the day a page picked', () => {
    expect(build(days).gantt.map((g) => g.date)).toEqual([
      '2026-11-17',
      '2026-11-19',
      '2026-11-20',
    ]);
    const picked = buildUsageStats({
      range: range('2026-11-17', '2026-11-23'),
      now: at(200),
      sessions: days,
      events: [],
      ganttDay: '2026-11-23',
    });
    expect(picked.gantt.map((g) => g.date)).toEqual([
      '2026-11-17',
      '2026-11-19',
      '2026-11-20',
      '2026-11-23',
    ]);
    expect(picked.gantt.find((g) => g.date === '2026-11-19')!.lanes).toHaveLength(3);
    // A day outside the window, or with no work, adds nothing.
    for (const ganttDay of ['2026-11-10', '2026-11-21']) {
      const other = buildUsageStats({
        range: range('2026-11-17', '2026-11-23'),
        now: at(200),
        sessions: days,
        events: [],
        ganttDay,
      });
      expect(other.gantt).toHaveLength(3);
    }
  });

  it('reach every day of a month, not only the busiest three', () => {
    const month = Array.from({ length: 30 }, (_, i) =>
      sess(`m${i}`, [span(i * 24 - 18 * 24 + 9, i * 24 - 18 * 24 + 10)]),
    );
    const stats = build(month, { ...range('2026-11-01', '2026-11-30'), id: '30d' });
    expect(stats.ganttDays).toHaveLength(30);
    expect(stats.ganttDays[0]!.date).toBe('2026-11-01');
    expect(stats.ganttDays.at(-1)!.date).toBe('2026-11-30');
    expect(stats.gantt).toHaveLength(3);
  });

  it('keep the share at its busiest days, in date order', () => {
    const share = toShare(build(days));
    expect(share.gantt.map((g) => g.date)).toEqual(['2026-11-17', '2026-11-19', '2026-11-20']);
  });
});

describe('upgradeShare', () => {
  const v2 = toShare(usageFixture());
  const v1: UsageShare = {
    ...v2,
    version: 1,
    // The owner's 30 days: 212.4 agent-h in 108 wall-h (2.0x over the window).
    hero: { ...v2.hero, agentHours: 212.4, wallHours: 108, parallelHours: 56.4, speedup: 1.97 },
    kpis: { ...v2.kpis, speedup: { value: 1.97, delta: 0.3 } },
    gantt: [...v2.gantt].reverse(),
  };

  it('parses a version 1 share', () => {
    expect(() => UsageShare.parse(v1)).not.toThrow();
    expect(() => UsageShare.parse({ ...v1, version: 3 })).toThrow();
  });

  it('derives the 2+ box multiplier from the hero', () => {
    const up = upgradeShare(v1);
    expect(up.version).toBe(USAGE_VERSION);
    // (212.4 - 108 + 56.4) / 56.4
    expect(up.hero.speedup).toBe(2.85);
    expect(up.kpis.speedup).toEqual({ value: 2.85, delta: null });
    expect(hoursSaved(up.hero)).toBe(hoursSaved(v1.hero));
    expect(up.gantt.map((g) => g.date)).toEqual(v2.gantt.map((g) => g.date));
    expect(() => UsageShare.parse(up)).not.toThrow();
  });

  it('is 0 with no time in parallel, and leaves a current share alone', () => {
    const none = upgradeShare({
      ...v1,
      hero: { ...v1.hero, agentHours: 3, wallHours: 3, parallelHours: 0, speedup: 1 },
    });
    expect(none.hero.speedup).toBe(0);
    expect(claimsHoursSaved(none.hero)).toBe(false);
    expect(upgradeShare(v2)).toBe(v2);
  });
});
