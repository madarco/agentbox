import { describe, expect, it } from 'vitest';
import {
  API_PRICES_AS_OF,
  MODEL_PRICES,
  buildCost,
  isLong,
  modelPrice,
  planPrice,
  priceTokens,
  promptTier,
  rowCost,
} from '../src/index.js';

const kinds = (input: number, output: number, cacheRead: number, cacheWrite: number) => ({
  input,
  output,
  cacheRead,
  cacheWrite,
});

describe('the price table', () => {
  it('has a source and a date on every row, and unique ids', () => {
    expect(new Set(MODEL_PRICES.map((p) => p.id)).size).toBe(MODEL_PRICES.length);
    for (const p of MODEL_PRICES) {
      expect(p.source).toMatch(/^https:\/\//);
      expect(p.asOf).toBe(API_PRICES_AS_OF);
      expect(p.output).toBeGreaterThan(p.input);
      expect(p.cacheRead).toBeLessThan(p.input);
    }
  });

  it('matches the spellings agents record', () => {
    expect(modelPrice('claude-opus-5-5')?.id).toBe('claude-opus-5-5');
    expect(modelPrice('claude-sonnet-4-5-20250929')?.id).toBe('claude-sonnet-4-5');
    expect(modelPrice('anthropic/claude-sonnet-4.5')?.id).toBe('claude-sonnet-4-5');
    expect(modelPrice('us.anthropic.claude-opus-4-1-20250805-v1:0')?.id).toBe('claude-opus-4-1');
    expect(modelPrice('global.anthropic.claude-sonnet-4-5-20250929-v1:0')?.id).toBe(
      'claude-sonnet-4-5',
    );
    expect(modelPrice('claude-opus-4-5@20251101')?.id).toBe('claude-opus-4-5');
    expect(modelPrice('claude-opus-5-5[1m]')?.id).toBe('claude-opus-5-5');
    expect(modelPrice('openai/gpt-5.1-codex-mini')?.id).toBe('gpt-5.1-codex-mini');
    expect(modelPrice('gpt-5-2025-08-07')?.id).toBe('gpt-5');
    expect(modelPrice('GPT-5.3-Codex')?.id).toBe('gpt-5.3-codex');
  });

  it('never guesses: an unknown model or variant is unpriced', () => {
    for (const m of ['gpt-5.5-pro', 'claude-3-7-sonnet', 'kimi-k2', 'gemini-2.5-pro', '', null]) {
      expect(modelPrice(m)).toBeNull();
    }
  });

  it('knows a plan price only where the vendor page gave one', () => {
    // `max` names two tiers at two prices: no price rather than a guess.
    expect(planPrice('claude', 'max')).toBeNull();
    expect(planPrice('claude', 'ultra')?.monthlyUsd).toBe(200);
    expect(planPrice('claude', 'Pro')?.monthlyUsd).toBe(20);
    expect(planPrice('codex', 'plus')).toBeNull();
    expect(planPrice('claude', null)).toBeNull();
  });
});

describe('pricing tokens', () => {
  it('prices each kind at its rate', () => {
    // Claude Opus 5.5: $4 in, $20 out, $0.20 cache read, $5 cache write per MTok.
    const c = priceTokens(modelPrice('claude-opus-5-5')!, kinds(1e6, 1e6, 10e6, 2e6));
    expect(c).toEqual({ input: 4, output: 20, cacheRead: 2, cacheWrite: 10, total: 36 });
  });

  it('prices an OpenAI cache write as input', () => {
    const c = priceTokens(modelPrice('gpt-5.3-codex')!, kinds(0, 0, 0, 1e6));
    expect(c.cacheWrite).toBe(1.75);
  });

  it('uses the long-context rates past each model threshold', () => {
    expect(promptTier(90_000)).toBe(0);
    expect(promptTier(150_000)).toBe(1);
    expect(promptTier(300_000)).toBe(2);
    const haiku = modelPrice('claude-haiku-5-5')!;
    const gpt = modelPrice('gpt-5.5')!;
    expect(isLong(haiku, 1)).toBe(true);
    expect(isLong(gpt, 1)).toBe(false);
    expect(isLong(gpt, 2)).toBe(true);
    expect(isLong(modelPrice('claude-opus-5-5')!, 2)).toBe(false);
    const row = {
      day: '2026-11-20',
      agent: 'claude' as const,
      tokens: 2e6,
      model: 'claude-haiku-5-5',
      kinds: kinds(1e6, 1e6, 0, 0),
    };
    expect(rowCost({ ...row, promptTier: 0 }).usd).toBeCloseTo(0.6, 10);
    expect(rowCost({ ...row, promptTier: 1 }).usd).toBeCloseTo(3, 10);
  });

  it('prefers a reported cost, and counts unpriced tokens apart', () => {
    const base = { day: '2026-11-20', agent: 'opencode' as const, tokens: 1000 };
    expect(rowCost({ ...base, model: 'kimi-k2', reportedCostUsd: 0.5 })).toMatchObject({
      usd: 0.5,
      reported: 0.5,
      estimated: 0,
      unpriced: false,
    });
    expect(
      rowCost({ ...base, model: 'claude-opus-5-5', kinds: kinds(1e6, 0, 0, 0), reportedCostUsd: 1 })
        .usd,
    ).toBe(1);
    expect(rowCost({ ...base, model: 'kimi-k2', kinds: kinds(1000, 0, 0, 0) }).unpriced).toBe(true);
    // A total with no kinds (another PC's row) cannot be priced.
    expect(rowCost({ ...base, model: 'claude-opus-5-5' }).unpriced).toBe(true);
  });
});

describe('buildCost', () => {
  const days = ['2026-11-19', '2026-11-20'];
  const cost = buildCost(
    [
      {
        day: '2026-11-19',
        agent: 'claude',
        tokens: 2e6,
        model: 'claude-opus-5-5',
        kinds: kinds(1e6, 1e6, 0, 0),
      },
      {
        day: '2026-11-20',
        agent: 'claude',
        tokens: 10e6,
        model: 'claude-sonnet-5-5',
        kinds: kinds(0, 0, 10e6, 0),
      },
      {
        day: '2026-11-20',
        agent: 'opencode',
        tokens: 5000,
        model: 'kimi-k2',
        reportedCostUsd: 0.25,
      },
      {
        day: '2026-11-20',
        agent: 'pi',
        tokens: 7000,
        model: 'mystery-1',
        kinds: kinds(7000, 0, 0, 0),
      },
      // Another PC's contribution: a total, no kinds, no model.
      { day: '2026-11-20', agent: 'claude', tokens: 3000 },
      // Outside the days: not counted.
      {
        day: '2026-11-01',
        agent: 'claude',
        tokens: 1e6,
        model: 'claude-opus-5-5',
        kinds: kinds(1e6, 0, 0, 0),
      },
    ],
    days,
  );

  it('totals the estimate and the reported part, per day, kind, model and agent', () => {
    expect(cost).toMatchObject({
      asOf: API_PRICES_AS_OF,
      total: 25.25,
      reported: 0.25,
      estimated: 25,
      byKind: { input: 4, output: 20, cacheRead: 1, cacheWrite: 0 },
      pricedTokens: 12_005_000,
      unpricedTokens: 10_000,
      unpricedModels: ['mystery-1', 'other PCs (totals only)'],
      daily: [24, 1.25],
      byAgent: { claude: 25, opencode: 0.25 },
    });
    expect(cost.byModel.map((m) => [m.model, m.usd, m.reported])).toEqual([
      ['claude-opus-5-5', 24, 0],
      ['claude-sonnet-5-5', 1, 0],
      ['other', 0.25, 0.25],
    ]);
  });
});
