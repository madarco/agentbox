// What agent-box.sh/bench may display (docs/sandbox-benchmark-plan.md, Phase 6b). The
// submission schema admits any short id for a size, a location or a model, so
// a fake submitter could put any string on the page ("visit-scam.example").
// The page shows only the providers' public catalog ids and public model ids;
// anything else is shown as "other". Extend these lists when a provider adds a
// size or a region.
import {
  bootKey,
  canonicalModel,
  machineKey,
  resourceKey,
  turnKey,
  type BenchSection,
} from './bench.js';

type Allow = {
  sizes: ReadonlySet<string> | ((size: string) => boolean) | null;
  locations: ReadonlySet<string> | null;
};

/** `cpu-memory[-disk]` in GB within a provider's real range, never an arbitrary number. */
const spec =
  (max: { cpu: number; mem: number; disk?: number }, fractionalMem = false) =>
  (size: string): boolean => {
    // No leading zeros: `02-4` and `2-4` would be two cells for one size.
    const m = /^([1-9]\d?)-(0\.5|[1-9]\d{0,2}(?:\.5)?)(?:-([1-9]\d{0,3}))?$/.exec(size);
    if (!m) return false;
    const cpu = Number(m[1]);
    const mem = Number(m[2]);
    const disk = m[3] === undefined ? null : Number(m[3]);
    if (cpu < 1 || cpu > max.cpu || mem <= 0 || mem > max.mem) return false;
    if (!fractionalMem && !Number.isInteger(mem)) return false;
    if (disk !== null && (max.disk === undefined || disk < 1 || disk > max.disk)) return false;
    return true;
  };

const set = (...v: string[]): ReadonlySet<string> => new Set(v);

/**
 * A docker box's size: a coarse label of the machine the engine runs on, the
 * chip family, the docker VM's vCPUs and its memory in GB (`apple-m3-8c-8g`,
 * `x86-16c-32g`). Hubs that know it send it (older ones send no size); nothing
 * finer (no model name, no host name).
 */
export const DOCKER_MACHINE_RE =
  /^(apple-m[1-9](?:-pro|-max|-ultra)?|x86|arm)-([1-9]\d{0,2})c-([1-9]\d{0,3})g$/;

const dockerMachine = (size: string): boolean => {
  const m = DOCKER_MACHINE_RE.exec(size);
  return !!m && Number(m[2]) <= 256 && Number(m[3]) <= 2048;
};

