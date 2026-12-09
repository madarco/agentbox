/**
 * What tokens would cost at the model vendors' API list prices, so a subscription's
 * usage can be put in dollars too. Dated and sourced per row, in the spirit of
 * `bench-prices.ts`: update the rows (and their dates) when the vendors change prices.
 * A model not in the table is "unpriced": its tokens are counted, never guessed at.
 */

export const API_PRICES_AS_OF = '2026-12-09';

const ANTHROPIC = 'https://platform.claude.com/docs/en/about-claude/pricing';
const OPENAI = 'https://developers.openai.com/api/docs/pricing';
const openaiModel = (id: string): string => `https://developers.openai.com/api/docs/models/${id}`;

/** USD per million tokens. */
export interface TokenPrices {
  input: number;
  output: number;
  /** A write to the prompt cache; the 5-minute rate where the vendor has two. */
  cacheWrite: number;
  /** A read from the prompt cache (OpenAI's "cached input"). */
  cacheRead: number;
}

export interface ModelPrice extends TokenPrices {
  /** The model id as the vendor's API names it, which recorded models are matched to. */
  id: string;
  vendor: 'anthropic' | 'openai';
  label: string;
  /**
   * Prices for a request whose prompt (input, cache reads and writes) is over `over`
   * tokens: Claude Haiku 5.5 above 100K, the GPT-5.4 to 5.6 models above 272K.
   */
  long?: TokenPrices & { over: number };
  source: string;
  /** When the row was read from `source`. */
  asOf: string;
}

/**
 * Claude: input, 5-minute cache write, cache read, output. The transcripts record cache
 * writes without their TTL, so the 5-minute rate is assumed (1-hour writes cost 1.6x it).
 */
const claude = (
  id: string,
  label: string,
  input: number,
  cacheWrite: number,
  cacheRead: number,
  output: number,
  long?: ModelPrice['long'],
): ModelPrice => ({
  id,
  vendor: 'anthropic',
  label,
  input,
  output,
  cacheWrite,
  cacheRead,
  ...(long ? { long } : {}),
  source: ANTHROPIC,
  asOf: API_PRICES_AS_OF,
});

/**
 * OpenAI: input, cached input, output. OpenAI bills no cache writes (codex records
 * none), so a write is priced as input.
 */
const openai = (
  id: string,
  label: string,
  input: number,
  cacheRead: number,
  output: number,
  opts: { long?: ModelPrice['long']; source?: string } = {},
): ModelPrice => ({
  id,
  vendor: 'openai',
  label,
  input,
  output,
  cacheWrite: input,
  cacheRead,
  ...(opts.long ? { long: opts.long } : {}),
  source: opts.source ?? OPENAI,
  asOf: API_PRICES_AS_OF,
});
const over272k = (input: number, cacheRead: number, output: number): ModelPrice['long'] => ({
  over: 272_000,
  input,
  output,
  cacheWrite: input,
  cacheRead,
});

