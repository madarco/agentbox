// What agent-box.sh/bench says about each provider on its page
// (/bench/<provider>, docs/bench-lab-plan.md Phase 5). For a built-in: the facts
// the code declares, generated from `PROVIDERS` into bench-providers.generated.ts.
// For a community plugin (islo, sprites, tenki): the same facts kept by hand from
// the plugin's published package, since none declares a descriptor. Plus, for
// both, a hand-kept overlay for what the code does not declare. Every overlaid value
// carries its source, which the page prints beside it. Update the overlay (and
// its sources) when a provider changes; rerun `pnpm gen:bench-providers` when
// `PROVIDERS` changes (a config test fails until you do).

import { GENERATED_PROVIDERS } from './bench-providers.generated.js';
import { BENCH_PLUGIN_PROVIDERS } from './bench.js';
import { DEFAULT_SIZE, listPrice, type Price } from './bench-prices.js';

export { GENERATED_PROVIDERS };

interface SizeOpt {
  readonly key: string;
  readonly label: string;
}
interface RegionOpt {
  readonly key: string;
  readonly label: string;
  readonly sizes?: readonly SizeOpt[];
}

/** What a provider's code says about it: the shape of a generated entry. */
export interface ProviderFacts {
  readonly label: string;
  readonly kind: 'local' | 'cloud';
  readonly capabilities: {
    readonly checkpoints: boolean;
    readonly checkpointReboots: boolean;
    readonly ssh: boolean;
    readonly dind: boolean;
    readonly vnc: boolean;
    /** Null where the plugin does not say what its pause keeps. */
    readonly pauseSemantics: 'freeze' | 'stop' | null;
    readonly timeoutModel: 'absolute' | 'inactivity' | null;
    readonly inbound: boolean;
  };
  readonly sizes: readonly SizeOpt[];
  /** A free-form size grammar beside `sizes`, when the provider takes any. */
  readonly sizeHint?: string;
  readonly regions: readonly RegionOpt[];
  readonly sizeAppliesAt: 'create' | 'bake';
}

/** A community provider plugin: its npm package, where its facts come from. */
export interface PluginInfo {
  package: string;
  url: string;
  version: string;
}

/** The plugins with a page: the ones the submission schema knows by name. */
export const BENCH_PLUGIN_IDS = BENCH_PLUGIN_PROVIDERS;
type PluginId = (typeof BENCH_PLUGIN_IDS)[number];

const isPluginId = (id: string): id is PluginId => Object.hasOwn(PLUGIN_PROVIDERS, id);

export type BenchProviderId = keyof typeof GENERATED_PROVIDERS | PluginId;

/** The providers with a page, in the order the pages list them: built-ins, then plugins. */
export const BENCH_PROVIDER_IDS: readonly BenchProviderId[] = [
  'docker',
  'remote-docker',
  'hetzner',
  'digitalocean',
  'daytona',
  'e2b',
  'vercel',
  'vz',
  'vz-macos',
  'vz-omarchy',
  ...BENCH_PLUGIN_IDS,
];

export const isBenchProviderId = (v: string): v is BenchProviderId =>
  (BENCH_PROVIDER_IDS as readonly string[]).includes(v);

/** False where a box has no list price: bring-your-own machines, and plugins with no public rates. */
export const providerPriced = (p: string): boolean =>
  isBenchProviderId(p) ? BENCH_PROVIDER_OVERLAY[p].billing.priced : true;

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

const npm = (pkg: string, anchor?: string): FactSource => ({
  label: `npm: ${pkg}`,
  url: `https://www.npmjs.com/package/${pkg}${anchor ? `#${anchor}` : ''}`,
});

/**
 * The plugins' code facts, read from each published package (the version
 * below): their backend and README. Update with the plugin.
 */
