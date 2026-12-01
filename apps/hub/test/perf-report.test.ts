import { describe, expect, it } from 'vitest';
import type { BoxResources } from '@agentbox/core';
import type { ActivityEvent } from '@agentbox/relay';
import type { PerfBucketView } from '../app/(benchmarks)/lib/perf';
import {
  aggregateBoot,
  aggregateFailures,
  aggregateOps,
  bootMs,
  spread,
  summarizeBox,
  throughputSeries,
  type PerfErrorRow,
} from '../app/(benchmarks)/lib/perf-report';
import type { PerfTurnRow } from '../app/(benchmarks)/lib/perf-turns';
import { bucketFlags, bucketState, throttledShare } from '../lib/perf-flags';
import { openSqlitePerfRepo } from '../lib/perf-sqlite';
import { createPerfService } from '../app/(benchmarks)/lib/perf';

const T0 = Date.parse('2026-11-29T10:00:00.000Z');

let seq = 0;
function ev(e: Partial<ActivityEvent> & Pick<ActivityEvent, 'type'>): ActivityEvent {
  seq++;
  return { id: `e${String(seq)}`, at: new Date(T0 + seq).toISOString(), source: 'live', ...e };
}

describe('spread', () => {
  it('hides percentiles under the minimum but keeps the count', () => {
    expect(spread([1, 2, 3, 4])).toEqual({ n: 4, p50: null, p90: null });
    expect(spread([10, 20, 30, 40, 50])).toEqual({ n: 5, p50: 30, p90: 46 });
  });
});

describe('aggregateBoot', () => {
  const ready = (ms: number, extra: Partial<ActivityEvent> = {}): ActivityEvent =>
    ev({
      type: 'box.ready',
      provider: 'hetzner',
      size: 'cx23',
      location: 'nbg1',
      landedLocation: 'fsn1',
      durationMs: ms,
      steps: [
        { step: 'image', ms: 100, ok: true },
        { step: 'provision', ms: ms - 100, ok: true },
      ],
      ...extra,
    });

  it('groups by provider, size and landed location, with step spreads', () => {
    const rows = [1000, 2000, 3000, 4000, 5000].map((ms) => ready(ms));
    rows.push(
      ev({
        type: 'box.ready',
        provider: 'docker',
        location: 'local',
        landedLocation: 'local',
        durationMs: 9,
      }),
    );
    const groups = aggregateBoot(rows);
    expect(groups).toHaveLength(2);
    const h = groups[0]!;
    expect(h).toMatchObject({ provider: 'hetzner', size: 'cx23', location: 'fsn1', ready: 5 });
    expect(h.totalMs).toEqual({ n: 5, p50: 3000, p90: 4600 });
    expect(h.steps.map((s) => s.step)).toEqual(['image', 'provision']);
    expect(h.steps[1]).toMatchObject({ n: 5, p50: 2900 });
    expect(groups[1]).toMatchObject({ provider: 'docker', size: null, location: 'local' });
    expect(groups[1]!.totalMs).toEqual({ n: 1, p50: null, p90: null });
  });

  it('rates failures per provider, config apart, whatever placement the rows carry', () => {
    const rows = [
      ready(1000),
      ready(1000),
      ready(1000),
      // A failed create never got a server: no landed size or location.
      ev({
        type: 'box.failed',
        provider: 'hetzner',
        errorCategory: 'capacity',
        steps: [{ step: 'provision', ms: 5, ok: false }],
      }),
      ev({ type: 'box.failed', provider: 'hetzner', location: 'xyz9', errorCategory: 'config' }),
      ev({ type: 'box.failed', provider: 'vercel' }),
    ];
    const [h, v] = aggregateFailures(rows);
    expect(h).toEqual({
      provider: 'hetzner',
      ready: 3,
      failed: 1,
      configFailed: 1,
      failureRate: 0.25,
      errors: { capacity: 1, config: 1 },
      steps: { provision: 1 },
    });
    expect(v).toMatchObject({ provider: 'vercel', ready: 0, failed: 1, failureRate: 1 });
    // Boot time only counts the creates that came up.
    expect(aggregateBoot(rows)).toHaveLength(1);
  });

  it('subtracts a browser re-login from the boot time', () => {
    expect(
      bootMs({
        durationMs: 70_000,
        steps: [
          { step: 'agent-relogin', ms: 60_000, ok: true },
          { step: 'provision', ms: 10_000, ok: true },
        ],
      }),
    ).toBe(10_000);
  });
});

