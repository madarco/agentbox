import { describe, expect, it } from 'vitest';
import {
  BENCH_EDGES,
  BENCH_LIMITS,
  BENCH_MAX_BYTES,
  BENCH_STEPS,
  BenchSubmission,
  emptyHist,
  histAdd,
  histCount,
  histQuantile,
  mergeBenchDays,
  parseBenchBody,
  workBucket,
  type BenchBootRow,
  type BenchDay,
} from '../src/index.js';

const hist = (kind: keyof typeof BENCH_EDGES, ...vals: number[]) =>
  vals.reduce((h, v) => histAdd(h, kind, v), emptyHist(kind));

const boot = (over: Partial<BenchBootRow> = {}): BenchBootRow => ({
  provider: 'hetzner',
  size: 'cx23',
  location: 'nbg1',
  agent: 'claude',
  work: '200-399',
  ok: 2,
  failed: 1,
  failedBy: { capacity: 1 },
  failedAt: { provision: 1 },
  total: hist('ms', 60_000, 70_000),
  steps: { provision: hist('ms', 30_000, 31_000) },
  ...over,
});

const day = (d: string, over: Partial<BenchDay> = {}): BenchDay => ({
  day: d,
  boot: [boot()],
  turns: [
    {
      provider: 'docker',
      size: null,
      location: 'local',
      agent: 'claude',
      work: 'unknown',
      model: 'claude-opus-5-5',
      turns: 10,
      measured: 8,
      tps: hist('tps', 90, 95, 100, 105, 110, 85, 80, 120),
      errors: { overloaded: 1 },
      fatal: 0,
    },
  ],
  resources: [
    {
      provider: 'docker',
      size: null,
      location: 'local',
      agent: 'none',
      work: '200-399',
      state: 'idle',
      minutes: 3,
      steal: hist('pct', 0, 0, 0),
      iow: hist('pct', 0, 0.2, 0),
    },
  ],
  ...over,
});

const submission = (days: BenchDay[]) => ({ v: 1, submitter: 'A'.repeat(22), days });

describe('histograms', () => {
  it('bins values on the fixed edges and reads approximate quantiles', () => {
    const h = hist('tps', 5, 15, 95, 95, 400);
    expect(h).toHaveLength(BENCH_EDGES.tps.length + 1);
    expect(histCount(h)).toBe(5);
    expect(h[0]).toBe(1);
    expect(h[h.length - 1]).toBe(1);
    const p50 = histQuantile(h, 'tps', 0.5)!;
    expect(p50).toBeGreaterThanOrEqual(90);
    expect(p50).toBeLessThanOrEqual(100);
    expect(histQuantile(emptyHist('tps'), 'tps', 0.5)).toBeNull();
  });

  it('buckets work scores', () => {
    expect(workBucket(null)).toBe('unknown');
    expect(workBucket(66)).toBe('0-99');
    expect(workBucket(231)).toBe('200-399');
    expect(workBucket(1651)).toBe('800+');
  });
});

describe('BenchSubmission', () => {
  it('accepts a valid submission', () => {
    expect(BenchSubmission.parse(submission([day('2026-11-28')]))).toBeTruthy();
  });

  it('refuses unknown keys, free-text names and bad enums', () => {
    const extra = submission([day('2026-11-28')]) as Record<string, unknown>;
    expect(() => BenchSubmission.parse({ ...extra, boxName: 'my-box' })).toThrow();
    expect(() =>
      BenchSubmission.parse(
        submission([day('2026-11-28', { boot: [boot({ location: 'My Office' })] })]),
      ),
    ).toThrow();
    expect(() =>
      BenchSubmission.parse(
        submission([day('2026-11-28', { boot: [{ ...boot(), boxId: 'b1' } as BenchBootRow] })]),
      ),
    ).toThrow();
    expect(() =>
      BenchSubmission.parse(
        submission([day('2026-11-28', { boot: [boot({ provider: 'aws' as 'docker' })] })]),
      ),
    ).toThrow();
  });

  it('refuses duplicate rows, duplicate days, bad dates and empty histograms', () => {
    expect(() =>
      BenchSubmission.parse(submission([day('2026-11-28', { boot: [boot(), boot()] })])),
    ).toThrow();
    expect(() =>
      BenchSubmission.parse(submission([day('2026-11-28'), day('2026-11-28')])),
    ).toThrow();
    expect(() => BenchSubmission.parse(submission([day('2026-02-30')]))).toThrow();
    expect(() =>
      BenchSubmission.parse(
        submission([day('2026-11-28', { boot: [boot({ total: emptyHist('ms') })] })]),
      ),
    ).toThrow();
  });

  it('parseBenchBody refuses prototype keys and oversized bodies', () => {
    const ok = JSON.stringify(submission([day('2026-11-28')]));
    expect(parseBenchBody(ok).days).toHaveLength(1);
    expect(() => parseBenchBody(ok.replace('"v":1', '"__proto__":{},"v":1'))).toThrow(/forbidden/);
    expect(() => parseBenchBody(' '.repeat(BENCH_MAX_BYTES + 1))).toThrow(/bytes/);
  });

  it('a realistic busy day stays far under the byte cap', () => {
    // A realistic busy day: 40 placements x 3 sections.
    const many = (n: number) =>
      Array.from({ length: n }, (_, i) => boot({ size: `s${String(i)}` }));
    const d = day('2026-11-28', { boot: many(40) });
    expect(JSON.stringify(submission([d])).length).toBeLessThan(BENCH_MAX_BYTES / 4);
    expect(BENCH_LIMITS.rows).toBeGreaterThanOrEqual(100);
  });

  it('every step id is unique', () => {
    expect(new Set(BENCH_STEPS).size).toBe(BENCH_STEPS.length);
  });
});

describe('mergeBenchDays', () => {
  it('adds counts and histograms of rows with the same key', () => {
    const m = mergeBenchDays([day('2026-11-27'), day('2026-11-28')]);
    expect(m.boot.size).toBe(1);
    const b = [...m.boot.values()][0]!;
    expect(b.ok).toBe(4);
    expect(b.failedBy.capacity).toBe(2);
    expect(histCount(b.total!)).toBe(4);
    expect(histCount(b.steps.provision!)).toBe(4);
    const t = [...m.turns.values()][0]!;
    expect(t.turns).toBe(20);
    expect(t.errors.overloaded).toBe(2);
    expect([...m.resources.values()][0]!.minutes).toBe(6);
  });
});
