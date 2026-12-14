// What a lab benchmark run measures (docs/bench-lab-plan.md, Phase 1): a list of
// cells, each one box on a provider at a size and a location. Pure: the presets,
// the `bench.lab.matrix` parser, and the filter against the providers this hub
// has configured. The runner (`bench-lab.ts`) takes the result as is.

export interface LabCellSpec {
  /** A provider id, or `docker:<alias>` for a registered remote-docker host. */
  provider: string;
  /** Absent: the provider's default size. */
  size?: string;
  /** Absent: the provider's default location. */
  location?: string;
}

export const LAB_PRESETS = ['smoke', 'standard', 'full'] as const;
export type LabPreset = (typeof LAB_PRESETS)[number];

/**
 * A spread of providers, sizes and locations, including combinations few users
 * run. E2B carries its size in the baked base, so it has one size; Daytona
 * (v2) sizes per box at create, but one cell in `earth`, its cheapest region,
 * keeps the lab bill flat; the DigitalOcean base snapshot lives in nyc3 only, and Dedicated CPU
 * sizes (`c-*`, `g-*`, `m-*`) need DigitalOcean to enable them per account, so
 * the third size is Premium Intel; the Hetzner base is amd64, so no CAX cells;
 * Vercel runs in iad1 only.
 */
const STANDARD: readonly LabCellSpec[] = [
  { provider: 'docker' },
  { provider: 'hetzner', size: 'cx23', location: 'nbg1' },
  { provider: 'hetzner', size: 'cx23', location: 'fsn1' },
  { provider: 'hetzner', size: 'cx23', location: 'hel1' },
  { provider: 'hetzner', size: 'cx33', location: 'nbg1' },
  { provider: 'hetzner', size: 'ccx13', location: 'nbg1' },
  { provider: 'hetzner', size: 'cpx22', location: 'hel1' },
  { provider: 'hetzner', size: 'cpx22', location: 'sin' },
  { provider: 'hetzner', size: 'cpx21', location: 'ash' },
  { provider: 'digitalocean', size: 's-2vcpu-4gb', location: 'nyc3' },
  { provider: 'digitalocean', size: 's-4vcpu-8gb', location: 'nyc3' },
  { provider: 'digitalocean', size: 's-2vcpu-4gb-intel', location: 'nyc3' },
  { provider: 'daytona', location: 'earth' },
  { provider: 'e2b' },
  { provider: 'vercel', size: '2' },
  { provider: 'vercel', size: '4' },
];

export interface ProviderSizes {
  /** The sizes the provider offers at its default location (descriptor order). */
  sizes: readonly string[];
  /** Whether a size is chosen per create (false: baked into the base, one size). */
  sizeAtCreate: boolean;
}

const key = (c: LabCellSpec): string => `${c.provider}:${c.size ?? ''}@${c.location ?? ''}`;

function dedupe(cells: readonly LabCellSpec[]): LabCellSpec[] {
  const seen = new Set<string>();
  const out: LabCellSpec[] = [];
  for (const c of cells) {
    const k = key(c);
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(c);
  }
  return out;
}

/**
 * Which hub runs which cells (docker-machine.ts decides the role): the control
 * box (a server) measures the clouds, a developer's machine its own docker
 * engine and the plugin providers installed on it. The same lab run from both
 * covers everything once.
 */
export interface MatrixContext {
  role: 'server' | 'local';
  /** Installed plugin providers, each at its descriptor's default size and location. */
  plugins: readonly LabCellSpec[];
}

const SERVER_CONTEXT: MatrixContext = { role: 'server', plugins: [] };

/**
 * A preset's cells for a hub of this role. `standard` on a server is the cloud
 * spread (no docker: a server's docker is not what anyone runs boxes on); on a
 * local hub, docker plus each plugin provider. `full` adds every listed size of
 * each provider that sizes at create time, at its default location (`sizesOf`
 * reads the descriptors): the clouds on a server, the plugins on a local hub.
 * `smoke` is one docker box anywhere.
 */
export function presetCells(
  preset: LabPreset,
  sizesOf: (provider: string) => ProviderSizes | null = () => null,
  ctx: MatrixContext = SERVER_CONTEXT,
): LabCellSpec[] {
  if (preset === 'smoke') return [{ provider: 'docker' }];
  if (ctx.role === 'local') {
    const local = [{ provider: 'docker' }, ...ctx.plugins.map((c) => ({ ...c }))];
    if (preset === 'standard') return dedupe(local);
    // `full`: also every listed size of each plugin that sizes at create time.
    const sweep: LabCellSpec[] = [];
    for (const c of ctx.plugins) {
      const s = sizesOf(c.provider);
      if (!s?.sizeAtCreate) continue;
      for (const size of s.sizes) sweep.push({ provider: c.provider, size });
    }
    return dedupe([...local, ...sweep]);
  }
  const cloud = STANDARD.filter((c) => c.provider !== 'docker').map((c) => ({ ...c }));
  if (preset === 'standard') return cloud;
  const extra: LabCellSpec[] = [];
  for (const provider of ['hetzner', 'digitalocean', 'vercel']) {
    const s = sizesOf(provider);
    if (!s?.sizeAtCreate) continue;
    for (const size of s.sizes) extra.push({ provider, size });
  }
  return dedupe([...cloud, ...extra]);
}