/** `null` = the provider reports none: any value is shown as other. */
export const BENCH_CATALOG: Record<string, Allow> = {
  docker: { sizes: dockerMachine, locations: set('local') },
  'remote-docker': { sizes: null, locations: null },
  host: { sizes: null, locations: null },
  hetzner: {
    sizes: set(
      'cx23',
      'cx33',
      'cx43',
      'cx53',
      'cpx12',
      // The US locations (ash, hil) sell the older CPX line; unpriced until
      // bench-prices.ts gets their per-location prices from the Cloud API.
      'cpx21',
      'cpx31',
      'cpx41',
      'cpx22',
      'cpx32',
      'cpx42',
      'cpx52',
      'cpx62',
      'cpx21',
      'cpx31',
      'cpx41',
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
      's-2vcpu-4gb-intel',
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
  // Daytona and E2B sizes are a formula (`cpu-memory[-disk]` in GB), never a
  // name, bounded by what each sells, so an absurd size cannot be shown or priced.
  daytona: {
    sizes: spec({ cpu: 64, mem: 128, disk: 512 }),
    locations: set('earth', 'us', 'us-east', 'us-east-ash-1', 'eu-central'),
  },
  e2b: { sizes: spec({ cpu: 16, mem: 64 }, true), locations: null },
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
  // Community provider plugins (no regions). islo and tenki size a box by
  // `cpu-memory[-disk]` in GB; Sprites have fixed resources and no size.
  islo: { sizes: spec({ cpu: 16, mem: 64, disk: 200 }), locations: null },
  sprites: { sizes: null, locations: null },
  tenki: { sizes: spec({ cpu: 16, mem: 64, disk: 1000 }), locations: null },
};

const allowed = (v: string, a: Allow['sizes']): boolean =>
  a === null ? false : typeof a === 'function' ? a(v) : a.has(v);

/** A size as the page shows it: null (the provider's default), a public id, or `other`. */
export function displaySize(provider: string, size: string | null): string | null {
  if (size === null) return null;
  return allowed(size, BENCH_CATALOG[provider]?.sizes ?? null) ? size : 'other';
}

export function displayLocation(provider: string, location: string | null): string | null {
  if (location === null) return null;
  return allowed(location, BENCH_CATALOG[provider]?.locations ?? null) ? location : 'other';
}

const CHIP: Record<string, string> = { x86: 'x86', arm: 'Arm' };

/** Boxes with no size to name: your own machine, or a plugin with fixed resources. */
const NO_SIZE = new Set(['docker', 'remote-docker', 'sprites']);
export const hasNoSize = (provider: string): boolean => NO_SIZE.has(provider);

/**
 * A displayed size as people read it: a docker machine label spelled out
 * (`apple-m3-pro-12c-18g` is "Apple M3 Pro, 12 vCPU, 18 GB"), anything else as is.
 */
export function sizeLabel(provider: string, size: string | null): string | null {
  if (size === null || provider !== 'docker') return size;
  const m = DOCKER_MACHINE_RE.exec(size);
  if (!m) return size;
  const chip =
    (Object.hasOwn(CHIP, m[1]!) ? CHIP[m[1]!] : undefined) ??
    m[1]!
      .split('-')
      .map((w) =>
        w === 'apple'
          ? 'Apple'
          : w.length <= 2
            ? w.toUpperCase()
            : w[0]!.toUpperCase() + w.slice(1),
      )
      .join(' ');
  return `${chip}, ${m[2]} vCPU, ${m[3]} GB`;
}

/** A model as the page shows it: a public id that is already canonical, else `other`. */
export function displayModel(model: string): string {
  if (model === 'unknown') return model;
  return canonicalModel(model) === model ? model : 'other';
}

type Row = Record<string, unknown> & {
  provider: string;
  size: string | null;
  location: string | null;
};

/**
 * A hub's row as the page shows it, and the cell it belongs to: sizes,
 * locations and models through the allowlists, the dimensions the page does
 * not show (agent and work bucket on placement rows, size on turns) dropped.
 * The receiver keys the rollup with this, so a flood of made-up sizes lands in
 * one `other` cell instead of a new row each.
 */
export function displayRow(section: BenchSection, raw: unknown): { key: string; row: unknown } {
  // The docker engine's runtime and host are not shown yet: dropped here, so one
  // address still counts as one capped hub per displayed cell. Filters that show
  // them must keep that cap per displayed cell, not per engine variant.
  const {
    runtime: _runtime,
    host: _host,
    ...r
  } = raw as Row & { runtime?: unknown; host?: unknown };
  void _runtime;
  void _host;
  const size = displaySize(r.provider, r.size);
  const location = displayLocation(r.provider, r.location);
  switch (section) {
    case 'boot': {
      const row = { ...r, size, location, agent: 'none', work: 'unknown' };
      return { key: bootKey(row), row };
    }
    case 'turns': {
      const row = {
        ...r,
        size: null,
        location,
        work: 'unknown',
        model: displayModel(String(r.model)),
      } as Row & { agent: string; work: string; model: string };
      return { key: turnKey(row), row };
    }
    case 'resources': {
      const row = { ...r, size, location, agent: 'none', work: 'unknown' } as Row & {
        agent: string;
        work: string;
        state: string;
      };
      return { key: resourceKey(row), row };
    }
    case 'machines': {
      const row = { ...r, size, location };
      return { key: machineKey(row), row };
    }
  }
}
