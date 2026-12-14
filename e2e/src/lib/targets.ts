export type TargetId =
  | 'docker@mac'
  | 'docker@linux'
  | 'remote-docker'
  | 'daytona'
  | 'hetzner'
  | 'vercel'
  | 'e2b'
  | 'vz'
  | 'vz-omarchy'
  | 'vz-macos'
  | 'team@hetzner'
  | 'remote@hetzner';

export interface Target {
  id: TargetId;
  /** Short tag used in box names; cloud names have length limits. */
  slug: string;
  /** Provider name as `prepare --provider` / `ls` report it. */
  provider: string;
  /** The value passed to `--provider` on create (remote-docker carries the host alias). */
  providerArg: string;
  kind: 'docker' | 'cloud' | 'remote-docker';
  /** Where the runner executes; `linux` targets run on the Hetzner test VM. */
  host: 'mac' | 'linux';
  /** Concurrent boxes this target may hold (the Mac's Docker VM OOMs at ~3 build-heavy boxes). */
  maxBoxes: number;
  /**
   * Run only when named: `--targets all` leaves it out. For a target that deploys
   * its own infrastructure (a control box) and so costs a VPS per run.
   */
  optIn?: boolean;
  /** The only scenarios this target runs; absent means every scenario that applies. */
  scenarios?: string[];
  /** Provider capabilities this target does not have; the steps that need them skip. */
  lacks?: Array<'checkpoints' | 'dind'>;
}

/** SSH alias the e2e home's ~/.ssh/config gives the Linux test VM. */
export const LINUX_VM_ALIAS = 'e2e-linux';

export const TARGETS: Record<TargetId, Target> = {
  'docker@mac': {
    id: 'docker@mac',
    slug: 'dm',
    provider: 'docker',
    providerArg: 'docker',
    kind: 'docker',
    host: 'mac',
    maxBoxes: 2,
  },
  'docker@linux': {
    id: 'docker@linux',
    slug: 'dl',
    provider: 'docker',
    providerArg: 'docker',
    kind: 'docker',
    host: 'linux',
    maxBoxes: 3,
  },
  'remote-docker': {
    id: 'remote-docker',
    slug: 'rd',
    provider: 'remote-docker',
    providerArg: `docker:${LINUX_VM_ALIAS}`,
    kind: 'remote-docker',
    host: 'mac',
    maxBoxes: 2,
  },
  daytona: {
    id: 'daytona',
    slug: 'dt',
    provider: 'daytona',
    providerArg: 'daytona',
    kind: 'cloud',
    host: 'mac',
    maxBoxes: 3,
  },
  hetzner: {
    id: 'hetzner',
    slug: 'hz',
    provider: 'hetzner',
    providerArg: 'hetzner',
    kind: 'cloud',
    host: 'mac',
    maxBoxes: 3,
  },
  vercel: {
    id: 'vercel',
    slug: 'vc',
    provider: 'vercel',
    providerArg: 'vercel',
    kind: 'cloud',
    host: 'mac',
    maxBoxes: 3,
  },
  e2b: {
    id: 'e2b',
    slug: 'eb',
    provider: 'e2b',
    providerArg: 'e2b',
    kind: 'cloud',
    host: 'mac',
    maxBoxes: 3,
  },
  // Apple Virtualization guests on this Mac. CI runners cannot run them, so each one
  // skips on any host that is not an Apple silicon Mac (lib/vz.ts, vzHostSkip).
  vz: {
    id: 'vz',
    slug: 'vl',
    provider: 'vz',
    providerArg: 'vz',
    kind: 'cloud',
    host: 'mac',
    maxBoxes: 3,
    scenarios: ['s1', 's2', 's3', 's4', 's5', 's9', 's12'],
  },
  'vz-omarchy': {
    id: 'vz-omarchy',
    slug: 'vo',
    provider: 'vz-omarchy',
    providerArg: 'vz-omarchy',
    kind: 'cloud',
    host: 'mac',
    maxBoxes: 2,
    scenarios: ['s1', 's2', 's3', 's4', 's5', 's12'],
    lacks: ['checkpoints'],
  },
  // At most two macOS guests run at once on a Mac (VZ and Apple's licence), so the
  // budget is 2, less any macOS VM the user already runs (lib/vz.ts, macosBoxBudget).
  // No in-box docker, so S4 (postgres in docker) does not apply.
  'vz-macos': {
    id: 'vz-macos',
    slug: 'vm',
    provider: 'vz-macos',
    providerArg: 'vz-macos',
    kind: 'cloud',
    host: 'mac',
    maxBoxes: 2,
    scenarios: ['s1', 's2', 's3', 's5', 's12'],
    lacks: ['checkpoints', 'dind'],
  },
  // Two people on two machines against a control box the run deploys (S11): this
  // Mac and the Linux test VM, the boxes on hetzner. A VPS per run, so opt-in.
  'team@hetzner': {
    id: 'team@hetzner',
    slug: 'th',
    provider: 'hetzner',
    providerArg: 'hetzner',
    kind: 'cloud',
    host: 'mac',
    maxBoxes: 1,
    optIn: true,
    scenarios: ['s11'],
  },
  // The everyday flows (web and VNC URLs, git, lifecycle, checkpoints, download)
  // with the client on this Mac and the boxes built by a control box the run
  // deploys (S13). A VPS per run, so opt-in.
  'remote@hetzner': {
    id: 'remote@hetzner',
    slug: 'rh',
    provider: 'hetzner',
    providerArg: 'hetzner',
    kind: 'cloud',
    host: 'mac',
    maxBoxes: 3,
    optIn: true,
    scenarios: ['s13'],
  },
};

export const ALL_TARGETS = Object.keys(TARGETS) as TargetId[];

export function parseTargets(list: string): Target[] {
  const ids =
    list === 'all'
      ? ALL_TARGETS.filter((id) => !TARGETS[id].optIn)
      : list
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean);
  return ids.map((id) => {
    const t = TARGETS[id as TargetId];
    if (!t) throw new Error(`unknown target "${id}" (known: ${ALL_TARGETS.join(', ')})`);
    return t;
  });
}
