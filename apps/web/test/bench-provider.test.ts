import { describe, expect, it } from 'vitest';
import { providerView, providerViews, sourceLine } from '@/lib/bench/provider';
import type { BenchView, BootCell, MachineCell } from '@/lib/bench/view';

const s = (p50: number) => ({ p10: p50 * 0.8, p50, p90: p50 * 1.2 });
const boot = (size: string, location: string, p50: number, creates: number): BootCell => ({
  provider: 'hetzner',
  size,
  location,
  sources: { users: { samples: creates, hubs: 3 } },
  creates,
  boot: s(p50),
  steps: [],
  failureRate: 0,
  failures: 0,
  failedBy: [],
});
const machine = (size: string, location: string, score: number): MachineCell => ({
  provider: 'hetzner',
  size,
  location,
  sources: { lab: { samples: 5 } },
  boxes: 5,
  score: s(score),
  ioW: s(400),
  ioR: null,
});
const view = (b: BootCell[], m: MachineCell[]): BenchView => ({
  source: 'all',
  lab: { sinceDay: '2026-11-01', untilDay: '2026-11-30', runs: 1 },
  windowDays: 30,
  sinceDay: '2026-10-22',
  untilDay: '2026-11-20',
  minSubmitters: 3,
  rankings: {
    boot: { metric: 'boot', bars: [], hidden: 0 },
    cpu: { metric: 'cpu', bars: [], hidden: 0 },
    io: { metric: 'io', bars: [], hidden: 0 },
    cost: { metric: 'cost', bars: [], hidden: 0 },
  },
  boot: b,
  turns: [],
  resources: [],
  machines: m,
  hidden: 0,
});

describe('providerView', () => {
  it('merges boot and machine cells per size and location, with prices', () => {
    const v = providerView(
      view([boot('cx23', 'nbg1', 50_000, 10)], [machine('cx23', 'nbg1', 700)]),
      'hetzner',
    );
    expect(v.rows).toHaveLength(1);
    expect(v.rows[0]).toMatchObject({ size: 'cx23', location: 'nbg1', cpu: { p50: 700 } });
    expect(v.rows[0]!.sources.boot?.users?.hubs).toBe(3);
    expect(v.rows[0]!.sources.machines?.lab?.samples).toBe(5);
    expect(sourceLine([v.rows[0]!.sources.boot, v.rows[0]!.sources.machines])).toBe(
      'lab + user data · 3 hubs',
    );
    expect(v.rows[0]!.price?.usdPerHour).toBeGreaterThan(0);
  });

  it('headlines the default size over a busier one', () => {
    const v = providerView(
      view([boot('cx23', 'nbg1', 50_000, 3), boot('ccx13', 'nbg1', 40_000, 50)], []),
      'hetzner',
    );
    expect(v.headline.boot).toMatchObject({ size: 'cx23', value: 50_000 });
  });

  it('falls back to the busiest row without default-size data', () => {
    const v = providerView(
      view([boot('cx33', 'nbg1', 50_000, 3), boot('ccx13', 'nbg1', 40_000, 50)], []),
      'hetzner',
    );
    expect(v.headline.boot?.size).toBe('ccx13');
  });

  it('reads well with no data: empty rows, no headline, a list price', () => {
    const all = providerViews(null);
    expect(all.map((v) => v.id)).toContain('vercel');
    const h = all.find((v) => v.id === 'hetzner')!;
    expect(h.rows).toEqual([]);
    expect(h.headline.boot).toBeNull();
    expect(h.price?.size).toBe('cx23');
    expect(all.find((v) => v.id === 'docker')!.price).toBeNull();
    expect(sourceLine(h.sources)).toBeNull();
  });

  it('labels lab-only and user-only cells', () => {
    expect(sourceLine([{ lab: { samples: 2 } }])).toBe('lab');
    expect(sourceLine([{ users: { samples: 9, hubs: 1 } }])).toBe('user data · 1 hub');
  });
});
