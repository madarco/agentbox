// What /bench may display (docs/sandbox-benchmark-plan.md, Phase 6b). The
// submission schema admits any short id for a size, a location or a model, so
// a fake submitter could put any string on the page ("visit-scam.example").
// The page shows only the providers' public catalog ids and public model ids;
// anything else is shown as "other". Extend these lists when a provider adds a
// size or a region.
import { canonicalModel } from '@agentbox/usage-view';

type Allow = { sizes: ReadonlySet<string> | RegExp | null; locations: ReadonlySet<string> | null };

const set = (...v: string[]): ReadonlySet<string> => new Set(v);

/** `null` = the provider reports none: any value is shown as other. */
export const BENCH_CATALOG: Record<string, Allow> = {
  docker: { sizes: null, locations: set('local') },
  'remote-docker': { sizes: null, locations: null },
  host: { sizes: null, locations: null },
  hetzner: {
    sizes: set(
      'cx23',
      'cx33',
      'cx43',
      'cx53',
      'cpx12',
      'cpx22',
      'cpx32',
      'cpx42',
      'cpx52',
      'cpx62',
      'cax11',
      'cax21',
      'cax31',
      'cax41',
      'ccx13',
      'ccx23',
      'ccx33',
      'ccx43',
      'ccx53',
      'ccx63',
    ),
    locations: set('nbg1', 'fsn1', 'hel1', 'ash', 'hil', 'sin'),
  },
  digitalocean: {
    sizes: set(
      's-1vcpu-512mb-10gb',
      's-1vcpu-1gb',
      's-1vcpu-2gb',
      's-2vcpu-2gb',
      's-2vcpu-4gb',
      's-4vcpu-8gb',
      's-8vcpu-16gb',
      'c-2',
      'c-4',
      'c-8',
      'g-2vcpu-8gb',
      'g-4vcpu-16gb',
      'm-2vcpu-16gb',
    ),
    locations: set(
      'nyc1',
      'nyc2',
      'nyc3',
      'sfo2',
      'sfo3',
      'tor1',
      'ams3',
      'lon1',
      'fra1',
      'sgp1',
      'blr1',
      'syd1',
      'atl1',
    ),
  },
  // Daytona and E2B sizes are a formula (`cpu-memory[-disk]` in GB), never a name.
  daytona: { sizes: /^\d{1,2}-\d{1,3}(-\d{1,4})?$/, locations: set('us', 'eu') },
  e2b: { sizes: /^\d{1,2}-\d{1,3}$/, locations: null },
  vercel: {
    sizes: set('1', '2', '4', '8', '16', '32'),
    locations: set(
      'iad1',
      'cle1',
      'pdx1',
      'sfo1',
      'gru1',
      'yul1',
      'hnd1',
      'icn1',
      'kix1',
      'sin1',
      'bom1',
      'syd1',
      'hkg1',
      'cdg1',
      'arn1',
      'dub1',
      'lhr1',
      'fra1',
      'cpt1',
      'dxb1',
    ),
  },
};

const allowed = (v: string, a: ReadonlySet<string> | RegExp | null): boolean =>
  a === null ? false : a instanceof RegExp ? a.test(v) : a.has(v);

/** A size as the page shows it: null (the provider's default), a public id, or `other`. */
export function displaySize(provider: string, size: string | null): string | null {
  if (size === null) return null;
  return allowed(size, BENCH_CATALOG[provider]?.sizes ?? null) ? size : 'other';
}

export function displayLocation(provider: string, location: string | null): string | null {
  if (location === null) return null;
  return allowed(location, BENCH_CATALOG[provider]?.locations ?? null) ? location : 'other';
}

/** A model as the page shows it: a public id that is already canonical, else `other`. */
export function displayModel(model: string): string {
  if (model === 'unknown') return model;
  return canonicalModel(model) === model ? model : 'other';
}