/**
 * A plugin provider's cell at its descriptor's default size and location (the
 * entries labelled "(default)"), or the provider's own default when it marks none.
 */
export function pluginCell(d: {
  id: string;
  sizes?: readonly { key: string; label: string }[];
  regions?: readonly { key: string; label: string }[];
}): LabCellSpec {
  const def = (xs?: readonly { key: string; label: string }[]): string | undefined =>
    xs?.find((x) => /\(default\)/i.test(x.label))?.key;
  const size = def(d.sizes);
  const location = def(d.regions);
  return {
    provider: d.id,
    ...(size && PART_RE.test(size) ? { size } : {}),
    ...(location && PART_RE.test(location) ? { location } : {}),
  };
}

const PROVIDER_RE = /^[a-z][a-z0-9-]{0,39}$/;
const PART_RE = /^[a-z0-9][a-z0-9._-]{0,39}$/;

export class LabMatrixError extends Error {
  readonly code = 'invalid_matrix';
  constructor(message: string) {
    super(message);
    this.name = 'LabMatrixError';
  }
}

/** One `provider[:size][@location]` cell; `docker:<alias>` is a remote-docker host. */
export function parseCell(raw: string): LabCellSpec {
  const text = raw.trim();
  const at = text.indexOf('@');
  const head = at === -1 ? text : text.slice(0, at);
  const location = at === -1 ? undefined : text.slice(at + 1);
  const colon = head.indexOf(':');
  const provider = colon === -1 ? head : head.slice(0, colon);
  const size = colon === -1 ? undefined : head.slice(colon + 1);
  if (!PROVIDER_RE.test(provider)) throw new LabMatrixError(`invalid provider in cell "${text}"`);
  if (size !== undefined && !PART_RE.test(size)) {
    throw new LabMatrixError(`invalid size in cell "${text}"`);
  }
  if (location !== undefined && !PART_RE.test(location)) {
    throw new LabMatrixError(`invalid location in cell "${text}"`);
  }
  if (provider === 'docker' && size !== undefined) {
    // A docker box has no size: `docker:<alias>` names a remote-docker host.
    if (location !== undefined) {
      throw new LabMatrixError(`a docker cell takes no location ("${text}")`);
    }
    return { provider: `docker:${size}` };
  }
  return {
    provider,
    ...(size !== undefined ? { size } : {}),
    ...(location !== undefined ? { location } : {}),
  };
}

/** At most this many cells in one run: a typo'd `full` list must not create hundreds of boxes. */
export const LAB_MAX_CELLS = 60;

/** A preset name, or comma-separated cells (which run whatever the hub's role). */
export function parseMatrix(
  spec: string,
  sizesOf?: (provider: string) => ProviderSizes | null,
  ctx?: MatrixContext,
): LabCellSpec[] {
  const s = spec.trim();
  if ((LAB_PRESETS as readonly string[]).includes(s)) {
    return presetCells(s as LabPreset, sizesOf, ctx);
  }
  const parts = s
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean);
  if (parts.length === 0) throw new LabMatrixError('the matrix is empty');
  const cells = dedupe(parts.map(parseCell));
  if (cells.length > LAB_MAX_CELLS) {
    throw new LabMatrixError(`at most ${String(LAB_MAX_CELLS)} cells per run`);
  }
  return cells;
}

/** The provider id a cell's provider spec belongs to (`docker:<alias>` is remote-docker). */
export function providerKind(provider: string): string {
  return provider.startsWith('docker:') ? 'remote-docker' : provider;
}

export interface PlannedCells {
  cells: LabCellSpec[];
  skipped: Array<{ cell: LabCellSpec; reason: string }>;
}

/**
 * Keep the cells this hub can run: a provider it has configured, and only the
 * providers asked for when `only` is given. A skipped cell says why.
 */
export function planCells(
  cells: readonly LabCellSpec[],
  configured: ReadonlySet<string>,
  only?: readonly string[],
): PlannedCells {
  const wanted = only && only.length > 0 ? new Set(only) : null;
  const out: PlannedCells = { cells: [], skipped: [] };
  for (const cell of cells) {
    const kind = providerKind(cell.provider);
    if (wanted && !wanted.has(kind) && !wanted.has(cell.provider)) continue;
    // A remote-docker host is configured by its alias being registered; the
    // create checks that itself, so only the plain `remote-docker` kind is gated.
    if (!configured.has(kind) && !cell.provider.startsWith('docker:')) {
      out.skipped.push({ cell, reason: `${kind} is not configured on this hub` });
      continue;
    }
    out.cells.push(cell);
  }
  return out;
}

export const cellLabel = (c: LabCellSpec): string =>
  `${c.provider}${c.size ? `:${c.size}` : ''}${c.location ? `@${c.location}` : ''}`;
