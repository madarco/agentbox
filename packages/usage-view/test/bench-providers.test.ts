import { describe, expect, it } from 'vitest';
import {
  BENCH_PROVIDER_IDS,
  BENCH_PROVIDER_OVERLAY,
  GENERATED_PROVIDERS,
  benchProvider,
  providerPriceTable,
  typicalPrice,
} from '../src/index.js';

describe('bench providers', () => {
  it('has a page for every built-in provider and an overlay for each', () => {
    expect([...BENCH_PROVIDER_IDS].sort()).toEqual(Object.keys(GENERATED_PROVIDERS).sort());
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
});
