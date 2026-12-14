import { describe, expect, it } from 'vitest';
import {
  performanceRanking,
  costBars,
  displayLocation,
  displayModel,
  displaySize,
  listPrice,
  localRankings,
  rank,
  sourcesLabel,
  RANK_MIN_SPREAD,
  type LocalRankGroup,
} from '../src/index.js';

describe('display allowlist', () => {
  it('shows public catalog ids and models, anything else as other', () => {
    expect(displaySize('hetzner', 'cx23')).toBe('cx23');
    expect(displayLocation('hetzner', 'visit-scam.example')).toBe('other');
    expect(displaySize('daytona', '2-4-8')).toBe('2-4-8');
    expect(displaySize('daytona', 'acme')).toBe('other');
    expect(displayLocation('docker', 'local')).toBe('local');
    expect(displaySize('hetzner', null)).toBeNull();
    expect(displayModel('claude-opus-5-5')).toBe('claude-opus-5-5');
    expect(displayModel('gpt-4o-acme-prod')).toBe('other');
  });

  it('prices the sizes it knows, and none for your own machine', () => {
    expect(listPrice('hetzner', 'cx23')!.usdPerHour).toBeCloseTo(0.0114, 4);
    expect(listPrice('daytona', null)!.size).toBe('2-4-20');
    // Daytona v2 bills every GiB of persistent disk.
    expect(listPrice('daytona', '2-4-20')!.usdPerHour).toBeCloseTo(
      2 * 0.0504 + 4 * 0.0162 + 20 * 0.000108,
    );
    expect(listPrice('e2b', '2-4')!.usdPerHour).toBeCloseTo(0.1656, 4);
    expect(listPrice('vercel', '2')).toMatchObject({ idleUsdPerHour: expect.any(Number) });
    expect(listPrice('docker', null)).toBeNull();
    // Only allowlisted sizes, and per-location prices only where they exist.
    expect(listPrice('daytona', '99-999-9999')).toBeNull();
    expect(displaySize('daytona', '99-999-9999')).toBe('other');
    expect(listPrice('hetzner', 'cpx22', 'ash')).toBeNull();
    expect(listPrice('hetzner', 'cpx22', 'other')).toBeNull();
    expect(listPrice('hetzner', 'cpx22', 'hel1')!.usdPerHour).toBeCloseTo(0.0312 * 1.0957, 4);
    expect(displaySize('e2b', '2-0.5')).toBe('2-0.5');
    // One size, one spelling: leading zeros are not a public size.
    expect(displaySize('daytona', '02-4-8')).toBe('other');
    expect(displaySize('e2b', '2-04')).toBe('other');
    // No location recorded is AgentBox's default location (nbg1).
    expect(listPrice('hetzner', 'cpx22', null)!.usdPerHour).toBeCloseTo(0.0368 * 1.0957, 4);
    expect(listPrice('e2b', '2-0.5')!.usdPerHour).toBeCloseTo(2 * 0.0504 + 0.5 * 0.0162, 4);
  });
});

const group = (g: Partial<LocalRankGroup> & { provider: string }): LocalRankGroup => ({
  size: null,
  location: null,
  boots: [],
  boxes: 0,
  scores: [],
  ioW: [],
  ioR: [],
  ...g,
});

describe('rank and costBars', () => {
  it('sorts lower-is-better metrics ascending and the rest descending', () => {
    const bars = [
      { provider: 'a', size: null, location: null, value: 2, samples: 1 },
      { provider: 'b', size: null, location: null, value: 1, samples: 1 },
    ];
    expect(rank('boot', bars, 0).bars.map((b) => b.provider)).toEqual(['b', 'a']);
    expect(rank('cpu', bars, 0).bars.map((b) => b.provider)).toEqual(['a', 'b']);
    // The input is not reordered.
    expect(bars.map((b) => b.provider)).toEqual(['a', 'b']);
  });

  it('prices the busiest priced cell per provider, never your own machine', () => {
    const top = costBars([
      { provider: 'hetzner', size: 'not-a-size', location: 'nbg1', weight: 50 },
      { provider: 'hetzner', size: 'cx33', location: 'nbg1', weight: 10, submitters: 4 },
      { provider: 'hetzner', size: 'cx23', location: 'nbg1', weight: 5 },
      { provider: 'docker', size: null, location: 'local', weight: 99 },
      { provider: 'host', size: null, location: null, weight: 99 },
    ]);
    expect([...top.keys()]).toEqual(['hetzner']);
    expect(top.get('hetzner')).toMatchObject({ size: 'cx33', samples: 10, submitters: 4 });
  });
});

