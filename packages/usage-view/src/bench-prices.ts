// List prices for the benchmark Cost ranking, on agent-box.sh/bench and the
// hub's Benchmarks page (docs/sandbox-benchmark-plan.md, Phase 6b): what one
// box of a given size costs per hour at the provider's public rates, in USD.
// List price, not what anyone paid: no plan credits, free tiers, discounts,
// VAT, egress or storage beyond what is noted.
// Checked by hand on the date below; update the rows (and the date) when a
// provider changes its prices.

import { displaySize } from './bench-catalog.js';

/** When the table was last checked against the sources. */
export const PRICES_CHECKED = '2026-11-29';

/** ECB reference rate on 2026-11-27, for the EUR-priced providers. */
export const EUR_USD = 1.0957;

export interface PriceSource {
  provider: string;
  url: string;
  note: string;
}

export const PRICE_SOURCES: PriceSource[] = [
  {
    provider: 'hetzner',
    url: 'https://www.hetzner.com/cloud/',
    note: 'Hourly net price per server type and location from the Hetzner Cloud API (`GET /v1/server_types`), EUR converted at the ECB rate (CX and CAX cost the same everywhere; CPX and CCX differ by location). A VM bills whether busy or idle.',
  },
  {
    provider: 'digitalocean',
    url: 'https://www.digitalocean.com/pricing/droplets',
    note: 'Droplet hourly price (Regular CPU: Basic, CPU-Optimized, General Purpose, Memory-Optimized). A VM bills whether busy or idle.',
  },
  {
    provider: 'daytona',
    url: 'https://www.daytona.com/pricing',
    note: 'Daytona v2: $0.0504 per core-hour, $0.0162 per GiB-hour of memory, $0.000108 per GiB-hour of persistent disk, times the region multiplier (earth, the default, is 1.0x). Billed per second while the sandbox runs; a paused box holds no CPU or memory.',
  },
  {
    provider: 'e2b',
    url: 'https://e2b.dev/pricing',
    note: '$0.000014 per vCPU-second and $0.0000045 per GiB-second of memory ($0.0504 and $0.0162 per hour); disk included. Before any plan fee.',
  },
  {
    provider: 'vercel',
    url: 'https://vercel.com/docs/vercel-sandbox/pricing',
    note: 'Pro rates in iad1: $0.128 per active CPU-hour and $0.0212 per GB-hour of provisioned memory (2 GB per vCPU). Active CPU bills only while the CPU works, so the ranked price is a fully busy box; an idle one costs only its memory.',
  },
  {
    provider: 'tenki',
    url: 'https://luxor.ai/docs/sandbox/pricing',
    note: 'Luxor Sandbox (Tenki): $0.000014 per vCPU-second, $0.0000045 per GiB-second of memory and $0.00000003 per GiB-second of disk past the first 5 GiB ($0.0504, $0.0162 and $0.000108 per hour). Billed per second.',
  },
];

/**
 * Hetzner, EUR net per hour from the Cloud API: one price where it is the same
 * everywhere, else per location (Germany, Helsinki, the US and Singapore differ
 * for the CPX and CCX lines).
 */
const HETZNER_EUR: Record<string, number | Record<string, number>> = {
  cax11: 0.0112,
  cax21: 0.02,
  cax31: 0.04,
  cax41: 0.0777,
  cx23: 0.0104,
  cx33: 0.016,
  cx43: 0.0296,
  cx53: 0.0561,
  cpx12: { nbg1: 0.0216, fsn1: 0.0216, hel1: 0.0176, sin: 0.0288 },
  cpx22: { nbg1: 0.0368, fsn1: 0.0368, hel1: 0.0312, sin: 0.0497 },
  cpx32: { nbg1: 0.0673, fsn1: 0.0673, hel1: 0.0569, sin: 0.0929 },
  cpx42: { nbg1: 0.1314, fsn1: 0.1314, hel1: 0.1114, sin: 0.1763 },
  cpx52: { nbg1: 0.1907, fsn1: 0.1907, hel1: 0.1618, sin: 0.254 },
  cpx62: { nbg1: 0.2452, fsn1: 0.2452, hel1: 0.2083, sin: 0.3253 },
  // The older cpx?1 line: the shared x86 sizes AgentBox offers in ash and hil
  // (US prices, about 3.4 times the EU ones). Priced only where AgentBox offers them.
  cpx21: { ash: 0.0601, hil: 0.0601 },
  cpx31: { ash: 0.1178, hil: 0.1178 },
  cpx41: { ash: 0.2267, hil: 0.2267 },
  ccx13: { nbg1: 0.0809, fsn1: 0.0809, hel1: 0.0681, ash: 0.0817, hil: 0.0817, sin: 0.1017 },
  ccx23: { nbg1: 0.1626, fsn1: 0.1626, hel1: 0.1378, ash: 0.165, hil: 0.165, sin: 0.2051 },
  ccx33: { nbg1: 0.2612, fsn1: 0.2612, hel1: 0.2219, ash: 0.266, hil: 0.266, sin: 0.3301 },
  ccx43: { nbg1: 0.5216, fsn1: 0.5216, hel1: 0.4431, ash: 0.528, hil: 0.528, sin: 0.6442 },
  ccx53: { nbg1: 1.0088, fsn1: 1.0088, hel1: 0.8574, ash: 1.0184, hil: 1.0184, sin: 1.2332 },
  ccx63: { nbg1: 1.6138, fsn1: 1.6138, hel1: 1.371, ash: 1.6258, hil: 1.6258, sin: 1.9607 },
};

