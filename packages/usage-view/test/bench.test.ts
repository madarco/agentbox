import { describe, expect, it } from 'vitest';
import {
  BENCH_EDGES,
  BENCH_LIMITS,
  BENCH_MAX_BYTES,
  BENCH_STEPS,
  BENCH_LAB_LIMITS,
  BENCH_LAB_ROW_CAPS,
  BenchBootRow,
  BenchLabSubmission,
  displayRow,
  BenchSubmission,
  bootKey,
  parseBenchLabBody,
  emptyHist,
  histAdd,
  histCount,
  histQuantile,
  BENCH_WEIGHT,
  addRows,
  canonicalModel,
  capRow,
  mergeBenchDays,
  parseBenchBody,
  workBucket,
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
  machines: [
    {
      provider: 'docker',
      size: null,
      location: 'local',
      boxes: 2,
      score: hist('score', 230, 260),
      ioW: hist('mbps', 400),
      ioR: hist('mbps', 900),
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
    // A realistic busy day: 40 placements.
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
    const mc = [...m.machines.values()][0]!;
    expect(mc.boxes).toBe(4);
    expect(histCount(mc.score!)).toBe(4);
  });

  it('takes a row back out with sign -1, leaving the schema shape', () => {
    const a = day('2026-11-27').boot[0]!;
    const b = boot({ failedBy: { auth: 1 }, failedAt: { image: 1 } });
    const both = addRows(a, b);
    expect(both.failedBy).toEqual({ capacity: 1, auth: 1 });
    const back = addRows(both, b, -1);
    expect(back).toEqual(a);
  });
});

describe('capRow', () => {
  it('scales one hub down to the section cap and leaves small rows alone', () => {
    const big = boot({
      ok: 1000,
      failed: 1000,
      failedBy: { capacity: 1000 },
      failedAt: { provision: 1000 },
      total: hist('ms', ...Array<number>(1000).fill(60_000)),
      steps: {},
    });
    const c = capRow('boot', big);
    expect(c.ok + c.failed).toBe(BENCH_WEIGHT.boot.cap);
    expect(c.failedBy.capacity).toBe(BENCH_WEIGHT.boot.cap / 2);
    expect(histCount(c.total!)).toBe(BENCH_WEIGHT.boot.cap / 2);
    const small = boot();
    expect(capRow('boot', small)).toBe(small);
  });

  it('keeps the row consistent when it scales (no bin sum above its count)', () => {
    const odd = boot({
      ok: 3,
      failed: 197,
      failedBy: { capacity: 197 },
      failedAt: { provision: 197 },
      total: hist('ms', 1, 300, 6000),
      steps: { provision: hist('ms', 1, 300, 6000) },
    });
    const c = capRow('boot', odd);
    expect(histCount(c.total ?? emptyHist('ms'))).toBeLessThanOrEqual(c.ok);
    expect(Object.values(c.failedBy).reduce((n, v) => n + (v ?? 0), 0)).toBeLessThanOrEqual(
      c.failed,
    );
  });
});

describe('plausibility', () => {
  it('refuses counts no hub has and histograms larger than their count', () => {
    const p = (b: BenchBootRow) =>
      BenchSubmission.safeParse(submission([day('2026-11-28', { boot: [b] })])).success;
    expect(p(boot({ ok: 5_000_000 }))).toBe(false);
    expect(p(boot({ ok: 1, total: hist('ms', 1, 2, 3) }))).toBe(false);
    expect(p(boot({ failed: 0 }))).toBe(false); // failedBy says 1
    expect(p(boot({ provider: 'other' }))).toBe(false); // other carries no size/location
    expect(p(boot({ provider: 'other', size: null, location: null }))).toBe(true);
  });
});

describe('canonicalModel', () => {
  it('keeps public ids and cuts anything after the version to family and tiers', () => {
    expect(canonicalModel('claude-opus-5-5')).toBe('claude-opus-5-5');
    expect(canonicalModel('anthropic/claude-sonnet-5-5')).toBe('claude-sonnet-5-5');
    expect(canonicalModel('claude-opus-4-1-20250805')).toBe('claude-opus-4-1');
    expect(canonicalModel('claude-3-5-sonnet-20241022')).toBe('claude-3-5-sonnet');
    expect(canonicalModel('openrouter/openai/gpt-6-astra')).toBe('gpt-6-astra');
    expect(canonicalModel('gpt-4o-acme-prod')).toBe('gpt-4o');
    expect(canonicalModel('llama-3-acme-ft')).toBe('llama-3');
    expect(canonicalModel('o4-mini')).toBe('o4-mini');
    expect(canonicalModel('ft:gpt-4o:acme-corp:internal')).toBe('other');
    expect(canonicalModel('acme-secret-model')).toBe('other');
    expect(canonicalModel('gpt-acme')).toBe('other'); // no version: nothing public to keep
    expect(canonicalModel(undefined)).toBe('unknown');
  });
});

