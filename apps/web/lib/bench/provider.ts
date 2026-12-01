// One provider's numbers for /bench/<provider>, /users and /lab
// (docs/bench-lab-plan.md Phase 5), read from the same view as /bench for that
// source: user cells are already thresholded and merged with lab cells there,
// so nothing here sees a sub-threshold hub. Pure.
import {
  BENCH_PROVIDER_IDS,
  isDefaultSize,
  listPrice,
  sourcesLabel,
  type BenchSources,
  typicalPrice,
  type BenchProviderId,
  type Price,
} from '@agentbox/usage-view';
import type { BenchSource, BenchView } from './view';

export interface PlaceRow {
  size: string | null;
  location: string | null;
  boot: { p50: number; p90: number; creates: number; failureRate: number } | null;
  cpu: { p50: number; boxes: number } | null;
  io: { writeP50: number; readP50: number | null; boxes: number } | null;
  price: Price | null;
  /** Where the boot and the machine numbers come from, each with its own samples. */
  sources: { boot?: BenchSources; machines?: BenchSources };
}

export interface ModelRow {
  agent: string;
  model: string;
  location: string | null;
  tpsP50: number | null;
  measured: number;
  turns: number;
  errorRate: number;
  sources: BenchSources;
}

export interface Headline {
  value: number;
  size: string | null;
  location: string | null;
}

export interface ProviderView {
  id: BenchProviderId;
  source: BenchSource;
  rows: PlaceRow[];
  models: ModelRow[];
  headline: { boot: Headline | null; cpu: Headline | null; io: Headline | null };
  /** The default size's list price, busy (and idle where it differs). */
  price: Price | null;
  /** Every cell's sources, for one summary line (`sourceLine`). */
  sources: BenchSources[];
}

const placeKey = (size: string | null, location: string | null) => JSON.stringify([size, location]);

/**
 * One line for where a set of cells comes from: `lab`, `user data` or
 * `lab + user data`, with the most hubs behind any one of them.
 */
export function sourceLine(list: ReadonlyArray<BenchSources | undefined>): string | null {
  const all = list.filter((x): x is BenchSources => !!x && (!!x.lab || !!x.users));
  if (!all.length) return null;
  const hubs = Math.max(0, ...all.map((x) => x.users?.hubs ?? 0));
  const label = sourcesLabel({
    ...(all.some((x) => x.lab) ? { lab: { samples: 0 } } : {}),
    ...(hubs > 0 ? { users: { samples: 0, hubs } } : {}),
  });
  return hubs > 0 ? `${label} · ${hubs} hub${hubs === 1 ? '' : 's'}` : label;
}

/**
 * The headline cell for one metric: the provider's default size when it has
 * data (decision 5 of the plan), else the row with the most samples.
 */
function headline(
  id: BenchProviderId,
  rows: PlaceRow[],
  pick: (r: PlaceRow) => { value: number; samples: number } | null,
): Headline | null {
  let best: { row: PlaceRow; samples: number; isDefault: boolean } | null = null;
  for (const row of rows) {
    const m = pick(row);
    if (!m) continue;
    const isDefault = isDefaultSize(id, row.size);
    if (
      !best ||
      (isDefault && !best.isDefault) ||
      (isDefault === best.isDefault && m.samples > best.samples)
    ) {
      best = { row, samples: m.samples, isDefault };
    }
  }
  if (!best) return null;
  return { value: pick(best.row)!.value, size: best.row.size, location: best.row.location };
}

export function providerView(
  view: BenchView | null,
  id: BenchProviderId,
  source: BenchSource = view?.source ?? 'all',
): ProviderView {
  const byPlace = new Map<string, PlaceRow>();
  const rowFor = (size: string | null, location: string | null): PlaceRow => {
    const k = placeKey(size, location);
    let r = byPlace.get(k);
    if (!r) {
      r = {
        size,
        location,
        boot: null,
        cpu: null,
        io: null,
        price: listPrice(id, size, location),
        sources: {},
      };
      byPlace.set(k, r);
    }
    return r;
  };
  for (const c of view?.boot ?? []) {
    if (c.provider !== id) continue;
    const r = rowFor(c.size, c.location);
    if (c.boot) {
      r.boot = {
        p50: c.boot.p50,
        p90: c.boot.p90,
        creates: c.creates,
        failureRate: c.failureRate,
      };
    }
    r.sources.boot = c.sources;
  }
  for (const c of view?.machines ?? []) {
    if (c.provider !== id) continue;
    const r = rowFor(c.size, c.location);
    if (c.score) r.cpu = { p50: c.score.p50, boxes: c.boxes };
    if (c.ioW) r.io = { writeP50: c.ioW.p50, readP50: c.ioR?.p50 ?? null, boxes: c.boxes };
    r.sources.machines = c.sources;
  }
  const rows = [...byPlace.values()].sort(
    (a, b) =>
      (a.size ?? '').localeCompare(b.size ?? '', 'en', { numeric: true }) ||
      (a.location ?? '').localeCompare(b.location ?? ''),
  );

  const models: ModelRow[] = (view?.turns ?? [])
    .filter((c) => c.provider === id)
    .map((c) => ({
      agent: c.agent,
      model: c.model,
      location: c.location,
      tpsP50: c.tps?.p50 ?? null,
      measured: c.measured,
      turns: c.turns,
      errorRate: c.errorRate,
      sources: c.sources,
    }));

  return {
    id,
    source,
    rows,
    models,
    headline: {
      boot: headline(id, rows, (r) =>
        r.boot ? { value: r.boot.p50, samples: r.boot.creates } : null,
      ),
      cpu: headline(id, rows, (r) => (r.cpu ? { value: r.cpu.p50, samples: r.cpu.boxes } : null)),
      io: headline(id, rows, (r) => (r.io ? { value: r.io.writeP50, samples: r.io.boxes } : null)),
    },
    price: typicalPrice(id),
    sources: [
      ...rows.flatMap((r) => [r.sources.boot, r.sources.machines]),
      ...models.map((m) => m.sources),
    ].filter((x): x is BenchSources => !!x),
  };
}

/** Every provider's view, in page order, for the comparison table and the OG images. */
export function providerViews(
  view: BenchView | null,
  source: BenchSource = view?.source ?? 'all',
): ProviderView[] {
  return BENCH_PROVIDER_IDS.map((id) => providerView(view, id, source));
}