/** DigitalOcean Droplets, USD per hour (Regular CPU). */
const DIGITALOCEAN_USD: Record<string, number> = {
  's-1vcpu-512mb-10gb': 0.00595,
  's-1vcpu-1gb': 0.00893,
  's-1vcpu-2gb': 0.01786,
  's-2vcpu-2gb': 0.02679,
  's-2vcpu-4gb': 0.03571,
  's-2vcpu-4gb-intel': 0.04167,
  's-4vcpu-8gb': 0.07143,
  's-8vcpu-16gb': 0.14286,
  'c-2': 0.0625,
  'c-4': 0.125,
  'c-8': 0.25,
  'g-2vcpu-8gb': 0.09375,
  'g-4vcpu-16gb': 0.1875,
  'm-2vcpu-16gb': 0.125,
};

/** The size AgentBox creates when none is set (each provider's backend default). */
export const DEFAULT_SIZE: Record<string, string> = {
  hetzner: 'cx23',
  digitalocean: 's-2vcpu-4gb',
  daytona: '2-4-20',
  e2b: '2-4',
  vercel: '2',
  islo: '2-4-20',
  tenki: '2-4-8',
};

/**
 * The provider's default size: no size named (the backend's default, or a
 * machine you bring) or the size AgentBox creates when none is set.
 */
export const isDefaultSize = (provider: string, size: string | null): boolean =>
  size === null || DEFAULT_SIZE[provider] === size;

export interface Price {
  /** USD per hour, the box busy. */
  usdPerHour: number;
  /** USD per hour idle, where the provider bills CPU only while it works (vercel). */
  idleUsdPerHour?: number;
  /** The size priced (the provider's default when the data names none). */
  size: string;
}

/**
 * The list price of one box of `size` (null: the provider's default) at
 * `location` where the price depends on it, or null when unknown.
 */
export function listPrice(
  provider: string,
  size: string | null,
  location: string | null = null,
): Price | null {
  // Only a size the page may show is priced: a made-up one (`99-999-9999`)
  // would otherwise put any price on the chart.
  if (size !== null && displaySize(provider, size) !== size) return null;
  const s = size ?? DEFAULT_SIZE[provider];
  if (!s) return null;
  if (provider === 'hetzner') {
    const p = HETZNER_EUR[s];
    if (p === undefined) return null;
    // A type priced per location is priced only where it has its own price.
    // No location is AgentBox's default (nbg1); `other` or an unpriced one is
    // left out, never guessed.
    const eur = typeof p === 'number' ? p : p[location ?? 'nbg1'];
    return eur === undefined ? null : { usdPerHour: eur * EUR_USD, size: s };
  }
  if (provider === 'digitalocean') {
    const usd = DIGITALOCEAN_USD[s];
    return usd === undefined ? null : { usdPerHour: usd, size: s };
  }
  const nums = s.split('-').map(Number);
  if (nums.some((n) => !Number.isFinite(n) || n <= 0)) return null;
  // Daytona v2 at the earth multiplier (1.0x): every GiB of persistent disk bills.
  if (provider === 'daytona' && (nums.length === 2 || nums.length === 3)) {
    const [cpu, mem, disk = 20] = nums as [number, number, number?];
    return { usdPerHour: cpu * 0.0504 + mem * 0.0162 + disk * 0.000108, size: s };
  }
  // Luxor Sandbox (tenki) publishes Daytona v0's per-second rates, disk past 5 GiB included.
  if (provider === 'tenki' && (nums.length === 2 || nums.length === 3)) {
    const [cpu, mem, disk = 8] = nums as [number, number, number?];
    return { usdPerHour: cpu * 0.0504 + mem * 0.0162 + Math.max(0, disk - 5) * 0.000108, size: s };
  }
  if (provider === 'e2b' && nums.length === 2) {
    // Memory may be fractional (`2-0.5`).
    const [cpu, mem] = nums as [number, number];
    return { usdPerHour: cpu * 0.0504 + mem * 0.0162, size: s };
  }
  if (provider === 'vercel' && nums.length === 1) {
    const cpu = nums[0]!;
    const memory = cpu * 2 * 0.0212;
    return { usdPerHour: cpu * 0.128 + memory, idleUsdPerHour: memory, size: s };
  }
  return null;
}