describe('aggregateOps', () => {
  it('times ops per provider and counts failures by category', () => {
    const rows = [
      ev({ type: 'box.started', provider: 'docker', durationMs: 2000 }),
      ev({ type: 'box.started', provider: 'docker' }),
      ev({ type: 'box.op-failed', provider: 'docker', op: 'start', errorCategory: 'timeout' }),
      ev({ type: 'box.stopped', provider: 'docker', durationMs: 700 }),
      ev({ type: 'git.push', provider: 'docker' }),
    ];
    const ops = aggregateOps(rows);
    expect(ops.map((o) => o.op)).toEqual(['start', 'stop']);
    expect(ops[0]).toMatchObject({ ok: 2, failed: 1, errors: { timeout: 1 } });
    expect(ops[0]!.ms.n).toBe(1);
  });
});

describe('throughputSeries', () => {
  const turn = (startMs: number, tokens: number, durMs: number, extra: Partial<PerfTurnRow> = {}) =>
    ({
      boxId: 'b',
      agent: 'claude',
      model: 'claude-opus-5-5',
      provider: 'hetzner',
      size: 'cx23',
      location: 'nbg1',
      outputTokens: tokens,
      startMs,
      endMs: startMs + durMs,
      ttftMs: null,
      ...extra,
    }) satisfies PerfTurnRow;
  const err = (
    tsMs: number,
    category: string,
    extra: Partial<PerfErrorRow> = {},
  ): PerfErrorRow => ({
    agent: 'claude',
    model: 'claude-opus-5-5',
    provider: 'hetzner',
    location: 'nbg1',
    category,
    fatal: false,
    tsMs,
    ...extra,
  });

  it('buckets per hour and placement, with an error rate that leaves the plan limit out', () => {
    const H = 3_600_000;
    const turns = [
      ...[1, 2, 3, 4, 5].map((i) => turn(T0 + i * 60_000, 1000, 10_000)), // 100 tok/s
      turn(T0 + H + 1, 1000, 20_000), // next hour, 50 tok/s, one turn
      turn(T0 + 1, 50, 1000), // too short to measure
      turn(T0 + 2, 1000, 5000, { provider: 'host', location: null }),
    ];
    const errors = [err(T0 + 10, 'overloaded'), err(T0 + 20, 'plan-limit')];
    const series = throughputSeries(turns, errors, { sinceMs: T0, bucketMs: H, minTokens: 200 });
    expect(series.map((s) => s.provider)).toEqual(['hetzner', 'host']);
    const h = series[0]!;
    expect(h.turns).toBe(7);
    expect(h.measured).toBe(6);
    expect(h.points).toHaveLength(2);
    expect(h.points[0]).toMatchObject({
      t: new Date(T0).toISOString(),
      turns: 6,
      measured: 5,
      tpsP50: 100,
      errors: 2,
      planLimit: 1,
      errorRate: 16.7,
    });
    // One measured turn: no p50.
    expect(h.points[1]!.tpsP50).toBeNull();
    expect(h.tps.p50).toBe(100);
    expect(series[1]!.tps).toEqual({ n: 1, p50: null, p90: null });
  });
});

function bucket(over: Partial<PerfBucketView> = {}): PerfBucketView {
  const m = (avg: number) => ({ min: avg, avg, max: avg });
  return {
    minute: new Date(T0).toISOString(),
    n: 4,
    dtMs: 60_000,
    cpus: 2,
    cpuSrc: 'nproc',
    busy: m(10),
    steal: m(0),
    iow: m(0),
    use: m(20),
    cpuMs: 1000,
    load1: m(0.1),
    tasks: { idle: 4 },
    agent: { none: 4 },
    costUs: m(300),
    ...over,
  };
}

describe('perf flags', () => {
  const m = (avg: number) => ({ min: avg, avg, max: avg });
  it('flags steal, throttling, I/O stalls and memory pressure past their thresholds', () => {
    expect(bucketFlags(bucket())).toEqual([]);
    expect(
      bucketFlags(
        bucket({
          steal: m(12),
          periods: 100,
          thr: 30,
          psi: { io: { some: m(25), full: m(0) }, mem: { some: m(11), full: m(0) } },
        }),
      ),
    ).toEqual(['steal', 'throttled', 'io-stall', 'mem-pressure']);
    expect(throttledShare({ periods: 0, thr: 0 })).toBe(0);
    expect(throttledShare({ thr: 5 })).toBeUndefined();
  });

  it('reads a boot minute as boot even when the agent works', () => {
    expect(bucketState({ tasks: { boot: 1, idle: 3 }, agent: { working: 4 } })).toBe('boot');
    expect(bucketState({ tasks: { idle: 4 }, agent: { working: 1, idle: 3 } })).toBe('agent');
    expect(bucketState({ tasks: { failed: 4 }, agent: {} })).toBe('failed');
    expect(bucketState({ tasks: { idle: 4 }, agent: { none: 4 } })).toBe('idle');
  });
});

