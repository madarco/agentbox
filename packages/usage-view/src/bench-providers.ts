// What agent-box.sh/bench says about each built-in provider on its page
// (/bench/<provider>, docs/bench-lab-plan.md Phase 5): the facts the code
// declares, generated from `PROVIDERS` into bench-providers.generated.ts, plus a
// hand-kept overlay for what the code does not declare. Every overlaid value
// carries its source, which the page prints beside it. Update the overlay (and
// its sources) when a provider changes; rerun `pnpm gen:bench-providers` when
// `PROVIDERS` changes (a config test fails until you do).

import { GENERATED_PROVIDERS } from './bench-providers.generated.js';
import { DEFAULT_SIZE, listPrice, type Price } from './bench-prices.js';

export { GENERATED_PROVIDERS };

export type BenchProviderId = keyof typeof GENERATED_PROVIDERS;

/** The providers with a page, in the order the pages list them. */
export const BENCH_PROVIDER_IDS: readonly BenchProviderId[] = [
  'docker',
  'remote-docker',
  'hetzner',
  'digitalocean',
  'daytona',
  'e2b',
  'vercel',
];

export const isBenchProviderId = (v: string): v is BenchProviderId =>
  (BENCH_PROVIDER_IDS as readonly string[]).includes(v);

export interface FactSource {
  label: string;
  url: string;
}

/** One overlaid value and where it comes from. */
export interface Fact {
  value: string;
  source: FactSource;
}

export interface Billing {
  /** How the provider bills a box, one or two sentences. */
  model: string;
  /** False for bring-your-own machines (docker, remote-docker). */
  priced: boolean;
  source: FactSource;
}

export interface BenchProviderOverlay {
  /** The short display name ("Hetzner"). */
  name: string;
  /** One line for listings and metadata. */
  tagline: string;
  /** What the provider is, and how AgentBox runs a box there. */
  description: [string, string];
  facts: {
    bake: Fact;
    preview: Fact;
    ports: Fact;
    session: Fact;
    storage: Fact;
    root: Fact;
    region?: Fact;
  };
  billing: Billing;
}

const docs = (page: string, anchor?: string, label?: string): FactSource => ({
  label: label ?? `AgentBox docs: ${page}`,
  url: `https://agent-box.sh/docs/${page}${anchor ? `#${anchor}` : ''}`,
});

const OWN_MACHINE = 'Runs on your own machine: there is no per-box price.';

