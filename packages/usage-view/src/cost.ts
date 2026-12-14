import { API_PRICES_AS_OF, modelPrice, priceTokens } from './api-prices.js';
import type { ModelPrice, TokenKinds } from './api-prices.js';
import type { AgentId, CostKinds, CostModel, CostStats } from './schema.js';

/**
 * The long-context thresholds a request's prompt (input, cache reads and writes) is
 * measured against: Claude Haiku 5.5 prices above 100K, the GPT-5.4 to 5.6 models above
 * 272K. The hub stores which ones a request passed, not its exact size.
 */
export const PROMPT_TIERS = [100_000, 272_000] as const;

/** How many of PROMPT_TIERS a prompt of `tokens` passes: 0, 1 or 2. */
export function promptTier(tokens: number): number {
  return PROMPT_TIERS.filter((t) => tokens > t).length;
}

/** Whether a request in `tier` pays `price`'s long-context rates. */
export function isLong(price: ModelPrice, tier: number): boolean {
  if (!price.long) return false;
  const at = PROMPT_TIERS.indexOf(price.long.over as (typeof PROMPT_TIERS)[number]);
  return at >= 0 && tier > at;
}

/** Tokens with what is known about their price: what the cost rows are built from. */
export interface CostInput {
  /** Local day, `YYYY-MM-DD`. */
  day: string;
  agent: AgentId;
  model?: string | null;
  /** The four kinds; absent for a row that only carries a total (another PC's). */
  kinds?: TokenKinds;
  /** The total, for a row with no kinds. */
  tokens: number;
  promptTier?: number;
  /** The agent's own cost for these tokens, when it reported one. */
  reportedCostUsd?: number | null;
}

export interface RowCost {
  /** USD in the total: reported where there is a figure, else at list prices. */
  usd: number;
  reported: number;
  estimated: number;
  byKind: CostKinds;
  /** The table row, or null; with a reported cost an unpriced model still counts. */
  price: ModelPrice | null;
  /** True when these tokens are in no total: no list price and nothing reported. */
  unpriced: boolean;
}

const zeroKinds = (): CostKinds => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
const tokensOf = (r: CostInput): number =>
  r.kinds ? r.kinds.input + r.kinds.output + r.kinds.cacheRead + r.kinds.cacheWrite : r.tokens;

/** One row's cost: the reported figure wins; list prices otherwise; else unpriced. */
export function rowCost(r: CostInput): RowCost {
  const price = modelPrice(r.model);
  if (r.reportedCostUsd !== null && r.reportedCostUsd !== undefined && r.reportedCostUsd >= 0) {
    return {
      usd: r.reportedCostUsd,
      reported: r.reportedCostUsd,
      estimated: 0,
      byKind: zeroKinds(),
      price,
      unpriced: false,
    };
  }
  if (!price || !r.kinds) {
    return { usd: 0, reported: 0, estimated: 0, byKind: zeroKinds(), price, unpriced: true };
  }
  const c = priceTokens(price, r.kinds, isLong(price, r.promptTier ?? 0));
  const { total, ...byKind } = c;
  return { usd: total, reported: 0, estimated: total, byKind, price, unpriced: false };
}

const round2 = (n: number): number => Math.round(n * 100) / 100;
const roundKinds = (k: CostKinds): CostKinds => ({
  input: round2(k.input),
  output: round2(k.output),
  cacheRead: round2(k.cacheRead),
  cacheWrite: round2(k.cacheWrite),
});
const addKinds = (a: CostKinds, b: CostKinds): void => {
  a.input += b.input;
  a.output += b.output;
  a.cacheRead += b.cacheRead;
  a.cacheWrite += b.cacheWrite;
};

/** The window's cost from its token rows; `days` are the stats' daily dates, in order. */
export function buildCost(rows: readonly CostInput[], days: readonly string[]): CostStats {
  const dayIndex = new Map(days.map((d, i) => [d, i]));
  const daily = days.map(() => 0);
  const byKind = zeroKinds();
  const byModel = new Map<
    string,
    { tokens: number; usd: number; reported: number; byKind: CostKinds }
  >();
  const byAgent: Partial<Record<AgentId, number>> = {};
  const unpricedModels = new Map<string, number>();
  let total = 0;
  let reported = 0;
  let estimated = 0;
  let priced = 0;
  let unpriced = 0;
  for (const r of rows) {
    const i = dayIndex.get(r.day);
    if (i === undefined) continue;
    const c = rowCost(r);
    const n = tokensOf(r);
    if (c.unpriced) {
      unpriced += n;
      // A row with only a total is another PC's (a usage contribution carries no model).
      const m = r.kinds ? r.model?.trim() || 'no model recorded' : 'other PCs (totals only)';
      unpricedModels.set(m, (unpricedModels.get(m) ?? 0) + n);
      continue;
    }
    priced += n;
    total += c.usd;
    reported += c.reported;
    estimated += c.estimated;
    addKinds(byKind, c.byKind);
    daily[i]! += c.usd;
    byAgent[r.agent] = (byAgent[r.agent] ?? 0) + c.usd;
    const key = c.price?.id ?? 'other';
    const m = byModel.get(key) ?? { tokens: 0, usd: 0, reported: 0, byKind: zeroKinds() };
    m.tokens += n;
    m.usd += c.usd;
    m.reported += c.reported;
    addKinds(m.byKind, c.byKind);
    byModel.set(key, m);
  }
  return {
    asOf: API_PRICES_AS_OF,
    total: round2(total),
    reported: round2(reported),
    estimated: round2(estimated),
    byKind: roundKinds(byKind),
    pricedTokens: Math.round(priced),
    unpricedTokens: Math.round(unpriced),
    byModel: [...byModel]
      .sort((a, b) => b[1].usd - a[1].usd)
      .slice(0, 16)
      .map(
        ([model, m]): CostModel => ({
          model: model as CostModel['model'],
          tokens: Math.round(m.tokens),
          usd: round2(m.usd),
          reported: round2(m.reported),
          byKind: roundKinds(m.byKind),
        }),
      ),
    byAgent: Object.fromEntries(Object.entries(byAgent).map(([a, v]) => [a, round2(v)])) as Partial<
      Record<AgentId, number>
    >,
    daily: daily.map(round2),
    unpricedModels: [...unpricedModels]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 10)
      .map(([m]) => m.slice(0, 200)),
  };
}
