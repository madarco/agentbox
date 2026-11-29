import { describe, expect, it } from 'vitest';
import type { BoxResources } from '@agentbox/core';
import { createPerfService, foldSample, minuteOf } from '../lib/backend/perf';
import { openSqlitePerfRepo } from '../lib/perf-sqlite';

const T0 = Date.parse('2026-11-28T10:00:00Z');

function sample(over: Partial<BoxResources> = {}): BoxResources {
  return {
    v: 1,
    t: T0 + 5_000,
    dt: 15_000,
    cpus: 2,
    cpuSrc: 'quota',
    busy: 10,
    steal: 0,
    iow: 1,
    use: 20,
    cpuMs: 3000,
    thr: 1,
    thrMs: 5,
    psi: { cpu: [2, 1], io: [0.5, 0.2] },
    disk: { dev: 'sda1', rB: 4096, wB: 8192, rOps: 1, wOps: 2 },
    load: [0.5, 0.4, 0.3],
    mem: { total: 4096, avail: 2048, swapT: 0, swapU: 0 },
    st: { tasks: 'idle', agent: 'none' },
    costUs: 150,
    ...over,
  };
}

describe('foldSample', () => {
  it('keeps min/sum/max for rates and sums for counters', () => {
    const a = foldSample(null, sample());
    const b = foldSample(
      a,
      sample({ busy: 30, use: 60, cpuMs: 9000, thr: 2, st: { tasks: 'boot', agent: 'working' } }),
    );
    expect(b.n).toBe(2);
    expect(b.busy).toEqual({ min: 10, sum: 40, max: 30 });
    expect(b.use).toEqual({ min: 20, sum: 80, max: 60 });
    expect(b.cpuMs).toBe(12000);
    expect(b.thr).toBe(3);
    expect(b.disk).toEqual({ dev: 'sda1', rB: 8192, wB: 16384, rOps: 2, wOps: 4 });
    expect(b.psi?.cpu?.some).toEqual({ min: 2, sum: 4, max: 2 });
    expect(b.tasks).toEqual({ idle: 1, boot: 1 });
    expect(b.agent).toEqual({ none: 1, working: 1 });
    // The input bucket is not mutated.
    expect(a.n).toBe(1);
  });
});

describe('perf service on sqlite', () => {
  async function service(now: { t: number }) {
    const repo = await openSqlitePerfRepo(':memory:');
    return createPerfService({ repo, retentionDays: 7, now: () => now.t });
  }

  it('folds samples per minute, drops resends, and reads min/avg/max back', async () => {
    const now = { t: T0 + 120_000 };
    const perf = await service(now);
    perf.ingest('box1', { resources: sample() });
    // A debounced push resends the same cached sample.
    perf.ingest('box1', { resources: sample() });
    perf.ingest('box1', { resources: sample({ t: T0 + 20_000, busy: 50 }) });
    perf.ingest('box1', { resources: sample({ t: T0 + 65_000, busy: 5 }) });
    // Junk and a snapshot without resources are ignored.
    perf.ingest('box1', { resources: { v: 1, t: 'x' } });
    perf.ingest('box1', {});

    const r = perf.read('box1', T0, T0 + 120_000);
    expect(r.buckets).toHaveLength(2);
    expect(r.buckets[0]).toMatchObject({
      minute: '2026-11-28T10:00:00.000Z',
      n: 2,
      busy: { min: 10, avg: 30, max: 50 },
      cpuMs: 6000,
      tasks: { idle: 2 },
      psi: { cpu: { some: { min: 2, avg: 2, max: 2 } } },
    });
    expect(r.buckets[1]).toMatchObject({ minute: '2026-11-28T10:01:00.000Z', n: 1 });
    expect(perf.read('box2', T0, T0 + 120_000).buckets).toEqual([]);
  });

  it('records a work score once, and keeps it past bucket retention while the box has buckets', async () => {
    const now = { t: T0 + 60_000 };
    const perf = await service(now);
    const work = { s: 900, ms: 284, at: T0 };
    perf.ingest('box1', { resources: sample({ work }) });
    perf.ingest('box1', { resources: sample({ t: T0 + 20_000, work }) });
    expect(perf.read('box1', T0, T0 + 60_000).scores).toEqual([
      { at: new Date(T0).toISOString(), score: 900, ms: 284 },
    ]);

    // Eight days later the old minute is swept, but a fresh bucket keeps the score.
    now.t = T0 + 8 * 86_400_000;
    perf.ingest('box1', { resources: sample({ t: now.t - 1000, work }) });
    expect(perf.sweep()).toBe(1);
    const later = perf.read('box1', now.t - 3_600_000, now.t);
    expect(later.buckets).toHaveLength(1);
    expect(later.scores).toHaveLength(1);
  });

  it('drops a resent sample after a hub restart, from the stored bucket', async () => {
    const now = { t: T0 + 30_000 };
    const repo = await openSqlitePerfRepo(':memory:');
    const first = createPerfService({ repo, retentionDays: 7, now: () => now.t });
    first.ingest('box1', { resources: sample() });
    const second = createPerfService({ repo, retentionDays: 7, now: () => now.t });
    second.ingest('box1', { resources: sample() });
    second.ingest('box1', { resources: sample({ t: T0 + 20_000 }) });
    expect(second.read('box1', T0, T0 + 60_000).buckets[0]?.n).toBe(2);
  });

  it('includes the minute that overlaps since, and flags the minute still filling', async () => {
    const now = { t: T0 + 90_000 };
    const perf = await service(now);
    perf.ingest('box1', { resources: sample() });
    perf.ingest('box1', { resources: sample({ t: T0 + 70_000 }) });
    const r = perf.read('box1', T0 + 30_000, now.t);
    expect(r.buckets.map((b) => [b.minute, b.open])).toEqual([
      ['2026-11-28T10:00:00.000Z', undefined],
      ['2026-11-28T10:01:00.000Z', true],
    ]);
  });

  it('drops a sample from the future or past retention', async () => {
    const now = { t: T0 };
    const perf = await service(now);
    perf.ingest('box1', { resources: sample({ t: T0 + 3_600_000 }) });
    perf.ingest('box1', { resources: sample({ t: T0 - 8 * 86_400_000 }) });
    expect(perf.read('box1', 0, T0 + 7_200_000).buckets).toEqual([]);
  });

  it('files a sample by its own minute', () => {
    expect(minuteOf(T0 + 59_999)).toBe(T0);
    expect(minuteOf(T0 + 60_000)).toBe(T0 + 60_000);
  });
});