export const BENCH_PROVIDER_OVERLAY: Record<BenchProviderId, BenchProviderOverlay> = {
  docker: {
    name: 'Docker',
    tagline: 'A local container per box, on your own machine.',
    description: [
      'Docker is the default provider. Each box is a container on your own machine, with its own branch in a git worktree. AgentBox mounts the host repo into the container, so a commit in the box lands in your repo at once.',
      'AgentBox pulls the base image from GHCR, builds it locally when the pull misses, and adds one agent layer on top. Boxes pause and resume in under a second and survive a stop. A checkpoint is a docker commit.',
    ],
    facts: {
      bake: {
        value: 'Pulled from GHCR by fingerprint, built locally on a miss',
        source: docs('local-docker', 'specs'),
      },
      preview: {
        value: 'https://<box>.localhost and loopback ports, on your machine only',
        source: docs('local-docker', 'web-urls'),
      },
      ports: { value: 'Any', source: docs('local-docker', 'web-urls') },
      session: { value: 'None', source: docs('local-docker', 'lifecycle-and-state') },
      storage: {
        value: 'Container and volumes survive stop and start; destroy wipes them',
        source: docs('local-docker', 'lifecycle-and-state'),
      },
      root: { value: 'sudo inside the container', source: docs('local-docker', 'specs') },
    },
    billing: { model: OWN_MACHINE, priced: false, source: docs('local-docker') },
  },
  'remote-docker': {
    name: 'Remote Docker',
    tagline: 'A container per box on a machine you own, over SSH.',
    description: [
      "Remote Docker runs each box as a container on a machine you already own, such as a server or a Mac mini. AgentBox drives that machine's Docker engine over one SSH connection per box and connects as you, with your own SSH config.",
      'A bind mount cannot cross a network, so AgentBox syncs the workspace the way it does for the clouds, with a shallow clone plus your uncommitted and untracked changes. The remote engine builds the image on first use and keeps the checkpoints.',
    ],
    facts: {
      bake: {
        value: "Image built on your machine's engine on first create",
        source: docs('remote-docker', 'how-it-works'),
      },
      preview: {
        value: 'Forwarded over SSH to your loopback',
        source: docs('remote-docker', 'how-it-works'),
      },
      ports: { value: 'Any', source: docs('remote-docker', 'how-it-works') },
      session: { value: 'None', source: docs('remote-docker') },
      storage: {
        value: 'Lives on your machine; checkpoints stay on the engine that made them',
        source: docs('remote-docker', 'checkpoints'),
      },
      root: { value: 'sudo inside the container', source: docs('remote-docker') },
    },
    billing: { model: OWN_MACHINE, priced: false, source: docs('remote-docker') },
  },
  hetzner: {
    name: 'Hetzner',
    tagline: 'A Hetzner Cloud VPS per box, over plain OpenSSH.',
    description: [
      'Hetzner gives each box its own Hetzner Cloud VPS, with full root, a full kernel, your choice of location and a cloud firewall locked to your egress IP. Nothing but OpenSSH runs between your machine and the box.',
      'AgentBox bakes a base snapshot once with agentbox prepare, then boots every box from it and seeds the workspace from a git bundle. All traffic, port forwards included, goes over one SSH connection per box. Pausing powers the server off.',
    ],
    facts: {
      bake: {
        value: 'Snapshot baked once by agentbox prepare (no Dockerfile)',
        source: docs('hetzner', 'specs'),
      },
      preview: {
        value: 'SSH port forward to https://<box>.localhost, not public',
        source: docs('hetzner', 'specs'),
      },
      ports: { value: 'Any, over SSH', source: docs('hetzner', 'specs') },
      session: { value: 'None', source: docs('hetzner') },
      storage: {
        value: 'The server disk, kept while powered off',
        source: docs('hetzner', 'specs'),
      },
      root: { value: 'Full root', source: docs('hetzner', 'specs') },
    },
    billing: {
      model:
        'Per hour per server, busy or idle, and also while powered off, up to a monthly cap. Prices differ by location for the CPX and CCX lines.',
      priced: true,
      source: { label: 'Hetzner Cloud pricing', url: 'https://www.hetzner.com/cloud/' },
    },
  },
  digitalocean: {
    name: 'DigitalOcean',
    tagline: 'A DigitalOcean Droplet per box, over plain OpenSSH.',
    description: [
      'DigitalOcean gives each box its own Droplet, the same shape as Hetzner. You get full root, a full kernel, your choice of region and a cloud firewall locked to your egress IP, attached at boot through a per-box tag.',
      'AgentBox bakes a base snapshot in nyc3 once with agentbox prepare and boots every box from it. All traffic goes over one SSH connection per box, a checkpoint is a Droplet snapshot, and pausing powers the Droplet off.',
    ],
    facts: {
      bake: {
        value: 'Snapshot baked once by agentbox prepare (no Dockerfile)',
        source: docs('digitalocean', 'specs'),
      },
      preview: {
        value: 'SSH port forward to https://<box>.localhost, not public',
        source: docs('digitalocean', 'specs'),
      },
      ports: { value: 'Any, over SSH', source: docs('digitalocean', 'specs') },
      session: { value: 'None', source: docs('digitalocean') },
      storage: {
        value: 'The Droplet disk, kept while powered off',
        source: docs('digitalocean', 'specs'),
      },
      root: { value: 'Full root', source: docs('digitalocean', 'specs') },
    },
    billing: {
      model:
        "For the Droplet's whole life, busy or idle, and also while powered off, up to a monthly cap.",
      priced: true,
      source: {
        label: 'DigitalOcean Droplet pricing',
        url: 'https://www.digitalocean.com/pricing/droplets',
      },
    },
  },
  daytona: {
    name: 'Daytona',
    tagline: 'A managed Daytona Cloud sandbox per box.',
    description: [
      'Daytona runs each box as a managed cloud sandbox. Your agent logins live in shared per-organization volumes, and an idle box pauses itself after 25 minutes unless an agent is working.',
      'AgentBox bakes a Daytona snapshot once with agentbox prepare and seeds the workspace from a git bundle. The host reaches the box through a bridge on a signed preview URL. On the snapshot path the size is fixed when the snapshot is baked.',
    ],
    facts: {
      bake: {
        value: 'Server-side snapshot baked by agentbox prepare',
        source: docs('daytona', 'specs'),
      },
      preview: {
        value: 'Signed public HTTPS URL, 1 hour by default (up to 24 hours)',
        source: docs('daytona', 'preview-urls'),
      },
      ports: { value: 'Any', source: docs('daytona', 'preview-urls') },
      session: {
        value: 'Paused after 25 minutes idle, held open while an agent works',
        source: docs('daytona', 'specs'),
      },
      storage: {
        value: 'Kept across pause; a container sandbox archives to cold storage',
        source: docs('daytona', 'specs'),
      },
      root: { value: 'sudo', source: docs('daytona', 'prepare-image') },
    },
    billing: {
      model:
        'Per second while the sandbox runs, busy or idle, for vCPU, memory and disk past the first 5 GiB.',
      priced: true,
      source: { label: 'Daytona pricing', url: 'https://www.daytona.io/pricing' },
    },
  },
  e2b: {
    name: 'E2B',
    tagline: 'A Firecracker microVM per box, built from a Dockerfile.',
    description: [
      'E2B runs each box as a Firecracker microVM with a public HTTPS preview URL and built-in pause and resume. It is the only cloud AgentBox bakes straight from a Dockerfile.',
      "agentbox prepare builds the base template with E2B's Template.build(), and the template carries the size. The Hobby plan caps a session at one hour. At the cap the box pauses and wakes on the next command.",
    ],
    facts: {
      bake: {
        value: 'Template built from a Dockerfile with Template.build()',
        source: docs('e2b', 'specs'),
      },
      preview: {
        value: 'Public HTTPS https://<port>-<id>.e2b.app, no token',
        source: docs('e2b', 'specs'),
      },
      ports: { value: 'Any', source: docs('e2b', 'limits') },
      session: {
        value: '1 hour (Hobby), 24 hours (Pro); pauses at the cap',
        source: docs('e2b', 'limits'),
      },
      storage: { value: 'Filesystem and memory kept across pause', source: docs('e2b', 'specs') },
      root: { value: 'Full root', source: docs('e2b') },
      region: { value: 'Chosen by E2B', source: docs('e2b', 'limits') },
    },
    billing: {
      model:
        'Per second while the sandbox runs, busy or idle, for vCPU and memory. Disk is included.',
      priced: true,
      source: { label: 'E2B pricing', url: 'https://e2b.dev/pricing' },
    },
  },
  vercel: {
    name: 'Vercel',
    tagline: 'A Vercel Sandbox microVM per box, with public preview URLs.',
    description: [
      'Vercel runs each box as a Vercel Sandbox, a Firecracker microVM on Amazon Linux 2023, with a public HTTPS preview URL. A stopped box snapshots itself and resumes where it left off.',
      'AgentBox bakes a base snapshot once with agentbox prepare and boots every box from it. There is no SSH, so attach goes through the Vercel CLI and SDK. Boxes run in iad1, with at most 4 exposed ports.',
    ],
    facts: {
      bake: {
        value: 'Snapshot baked once by agentbox prepare (no Dockerfile)',
        source: docs('vercel', 'specs'),
      },
      preview: {
        value: 'Public HTTPS https://<box>.vercel.run, no token',
        source: docs('vercel', 'specs'),
      },
      ports: { value: 'At most 4, fixed at create', source: docs('vercel', 'limits') },
      session: {
        value: '45 minutes (Hobby), 5 hours (Pro); renewed while an agent works',
        source: docs('vercel', 'limits'),
      },
      storage: {
        value: '32 GB disk, snapshotted on stop and kept across resume',
        source: docs('vercel', 'limits'),
      },
      root: { value: 'sudo', source: docs('vercel') },
      region: { value: 'iad1 only', source: docs('vercel', 'limits') },
    },
    billing: {
      model:
        'Active CPU per hour only while the CPU works, plus provisioned memory per GB-hour while the box runs. An idle box pays for its memory only.',
      priced: true,
      source: {
        label: 'Vercel Sandbox pricing',
        url: 'https://vercel.com/docs/vercel-sandbox/pricing',
      },
    },
  },
};