describe('localRankings', () => {
  it("ranks one hub's samples per provider, the busiest place each", () => {
    const r = localRankings([
      group({
        provider: 'docker',
        location: 'local',
        boots: [4000, 6000],
        boxes: 2,
        scores: [1400],
        ioW: [800],
        ioR: [1100],
      }),
      group({
        provider: 'hetzner',
        size: 'cx23',
        location: 'nbg1',
        boots: [40_000],
        boxes: 1,
        scores: [900],
      }),
      group({
        provider: 'hetzner',
        size: 'cx33',
        location: 'fsn1',
        boots: [30_000, 32_000, 34_000],
      }),
      group({ provider: 'host', boots: [1], scores: [5000] }),
    ]);
    expect(r.boot.bars.map((b) => [b.provider, b.size, b.value])).toEqual([
      ['docker', null, 5000],
      ['hetzner', 'cx33', 32_000],
    ]);
    // Too few samples for a whisker; no hub count on one hub's own data.
    expect(r.boot.bars[0]!.spread).toBeUndefined();
    expect(r.boot.bars[0]!.submitters).toBeUndefined();
    expect(r.cpu.bars.map((b) => b.provider)).toEqual(['docker', 'hetzner']);
    expect(r.io.bars).toEqual([
      expect.objectContaining({ provider: 'docker', value: 800, extra: { readMBs: 1100 } }),
    ]);
    // Hetzner has boots and a score, but no disk probe yet.
    expect(r.io.hidden).toBe(1);
    // Docker has no list price and is not counted as hidden there.
    expect(r.cost.bars.map((b) => [b.provider, b.size])).toEqual([['hetzner', 'cx33']]);
    expect(r.cost.hidden).toBe(0);
  });

  it('adds the p10-p90 whisker from enough samples', () => {
    const boots = Array.from({ length: RANK_MIN_SPREAD }, (_, i) => (i + 1) * 1000);
    const [bar] = localRankings([group({ provider: 'e2b', boots })]).boot.bars;
    expect(bar).toMatchObject({ value: 3000, spread: { p10: 1400, p90: 4600 }, samples: 5 });
  });

  it('is empty, with nothing hidden, for a hub with no samples', () => {
    const r = localRankings([]);
    for (const m of ['boot', 'cpu', 'io', 'cost'] as const) {
      expect(r[m]).toEqual({ metric: m, bars: [], hidden: 0 });
    }
  });
});

describe('costBars preferDefault and sources', () => {
  it("picks the provider's default size over a busier one only when asked", () => {
    const c = [
      { provider: 'hetzner', size: 'ccx63', location: 'nbg1', weight: 10 },
      {
        provider: 'hetzner',
        size: 'cx23',
        location: 'nbg1',
        weight: 1,
        sources: { lab: { samples: 1 } },
      },
    ];
    expect(costBars(c).get('hetzner')!.size).toBe('ccx63');
    const pick = costBars(c, { preferDefault: true }).get('hetzner')!;
    expect(pick.size).toBe('cx23');
    expect(pick.sources).toEqual({ lab: { samples: 1 } });
  });

  it('labels sources', () => {
    expect(sourcesLabel({ lab: { samples: 1 } })).toBe('lab');
    expect(sourcesLabel({ users: { samples: 1, hubs: 3 } })).toBe('user data');
    expect(sourcesLabel({ lab: { samples: 1 }, users: { samples: 1, hubs: 3 } })).toBe(
      'lab + user data',
    );
  });
});

describe('performanceRanking', () => {
  const bar = (provider: string, value: number, size: string | null = 's', samples = 4) => ({
    provider,
    size,
    location: 'l',
    value,
    samples,
  });

  it('adds CPU and disk points for the same cell, best first, with both parts', () => {
    const r = performanceRanking(
      { metric: 'cpu', bars: [bar('a', 1000), bar('b', 1500, 's', 2)], hidden: 0 },
      { metric: 'io', bars: [bar('a', 2000), bar('b', 200)], hidden: 0 },
    );
    expect(r.metric).toBe('perf');
    expect(r.bars.map((b) => [b.provider, b.value, b.samples])).toEqual([
      ['a', 1500, 4],
      ['b', 850, 2],
    ]);
    expect(r.bars[0]!.parts).toEqual({ cpu: 1000, io: 2000, cpuPoints: 500, ioPoints: 1000 });
    expect(r.bars[0]!.spread).toBeUndefined();
    expect(r.hidden).toBe(0);
  });

  it('leaves out a provider with one measure, or two different sizes, as hidden', () => {
    const r = performanceRanking(
      { metric: 'cpu', bars: [bar('a', 1000), bar('b', 900), bar('c', 800)], hidden: 0 },
      { metric: 'io', bars: [bar('a', 500), bar('b', 400, 'other')], hidden: 1 },
    );
    expect(r.bars.map((b) => b.provider)).toEqual(['a']);
    expect(r.hidden).toBe(3);
  });
});
