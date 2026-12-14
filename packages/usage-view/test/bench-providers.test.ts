import { describe, expect, it } from 'vitest';
import {
  BENCH_PLUGIN_IDS,
  BENCH_PLUGIN_PROVIDERS,
  BENCH_PROVIDER_IDS,
  BenchSubmission,
  PLUGIN_PROVIDERS,
  displaySize,
  listPrice,
  pricedProvider,
  sizeLabel,
  BENCH_PROVIDER_OVERLAY,
  GENERATED_PROVIDERS,
  benchProvider,
  providerPriceTable,
  typicalPrice,
} from '../src/index.js';

describe('bench providers', () => {
  it('has a page for every built-in provider and known plugin, and an overlay for each', () => {
    expect([...BENCH_PROVIDER_IDS].sort()).toEqual(
      [...Object.keys(GENERATED_PROVIDERS), ...BENCH_PLUGIN_IDS].sort(),
    );
    expect([...BENCH_PLUGIN_IDS]).toEqual([...BENCH_PLUGIN_PROVIDERS]);
    for (const id of BENCH_PROVIDER_IDS) expect(BENCH_PROVIDER_OVERLAY[id]).toBeDefined();
  });

  it('gives every overlaid value a source with a https url', () => {
    for (const id of BENCH_PROVIDER_IDS) {
      const o = BENCH_PROVIDER_OVERLAY[id];
      for (const f of [...Object.values(o.facts), o.billing]) {
        expect(f.source.label.length).toBeGreaterThan(0);
        expect(f.source.url).toMatch(/^https:\/\//);
      }
    }
  });

  it('keeps copy free of em dashes', () => {
    const text = JSON.stringify(BENCH_PROVIDER_OVERLAY);
    expect(text).not.toMatch(/—/);
  });

  it('prices every size of a priced provider at its default location, and none for own machines', () => {
    for (const id of BENCH_PROVIDER_IDS) {
      const t = providerPriceTable(id);
      if (!BENCH_PROVIDER_OVERLAY[id].billing.priced) {
        expect(t).toBeNull();
        expect(typicalPrice(id)).toBeNull();
        continue;
      }
      expect(t!.rows.length).toBeGreaterThan(0);
      for (const r of t!.rows) expect(r.prices.some((p) => p !== null)).toBe(true);
      expect(typicalPrice(id)).not.toBeNull();
    }
  });

  it('prices hetzner per location and only where a size is offered', () => {
    const t = providerPriceTable('hetzner')!;
    const ash = t.locations.indexOf('ash');
    const nbg = t.locations.indexOf('nbg1');
    const row = (s: string) => t.rows.find((r) => r.size === s)!;
    expect(row('cx23').prices[nbg]).not.toBeNull();
    expect(row('cx23').prices[ash]).toBeNull();
    expect(row('cpx21').prices[ash]!.usdPerHour).toBeGreaterThan(0);
    expect(row('cx23').label).toBe('cx23 - 2 vCPU / 4 GB');
  });

  it('shows the idle price for vercel only', () => {
    expect(typicalPrice('vercel')!.idleUsdPerHour).toBeGreaterThan(0);
    expect(typicalPrice('hetzner')!.idleUsdPerHour).toBeUndefined();
    expect(benchProvider('vercel').capabilities.ssh).toBe(false);
  });

  it('marks plugins with their npm package, and built-ins with none', () => {
    expect(benchProvider('tenki').plugin?.package).toBe('@tenkicloud/agentbox-provider');
    expect(benchProvider('hetzner').plugin).toBeNull();
    for (const id of BENCH_PLUGIN_IDS)
      expect(PLUGIN_PROVIDERS[id].plugin.url).toMatch(/^https:\/\/www\.npmjs\.com\//);
  });

  it("prices tenki at Daytona v0's rates (first 5 GiB of disk free), and never islo or sprites", () => {
    expect(listPrice('tenki', '2-4-8')!.usdPerHour).toBeCloseTo(
      2 * 0.0504 + 4 * 0.0162 + 3 * 0.000108,
    );
    expect(typicalPrice('tenki')!.size).toBe('2-4-8');
    expect(pricedProvider('islo')).toBe(false);
    expect(pricedProvider('sprites')).toBe(false);
    expect(typicalPrice('sprites')).toBeNull();
    expect(displaySize('sprites', '8')).toBe('other');
  });

  it('allows the docker machine label and reads it out', () => {
    expect(displaySize('docker', 'apple-m3-8c-8g')).toBe('apple-m3-8c-8g');
    expect(sizeLabel('docker', 'apple-m3-8c-8g')).toBe('Apple M3, 8 vCPU, 8 GB');
    expect(sizeLabel('docker', 'apple-m2-max-12c-32g')).toBe('Apple M2 Max, 12 vCPU, 32 GB');
    expect(sizeLabel('docker', 'x86-16c-32g')).toBe('x86, 16 vCPU, 32 GB');
    expect(sizeLabel('docker', 'arm-4c-8g')).toBe('Arm, 4 vCPU, 8 GB');
    for (const bad of [
      'apple-m0-8c-8g',
      'apple-m3-0c-8g',
      'x86-999c-8g',
      'intel-8c-8g',
      'mbp-of-alice',
    ])
      expect(displaySize('docker', bad)).toBe('other');
    expect(sizeLabel('hetzner', 'cx23')).toBe('cx23');
  });

  it('accepts the known plugins in a submission, and still no place for other', () => {
    const day = (provider: string, size: string | null) => ({
      v: 1,
      submitter: 'a'.repeat(22),
      days: [
        {
          day: '2026-11-27',
          boot: [],
          turns: [],
          resources: [],
          machines: [{ provider, size, location: null, boxes: 1 }],
        },
      ],
    });
    expect(BenchSubmission.safeParse(day('islo', '2-4-20')).success).toBe(true);
    expect(BenchSubmission.safeParse(day('tenki', null)).success).toBe(true);
    expect(BenchSubmission.safeParse(day('acme', null)).success).toBe(false);
    expect(BenchSubmission.safeParse(day('other', '2-4')).success).toBe(false);
  });
});