export type BenchProviderInfo = (typeof GENERATED_PROVIDERS)[BenchProviderId] &
  BenchProviderOverlay & { id: BenchProviderId };

export function benchProvider(id: BenchProviderId): BenchProviderInfo {
  return { ...GENERATED_PROVIDERS[id], ...BENCH_PROVIDER_OVERLAY[id], id };
}

export const benchProviderName = (p: string): string =>
  isBenchProviderId(p) ? BENCH_PROVIDER_OVERLAY[p].name : p;

// ── prices ──

interface SizeOpt {
  readonly key: string;
  readonly label: string;
}
interface RegionOpt {
  readonly key: string;
  readonly label: string;
  readonly sizes?: readonly SizeOpt[];
}

export interface PriceRow {
  size: string;
  label: string;
  /** One per `PriceTable.locations` entry; null where the size is not offered or not priced. */
  prices: Array<Price | null>;
}

export interface PriceTable {
  /** Column per location where prices differ by location (hetzner), else one null column. */
  locations: Array<string | null>;
  rows: PriceRow[];
}

/**
 * The list price of every size AgentBox offers for `id`, per location where
 * the price depends on it. Sizes come from the generated descriptor (with each
 * region's own size list), prices from `listPrice`. Null for bring-your-own
 * providers.
 */