describe('summarizeBox', () => {
  it('summarizes the newest minute with the window counts', () => {
    const m = (avg: number) => ({ min: avg, avg, max: avg });
    const s = summarizeBox(
      bucket({
        minute: new Date(T0 + 60_000).toISOString(),
        memAvailMiB: m(512),
        memTotalMiB: 2048,
        tasks: { boot: 4 },
      }),
      { minutes: 2, stalled: 1, byBit: [1, 0, 0, 0] },
      { at: new Date(T0).toISOString(), score: 231 },
    );
    expect(s).toMatchObject({
      minute: new Date(T0 + 60_000).toISOString(),
      use: 20,
      busy: 10,
      memUsed: 75,
      activity: 'boot',
      flags: [],
      minutes: 2,
      stalledMinutes: 1,
      flagged: { steal: 1 },
      score: { score: 231 },
    });
  });
});

describe('PerfService.boxSummaries on sqlite', () => {
  const sample = (t: number, over: Partial<BoxResources> = {}): BoxResources => ({
    v: 1,
    t,
    dt: 15_000,
    cpus: 2,
    cpuSrc: 'quota',
    busy: 10,
    steal: 0,
    iow: 0,
    use: 20,
    cpuMs: 3000,
    periods: 100,
    thr: 0,
    thrMs: 0,
    psi: { cpu: [1, 0], io: [0, 0], mem: [0, 0] },
    load: [0.1, 0.1, 0.1],
    st: { tasks: 'idle', agent: 'none' },
    costUs: 100,
    ...over,
  });

  it('counts flagged minutes from the stored bits and reads only the newest bucket', async () => {
    const repo = await openSqlitePerfRepo(':memory:');
    const now = T0 + 10 * 60_000;
    const svc = createPerfService({ repo, retentionDays: 7, now: () => now });
    const snap = (s: BoxResources) => ({ resources: s });
    // Minute 0: steal. Minute 1: throttled and an I/O stall. Minute 2: clean.
    svc.ingest('a', snap(sample(T0 + 5_000, { steal: 15 })));
    svc.ingest('a', snap(sample(T0 + 65_000, { thr: 40, psi: { io: [30, 5] } })));
    svc.ingest('a', snap(sample(T0 + 125_000)));
    svc.ingest('a', snap(sample(T0 + 125_001, { work: { s: 300, ms: 850, at: T0 } })));
    svc.ingest('b', snap(sample(T0 + 5_000)));
    const rows = svc.boxSummaries(T0, now);
    expect(rows.map((r) => r.boxId)).toEqual(['a', 'b']);
    const a = rows[0]!;
    expect(a.minutes).toBe(3);
    expect(a.stalled).toBe(2);
    expect(a.byBit).toEqual([1, 1, 1, 0]);
    expect(a.latest.minute).toBe(new Date(T0 + 120_000).toISOString());
    expect(a.latest.n).toBe(2);
    expect(a.score).toMatchObject({ score: 300 });
    expect(summarizeBox(a.latest, a, a.score).flagged).toEqual({
      steal: 1,
      throttled: 1,
      'io-stall': 1,
    });
    // A window starting after minute 0 leaves its steal out.
    expect(svc.boxSummaries(T0 + 60_000, now)[0]!.byBit).toEqual([0, 1, 1, 0]);
  });
});

describe('perf flag bits', () => {
  it('recomputes bits after a threshold change, and a malformed row counts as unflagged', async () => {
    const { mkdtempSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { DatabaseSync } = await import('node:sqlite');
    const dir = mkdtempSync(join(tmpdir(), 'perf-bits-'));
    try {
      const file = join(dir, 'history.db');
      const now = T0 + 10 * 60_000;
      const svc = createPerfService({
        repo: await openSqlitePerfRepo(file),
        retentionDays: 7,
        now: () => now,
      });
      svc.ingest('a', {
        resources: {
          v: 1,
          t: T0 + 5_000,
          dt: 15_000,
          cpus: 2,
          cpuSrc: 'quota',
          busy: 10,
          steal: 15,
          iow: 0,
          cpuMs: 1,
          load: [0, 0, 0],
          st: { tasks: 'idle', agent: 'none' },
          costUs: 1,
        },
      });
      // Simulate bits written under other thresholds, and a corrupt row by an older writer.
      const raw = new DatabaseSync(file);
      raw.exec("UPDATE perf_buckets SET flags = 0; UPDATE perf_meta SET value = 'old'");
      raw.exec(
        `INSERT INTO perf_buckets (box_id, minute, data) VALUES ('a', ${String(T0 + 60_000)}, '{not json')`,
      );
      raw.close();
      // Reopening recomputes every bit (the version changed) and skips the bad row.
      await openSqlitePerfRepo(file);
      const db = new DatabaseSync(file);
      const flags = db.prepare('SELECT minute, flags FROM perf_buckets ORDER BY minute').all();
      db.close();
      expect(flags).toEqual([
        { minute: T0, flags: 1 },
        { minute: T0 + 60_000, flags: 0 },
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