export const MODEL_PRICES: readonly ModelPrice[] = [
  claude('claude-fable-5-2', 'Claude Fable 5.2', 8, 10, 0.2, 40),
  claude('claude-mythos-5-2', 'Claude Mythos 5.2', 8, 10, 0.2, 40),
  claude('claude-fable-5-1', 'Claude Fable 5.1', 10, 12.5, 0.25, 50),
  claude('claude-mythos-5-1', 'Claude Mythos 5.1', 10, 12.5, 0.25, 50),
  claude('claude-fable-5', 'Claude Fable 5', 10, 12.5, 1, 50),
  claude('claude-mythos-5', 'Claude Mythos 5', 10, 12.5, 1, 50),
  claude('claude-opus-5-5', 'Claude Opus 5.5', 4, 5, 0.2, 20),
  claude('claude-opus-5', 'Claude Opus 5', 5, 6.25, 0.5, 25),
  claude('claude-opus-4-8', 'Claude Opus 4.8', 5, 6.25, 0.5, 25),
  claude('claude-opus-4-7', 'Claude Opus 4.7', 5, 6.25, 0.5, 25),
  claude('claude-opus-4-6', 'Claude Opus 4.6', 5, 6.25, 0.5, 25),
  claude('claude-opus-4-5', 'Claude Opus 4.5', 5, 6.25, 0.5, 25),
  claude('claude-opus-4-1', 'Claude Opus 4.1', 15, 18.75, 1.5, 75),
  claude('claude-opus-4', 'Claude Opus 4', 15, 18.75, 1.5, 75),
  claude('claude-sonnet-5-5', 'Claude Sonnet 5.5', 2, 2.5, 0.1, 10),
  claude('claude-sonnet-5', 'Claude Sonnet 5', 2, 2.5, 0.2, 10),
  claude('claude-sonnet-4-6', 'Claude Sonnet 4.6', 3, 3.75, 0.3, 15),
  claude('claude-sonnet-4-5', 'Claude Sonnet 4.5', 3, 3.75, 0.3, 15),
  claude('claude-sonnet-4', 'Claude Sonnet 4', 3, 3.75, 0.3, 15),
  claude('claude-haiku-5-5', 'Claude Haiku 5.5', 0.1, 0.125, 0.01, 0.5, {
    over: 100_000,
    input: 0.5,
    output: 2.5,
    cacheWrite: 0.625,
    cacheRead: 0.05,
  }),
  claude('claude-haiku-4-5', 'Claude Haiku 4.5', 1, 1.25, 0.1, 5),
  openai('gpt-5.6-sol', 'GPT-5.6 Sol', 5, 0.5, 30, { long: over272k(10, 1, 45) }),
  openai('gpt-5.6-terra', 'GPT-5.6 Terra', 2, 0.2, 12, { long: over272k(4, 0.4, 18) }),
  openai('gpt-5.6-luna', 'GPT-5.6 Luna', 0.2, 0.02, 1.2, { long: over272k(0.4, 0.04, 1.8) }),
  openai('gpt-5.5', 'GPT-5.5', 5, 0.5, 30, { long: over272k(10, 1, 45) }),
  openai('gpt-5.4', 'GPT-5.4', 2.5, 0.25, 15, { long: over272k(5, 0.5, 22.5) }),
  openai('gpt-5.4-mini', 'GPT-5.4 mini', 0.75, 0.075, 4.5),
  openai('gpt-5.4-nano', 'GPT-5.4 nano', 0.2, 0.02, 1.25),
  openai('gpt-5.3-codex', 'GPT-5.3-Codex', 1.75, 0.175, 14),
  openai('gpt-5.2-codex', 'GPT-5.2-Codex', 1.75, 0.175, 14, {
    source: openaiModel('gpt-5.2-codex'),
  }),
  openai('gpt-5.2', 'GPT-5.2', 1.75, 0.175, 14),
  openai('gpt-5.1-codex-max', 'GPT-5.1-Codex-Max', 1.25, 0.125, 10, {
    source: openaiModel('gpt-5.1-codex-max'),
  }),
  openai('gpt-5.1-codex-mini', 'GPT-5.1-Codex-Mini', 0.25, 0.025, 2, {
    source: openaiModel('gpt-5.1-codex-mini'),
  }),
  openai('gpt-5.1-codex', 'GPT-5.1-Codex', 1.25, 0.125, 10, {
    source: openaiModel('gpt-5.1-codex'),
  }),
  openai('gpt-5.1', 'GPT-5.1', 1.25, 0.125, 10),
  openai('gpt-5-codex', 'GPT-5-Codex', 1.25, 0.125, 10, { source: openaiModel('gpt-5.1-codex') }),
  openai('gpt-5-mini', 'GPT-5 mini', 0.25, 0.025, 2),
  openai('gpt-5-nano', 'GPT-5 nano', 0.05, 0.005, 0.4),
  openai('gpt-5', 'GPT-5', 1.25, 0.125, 10),
];