export function providerPriceTable(id: BenchProviderId): PriceTable | null {
  if (!BENCH_PROVIDER_OVERLAY[id].billing.priced) return null;
  const g = GENERATED_PROVIDERS[id];
  const base: readonly SizeOpt[] = g.sizes;
  const regions: readonly RegionOpt[] = g.regions;
  const sizes = new Map<string, string>();
  for (const s of base) sizes.set(s.key, s.label);
  for (const r of regions)
    for (const s of r.sizes ?? []) if (!sizes.has(s.key)) sizes.set(s.key, s.label);
  const label = (l: string) => l.replace(/\s*\((default|default here)\)$/, '');
  const perLocation = id === 'hetzner';
  if (!perLocation) {
    return {
      locations: [null],
      rows: [...sizes].map(([size, l]) => ({
        size,
        label: label(l),
        prices: [listPrice(id, size, null)],
      })),
    };
  }
  const offered = (r: RegionOpt, size: string) => (r.sizes ?? base).some((s) => s.key === size);
  return {
    locations: regions.map((r) => r.key),
    rows: [...sizes].map(([size, l]) => ({
      size,
      label: label(l),
      prices: regions.map((r) => (offered(r, size) ? listPrice(id, size, r.key) : null)),
    })),
  };
}

/** A typical box: the provider's default size at its default location. */
export function typicalPrice(id: BenchProviderId): Price | null {
  if (!BENCH_PROVIDER_OVERLAY[id].billing.priced) return null;
  return listPrice(id, DEFAULT_SIZE[id] ?? null, null);
}