describe('BenchLabSubmission', () => {
  const lab = (over: Record<string, unknown> = {}) => {
    const { day: d, ...rest } = day('2026-11-27');
    void d;
    return { v: 1, run: { id: 'run_8f3a9c2e1b', day: '2026-11-28' }, day: rest, ...over };
  };

  it('takes BenchDay rows under a run id and day', () => {
    expect(BenchLabSubmission.parse(lab()).run.id).toBe('run_8f3a9c2e1b');
    expect(parseBenchLabBody(JSON.stringify(lab())).day.boot).toHaveLength(1);
  });

  it('carries no submitter and refuses unknown keys', () => {
    expect(() => BenchLabSubmission.parse(lab({ submitter: 'x'.repeat(22) }))).toThrow();
    const withDay = lab();
    (withDay.day as Record<string, unknown>).day = '2026-11-27';
    expect(() => BenchLabSubmission.parse(withDay)).toThrow();
  });

  it('refuses a run id that is not URL-safe or too short, and a bad day', () => {
    for (const id of ['short', 'has space here', '../../etc', 'x'.repeat(65)]) {
      expect(() => BenchLabSubmission.parse(lab({ run: { id, day: '2026-11-28' } }))).toThrow();
    }
    expect(() =>
      BenchLabSubmission.parse(lab({ run: { id: 'run_8f3a9c2e1b', day: '2026-02-30' } })),
    ).toThrow();
  });

  it('applies the same enums and consistency checks as user data', () => {
    const bad = lab();
    (bad.day.boot[0] as Record<string, unknown>).provider = 'acme';
    expect(() => BenchLabSubmission.parse(bad)).toThrow();
    const inconsistent = lab();
    inconsistent.day.boot[0] = boot({ ok: 1, total: hist('ms', 1000, 2000) });
    expect(() => BenchLabSubmission.parse(inconsistent)).toThrow();
  });

  it('has its own, lab-sized caps', () => {
    const over = lab();
    over.day.boot[0] = boot({ ok: BENCH_LAB_ROW_CAPS.creates + 1, failed: 1 });
    expect(() => BenchLabSubmission.parse(over)).toThrow();
    const tooMany = lab();
    tooMany.day.boot = Array.from({ length: BENCH_LAB_LIMITS.rows + 1 }, (_, i) =>
      boot({ size: `s${i}` }),
    );
    expect(() => BenchLabSubmission.parse(tooMany)).toThrow();
    // A lab section may hold more rows than a user-data day (cells x agents x states).
    const many = lab();
    many.day.boot = Array.from({ length: BENCH_LIMITS.rows + 1 }, (_, i) =>
      boot({ size: `s${i}` }),
    );
    expect(() => BenchLabSubmission.parse(many)).not.toThrow();
  });

  it('refuses an oversize body and prototype keys', () => {
    expect(() => parseBenchLabBody(' '.repeat(BENCH_MAX_BYTES + 1))).toThrow(/over/);
    expect(() =>
      parseBenchLabBody(JSON.stringify(lab()).replace('"v":1', '"__proto__":{},"v":1')),
    ).toThrow(/forbidden/);
  });
});

describe('docker engine fields (runtime, host)', () => {
  const dockerBoot = (over: Partial<BenchBootRow> = {}): BenchBootRow =>
    boot({ provider: 'docker', size: 'apple-m3-8c-8g', location: 'local', ...over });

  it('are optional: a row without them, as an older hub sends, stays valid', () => {
    expect(BenchSubmission.parse(submission([day('2026-11-27')])).days).toHaveLength(1);
    expect(BenchBootRow.parse(dockerBoot())).not.toHaveProperty('runtime');
  });

  it('take the enums on docker and remote-docker rows, in user data and lab runs', () => {
    const r = dockerBoot({ runtime: 'orbstack', host: 'local' });
    expect(BenchBootRow.parse(r)).toMatchObject({ runtime: 'orbstack', host: 'local' });
    expect(
      BenchBootRow.parse(
        boot({
          provider: 'remote-docker',
          size: null,
          location: null,
          runtime: 'native-vm',
          host: 'datacenter',
        }),
      ),
    ).toMatchObject({ runtime: 'native-vm', host: 'datacenter' });
    const sub = submission([day('2026-11-27', { boot: [r] })]);
    expect(BenchSubmission.parse(sub).days[0]!.boot[0]).toMatchObject({ runtime: 'orbstack' });
    const lab = {
      v: 1,
      run: { id: 'run_8f3a9c2e1b', day: '2026-11-28' },
      day: { boot: [r], turns: [], resources: [], machines: [] },
    };
    expect(parseBenchLabBody(JSON.stringify(lab)).day.boot[0]).toMatchObject({ host: 'local' });
  });

  it('refuses a value off the enum, and the fields on any other provider', () => {
    expect(() => BenchBootRow.parse(dockerBoot({ runtime: 'lxd' as never }))).toThrow();
    expect(() => BenchBootRow.parse(dockerBoot({ host: 'hetzner' as never }))).toThrow();
    expect(() => BenchBootRow.parse(boot({ provider: 'hetzner', runtime: 'native-vm' }))).toThrow();
    expect(() => BenchBootRow.parse(boot({ provider: 'hetzner', host: 'datacenter' }))).toThrow();
  });

  it('are not shown yet: the display row drops them, one capped cell per displayed cell', () => {
    const a = displayRow('boot', dockerBoot({ runtime: 'colima', host: 'local' }));
    const b = displayRow('boot', dockerBoot({ runtime: 'orbstack', host: 'datacenter' }));
    expect(a.key).toBe(b.key);
    expect(a.row).not.toHaveProperty('runtime');
    expect(a.row).not.toHaveProperty('host');
  });

  it('join a row key only when set, so every key from before is unchanged', () => {
    const plain = dockerBoot();
    expect(bootKey(plain)).toBe(
      JSON.stringify(['docker', 'apple-m3-8c-8g', 'local', plain.agent, plain.work]),
    );
    expect(bootKey(dockerBoot({ runtime: 'colima' }))).not.toBe(bootKey(plain));
    expect(bootKey(dockerBoot({ runtime: 'colima', host: 'local' }))).not.toBe(
      bootKey(dockerBoot({ runtime: 'colima', host: 'datacenter' })),
    );
  });
});