/**
 * Ids of rows taken out of MODEL_PRICES. Append-only: a share stored with a model id
 * must keep parsing after its row is gone, so a removed row's id moves here.
 */
export const RETIRED_MODEL_IDS: readonly string[] = [];

/** The ids a public share may name a model by: a closed set, never a recorded name. */
export const PRICED_MODEL_IDS = [...MODEL_PRICES.map((p) => p.id), ...RETIRED_MODEL_IDS] as [
  string,
  ...string[],
];

const byId = new Map(MODEL_PRICES.map((p) => [p.id, p]));

/**
 * The table row a recorded model id stands for, or null when it is unpriced. Accepts the
 * spellings agents record: a vendor prefix (`anthropic/`, `openai/`, Bedrock's
 * `us.anthropic.`), a date snapshot (`-20250929`, `@20251101`, `-2025-08-07`), a `-v1:0`
 * suffix, dots for dashes in Claude ids (`claude-sonnet-4.5`), and the 1M-context tag
 * (`[1m]`).
 */
export function modelPrice(model: string | null | undefined): ModelPrice | null {
  if (!model) return null;
  let m = model.trim().toLowerCase();
  m = m.replace(/\[[^\]]*\]$/, '');
  m = m.slice(m.lastIndexOf('/') + 1);
  // Bedrock's region (`us.`, `apac.`) or `global.` inference-profile prefix.
  m = m.replace(/^(?:[a-z]{2,6}\.)?anthropic\./, '');
  m = m.replace(/@.*$/, '').replace(/-v\d+(?::\d+)?$/, '');
  if (m.startsWith('claude-')) m = m.replace(/\./g, '-');
  // A dated snapshot of a priced id (`claude-sonnet-4-5-20250929`, `gpt-5-2025-08-07`) is
  // that id. Any other variant (`gpt-5.5-pro`) is a different price: unpriced.
  return byId.get(m) ?? byId.get(m.replace(/-(?:\d{8}|\d{4}-\d{2}-\d{2})$/, '')) ?? null;
}

/** Token counts of the four kinds every agent records. */
export interface TokenKinds {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

/**
 * USD for `tokens` at `price`, per kind. `long` marks tokens of requests over the
 * model's long-context threshold.
 */
export function priceTokens(
  price: ModelPrice,
  tokens: TokenKinds,
  long = false,
): TokenKinds & { total: number } {
  const p = long && price.long ? price.long : price;
  const usd = {
    input: (tokens.input * p.input) / 1e6,
    output: (tokens.output * p.output) / 1e6,
    cacheRead: (tokens.cacheRead * p.cacheRead) / 1e6,
    cacheWrite: (tokens.cacheWrite * p.cacheWrite) / 1e6,
  };
  return { ...usd, total: usd.input + usd.output + usd.cacheRead + usd.cacheWrite };
}

/**
 * Subscription plans' monthly list prices (USD, billed monthly), by agent and the plan
 * name its credential carries. Only plans whose price was read on the vendor's page and
 * that one name prices unambiguously; any other plan shows no plan price. Claude's `max`
 * names both Max ($100) and the older Max 20x ($200), so it has none.
 */
export const PLAN_PRICES: Readonly<
  Record<string, Readonly<Record<string, { label: string; monthlyUsd: number; source: string }>>>
> = {
  claude: {
    pro: { label: 'Claude Pro', monthlyUsd: 20, source: 'https://claude.com/pricing' },
    ultra: { label: 'Claude Ultra', monthlyUsd: 200, source: 'https://claude.com/pricing' },
  },
};
export const PLAN_PRICES_AS_OF = '2026-12-09';

export function planPrice(
  agent: string,
  plan: string | null | undefined,
): { label: string; monthlyUsd: number; source: string } | null {
  if (!plan) return null;
  return PLAN_PRICES[agent]?.[plan.trim().toLowerCase()] ?? null;
}