export const PLUGIN_PROVIDERS: Record<PluginId, ProviderFacts & { plugin: PluginInfo }> = {
  islo: {
    label: 'islo (community plugin)',
    kind: 'cloud',
    // No checkpoint capture, no SSH (an exec API), no dockerd and no VNC stack in
    // its slim image; pause is islo's own, and it says nothing of what survives.
    capabilities: {
      checkpoints: false,
      checkpointReboots: false,
      ssh: false,
      dind: false,
      vnc: false,
      pauseSemantics: null,
      timeoutModel: null,
      inbound: false,
    },
    sizes: [{ key: '2-4-20', label: '2 vCPU / 4 GB / 20 GB disk (default)' }],
    sizeHint: 'cpu-memory-disk in GB, set per create',
    regions: [],
    sizeAppliesAt: 'create',
    plugin: {
      package: 'agentbox-provider-islo',
      url: 'https://www.npmjs.com/package/agentbox-provider-islo',
      version: '0.1.0',
    },
  },
  sprites: {
    label: 'Sprites (community plugin)',
    kind: 'cloud',
    // Checkpoints restore the same Sprite only, so none can seed a new box.
    capabilities: {
      checkpoints: false,
      checkpointReboots: false,
      ssh: false,
      dind: false,
      vnc: false,
      pauseSemantics: 'stop',
      timeoutModel: 'inactivity',
      inbound: false,
    },
    sizes: [],
    regions: [],
    sizeAppliesAt: 'create',
    plugin: {
      package: 'agentbox-provider-sprites',
      url: 'https://www.npmjs.com/package/agentbox-provider-sprites',
      version: '0.1.1',
    },
  },
  tenki: {
    label: 'Tenki / Luxor Sandbox (community plugin)',
    kind: 'cloud',
    capabilities: {
      checkpoints: true,
      checkpointReboots: false,
      ssh: true,
      dind: true,
      vnc: true,
      pauseSemantics: 'freeze',
      timeoutModel: null,
      inbound: false,
    },
    sizes: [{ key: '2-4-8', label: '2 vCPU / 4 GB / 8 GB disk (default)' }],
    sizeHint: 'cpu-memory[-disk] in GB, e.g. 4-8-20',
    regions: [],
    sizeAppliesAt: 'create',
    plugin: {
      package: '@tenkicloud/agentbox-provider',
      url: 'https://www.npmjs.com/package/@tenkicloud/agentbox-provider',
      version: '0.3.1',
    },
  },
};

/** A provider's code facts: generated for a built-in, kept by hand for a plugin. */
export function providerFacts(id: BenchProviderId): ProviderFacts {
  return isPluginId(id)
    ? PLUGIN_PROVIDERS[id]
    : GENERATED_PROVIDERS[id as keyof typeof GENERATED_PROVIDERS];
}

