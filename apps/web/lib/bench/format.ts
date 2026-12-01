import { hasNoSize, sizeLabel } from '@agentbox/usage-view';

// Number formats shared by the provider pages, their OG images and the comparison table.

export function ms(v: number): string {
  if (v < 1000) return `${Math.round(v)} ms`;
  if (v < 60_000) return `${(v / 1000).toFixed(v < 10_000 ? 1 : 0)} s`;
  return `${(v / 60_000).toFixed(1)} min`;
}

export const pct = (v: number): string => `${v < 10 ? v.toFixed(1) : Math.round(v)}%`;
export const rate = (v: number): string => (v === 0 ? '0%' : v < 0.001 ? '<0.1%' : pct(v * 100));
export const int = (v: number): string => v.toLocaleString('en-US');
export const score = (v: number): string => String(Math.round(v));
export const mbps = (v: number): string => `${Math.round(v)} MB/s`;
export const usdHour = (v: number): string => `$${v < 0.1 ? v.toFixed(3) : v.toFixed(2)}/h`;
/** A month of 730 hours, as the providers quote it. */
export const usdMonth = (v: number): string => `$${(v * 730).toFixed(v * 730 < 10 ? 2 : 0)}/mo`;

/** Size and location as people read them; a cloud box with no size named ran the default. */
export const place = (provider: string, size: string | null, location: string | null): string =>
  [sizeLabel(provider, size) ?? (hasNoSize(provider) ? null : 'default size'), location]
    .filter(Boolean)
    .join(' · ') || '-';
export const hubs = (n: number): string => `${n} hub${n === 1 ? '' : 's'}`;

const OWN = new Set(['docker', 'remote-docker']);
/** What stands in for a price: your own machine, or a cloud with no public per-box rate. */
export const noPrice = (provider: string): { value: string; note: string } =>
  OWN.has(provider)
    ? { value: 'Own machine', note: 'no per-box price' }
    : { value: 'No list price', note: 'see costs below' };