export const pluginOf = (id: string): PluginInfo | null =>
  isPluginId(id) ? PLUGIN_PROVIDERS[id].plugin : null;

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
  vz: {
    name: 'Apple VZ',
    tagline: 'A local Linux VM per box, on your own Apple silicon Mac.',
    description: [
      "Apple VZ runs each box as an Ubuntu VM on your own Mac, through Apple's Virtualization framework. Each box has its own kernel, full root and Docker inside, and nothing leaves the machine.",
      'AgentBox bakes a base disk once with agentbox prepare and clones it per box with an APFS copy-on-write clone, then seeds the workspace from a git bundle the way it does for the clouds. All traffic goes over one SSH connection per box.',
    ],
    facts: {
      bake: {
        value: 'Base disk baked once by agentbox prepare (no Dockerfile)',
        source: docs('vz', 'how-it-works'),
      },
      preview: {
        value: 'SSH port forward to https://<box>.localhost, on your machine only',
        source: docs('vz', 'how-it-works'),
      },
      ports: { value: 'Any, over SSH', source: docs('vz', 'how-it-works') },
      session: { value: 'None', source: docs('vz') },
      storage: {
        value: 'A sparse disk file on your Mac, kept across stop and start',
        source: docs('vz', 'how-it-works'),
      },
      root: { value: 'Full root', source: docs('vz', 'how-it-works') },
    },
    billing: { model: OWN_MACHINE, priced: false, source: docs('vz') },
  },
  'vz-macos': {
    name: 'Apple VZ macOS',
    tagline: 'A local macOS VM per box, on your own Apple silicon Mac.',
    description: [
      "Apple VZ macOS runs each box as a macOS VM on your own Mac, through Apple's Virtualization framework. macOS allows two macOS VMs running at once, and only on your own Mac.",
      "AgentBox installs macOS from Apple's restore image once with agentbox prepare and clones the result per box with an APFS copy-on-write clone. All traffic goes over one SSH connection per box.",
    ],
    facts: {
      bake: {
        value: "Base installed once from Apple's restore image by agentbox prepare",
        source: docs('vz', 'macos-boxes-vz-macos'),
      },
      preview: {
        value: 'SSH port forward on your machine only',
        source: docs('vz', 'macos-boxes-vz-macos'),
      },
      ports: { value: 'Any, over SSH', source: docs('vz', 'macos-boxes-vz-macos') },
      session: { value: 'None', source: docs('vz', 'macos-boxes-vz-macos') },
      storage: {
        value: 'A sparse disk file on your Mac, kept across stop and start',
        source: docs('vz', 'macos-boxes-vz-macos'),
      },
      root: {
        value: 'Admin user with passwordless sudo',
        source: docs('vz', 'macos-boxes-vz-macos'),
      },
    },
    billing: { model: OWN_MACHINE, priced: false, source: docs('vz', 'macos-boxes-vz-macos') },
  },
  'vz-omarchy': {
    name: 'Omarchy on Apple VZ',
    tagline: 'A local Omarchy desktop VM per box, on your own Apple silicon Mac.',
    description: [
      "Omarchy on Apple VZ runs each box as an Omarchy VM (Arch Linux with the Hyprland desktop) on your own Mac, through Apple's Virtualization framework. Each box has its own kernel, full root, Docker inside and a desktop you can open in a native window or over VNC.",
      'AgentBox installs Omarchy once from its pinned ISO with agentbox prepare and clones that disk per box with an APFS copy-on-write clone, then seeds the workspace from a git bundle. All traffic goes over one SSH connection per box.',
    ],
    facts: {
      bake: {
        value: 'Omarchy installed once from its ISO by agentbox prepare (no Dockerfile)',
        source: docs('vz', 'omarchy-boxes'),
      },
      preview: {
        value: 'SSH port forward to https://<box>.localhost, on your machine only',
        source: docs('vz', 'how-it-works'),
      },
      ports: { value: 'Any, over SSH', source: docs('vz', 'how-it-works') },
      session: { value: 'None', source: docs('vz') },
      storage: {
        value: 'A sparse disk file on your Mac, encrypted with LUKS, kept across stop and start',
        source: docs('vz', 'omarchy-boxes'),
      },
      root: { value: 'Full root', source: docs('vz', 'omarchy-boxes') },
    },
    billing: { model: OWN_MACHINE, priced: false, source: docs('vz', 'omarchy-boxes') },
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
  islo: {
    name: 'islo',
    tagline: 'An islo.dev microVM per box, through a community plugin.',
    description: [
      "islo runs each box as a microVM on islo.dev. AgentBox reaches it through agentbox-provider-islo, a community plugin built on the AgentBox provider SDK and islo's own SDK, so a box goes through the same lifecycle as on the built-in clouds.",
      "There is no bake step yet. The plugin boots a slim runtime image without the desktop stack, chosen with ISLO_IMAGE, and sizes each box when it is created, 2 vCPU, 4 GB and 20 GB of disk by default. Commands run through islo's exec API, not SSH.",
    ],
    facts: {
      bake: {
        value: 'A slim runtime image set with ISLO_IMAGE, no prepare step yet',
        source: npm('agentbox-provider-islo', 'agentbox-runtime-image'),
      },
      preview: {
        value: 'Public HTTPS share URL per port',
        source: npm('agentbox-provider-islo', 'capabilities'),
      },
      ports: { value: 'Any', source: npm('agentbox-provider-islo', 'capabilities') },
      session: { value: 'Not documented', source: npm('agentbox-provider-islo') },
      storage: {
        value: 'Kept across pause; a busy paused box can take minutes to resume',
        source: npm('agentbox-provider-islo', 'platform-behavior'),
      },
      root: {
        value: 'sudo, the image needs a vscode user with it',
        source: npm('agentbox-provider-islo', 'agentbox-runtime-image'),
      },
    },
    billing: {
      model: 'islo publishes no per-hour rates, so a box has no list price here.',
      priced: false,
      source: { label: 'islo.dev', url: 'https://islo.dev' },
    },
  },
  sprites: {
    name: 'Sprites',
    tagline: 'A persistent Sprite per box on Fly.io, through a community plugin.',
    description: [
      'Sprites are persistent, hardware-isolated Linux environments run by Fly.io. AgentBox reaches them through agentbox-provider-sprites, a community plugin that drives the sprite CLI, so the CLI has to be installed and logged in on your machine.',
      'Each box is one Sprite with the resources Sprites give every environment, 8 vCPU, memory managed by the platform and 100 GB of storage, so there is no size to pick. There is no bake step: the plugin installs the AgentBox runtime into each new Sprite. A paused box hibernates and keeps its files.',
    ],
    facts: {
      bake: {
        value: 'None, the runtime is installed into each new Sprite',
        source: npm('agentbox-provider-sprites', 'use'),
      },
      preview: {
        value: 'sprites.app URL, signed in to your Sprites organization',
        source: npm('agentbox-provider-sprites', 'how-it-maps-to-sprites'),
      },
      ports: { value: 'Any, over a private proxy', source: npm('agentbox-provider-sprites') },
      session: {
        value: 'Hibernates when idle, wakes on the next command',
        source: npm('agentbox-provider-sprites', 'how-it-maps-to-sprites'),
      },
      storage: {
        value: '100 GB, kept while the Sprite hibernates',
        source: npm('agentbox-provider-sprites', 'platform-resources'),
      },
      root: { value: 'Yes', source: { label: 'Sprites', url: 'https://sprites.dev' } },
    },
    billing: {
      model:
        'CPU time as measured, $0.0385 per CPU-hour, and memory at $0.021875 per GB-hour, only while the Sprite runs; storage is billed apart. A box has no fixed hourly price, since the CPU bill follows use and the platform sizes memory.',
      priced: false,
      source: { label: 'Sprites pricing', url: 'https://fly.io/sprites' },
    },
  },
  tenki: {
    name: 'Tenki',
    tagline: 'A Luxor Sandbox VM per box, through a community plugin.',
    description: [
      'Tenki, now Luxor Sandbox from Luxor AI, runs each box as a VM with its own kernel. AgentBox reaches it through a community plugin published as @tenkicloud/agentbox-provider, which answers to both the tenki and luxor provider names.',
      'agentbox prepare bakes a base snapshot in your Luxor workspace once, and every box boots from it with the size you ask for. You attach over SSH, Docker runs in the box, and pausing keeps the running processes.',
    ],
    facts: {
      bake: {
        value: 'Snapshot baked once by agentbox prepare',
        source: npm('@tenkicloud/agentbox-provider', 'basic-usage'),
      },
      preview: {
        value: 'Public HTTPS URL per port, signed URLs for private ones',
        source: npm('@tenkicloud/agentbox-provider', 'what-you-get'),
      },
      ports: { value: 'Any', source: npm('@tenkicloud/agentbox-provider', 'what-you-get') },
      session: {
        value: '45 minutes by default, extended while you use the box',
        source: npm('@tenkicloud/agentbox-provider', 'resource-configuration'),
      },
      storage: {
        value: 'Kept across pause; checkpoints can seed new boxes',
        source: npm('@tenkicloud/agentbox-provider', 'what-you-get'),
      },
      root: { value: 'sudo', source: npm('@tenkicloud/agentbox-provider') },
    },
    billing: {
      model:
        'Per second while the VM runs, for vCPU, memory and disk past the first 5 GiB, the same rates as Daytona.',
      priced: true,
      source: { label: 'Luxor Sandbox pricing', url: 'https://luxor.ai/docs/sandbox/pricing' },
    },
  },
};

export type BenchProviderInfo = ProviderFacts &
  BenchProviderOverlay & { id: BenchProviderId; plugin: PluginInfo | null };

export function benchProvider(id: BenchProviderId): BenchProviderInfo {
  return { ...providerFacts(id), ...BENCH_PROVIDER_OVERLAY[id], id, plugin: pluginOf(id) };
}

export const benchProviderName = (p: string): string =>
  isBenchProviderId(p) ? BENCH_PROVIDER_OVERLAY[p].name : p;

// ── prices ──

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
  const g = providerFacts(id);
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
