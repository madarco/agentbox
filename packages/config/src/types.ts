/**
 * Layered user config. The same shape is accepted at three layers:
 *   - global   ~/.agentbox/config.yaml
 *   - project  ~/.agentbox/projects/<hash>/config.yaml
 *   - workspace  defaults: block in ./agentbox.yaml
 *
 * Plus a CLI-flag layer at runtime. Precedence (highest wins):
 *   cli > workspace > project > global > built-in defaults.
 */

import { AGENT_KINDS, type AgentConfigKind, type AgentConfigSetting } from './agents.js';
import { pluginAgentSettings } from './agent-plugins.js';
import { PROVIDERS, PROVIDER_NAMES, perProviderConfigKey, type ProviderKind } from './providers.js';

export type IdeFlavor = 'vscode' | 'cursor' | 'auto';
export type EngineKind = 'orbstack' | 'docker-desktop' | 'other' | 'auto';
export type BrowserKind = 'agent-browser' | 'playwright' | 'both';
/** Sandbox backend new boxes are created on. Defined in `providers.ts` (the single source of truth) and re-exported here for back-compat. */
export type { ProviderKind };
/**
 * One agent's resolved settings — its own config block with the declared
 * defaults applied. See `AgentSettingSpec` in `@agentbox/core`: the keys are
 * whatever the AGENT declared, so this layer never knows what they mean.
 */
export type AgentSettings = Readonly<Record<string, string | boolean>>;

/**
 * One agent's config block, as the user may write it.
 *
 * The index signature is what makes an agent's own settings addressable without
 * a hand edit here: `claude.install`, `claude.tui` and whatever an installed
 * agent package declares all land under it. It is not a hole in validation —
 * the parser rejects any leaf absent from `KEY_REGISTRY`, which is generated
 * from the declarations. Named leaves stay spelled out because they exist for
 * EVERY agent and callers read them directly.
 */
export interface AgentConfigBlock {
  sessionName?: string;
  dangerouslySkipPermissions?: boolean;
  [setting: string]: string | boolean | undefined;
}

/** The same block after defaults are applied. */
export interface EffectiveAgentBlock {
  sessionName: string;
  dangerouslySkipPermissions?: boolean;
  [setting: string]: string | boolean | undefined;
}
/**
 * How a box's `git push` reaches GitHub:
 * - `relay` — the box asks the host relay to push with the HOST's credentials
 *   (they never enter the box). Docker boxes always use this; for a cloud box it
 *   runs through the host relay's cloud poller (git-bundle pull-back).
 * - `lease` — the relay/plane leases a short-lived GitHub-App token and the box
 *   pushes directly with it (keeps working with the laptop off). Needs a
 *   reachable relay/plane with a GitHub App configured.
 * - `direct` — the box holds a COPY of your git credentials (token + SSH key)
 *   and pushes/pulls/signs entirely on its own, so it keeps working with the
 *   laptop off and needs no hub. Selected via `--with-credentials`, which copies
 *   the credentials in behind a confirmation prompt. Dangerous: the credentials
 *   live inside the box and in any snapshot/checkpoint of it. Cloud boxes only.
 *   REFUSED when a control box is configured (`relay.controlPlaneUrl`): leasing
 *   already gives the box laptop-off push without the credential copy, so the
 *   copy is pure downside there. It stays available only without a control box.
 * - `auto` (default) — lease when a control plane is configured for the box
 *   (`relay.controlPlaneUrl`), else relay. Today's behavior.
 * Docker boxes ignore this (always `relay` — they bind-mount the host `.git`).
 */
/** `accounts.onLimit`: what the hub does when a box's account hits its limit (hub settings 3c). */
export type AccountsOnLimit = 'ask' | 'switch';

/** `llm.proxy`: how a box's LLM traffic leaves (Phase 7 ships `forward`). */
export type LlmProxyMode = 'off' | 'forward';

export type GitPushMode = 'auto' | 'relay' | 'lease' | 'direct';
/**
 * Which git credential a deployed hub (control box) uses on your behalf.
 *
 * - `gh` (default) — the hub holds a GitHub token (taken from your own `gh`
 *   login at `hub setup`) and does the git work itself: boxes ask it to push via
 *   the relay's bundle path and never receive a credential at all. Nothing has to
 *   be installed or approved on the GitHub side, so it works on repos you only
 *   collaborate on and in orgs where you can't install an App.
 * - `app` — the hub holds a GitHub App private key and leases a 1-hour,
 *   single-repo installation token to each box on every push. Tighter (the token
 *   is narrow and short-lived) but it requires the repo OWNER to install the App,
 *   which in most work orgs is an admin decision.
 *
 * This is deploy intent: it selects what `hub setup` / `hub deploy` provisions,
 * and which push mode a cloud box is given. It cannot reconfigure a hub that is
 * already running — change it there and redeploy, or set the token on the hub.
 */
export type HubGitAuthMode = 'gh' | 'app';
/**
 * How this machine relates to a hub, and specifically whether the local docker
 * engine is offered here.
 *
 * - `auto` (default) — docker / remote-docker are available when there is no
 *   control box, and gated OFF once one is configured (`relay.controlPlaneUrl`):
 *   a docker box built on the laptop can't run with the laptop off, which is the
 *   whole reason a control box exists, so the pickers, `doctor`, `prepare`,
 *   `create` and `ls` stop offering it and route the fleet through the hub.
 * - `thin` — force the gated behavior even without a configured control box (for
 *   a machine driven purely as a thin `/api/v1` client, e.g. via `--url`).
 * - `local` — keep docker on regardless of a control box. This is the escape
 *   hatch every "docker is hidden here" message names.
 */
export type HubMode = 'auto' | 'thin' | 'local';
/** Where `agentbox claude|codex|opencode` opens the attached session when the host
 *  shell is running inside tmux, cmux, Herdr, or iTerm2. `same` keeps today's inline behavior. */
export type AttachOpenIn = 'split' | 'window' | 'tab' | 'same';

/** `box.openLinksIn`: where a box's link opens when nobody picks. */
export const OPEN_LINKS_IN = ['host', 'box', 'ask'] as const;
export type OpenLinksIn = (typeof OPEN_LINKS_IN)[number];
/** Where a background `-i` (queued) run opens the box once the worker has created
 *  it. `none` (default) opens nothing — the historical behavior. The open is
 *  driven by the host relay's queue worker when the box becomes ready, not at
 *  submit time, so there is no `same` (inline) mode here. */
export type QueueOpenIn = 'none' | 'split' | 'window' | 'tab';

/**
 * Which carrier a hub-run manager session runs on. `auto` prefers the AgentBox
 * pty host — the client terminal then owns scrollback, mouse, selection and the
 * modified Enter — and falls back to tmux where the optional node-pty prebuild
 * is missing.
 */
export type ManagerCarrierMode = 'auto' | 'pty' | 'tmux';
/**
 * `leased`: a session a client holds a lease on is stopped once that client
 * stays gone past the grace window (quitting the tray ends its terminals; an
 * update that relaunches inside the window keeps them). `persistent`: only an
 * explicit stop ends a session.
 */
export type ManagerLifetime = 'leased' | 'persistent';
/** Whose size a session takes when several clients are attached. */
export type ManagerWindowSize = 'latest' | 'smallest' | 'largest';

export interface UserConfig {
  /**
   * Config-file shape version. Stamped to `1` on first write so future
   * migrations (e.g. a renamed key, a leaf-shape change) have a stable
   * read-time discriminator. No behavioural effect yet — placeholder for
   * later. Loader strips it before merge so it never leaks into
   * `EffectiveConfig`.
   */
  schema?: number;
  box?: {
    /**
     * Which backend new boxes go to. Always a bare provider NAME here: the
     * host-qualified `docker:<alias>` spec is an *input* form only — the parser
     * desugars it into `provider` + `remoteDockerHost` (see `desugarProviderSpec`
     * in `parse.ts`), so nothing downstream has to re-split a config value.
     */
    provider?: ProviderKind;
    hostSnapshot?: boolean;
    defaultCheckpoint?: string;
    /** Per-provider override of `defaultCheckpoint`. Resolved before falling back to the global. */
    defaultCheckpointDocker?: string;
    defaultCheckpointDaytona?: string;
    defaultCheckpointHetzner?: string;
    defaultCheckpointVercel?: string;
    defaultCheckpointE2b?: string;
    defaultCheckpointDigitalocean?: string;
    defaultCheckpointRemoteDocker?: string;
    defaultCheckpointVz?: string;
    defaultCheckpointVzMacos?: string;
    defaultCheckpointVzOmarchy?: string;
    /**
     * Generic VM-size fallback for cloud providers. Provider-interpreted:
     * Hetzner = server type string (e.g. `cx33`); Daytona = `cpu-memory-disk`
     * GB spec (e.g. `4-8-20`); Vercel = vCPU count (`1`/`2`/`4`/`8`);
     * E2B = `cpu-memory` GB spec (e.g. `4-8`), applied at `prepare` time.
     * Per-provider `size{Provider}` wins over this. Docker ignores it (it uses
     * `memory`/`cpus`/`disk`).
     */
    size?: string;
    sizeDocker?: string;
    sizeDaytona?: string;
    sizeHetzner?: string;
    sizeVercel?: string;
    sizeE2b?: string;
    sizeDigitalocean?: string;
    sizeRemoteDocker?: string;
    sizeVz?: string;
    sizeVzMacos?: string;
    sizeVzOmarchy?: string;
    withPlaywright?: boolean;
    withEnv?: boolean;
    carryAll?: boolean;
    resyncOnStart?: boolean;
    vnc?: boolean;
    autoApproveHostActions?: boolean;
    autoApproveSafeHostActions?: boolean;
    openLinksIn?: OpenLinksIn;
    persistent?: boolean;
    isolateClaudeConfig?: boolean;
    isolateCodexConfig?: boolean;
    isolateOpencodeConfig?: boolean;
    isolatePiConfig?: boolean;
    isolateExampleConfig?: boolean;
    image?: string;
    /**
     * Per-provider override of `image`. Written by `agentbox prepare
     * --provider <name>` so a daytona prepare can't poison a hetzner create.
     * Resolved before falling back to the generic.
     */
    imageDocker?: string;
    imageDaytona?: string;
    imageHetzner?: string;
    imageVercel?: string;
    imageE2b?: string;
    imageDigitalocean?: string;
    imageRemoteDocker?: string;
    imageVz?: string;
    imageVzMacos?: string;
    imageVzOmarchy?: string;
    imageRegistry?: string;
    dockerCacheShared?: boolean;
    memory?: number;
    cpus?: number;
    pidsLimit?: number;
    disk?: string;
    bundleDepth?: number;
    daytonaClass?: string;
    daytonaRegion?: string;
    daytonaTimeoutMs?: number;
    daytonaVmBaseImage?: string;
    hetznerLocation?: string;
    vzMacosXcode?: string;
    digitaloceanRegion?: string;
    digitaloceanProject?: string;
    remoteDockerHost?: string;
    vercelTimeoutMs?: number;
    vercelNetworkPolicy?: string;
    e2bTimeoutMs?: number;
    cpMaxBytes?: number;
    credentialSync?: boolean;
    inbound?: string;
    swap?: string;
  };
  checkpoint?: {
    maxLayers?: number;
  };
  claude?: AgentConfigBlock;
  codex?: AgentConfigBlock;
  opencode?: AgentConfigBlock;
  pi?: AgentConfigBlock;
  openclaw?: AgentConfigBlock;
  example?: AgentConfigBlock;
  attach?: {
    openIn?: AttachOpenIn;
    cmuxStatus?: boolean;
    herdrStatus?: boolean;
  };
  manager?: {
    carrier?: ManagerCarrierMode;
    lifetime?: ManagerLifetime;
    leaseGraceSeconds?: number;
    scrollbackBytes?: number;
    windowSize?: ManagerWindowSize;
    submitDelayMs?: number;
    detachKey?: string;
  };
  code?: {
    ide?: IdeFlavor;
    wait?: boolean;
    timeoutMs?: number;
    autoTerminals?: boolean;
  };
  shell?: {
    user?: string;
    login?: boolean;
    tmux?: boolean;
  };
  ssh?: {
    autoConfig?: boolean;
  };
  engine?: {
    kind?: EngineKind;
  };
  browser?: {
    default?: BrowserKind;
  };
  relay?: {
    port?: number;
    /**
     * Public HTTPS URL of a deployed control plane (the hosted Next.js +
     * Postgres app). When set, newly created cloud boxes point at it for their
     * centralized concerns — git-token leasing, permission state, the box
     * registry/events — and push to GitHub directly with a leased token, so
     * they keep working with the laptop off. Empty/unset = laptop-local relay
     * (the default). Set via `agentbox hub set-url`.
     */
    controlPlaneUrl?: string;
    /**
     * Per-request body cap (bytes) for custody PUTs. Defaults to 32 MiB.
     * Custody carries a project's untracked-files seed tarball, which the
     * relay's 1 MiB control-plane body cap is far too small for; this is scoped
     * to custody so every other route keeps that cap.
     *
     * Two sides enforce it independently: on a PC this governs how large a seed
     * blob the client will try to upload, while a **control box** enforces its
     * own cap from `AGENTBOX_CUSTODY_MAX_BODY_BYTES`. Raising only this one lets
     * the client offer a blob the control box then refuses — the push drops that
     * blob and continues, so raise both to actually admit a bigger seed.
     */
    custodyMaxBodyBytes?: number;
    /**
     * Cap for the streaming custody blob surface (`/admin/custody-blob/*`),
     * which carries the objects too big for the JSON API — a project's `carry:`
     * material above all. Defaults to 100 MiB to match `box.cpMaxBytes`, so an
     * entry the carry gate accepted can actually be stored.
     *
     * Same two-sided rule as `custodyMaxBodyBytes`: a control box enforces its
     * own via `AGENTBOX_CUSTODY_MAX_BLOB_BYTES`, so raise both.
     */
    custodyMaxBlobBytes?: number;
    /**
     * How long a control box waits for the user's machine to pick up a host
     * action that only that machine can run (`cp` between box and host), before
     * it treats the machine as offline. Also the silence after which a machine
     * that took an action is presumed gone, so the box is never left hanging.
     */
    hostReachTimeoutMs?: number;
  };
  git?: {
    pushMode?: GitPushMode;
    /**
     * A hub's default committer identity for the boxes it builds with no PC
     * behind them (a web-UI or tray create). Read from the hub's GLOBAL config.
     */
    identity?: {
      name?: string;
      email?: string;
    };
  };
  /** Named LLM accounts (docs/hub-settings-plan.md, Phase 3c). */
  accounts?: {
    onLimit?: AccountsOnLimit;
  };
  /** The hub egress proxy (docs/llm-accounts-plan.md, Phase 7). */
  llm?: {
    proxy?: LlmProxyMode;
    proxyPort?: number;
    proxyUrl?: string;
  };
  hub?: {
    gitAuth?: HubGitAuthMode;
    mode?: HubMode;
    /** One-time sign-in links minted on the hub's host (a testing aid; default false). */
    signInLinks?: boolean;
    /** When `signInLinks` was last written (ISO): links minted before it are refused. */
    signInLinksSince?: string;
  };
  vnc?: {
    containerPort?: number;
  };
  portless?: {
    enabled?: boolean;
    stateDir?: string;
  };
  autopause?: {
    enabled?: boolean;
    maxRunningBoxes?: number;
    idleMinutes?: number;
  };
  queue?: {
    enabled?: boolean;
    maxConcurrent?: number;
    maxWorking?: number;
    idleGraceSeconds?: number;
    openIn?: QueueOpenIn;
  };
  cloud?: {
    useCurrentBranch?: boolean;
    viaHub?: boolean;
  };
  maintenance?: {
    pruneProjectConfigs?: boolean;
    pruneProjectConfigsEvery?: number;
  };
  history?: {
    /** Ship this project's box agent transcripts to the hub (default true). */
    capture?: boolean;
    /** Days the hub keeps a session's transcript after its last activity (default 90). */
    retentionDays?: number;
    /**
     * Ship this PC's own (non-box) agent sessions to the hub (default false).
     * Global: the opt-in toggle. Project: allow (true) / deny (false), winning
     * over the global value.
     */
    hostSessions?: boolean;
    /**
     * Write box claude sessions from the hub into this PC's
     * `~/.claude/projects/<project>/` (default true), so `claude --resume`
     * finds them. Global, or per project.
     */
    materialize?: boolean;
    /**
     * With a remote control box configured, push this PC's usage metrics (active
     * intervals, token and shipped totals, ids only, never transcripts) to it so its
     * Usage page counts this PC's local boxes and sessions (default true).
     */
    contributeUsage?: boolean;
  };
  perf?: {
    /** Days the hub keeps a box's per-minute resource buckets (default 7). */
    retentionDays?: number;
  };
  update?: {
    /**
     * Daily background check for a newer published CLI (npm registry) and
     * tray app (release sha sidecar), plus the "newer version available"
     * nudge it feeds. At most one network probe per 24h; `false` disables
     * both the probe and the nudge.
     */
    check?: boolean;
    /**
     * Release channel. `auto` (default) follows the installed build — a
     * `-nightly.` version means nightly. `nightly` pins membership so it
     * survives a stable version being installed from the nightly channel;
     * `stable` is the opt-out. See docs/nightly-channel-plan.md.
     */
    channel?: 'auto' | 'stable' | 'nightly';
    /**
     * npm registry base URL for resolving provider-plugin updates. Defaults to
     * the public registry; set it for a mirror or a private registry.
     */
    registry?: string;
  };
  tools?: {
    gh?: {
      enabled?: boolean;
    };
    request?: {
      enabled?: boolean;
    };
  };
  skills?: {
    /**
     * Largest skill (total bytes of its files) `agentbox skills` and the
     * automatic first seed will upload to the hub's library.
     */
    maxSkillBytes?: number;
    /**
     * Whether create (without attach), a queued `-i` run and `agentbox queue
     * list` print one line naming the skills not in sync with the hub.
     */
    notice?: boolean;
  };
  share?: {
    /** Where the hub posts a usage share (`agentbox usage share`, the Usage page's Share). */
    endpoint?: string;
  };
  bench?: {
    /**
     * Send this hub's daily anonymous benchmark aggregates to agent-box.sh/bench
     * (default `off`). Read by the hub from the global config of its machine.
     */
    share?: 'off' | 'on';
    /** Where the hub posts them; for testing against a local or preview site. */
    endpoint?: string;
    /** Lab benchmark runs (docs/bench-lab-plan.md): read by the hub from its global config. */
    lab?: {
      /** A preset (`smoke`, `standard`, `full`) or comma-separated `provider[:size][@location]` cells. */
      matrix?: string;
      /** Boxes a run measures at once. */
      concurrency?: number;
      /** Boxes of one provider a run measures at once. */
      perProvider?: number;
      /** Days the hub keeps lab runs and their results. */
      retentionDays?: number;
      /** When the hub runs the lab on its own: `off`, `daily` or `monthly`. */
      schedule?: 'off' | 'daily' | 'monthly';
      /** The UTC hour (0-23) a scheduled run starts. */
      at?: number;
      /** Where the hub posts its lab runs (testing: a local site's `/api/bench/lab`). */
      endpoint?: string;
      /** Which cells the presets give this hub: `auto` (detected), `server` (clouds) or `local` (docker + plugins). */
      role?: 'auto' | 'server' | 'local';
    };
  };
}

/**
 * Required-everywhere variant returned as the merged effective config. Each
 * leaf is filled from BUILT_IN_DEFAULTS when no layer set it.
 *
 * `box.hostSnapshot` and `portless.enabled` are intentionally
 * `boolean | undefined` (unprompted): the default is "ask the user", expressed
 * as undefined.
 */
export interface EffectiveConfig {
  box: {
    /** A bare provider name — a `docker:<alias>` input is already split (see `UserConfig`). */
    provider: ProviderKind;
    hostSnapshot: boolean | undefined;
    defaultCheckpoint: string;
    defaultCheckpointDocker: string;
    defaultCheckpointDaytona: string;
    defaultCheckpointHetzner: string;
    defaultCheckpointVercel: string;
    defaultCheckpointE2b: string;
    defaultCheckpointDigitalocean: string;
    defaultCheckpointRemoteDocker: string;
    defaultCheckpointVz: string;
    defaultCheckpointVzMacos: string;
    defaultCheckpointVzOmarchy: string;
    size: string;
    sizeDocker: string;
    sizeDaytona: string;
    sizeHetzner: string;
    sizeVercel: string;
    sizeE2b: string;
    sizeDigitalocean: string;
    sizeRemoteDocker: string;
    sizeVz: string;
    sizeVzMacos: string;
    sizeVzOmarchy: string;
    withPlaywright: boolean;
    withEnv: boolean;
    carryAll: boolean;
    resyncOnStart: boolean;
    vnc: boolean;
    autoApproveHostActions: boolean;
    autoApproveSafeHostActions: boolean;
    openLinksIn: OpenLinksIn;
    persistent: boolean;
    isolateClaudeConfig: boolean;
    isolateCodexConfig: boolean;
    isolateOpencodeConfig: boolean;
    isolatePiConfig: boolean;
    isolateExampleConfig: boolean;
    image: string;
    imageDocker: string;
    imageDaytona: string;
    imageHetzner: string;
    imageVercel: string;
    imageE2b: string;
    imageDigitalocean: string;
    imageRemoteDocker: string;
    imageVz: string;
    imageVzMacos: string;
    imageVzOmarchy: string;
    imageRegistry: string;
    dockerCacheShared: boolean;
    memory: number;
    cpus: number;
    pidsLimit: number;
    disk: string;
    bundleDepth: number | undefined;
    daytonaClass: string;
    daytonaRegion: string;
    daytonaTimeoutMs: number;
    daytonaVmBaseImage: string;
    hetznerLocation: string;
    vzMacosXcode: string;
    digitaloceanRegion: string;
    digitaloceanProject: string;
    remoteDockerHost: string;
    vercelTimeoutMs: number;
    vercelNetworkPolicy: string;
    e2bTimeoutMs: number;
    cpMaxBytes: number;
    credentialSync: boolean;
    inbound: string;
    swap: string;
  };
  checkpoint: {
    maxLayers: number;
  };
  claude: EffectiveAgentBlock;
  codex: EffectiveAgentBlock;
  opencode: EffectiveAgentBlock;
  pi: EffectiveAgentBlock;
  // No `box.isolateOpenclawConfig` leaf: a service agent's config volume is
  // always per-box (see `isolatable`).
  openclaw: EffectiveAgentBlock;
  example: EffectiveAgentBlock;
  attach: {
    openIn: AttachOpenIn;
    cmuxStatus: boolean;
    herdrStatus: boolean;
  };
  manager: {
    carrier: ManagerCarrierMode;
    lifetime: ManagerLifetime;
    leaseGraceSeconds: number;
    scrollbackBytes: number;
    windowSize: ManagerWindowSize;
    submitDelayMs: number;
    detachKey: string;
  };
  code: {
    ide: IdeFlavor;
    wait: boolean;
    timeoutMs: number;
    autoTerminals: boolean;
  };
  shell: {
    user: string;
    login: boolean;
    tmux: boolean;
  };
  ssh: {
    autoConfig: boolean;
  };
  engine: {
    kind: EngineKind;
  };
  browser: {
    default: BrowserKind;
  };
  relay: {
    port: number;
    controlPlaneUrl: string | undefined;
    custodyMaxBodyBytes: number;
    custodyMaxBlobBytes: number;
    hostReachTimeoutMs: number;
  };
  git: {
    pushMode: GitPushMode;
    identity: {
      name?: string;
      email?: string;
    };
  };
  accounts: {
    onLimit: AccountsOnLimit;
  };
  llm: {
    proxy: LlmProxyMode;
    proxyPort: number;
    proxyUrl: string;
  };
  hub: {
    gitAuth: HubGitAuthMode;
    mode: HubMode;
    signInLinks: boolean;
    signInLinksSince: string;
  };
  vnc: {
    containerPort: number;
  };
  portless: {
    enabled: boolean | undefined;
    stateDir: string;
  };
  autopause: {
    enabled: boolean;
    maxRunningBoxes: number;
    idleMinutes: number;
  };
  queue: {
    enabled: boolean;
    maxConcurrent: number;
    maxWorking: number;
    idleGraceSeconds: number;
    openIn: QueueOpenIn;
  };
  cloud: {
    useCurrentBranch: boolean;
    viaHub: boolean;
  };
  maintenance: {
    pruneProjectConfigs: boolean;
    pruneProjectConfigsEvery: number;
  };
  history: {
    capture: boolean;
    retentionDays: number;
    hostSessions: boolean;
    materialize: boolean;
    contributeUsage: boolean;
  };
  perf: {
    retentionDays: number;
  };
  update: {
    check: boolean;
    channel: 'auto' | 'stable' | 'nightly';
    registry: string;
  };
  tools: {
    gh: {
      enabled: boolean;
    };
    request: {
      enabled: boolean;
    };
  };
  skills: {
    maxSkillBytes: number;
    notice: boolean;
  };
  share: {
    endpoint: string;
  };
  bench: {
    share: 'off' | 'on';
    endpoint: string;
    lab: {
      matrix: string;
      concurrency: number;
      perProvider: number;
      retentionDays: number;
      schedule: 'off' | 'daily' | 'monthly';
      at: number;
      endpoint: string;
      role: 'auto' | 'server' | 'local';
    };
  };
}

export type ConfigSource = 'cli' | 'workspace' | 'project' | 'global' | 'default';

export interface ConfigLayer {
  source: ConfigSource;
  /** File path the layer was loaded from. Absent for `cli` and `default`. */
  path?: string;
  values: Partial<UserConfig>;
}

export interface LoadedConfig {
  effective: EffectiveConfig;
  layers: {
    cli: { values: Partial<UserConfig> };
    workspace: { path: string | null; values: Partial<UserConfig> };
    project: { path: string; values: Partial<UserConfig> };
    global: { path: string; values: Partial<UserConfig> };
    defaults: EffectiveConfig;
  };
  /** Per-leaf source map: 'box.hostSnapshot' -> 'workspace'. Powers `config get --all`. */
  sources: Record<string, ConfigSource>;
  /** Resolved project root used for the project layer (cwd if no agentbox.yaml found). */
  projectRoot: string;
  projectHash: string;
  /** True if we walked up to an agentbox.yaml; false if we fell back to cwd. */
  hasAgentboxYaml: boolean;
  /**
   * Non-fatal issues found while parsing the layers — today, unknown keys
   * (skipped, not applied). Empty on a clean load. `agentbox doctor` lists
   * these; the CLI also prints them via the warning sink (see `setConfigWarningSink`).
   */
  warnings: string[];
}

export const BUILT_IN_DEFAULTS: EffectiveConfig = {
  box: {
    provider: 'docker',
    hostSnapshot: undefined,
    defaultCheckpoint: '',
    defaultCheckpointDocker: '',
    defaultCheckpointDaytona: '',
    defaultCheckpointHetzner: '',
    defaultCheckpointVercel: '',
    defaultCheckpointE2b: '',
    defaultCheckpointDigitalocean: '',
    defaultCheckpointRemoteDocker: '',
    defaultCheckpointVz: '',
    defaultCheckpointVzMacos: '',
    defaultCheckpointVzOmarchy: '',
    size: '',
    sizeDocker: '',
    sizeDaytona: '',
    sizeHetzner: '',
    sizeVercel: '',
    sizeE2b: '',
    sizeDigitalocean: '',
    sizeRemoteDocker: '',
    sizeVz: '',
    sizeVzMacos: '',
    sizeVzOmarchy: '',
    withPlaywright: false,
    withEnv: false,
    carryAll: false,
    resyncOnStart: true,
    vnc: true,
    autoApproveHostActions: false,
    autoApproveSafeHostActions: true,
    openLinksIn: 'host',
    persistent: false,
    ...(perAgentIsolateDefaults() as Pick<EffectiveConfig['box'], AgentIsolateKey>),
    image: 'agentbox/box:dev',
    imageDocker: '',
    imageDaytona: '',
    imageHetzner: '',
    imageVercel: '',
    imageE2b: '',
    imageDigitalocean: '',
    // Empty = the provider derives the fingerprint-tagged ref itself and ensures
    // it on the remote engine; set only to pin a hand-built image there.
    imageRemoteDocker: '',
    imageVz: '',
    imageVzMacos: '',
    imageVzOmarchy: '',
    // Mirrors BOX_IMAGE_REGISTRY in @agentbox/sandbox-docker. Empty disables the
    // registry pull (always build the docker base image locally).
    imageRegistry: 'ghcr.io/madarco/agentbox/box',
    dockerCacheShared: false,
    memory: 0,
    cpus: 0,
    pidsLimit: 0,
    disk: '',
    bundleDepth: undefined,
    daytonaClass: 'container',
    // Empty = derive from the class: linux-vm implies us-east-1 (the only
    // region with VM runners), container keeps Daytona's own default.
    daytonaRegion: '',
    daytonaTimeoutMs: 1_500_000,
    // Empty = the fingerprint-tagged image CI publishes to GHCR.
    daytonaVmBaseImage: '',
    hetznerLocation: 'nbg1',
    vzMacosXcode: '',
    digitaloceanRegion: 'nyc3',
    // Empty = leave boxes in the account's default project (DigitalOcean's own
    // behavior). There is no sane default id to pick — it differs per account.
    digitaloceanProject: '',
    // Empty = no default remote engine; `--provider remote-docker` then errors
    // unless the SSH destination came from `docker:<host>` / `--remote-host`.
    remoteDockerHost: '',
    vercelTimeoutMs: 2_700_000,
    vercelNetworkPolicy: '',
    e2bTimeoutMs: 2_700_000,
    cpMaxBytes: 100 * 1024 * 1024,
    credentialSync: true,
    inbound: 'locked',
    swap: 'auto',
  },
  checkpoint: {
    maxLayers: 3,
  },
  // Generated: `writeLeaf` silently no-ops when a branch object is missing, so a
  // generated KEY_REGISTRY entry without a generated default would validate and
  // then do nothing.
  ...(perAgentDefaults() as Pick<EffectiveConfig, AgentBlockKey>),
  attach: {
    openIn: 'split',
    cmuxStatus: true,
    herdrStatus: true,
  },
  manager: {
    carrier: 'auto',
    lifetime: 'leased',
    leaseGraceSeconds: 60,
    scrollbackBytes: 512 * 1024,
    windowSize: 'latest',
    submitDelayMs: 400,
    detachKey: 'C-]',
  },
  code: {
    ide: 'auto',
    wait: true,
    timeoutMs: 120_000,
    autoTerminals: true,
  },
  shell: {
    user: 'vscode',
    login: true,
    tmux: true,
  },
  ssh: {
    autoConfig: true,
  },
  engine: {
    kind: 'auto',
  },
  browser: {
    default: 'agent-browser',
  },
  relay: {
    port: 8787,
    controlPlaneUrl: undefined,
    custodyMaxBodyBytes: 32 * 1024 * 1024,
    custodyMaxBlobBytes: 100 * 1024 * 1024,
    hostReachTimeoutMs: 60_000,
  },
  git: {
    pushMode: 'auto',
    identity: {},
  },
  accounts: {
    onLimit: 'ask',
  },
  llm: {
    proxy: 'off',
    proxyPort: 8790,
    proxyUrl: '',
  },
  hub: {
    gitAuth: 'gh',
    mode: 'auto',
    signInLinks: false,
    signInLinksSince: '',
  },
  vnc: {
    containerPort: 6080,
  },
  portless: {
    enabled: undefined,
    stateDir: '',
  },
  autopause: {
    enabled: true,
    maxRunningBoxes: 5,
    idleMinutes: 5,
  },
  queue: {
    enabled: true,
    maxConcurrent: 5,
    maxWorking: 0,
    idleGraceSeconds: 15,
    openIn: 'none',
  },
  cloud: {
    useCurrentBranch: false,
    viaHub: true,
  },
  maintenance: {
    pruneProjectConfigs: true,
    pruneProjectConfigsEvery: 50,
  },
  history: {
    capture: true,
    retentionDays: 90,
    hostSessions: false,
    materialize: true,
    contributeUsage: true,
  },
  perf: {
    retentionDays: 7,
  },
  update: {
    check: true,
    channel: 'auto',
    registry: 'https://registry.npmjs.org',
  },
  tools: {
    gh: { enabled: true },
    request: { enabled: true },
  },
  skills: {
    // 50 MB: the largest real skill measured in Phase 0 is 23 MB.
    maxSkillBytes: 50 * 1024 * 1024,
    notice: true,
  },
  share: {
    endpoint: 'https://agent-box.sh/api/share',
  },
  bench: {
    share: 'off',
    endpoint: 'https://agent-box.sh/api/bench',
    lab: {
      matrix: 'standard',
      concurrency: 4,
      perProvider: 2,
      retentionDays: 400,
      schedule: 'off',
      at: 3,
      endpoint: 'https://agent-box.sh/api/bench/lab',
      role: 'auto',
    },
  },
};

export type KeyType = 'bool' | 'string' | 'int' | 'enum' | 'enum-list';

export interface KeyDescriptor {
  /** Dot-path, e.g. "box.snapshot". */
  key: string;
  type: KeyType;
  enumValues?: readonly string[];
  description: string;
  /** True for keys most users shouldn't touch (image, ports). Hidden from `list` by default. */
  advanced?: boolean;
  /**
   * `enum` only: also accept a host-qualified provider spec (`docker:<alias>`).
   * `box.provider` is an enum of provider NAMES, but `docker:<host>` names an
   * engine and resolves to the same remote-docker provider — and it is what a
   * control box's own engine is spelled as, so it has to be settable as a
   * default. The membership check stays exact for everything else.
   */
  allowProviderSpec?: boolean;
  /** `int` only: the smallest and largest value accepted. */
  min?: number;
  max?: number;
  /**
   * Never listed (`config list`, even `--all`) nor in the published JSON schema:
   * an internal switch that `config get/set` still reach by name.
   */
  hidden?: boolean;
  /**
   * Read from the GLOBAL config only. A project config or an `agentbox.yaml`
   * `defaults:` block cannot set it (the merge ignores it there with a warning,
   * and `config set` refuses project scope): a key that governs the machine,
   * such as what the hub on it allows, must not change with the folder a
   * command happens to run in.
   */
  globalOnly?: boolean;
  /**
   * Every write of this key (set or unset, any value) also records the time in
   * this other key, in the same file and under the same lock, so a reader can
   * tell what was decided before the latest change.
   */
  stampKey?: string;
}

/** Join blurbs into "a, b, c, or d" for the enum description. */
function joinOr(items: readonly string[]): string {
  if (items.length <= 1) return items.join('');
  return `${items.slice(0, -1).join(', ')}, or ${items[items.length - 1]}`;
}

/**
 * Per-provider config-key descriptors generated from the `PROVIDERS` table so a
 * new provider gets its `box.defaultCheckpoint<P>` / `box.size<P>` /
 * `box.image<P>` entries automatically. The `size`/`image` descriptions come
 * from the table (they carry provider-specific detail); the checkpoint one is
 * uniform.
 */
function perProviderCheckpointKeys(): KeyDescriptor[] {
  return PROVIDERS.map((p) => ({
    key: perProviderConfigKey('defaultCheckpoint', p.name),
    type: 'string',
    description: `Per-provider override of \`box.defaultCheckpoint\` for ${p.name}. Wins over the global when set; set via \`agentbox checkpoint set-default --provider ${p.name}\`.`,
    advanced: true,
  }));
}
function perProviderSizeKeys(): KeyDescriptor[] {
  return PROVIDERS.map((p) => ({
    key: perProviderConfigKey('size', p.name),
    type: 'string',
    description: p.sizeDesc,
    advanced: true,
  }));
}
/**
 * The per-agent keys, generated from the `AGENT_KINDS` table.
 *
 * These were written out by hand, three entries per agent, which is one of the
 * places adding an agent meant editing this file. `dangerouslySkipPermissions`
 * is generated only for agents that HAVE such a flag — OpenCode does not, and a
 * key that silently does nothing is worse than an absent one.
 */
/** The per-agent default branches, from the same table the keys come from. */
/**
 * The `EffectiveConfig` keys that are agent blocks, derived from `AGENT_KINDS`
 * rather than re-typed. Spelling the set out again is what
 * `no-inline-agent-union.test.ts` exists to catch: it would be a second place to
 * remember when an agent is added, and the compiler would not connect the two.
 *
 * The blocks themselves are still declared by hand above — a TypeScript
 * interface cannot be generated from a runtime array, the same limitation
 * `providers.ts` documents for the per-provider image keys.
 */
type AgentBlockKey = Extract<keyof EffectiveConfig, (typeof AGENT_KINDS)[number]['id']>;

/** The `box.*` leaves that are per-agent volume-isolation flags, likewise derived. */
type AgentIsolateKey = Extract<
  keyof EffectiveConfig['box'],
  `isolate${Capitalize<(typeof AGENT_KINDS)[number]['id']>}Config`
>;

function perAgentDefaults(): Record<string, EffectiveAgentBlock> {
  const out: Record<string, EffectiveAgentBlock> = {};
  // Widened: `as const satisfies` narrows each row to its own literal type, so
  // an optional field is absent from the rows that omit it.
  for (const agent of AGENT_KINDS as readonly AgentConfigKind[]) {
    const settings: Record<string, string | boolean> = {};
    for (const setting of agent.settings ?? []) settings[setting.key] = setting.default;
    out[agent.id] = {
      sessionName: agent.defaultSessionName,
      ...(agent.hasSkipPermissions ? { dangerouslySkipPermissions: true } : {}),
      ...settings,
    };
  }
  // An installed agent package's block exists only if it declared settings —
  // `sessionName` and the isolate flag are generated from `AGENT_KINDS`, which a
  // plugin agent is absent from. Its own spec row carries the session name.
  for (const plugin of pluginAgentSettings()) {
    if (out[plugin.id]) continue;
    const settings: Record<string, string | boolean> = {};
    for (const setting of plugin.settings) settings[setting.key] = setting.default;
    out[plugin.id] = { sessionName: plugin.id, ...settings };
  }
  return out;
}

/** The `<agent>.<key>` descriptors one agent's declared settings generate. */
function agentSettingKeys(id: string, settings: readonly AgentConfigSetting[]): KeyDescriptor[] {
  return settings.map((setting) => ({
    key: `${id}.${setting.key}`,
    type: setting.type,
    ...(setting.enumValues ? { enumValues: setting.enumValues } : {}),
    ...(setting.advanced ? { advanced: true } : {}),
    description: setting.description,
  }));
}

/** `claude` -> `Claude`, for the `box.isolate<Agent>Config` key spelling. */
function capitalizeAgentId(id: string): string {
  return id.charAt(0).toUpperCase() + id.slice(1);
}

/**
 * Does this agent get a `box.isolate<Agent>Config` key at all?
 *
 * A SERVICE agent does not. Its config volume is always per-box — two daemons
 * sharing one state dir share one identity, which is the thing the product
 * cannot allow — so `create` derives isolation from `caps.surface` and never
 * reads a key. Generating one anyway would offer a switch that does nothing,
 * the same reason `dangerouslySkipPermissions` is generated only where the
 * agent has such a flag.
 */
function isolatable(agent: AgentConfigKind): boolean {
  return agent.surface !== 'service';
}

/**
 * `box.isolate<Agent>Config` for every agent. These live under `box.` rather
 * than `<agent>.` because they are a property of the BOX (which volume it
 * mounts), not of the agent's launch.
 */
function perAgentIsolateKeys(): KeyDescriptor[] {
  // Widened: `as const satisfies` narrows each row to its own literal type, so
  // an optional field is absent from the rows that omit it.
  return (AGENT_KINDS as readonly AgentConfigKind[]).filter(isolatable).map((agent) => ({
    key: `box.isolate${capitalizeAgentId(agent.id)}Config`,
    type: 'bool' as const,
    description:
      agent.isolateVolumeDesc ?? `Use a per-box ~/.${agent.id} volume instead of the shared one.`,
  }));
}

function perAgentIsolateDefaults(): Record<string, boolean> {
  const out: Record<string, boolean> = {};
  for (const agent of (AGENT_KINDS as readonly AgentConfigKind[]).filter(isolatable)) {
    out[`isolate${capitalizeAgentId(agent.id)}Config`] = false;
  }
  return out;
}

function perAgentKeys(): KeyDescriptor[] {
  const out: KeyDescriptor[] = [];
  for (const agent of AGENT_KINDS as readonly AgentConfigKind[]) {
    out.push({
      key: `${agent.id}.sessionName`,
      type: 'string',
      description: `tmux session name for \`agentbox ${agent.id}\`.`,
    });
    if (agent.hasSkipPermissions) {
      out.push({
        key: `${agent.id}.dangerouslySkipPermissions`,
        type: 'bool',
        description: agent.skipPermissionsDesc ?? '',
      });
    }
    out.push(...agentSettingKeys(agent.id, agent.settings ?? []));
  }
  return out;
}

/**
 * The settings keys contributed by agents installed from an npm package.
 *
 * Kept OUT of {@link BUILTIN_KEY_REGISTRY} so the JSON schema — which is
 * `additionalProperties: false` and shipped with the package — stays a
 * description of what this build knows, not of one machine's install set.
 */
function installedAgentKeys(): KeyDescriptor[] {
  const builtin = new Set<string>(AGENT_KINDS.map((a) => a.id));
  return pluginAgentSettings()
    .filter((p) => !builtin.has(p.id))
    .flatMap((p) => agentSettingKeys(p.id, p.settings));
}

function perProviderImageKeys(): KeyDescriptor[] {
  return PROVIDERS.map((p) => ({
    key: perProviderConfigKey('image', p.name),
    type: 'string',
    description: p.imageDesc,
    advanced: true,
  }));
}

/**
 * Single source of truth for which keys are addressable from the CLI. The
 * parser, `set`/`unset`, and `list` all walk this. Adding a key here is the
 * one place a new field has to be registered (plus the type interface above
 * and the JSON schema). Per-provider `box.{image,size,defaultCheckpoint}<P>`
 * keys are generated from the `PROVIDERS` table (see `providers.ts`).
 */
export const BUILTIN_KEY_REGISTRY: readonly KeyDescriptor[] = [
  {
    key: 'box.provider',
    type: 'enum',
    enumValues: PROVIDER_NAMES,
    allowProviderSpec: true,
    description:
      `Sandbox backend new boxes are created on: ${joinOr(PROVIDERS.map((p) => p.blurb))}. ` +
      'Also accepts a host-qualified `docker:<alias>` spec naming a registered remote-docker engine (e.g. `docker:hub` for your control box).',
  },
  {
    key: 'box.hostSnapshot',
    type: 'bool',
    description:
      'Use a frozen APFS clone of the host workspace as the overlay lower (default: prompt). Was box.snapshot.',
  },
  {
    key: 'box.defaultCheckpoint',
    type: 'string',
    description:
      'Checkpoint ref new boxes in this project start from when --snapshot is not given (set via `agentbox checkpoint set-default`). Used as fallback when no per-provider override is set.',
  },
  ...perProviderCheckpointKeys(),
  {
    key: 'box.size',
    type: 'string',
    description:
      'Default VM size for cloud providers. Provider-interpreted: hetzner = server type (e.g. `cx33`); daytona = `cpu-memory-disk` GB (e.g. `4-8-20`); vercel = vCPU count (1, 2, 4, 8); e2b = `cpu-memory` GB (e.g. `4-8`). Used as fallback when no per-provider override is set. Docker ignores it.',
  },
  ...perProviderSizeKeys(),
  {
    key: 'checkpoint.maxLayers',
    type: 'int',
    description:
      'Max stacked checkpoint layers before a new checkpoint is materialized merged (flattened) instead of layered.',
    advanced: true,
  },
  {
    key: 'box.withPlaywright',
    type: 'bool',
    description: 'Install @playwright/cli@latest in the box at create time.',
  },
  {
    key: 'box.withEnv',
    type: 'bool',
    description:
      'Copy host env/config files (.env*, secrets.toml, agentbox.yaml, ...) into /workspace at box create time (gitignore-bypassing).',
  },
  {
    key: 'box.carryAll',
    type: 'bool',
    description:
      'Carry untracked generated dirs (node_modules, dist, build, .venv, __pycache__, ...) from the host into a box (create seed, upload, resync). Off by default: the box rebuilds them, often for another platform. Tracked files always arrive through git. The pull side is `download --all`.',
  },
  {
    key: 'box.resyncOnStart',
    type: 'bool',
    description:
      "Merge the host's current branch into the box and overlay the host's uncommitted/untracked changes when starting an agent session (keeps the box's version on conflict and warns the agent).",
  },
  {
    key: 'box.vnc',
    type: 'bool',
    description: 'Run the per-box Xvnc + noVNC stack.',
  },
  {
    key: 'box.autoApproveHostActions',
    type: 'bool',
    description:
      'Auto-approve host-action confirmations (git push, cp host<->box, gh PR writes, checkpoint) for this box without an interactive prompt. Off by default; intended for unattended orchestration of trusted boxes. Each auto-approval is recorded as a relay event (visible in `agentbox agent` / the dashboard).',
  },
  {
    key: 'box.autoApproveSafeHostActions',
    type: 'bool',
    description:
      "Auto-approve the SAFE subset of host actions without a prompt: opening a PR, PR/review comments, re-running CI, pushing to the box's scratch or host-sanctioned branch, checkpoints, calls to a granted host tool, file copy/download that stays inside the box project folder (non-secret), and opening a link from the box in your host browser (rate-limited to 2 per 30s and 10 per 10min per box; over that it asks). Uncontained or secret file transfers, non-sanctioned-branch pushes, and PR merge/checkout still prompt. On by default; set false to prompt for every host action (the pre-relax behavior). Superseded by box.autoApproveHostActions, which approves everything. Each auto-approval is recorded as a relay event.",
  },
  {
    key: 'box.openLinksIn',
    type: 'enum',
    enumValues: OPEN_LINKS_IN,
    description:
      "Where a link a box opens (a CLI login, `gh`, a preview) goes when nobody picks: `host` (default) opens it on your machine, `box` opens it in the box's own desktop browser, `ask` shows both choices on every link. `box` and `ask` apply only to a box with a desktop (vz-macos, vz-omarchy, or VNC on); any other box opens on your machine. A login whose redirect is the box's own `localhost:<port>` is carried back into the box while it is open on your machine.",
  },
  {
    key: 'box.persistent',
    type: 'bool',
    description:
      'Make new boxes persistent (always-on): never auto-paused, never idle-lapsed on a cloud provider, skipped by `agentbox prune`, confirmed before `destroy` even with -y, and started again by the relay after a host reboot. Off by default. Refused on e2b/vercel, whose platform session cap the host can extend but not remove.',
  },
  ...perAgentIsolateKeys(),
  {
    key: 'box.image',
    type: 'string',
    description:
      'Generic box image ref (fallback). Used as fallback when no per-provider override is set; the default `agentbox/box:dev` is treated as a sentinel by cloud backends (boot from their prepared base snapshot instead).',
    advanced: true,
  },
  ...perProviderImageKeys(),
  {
    key: 'box.imageRegistry',
    type: 'string',
    description:
      'Registry repo to pull the prebuilt docker box image and vz base disk from before building or baking locally. Empty = always build. Docker and vz (advanced).',
    advanced: true,
  },
  {
    key: 'box.dockerCacheShared',
    type: 'bool',
    description:
      "Share the in-box docker image cache across boxes via the 'agentbox-docker-cache' volume (preserved on destroy/prune; only one box can run at a time when set).",
  },
  {
    key: 'box.memory',
    type: 'int',
    description:
      'Hard memory ceiling in MiB for new boxes (0 = unlimited). Use --memory on create/claude for byte/k/m/g strings.',
  },
  {
    key: 'box.cpus',
    type: 'int',
    description:
      'CPU count cap for new boxes (0 = unlimited). Whole cores via config; use --cpus for fractional (e.g. 1.5).',
  },
  {
    key: 'box.pidsLimit',
    type: 'int',
    description: 'Max process count (PIDs cgroup) for new boxes (0 = unlimited).',
  },
  {
    key: 'box.disk',
    type: 'string',
    description:
      "Best-effort writable-layer size for new boxes, e.g. '10G'. No-op on overlay2 / the macOS engines.",
    advanced: true,
  },
  {
    key: 'box.bundleDepth',
    type: 'int',
    description:
      'Cap git bundle history shipped to cloud sandboxes (daytona, hetzner). 0 = full history. Unset = adaptive default (last 200 commits; re-bundle at 100 if the bundle exceeds 20 MB). Ignored for docker (which bind-mounts .git/).',
  },
  {
    key: 'box.daytonaClass',
    type: 'string',
    description:
      'Daytona sandbox class for new --provider daytona boxes: `container` (default) or `linux-vm`. `linux-vm` gives real pause/resume (CPU + memory frozen, running processes survive) and a much faster base bake, but runs only in `us-east-1` — a *dedicated* region Daytona enables per organization, so most accounts cannot bake one at all. Set it when your org has a VM region. `container` builds its base from the Dockerfile (no published image needed) and runs in the shared regions (`us`, `eu`). Changing this needs a re-bake: `agentbox prepare --provider daytona --force`. Daytona-only.',
  },
  {
    key: 'box.daytonaRegion',
    type: 'string',
    description:
      'Daytona region new --provider daytona boxes are created in (e.g. `us`, `eu`, `us-east-1`). Empty (the default) derives it from `box.daytonaClass`: `container` (the default class) uses the account default, `linux-vm` implies `us-east-1`. Only `us-east-1` has linux-vm runners, so pairing `linux-vm` with another region fails at create. Daytona-only.',
  },
  {
    key: 'box.daytonaTimeoutMs',
    type: 'int',
    description:
      'Idle timeout (ms) a new --provider daytona box is created with, after which Daytona auto-stops it. The host keepalive loop pushes this forward while the agent is working, so only genuinely idle boxes lapse. Default 1500000 (25 min). 0 disables auto-stop entirely. Unlike vercel/e2b (absolute session TTLs) this is an *inactivity* window. Daytona-only.',
  },
  {
    key: 'box.daytonaVmBaseImage',
    type: 'string',
    description:
      'Registry image the daytona `linux-vm` base snapshot is baked from. Empty (the default) uses the fingerprint-tagged box image CI publishes (`ghcr.io/madarco/agentbox/box:sha-<context-sha>`). Daytona can only build a VM snapshot from a prebuilt image, never a Dockerfile, so a build context with no published image (a locally modified `Dockerfile.box`) has nothing to boot and falls back to the container class -- set this to bake a VM from your own published image instead. Must be amd64 and carry an explicit tag or digest. Daytona-only.',
  },
  {
    key: 'box.hetznerLocation',
    type: 'string',
    description:
      'Hetzner datacenter location new --provider hetzner boxes are created in (e.g. `nbg1`, `fsn1`, `hel1`, `ash`). Default `nbg1`. Overridable per-create with `--location`. Hetzner-only; ignored by other providers.',
  },
  {
    key: 'box.vzMacosXcode',
    type: 'string',
    globalOnly: true,
    description:
      "An Xcode on this Mac to share into new vz-macos boxes, e.g. `/Applications/Xcode.app`. Empty (the default) shares none and a box has only the Command Line Tools (no `xcodebuild`). The box mounts it read-only at /Applications/Xcode.app over virtiofs, selects it with `xcode-select`, carries over this Mac's acceptance of the Xcode licence (accept it here first with `sudo xcodebuild -license`) and runs Xcode's first-launch setup; no Apple ID is needed in the box. Read from your GLOBAL config only (`agentbox config set --global`): a project config or `agentbox.yaml` cannot share a folder of this Mac into a box. Applies to boxes created after the change. vz-macos only.",
  },
  {
    key: 'box.digitaloceanRegion',
    type: 'string',
    description:
      'DigitalOcean region new --provider digitalocean boxes are created in (e.g. `nyc3`, `nyc1`, `sfo3`, `ams3`, `fra1`). Default `nyc3`. Overridable per-create with `--location`. DigitalOcean-only; ignored by other providers.',
  },
  {
    key: 'box.digitaloceanProject',
    type: 'string',
    description:
      "DigitalOcean Project new --provider digitalocean boxes are placed in — a name or the project's UUID. Unset (the default) leaves boxes in the account's default project. Set it per repo via `agentbox.yaml`, or globally at `agentbox digitalocean login`. DigitalOcean-only; ignored by other providers.",
  },
  {
    key: 'box.remoteDockerHost',
    type: 'string',
    description:
      'Default SSH destination new --provider remote-docker boxes run their container on — an `~/.ssh/config` alias or `[user@]host[:port]`. Overridable per-create with `agentbox docker:<host> …` or `--remote-host`. SSH auth comes from your own `~/.ssh/config` + agent, unless the host was shared with a control box (`agentbox remote-docker share`), which registers an explicit key. remote-docker-only; ignored by other providers.',
  },
  {
    key: 'box.vercelTimeoutMs',
    type: 'int',
    description:
      'Max session length (ms) for new --provider vercel boxes before the VM auto-snapshots; persistent mode auto-resumes on the next call. Default 2700000 (45 min, the Hobby ceiling). Vercel-only.',
  },
  {
    key: 'box.e2bTimeoutMs',
    type: 'int',
    description:
      'Session window (ms) a --provider e2b box is created with and re-armed with on every resume; the host keepalive pushes it forward while the agent is working, and doubles as the idle window after which the host pauses the box. Boxes pause rather than die at the window (and at E2B’s own ~1 h Hobby / 24 h Pro cap), keeping filesystem and memory. Default 2700000 (45 min). E2B-only.',
  },
  {
    key: 'box.cpMaxBytes',
    type: 'int',
    description:
      'Max bytes a single host→box copy may transfer after excludes, shared by `agentbox cp` (blocked with a size breakdown unless --yes) and each `carry:` entry (rejected at resolve time). Default 104857600 (100 MiB).',
    advanced: true,
  },
  {
    key: 'box.credentialSync',
    type: 'bool',
    description:
      'Automatically sync refreshed agent credentials (claude/codex/opencode) from boxes to the host backup and out to all other running boxes. Claude OAuth refresh rotates the refresh token, so without this every other copy 401s after any box refreshes. Default true; --no-credential-sync at create disables the in-box watcher for that box.',
  },
  {
    key: 'box.inbound',
    type: 'string',
    description:
      "Inbound-access policy for VPS boxes (hetzner, digitalocean per-box firewall). `locked` (default) = SSH reachable only from your host's egress IP; `open` = SSH reachable from anywhere (0.0.0.0/0, key-only — to drive a box from a phone with the laptop off); a CIDR list (e.g. `203.0.113.5/32`) = host egress plus those. Override per box with `--inbound` or after create with `agentbox inbound <box>`. Ignored by non-VPS providers.",
  },
  {
    key: 'box.swap',
    type: 'string',
    description:
      'Swap for hetzner, digitalocean, e2b and vercel boxes. `auto` (default) = a `/swapfile` of min(RAM, 8 GiB), at least 2 GiB, at most a quarter of the free disk, made at boot (cloud-init on the VPSes, a root exec right after create on e2b/vercel, re-activated on start); `off` = none (removes one a checkpoint carried); or a size like `4G` / `2048M`. Applies to boxes created after the change. Control boxes made by `hub deploy` always get `auto`. Ignored by daytona (a container cannot swapon), remote-docker and Docker Desktop.',
  },
  {
    key: 'box.vercelNetworkPolicy',
    type: 'string',
    description:
      "Egress lock for new --provider vercel boxes: 'allow-all' (default, unset), 'deny-all', or a comma-separated domain allowlist (e.g. 'github.com,*.npmjs.org') that denies everything else. Vercel-only; ignored by other providers.",
  },
  ...perAgentKeys(),
  {
    key: 'attach.openIn',
    type: 'enum',
    enumValues: ['split', 'window', 'tab', 'same'] as const,
    description:
      'Where `agentbox claude|codex|opencode` opens the attached session when run from tmux, cmux, Herdr, or iTerm2: `split` (tmux split-window / cmux new-split / Herdr pane.split / iTerm2 vertical split, default — same workspace), `window` (tmux new-window / cmux new-workspace / Herdr workspace.create / new iTerm2 window), `tab` (tmux new-window / cmux new-surface / Herdr tab.create in the current workspace / new iTerm2 tab), or `same` (attach inline in the current terminal). Outside tmux/cmux/Herdr/iTerm2 every value behaves like `same`.',
  },
  {
    key: 'attach.cmuxStatus',
    type: 'bool',
    description:
      "When attached inside cmux, reflect the box agent's live activity on its cmux workspace (colour + description: blue=working, amber=needs input, idle clears; restored on detach) and, when the agent needs input, flag the box's own tab via a cmux notification (tab badge + reorder + desktop notification) so it stands out among sibling tabs. cmux only; no-op in other terminals.",
  },
  {
    key: 'attach.herdrStatus',
    type: 'bool',
    description:
      "When attached inside Herdr, report the box agent's live activity to its Herdr pane (pane.report_agent: working / blocked / idle) so it looks like a normal agent pane and Herdr handles needs-input natively, and fire a Herdr notification for AgentBox's own host-relay approval prompts (git push / PR / checkpoint …) which Herdr can't otherwise see. Herdr only; no-op in other terminals.",
  },
  {
    key: 'manager.carrier',
    type: 'enum',
    enumValues: ['auto', 'pty', 'tmux'] as const,
    description:
      'Which carrier `agentbox manager start` runs a session on. `auto` (default) uses the AgentBox pty host, so the terminal you attach with owns scrollback, mouse, selection and the modified Enter, and falls back to tmux when this install has no node-pty prebuild. `pty` refuses rather than falling back; `tmux` keeps the old carrier, whose keys and clipboard are limited by options that can only be set server-wide.',
  },
  {
    key: 'manager.lifetime',
    type: 'enum',
    enumValues: ['leased', 'persistent'] as const,
    description:
      'What ends a pty-hosted manager. `leased` (default): a session a client holds a lease on is stopped once that client stays away past `manager.leaseGraceSeconds` — quitting the tray ends the terminals it opened, while an update that relaunches inside the window keeps them. A session nothing ever leased (one you started from a terminal) is never reaped either way. `persistent`: only an explicit stop ends a session. A pinned manager overrides both.',
  },
  {
    key: 'manager.leaseGraceSeconds',
    type: 'int',
    description:
      'How long a leased manager keeps running after its last lease holder disappears. Long enough that a client restart or update is not a session loss; short enough that quitting really does clean up. Default 60.',
  },
  {
    key: 'manager.scrollbackBytes',
    type: 'int',
    description:
      'How much recent output a pty host keeps so a client attaching later gets a painted screen instead of a blank one. Trimmed to the last full repaint before it is replayed. Default 524288.',
  },
  {
    key: 'manager.windowSize',
    type: 'enum',
    enumValues: ['latest', 'smallest', 'largest'] as const,
    description:
      'Whose terminal size a manager session takes when several clients are attached: `latest` (default) the one that attached or resized most recently — typing never resizes anything — or `smallest`/`largest` to clamp to the least or most room available.',
  },
  {
    key: 'manager.submitDelayMs',
    type: 'int',
    description:
      'The pause between typing a message into a manager and pressing Enter. An agent TUI reads a burst ending in Enter as one paste and keeps the Enter as a newline; the pause makes it a keypress that submits. Default 400.',
  },
  {
    key: 'manager.detachKey',
    type: 'string',
    description:
      'The chord that leaves `agentbox manager attach` without stopping the session: a `C-<key>` spelling (default `C-]`, then `d`), or `none` to forward every byte and leave closing the terminal as the only way out. Everything except this chord reaches the agent untouched.',
  },
  {
    key: 'code.ide',
    type: 'enum',
    enumValues: ['vscode', 'cursor', 'auto'] as const,
    description: 'Which IDE `agentbox code` launches; "auto" prefers code, falls back to cursor.',
  },
  {
    key: 'code.wait',
    type: 'bool',
    description: 'Block on agentbox-ctl wait-ready before opening the IDE.',
  },
  {
    key: 'code.timeoutMs',
    type: 'int',
    description: 'wait-ready timeout in milliseconds.',
  },
  {
    key: 'code.autoTerminals',
    type: 'bool',
    description: 'Generate /workspace/.vscode/tasks.json so the IDE auto-opens log panels.',
  },
  {
    key: 'shell.user',
    type: 'string',
    description: 'Default in-container user for `agentbox shell`.',
  },
  {
    key: 'shell.login',
    type: 'bool',
    description: 'Pass `-l` to bash so the login profile loads.',
  },
  {
    key: 'shell.tmux',
    type: 'bool',
    description: 'Run `agentbox shell` inside a detachable tmux session (Ctrl+a d to detach).',
  },
  {
    key: 'ssh.autoConfig',
    type: 'bool',
    description:
      "Automatically write a `~/.agentbox/ssh/config` entry (Include'd from `~/.ssh/config`) for SSH-capable cloud boxes on create and start/resume, so `ssh <box>` just works. On by default; set false if you manage `~/.ssh/config` yourself. Explicit `agentbox shell --ssh-config`/`code`/`open` still write on demand regardless.",
  },
  {
    key: 'engine.kind',
    type: 'enum',
    enumValues: ['orbstack', 'docker-desktop', 'other', 'auto'] as const,
    description:
      'Override the docker-engine auto-detection (used for OrbStack-only optimisations).',
  },
  {
    key: 'browser.default',
    type: 'enum',
    enumValues: ['agent-browser', 'playwright', 'both'] as const,
    description:
      'Default browser stack inside the box. "playwright" or "both" implies box.withPlaywright.',
  },
  {
    key: 'relay.port',
    globalOnly: true,
    type: 'int',
    description:
      'Host relay TCP port (advanced). Machine-wide: read from the GLOBAL config only, so a project config or `agentbox.yaml` cannot point the CLI at another port.',
    advanced: true,
  },
  {
    key: 'relay.controlPlaneUrl',
    globalOnly: true,
    type: 'string',
    description:
      'Public HTTPS URL of a deployed control plane (hosted Next.js + Postgres app). When set, new cloud boxes point at it for git-token leasing, permission state, and the box registry/events, and push to GitHub directly with a leased token so they keep working with the laptop off. Set via `agentbox hub set-url`. Read from the GLOBAL config only: a project config or a repo `agentbox.yaml` cannot choose the hub your boxes, seed material and credentials go to.',
  },
  {
    key: 'relay.custodyMaxBodyBytes',
    type: 'int',
    description:
      'Per-request body cap (bytes) for custody JSON PUTs (default 33554432 = 32 MiB). This is the simple base64-in-JSON API, used for small values (credentials, .env files, SSH keys); large payloads go to the streaming blob API governed by relay.custodyMaxBlobBytes. It applies only to custody, so every other relay route keeps the 1 MiB control-plane cap. On a PC it governs how large a blob the client will upload; a control box enforces its own cap via AGENTBOX_CUSTODY_MAX_BODY_BYTES, so raise both.',
    advanced: true,
  },
  {
    key: 'relay.custodyMaxBlobBytes',
    type: 'int',
    description:
      "Per-request cap (bytes) for the streaming custody blob API (default 104857600 = 100 MiB), which carries payloads too large to buffer as base64 — chiefly a project's `carry:` material. Defaults to the same value as box.cpMaxBytes so an entry the carry gate accepted at resolve time can actually be stored on a control box; if the two disagree the CLI promises a copy the transport then refuses. Enforced mid-stream (an over-cap upload is cut off, not landed). A control box enforces its own cap via AGENTBOX_CUSTODY_MAX_BLOB_BYTES, so raise both.",
    advanced: true,
  },
  {
    key: 'relay.hostReachTimeoutMs',
    type: 'int',
    description:
      'How long a control box waits (ms, default 60000) for your machine to pick up a copy between a box and your files, before treating it as offline — and how long a silence must last before a machine that already took the copy is presumed gone. Your machine long-polls the control box while its relay runs, so this is a missed-heartbeat window, not a per-copy timeout: once your machine has the action it can sit on a confirmation prompt for as long as you like. Read on the machine that does the waiting — set it ON THE CONTROL BOX (its own config, or AGENTBOX_HOST_REACH_TIMEOUT_MS in its deploy env); setting it on your laptop governs nothing, since your laptop is not the one parking the copy. Lower it to fall back to the hub cache sooner on a flaky link, raise it if your machine sleeps often.',
    advanced: true,
  },
  {
    key: 'git.pushMode',
    type: 'enum',
    enumValues: ['auto', 'relay', 'lease', 'direct'] as const,
    description:
      "How a box's `git push` reaches GitHub: `relay` (the host relay pushes with your host credentials — they never enter the box), `lease` (the relay/plane leases a short-lived GitHub-App token and the box pushes directly, so it works with the laptop off), `direct` (the box holds a COPY of your git credentials and pushes/pulls/signs entirely on its own — needs no host or hub, but the credentials live inside the box and its snapshots; set via `--with-credentials`, which copies them in behind a confirmation), or `auto` (default — lease when `relay.controlPlaneUrl` is set for the box, else relay). Only affects cloud boxes; docker boxes always use `relay`. Forcing `relay` needs a reachable host relay for the box; forcing `lease` needs a reachable relay/plane with a GitHub App; `direct` needs credentials to have been copied into the box at create time, and is REFUSED when a control box is configured (`relay.controlPlaneUrl`) — use leasing (the `auto` default) instead.",
  },
  {
    key: 'git.identity.name',
    type: 'string',
    description:
      "A hub's default committer name for the boxes it builds when no PC sent one (a create from the web UI or the tray). A create from the CLI sends the project's own `user.name`/`user.email`, which wins over this. Read from the hub machine's GLOBAL config. Set from the hub's Settings page or `PUT /api/v1/settings/git-identity`; the first PC to log in to a hub with none sets it to that PC's identity. Set together with `git.identity.email`: one without the other is ignored.",
  },
  {
    key: 'git.identity.email',
    type: 'string',
    description:
      "A hub's default committer email, paired with `git.identity.name` (see there). Read from the hub machine's GLOBAL config.",
  },
  {
    key: 'accounts.onLimit',
    type: 'enum',
    enumValues: ['ask', 'switch'] as const,
    description:
      "What the hub does when a running box's agent is on an account at its plan limit: `ask` (default) raises an approval offering to switch the box to the next account of the same agent that is not at its limit (answer it in the web, the tray or the CLI); `switch` moves the box there on its own. A setup token or API key restarts the agent with it; a login rebuilds a docker box on that account's volume (a cloud box can only switch to a token). Either way the conversation resumes. Read from the GLOBAL config by the hub.",
  },
  {
    key: 'llm.proxy',
    type: 'enum',
    enumValues: ['off', 'forward'] as const,
    description:
      "Route new boxes' LLM traffic through the hub's egress proxy: `forward` sends each agent's model hosts (inference, OAuth refresh, account calls - `llmHosts` on the agent) through an HTTP CONNECT proxy on the hub, so they leave from the hub's IP; telemetry and tool traffic still go direct. `off` (default) leaves everything direct. Recorded on the box at create; `--llm-proxy` overrides it. Fails closed: if the hub is unreachable the agent's call fails with a clear error rather than going direct. The hub only runs the proxy once THIS machine opted in (`forward` in the GLOBAL config, or `llm.proxyUrl` set) - a create asking for `forward` without that is refused. Only agents that declare model hosts (claude, codex) are proxied.",
  },
  {
    key: 'llm.proxyPort',
    globalOnly: true,
    type: 'int',
    description:
      "Port of the hub relay's CONNECT proxy for `llm.proxy: forward` (default 8790). Docker boxes reach it at `host.docker.internal:<port>`. Read from the GLOBAL config only (it is this machine's port, never a project's), when the relay or hub starts - restart it after changing it.",
    advanced: true,
  },
  {
    key: 'llm.proxyUrl',
    globalOnly: true,
    type: 'string',
    description:
      "`host:port` a CLOUD box dials to reach the hub's CONNECT proxy (`llm.proxyPort` published on an address the internet can reach). Required for `llm.proxy: forward` on a cloud box - a laptop relay is not reachable from a cloud sandbox by itself, and a Cloudflare tunnel carries no raw TCP. Docker boxes ignore it. Read from the GLOBAL config only; setting it also turns the hub's proxy listener on.",
  },
  {
    key: 'hub.mode',
    type: 'enum',
    enumValues: ['auto', 'thin', 'local'] as const,
    description:
      "Whether the local docker engine is offered on this machine: `auto` (default — docker and remote-docker are available until a control box is configured (`relay.controlPlaneUrl`), then gated off since a laptop-built docker box can't run with the laptop off), `thin` (force the gated behavior even without a configured control box), or `local` (keep docker on regardless of a control box). When gated, `create --provider docker` is refused, docker rows are dropped from the provider pickers / `doctor` / `prepare`, and docker boxes are shown as inactive in `ls`. With a control box configured, boxes are built by the control box and local docker on that machine is NOT supported: `local` still builds, but the box is owned by this machine's hub, so it is missing from `agentbox list` against the control box and every `agentbox git` command against it fails — every create/bake warns. `local` is the real fix only for `thin` with no control box. Exception: with `agentbox hub expose` the control box IS this machine, so docker stays on and nothing warns.",
  },
  {
    key: 'hub.gitAuth',
    type: 'enum',
    enumValues: ['gh', 'app'] as const,
    description:
      'Which git credential a deployed hub (control box) uses: `gh` (default — the hub holds a GitHub token taken from your own `gh` login and does the git work itself, so boxes never receive a credential and nothing needs installing or approving on GitHub) or `app` (the hub holds a GitHub App private key and leases a 1-hour, single-repo token to each box, which is tighter but requires the repo owner to install the App). Deploy intent: it selects what `agentbox hub setup` / `hub deploy` provisions and which push mode a cloud box gets — it cannot reconfigure a hub that is already running.',
  },
  {
    key: 'hub.signInLinks',
    type: 'bool',
    globalOnly: true,
    stampKey: 'hub.signInLinksSince',
    description:
      "A testing aid, off by default: let the hub's owner mint one-time sign-in links for any member (`agentbox hub sign-in-link <email>`), so an automated tester signs in as each person without a password. A link works once, for 10 minutes by default, and only for an existing member; one with two-step sign-in on still gets the second step. Minting needs the hub's admin credential (the API key with the admin token), never a member's session or device token; the link goes only to that caller (the hub's log names a fingerprint, never the token). Every write of this key, and every hub restart, ends the links minted before. The risk: anyone holding that credential can become any member, so leave it off on a hub real people use. Read by the hub from the GLOBAL config of its own machine only (`--global`; a project config or `agentbox.yaml` cannot set it); on a control box set it with `agentbox hub update --sign-in-links` (`--no-sign-in-links` to turn it off). A vercel hub has no such config and never offers links.",
  },
  {
    key: 'hub.signInLinksSince',
    type: 'string',
    globalOnly: true,
    hidden: true,
    description:
      'When `hub.signInLinks` was last written (ISO time), recorded by every write of it. The hub refuses a sign-in link minted before it, so turning links off and on again never brings an old one back.',
  },
  {
    key: 'vnc.containerPort',
    type: 'int',
    description: 'Container-side noVNC port (advanced).',
    advanced: true,
  },
  {
    key: 'portless.enabled',
    type: 'bool',
    description:
      'Map each box web app to a https://<box-name>.localhost URL via the Portless proxy (Docker Desktop only; OrbStack already has .orb.local). Default: prompt.',
  },
  {
    key: 'portless.stateDir',
    type: 'string',
    description:
      'Host Portless state directory whose CA (ca.pem) is copied into boxes for trust (advanced; default: Portless’s own location).',
    advanced: true,
  },
  {
    key: 'autopause.enabled',
    type: 'bool',
    description:
      'Let the host relay periodically pause idle boxes when more than autopause.maxRunningBoxes are running.',
  },
  {
    key: 'autopause.maxRunningBoxes',
    type: 'int',
    description:
      'Target maximum number of simultaneously-running boxes before idle ones get auto-paused.',
  },
  {
    key: 'autopause.idleMinutes',
    type: 'int',
    description:
      'Minutes a box must be continuously idle (claude state) before it is eligible for auto-pause.',
  },
  {
    key: 'queue.enabled',
    type: 'bool',
    description:
      'Run `agentbox claude|codex|opencode -i <prompt>` jobs through the host-wide background queue (FIFO, capped by queue.maxConcurrent).',
  },
  {
    key: 'queue.maxConcurrent',
    type: 'int',
    description:
      'Max number of simultaneously-running boxes (across providers) before background `-i` jobs queue up instead of starting immediately. Per-invocation override: `--max-running <n>`.',
  },
  {
    key: 'queue.maxWorking',
    type: 'int',
    description:
      'Max agents actively working/thinking (quota-consuming) at once before background `-i` jobs queue. 0 = disabled (use the queue.maxConcurrent running-box gate). Counts all boxes, foreground + queued. Per-invocation override: `--max-working <n>`.',
  },
  {
    key: 'queue.idleGraceSeconds',
    type: 'int',
    description:
      'Seconds an agent must stay non-working before it frees its working slot (debounce against brief idle flaps between turns). Only used when queue.maxWorking > 0.',
  },
  {
    key: 'queue.openIn',
    type: 'enum',
    enumValues: ['none', 'split', 'window', 'tab'] as const,
    description:
      'When a background `-i` job finishes creating its box, where the host relay opens an attached terminal onto it: `none` (default — open nothing, just queue), `split`, `window`, or `tab`. Honored only when the submitting shell runs inside tmux, cmux, Herdr, or iTerm2 (the targeting is captured at submit time). Under cmux, `split` splits the pane you submitted from (falling back to the parent workspace, then a new workspace), `tab` adds a tab in the parent workspace, and `window` opens a separate workspace; under Herdr, `split` splits the pane you submitted from, `tab` adds a tab in the parent workspace, and `window` opens a separate workspace; iTerm2 opens relative to the frontmost window. Unlike `attach.openIn` there is no `same` mode — the box is created asynchronously, so it is always a fresh terminal.',
  },
  {
    key: 'cloud.useCurrentBranch',
    type: 'bool',
    description:
      "On cloud providers (daytona/hetzner), start new boxes on the host's current branch instead of forking a new agentbox/<box-name> branch. Overridden by an explicit --use-branch / --from-branch.",
  },
  {
    key: 'cloud.viaHub',
    type: 'bool',
    description:
      'When a control box is configured (relay.controlPlaneUrl), create cloud boxes ON the control box by default instead of on this machine (so they keep running with the laptop off). On by default; set false to always build cloud boxes locally. Overridden per-command by --via-hub / --local. Docker and remote-docker always build locally regardless.',
  },
  {
    key: 'maintenance.pruneProjectConfigs',
    type: 'bool',
    description:
      'Periodically delete ~/.agentbox/projects/<hash>/ dirs whose source workspace folder no longer exists.',
  },
  {
    key: 'maintenance.pruneProjectConfigsEvery',
    type: 'int',
    description: 'Run the orphan project-config sweep every N successful `agentbox create`.',
  },
  {
    key: 'history.capture',
    type: 'bool',
    description:
      "Ship the agent transcripts of this project's boxes to the hub's session history (default true). Set false in a project's config to keep that project's sessions out of the hub; the relay drops its boxes' transcripts at the host boundary.",
  },
  {
    key: 'history.retentionDays',
    type: 'int',
    description:
      "How many days the hub keeps a box session's transcript after the session's last activity (default 90). Read by the hub on its own machine; older sessions are deleted by the hub's hourly sweep.",
  },
  {
    key: 'history.hostSessions',
    type: 'bool',
    description:
      "Ship the agent sessions run directly on this PC (not in a box) to the hub's session history (default false). Set globally, it turns the relay's host-session watcher on for every project agentbox knows on this PC; set in a project's config, true allows and false denies that project whatever the global value. Only registered project folders are read. Sessions go to the configured hub (relay.controlPlaneUrl, with this PC's device token) or the local one. `agentbox sessions host` toggles it and shows the watcher's status.",
  },
  {
    key: 'history.materialize',
    type: 'bool',
    description:
      "Write the claude sessions of this project's boxes from the hub's session history into this PC's `~/.claude/projects/<project folder key>/` (default true), so `claude --resume` in the project lists them next to your own. The copy is the redacted one the hub stores. It is rewritten when the session changes and written again when it is missing, including after claude's own `cleanupPeriodDays` removed it. A file claude wrote on this PC is never overwritten. Needs the hub to know the project's folder on this machine (a box created from it, a registered project, or the checkouts registry). Set false globally or in a project's config to stop it; files already written stay.",
  },
  {
    key: 'history.contributeUsage',
    type: 'bool',
    description:
      "With a remote control box configured (relay.controlPlaneUrl), push this PC's usage metrics to it every few minutes so its Usage page counts this PC's local docker boxes and sessions (default true). Only metrics leave the PC: active intervals, token totals per day, push/commit/PR counts per day and box running time, keyed by box and session ids, agent and provider. No transcripts, box names, projects or branches. Set false to keep them on this PC; read by this PC's hub.",
  },
  {
    key: 'perf.retentionDays',
    type: 'int',
    description:
      "How many days the hub keeps each box's per-minute resource buckets (CPU, steal, cgroup throttling, pressure, disk, memory), from the in-box sampler's `box-status` samples (default 7). Read by the hub on its own machine; an hourly sweep deletes older minutes.",
  },
  {
    key: 'update.check',
    type: 'bool',
    description:
      'Daily background check for a newer published agentbox (npm registry) and menu-bar app (release sha sidecar), plus the "newer version available" nudge. At most one network probe per 24h; false disables both.',
  },
  {
    key: 'update.channel',
    type: 'enum',
    enumValues: ['auto', 'stable', 'nightly'] as const,
    description:
      'Which release channel `agentbox self-update` and `install app` follow: `auto` (default) follows the installed build, `nightly` opts into pre-release builds cut from the nightly branch, `stable` opts back out. Nightly always installs the newest build of EITHER channel, so a stable release supersedes the nightlies that preceded it.',
  },
  {
    key: 'update.registry',
    globalOnly: true,
    type: 'string',
    description:
      'npm registry base URL used when resolving provider-plugin updates during `agentbox self-update` / `agentbox plugin update`. Defaults to https://registry.npmjs.org. Point it at a mirror or a private registry when your plugins are not on the public one. Read from the GLOBAL config only: a project config or `agentbox.yaml` cannot choose where plugin code is installed from.',
  },
  {
    key: 'tools.gh.enabled',
    type: 'bool',
    description:
      "Whether the built-in `gh` host-tool grant is active. True (default) keeps the in-box `gh` shim routing GitHub operations through the host relay with the host's own `gh` auth; false revokes the grant so `gh` stops resolving in new boxes. Every other host tool is opt-in via `agentbox tools add` or an `agentbox.yaml` `tools:` request.",
  },
  {
    key: 'tools.request.enabled',
    type: 'bool',
    description:
      'Whether a box may ask the host for access to a new host CLI (`agentbox-ctl tool request <bin>`). True (default) raises a host approval prompt naming the box, the binary and the reason; false refuses the request outright so boxes can only use tools already granted.',
  },
  {
    key: 'skills.maxSkillBytes',
    type: 'int',
    description:
      "Largest skill (total bytes of its files, default 52428800 = 50 MB) that `agentbox skills` and the automatic first seed upload to the hub's skills library. A bigger skill is listed and skipped. The hub's own bound is its custody blob cap (AGENTBOX_CUSTODY_MAX_BLOB_BYTES, 100 MiB).",
  },
  {
    key: 'skills.notice',
    type: 'bool',
    description:
      "Whether `agentbox create` (without `--attach`), a queued `agentbox <agent> -i` run and `agentbox queue list` print one line naming this PC's skills that are not in sync with the hub's library (boxes only get the hub's copy). Default true; silent anyway when everything is in sync or the hub can't be reached.",
  },
  {
    key: 'share.endpoint',
    globalOnly: true,
    type: 'string',
    description:
      "Where the hub posts a public usage share (`agentbox usage share`, the Usage page's Share button). Default `https://agent-box.sh/api/share`; point it at a preview deployment's `/api/share` to test. Must be https (http only for localhost). Read by the hub from the GLOBAL config of the machine it runs on.",
  },
  {
    key: 'bench.share',
    globalOnly: true,
    type: 'enum',
    enumValues: ['off', 'on'] as const,
    description:
      "Send this hub's anonymous sandbox benchmark to agent-box.sh/bench once a day (default `off`). Only aggregates of complete UTC days leave the hub: counts and histograms of boot time per step, create failures by category, agent tokens/s, time to first token, model API errors and resource pressure (steal, cgroup throttling, PSI), keyed by provider, size, location, agent, model and a CPU work-score bucket, plus a random submitter id that changes monthly. No box, project, repo, branch, session, host or user names, ids or paths. `GET /api/v1/perf/share/preview` shows the exact JSON; `DELETE /api/v1/perf/share` deletes what was sent. Read by the hub from the GLOBAL config of the machine it runs on, on every hourly tick (no restart needed).",
  },
  {
    key: 'bench.endpoint',
    globalOnly: true,
    type: 'string',
    advanced: true,
    description:
      "Where the hub posts its benchmark submissions (bench.share). Default `https://agent-box.sh/api/bench`; for testing, point it at a local or preview site's `/api/bench`. Must be https (http only for localhost). Read by the hub from the GLOBAL config of its machine.",
  },
  {
    key: 'bench.lab.matrix',
    hidden: true,
    type: 'string',
    advanced: true,
    description:
      "What a lab benchmark run (`agentbox bench run`, `POST /api/v1/bench/lab/runs`) measures: a preset (`smoke` = one docker box, `standard` (default) = a spread of providers, sizes and locations, `full` = `standard` plus every listed size at each provider's default location) or comma-separated cells `provider[:size][@location]` (e.g. `hetzner:cx23@hel1,vercel:4`). Cells for a provider this hub has not configured are skipped. Each cell creates a box, runs one short claude turn, waits for its work score and disk probe, and destroys it. Read by the hub from the GLOBAL config of its machine.",
  },
  {
    key: 'bench.lab.concurrency',
    hidden: true,
    type: 'int',
    min: 1,
    advanced: true,
    description:
      'How many boxes a lab benchmark run measures at once (default 4). The hub also never runs more than `bench.lab.perProvider` boxes of one provider at once, since cloud accounts have small server quotas.',
  },
  {
    key: 'bench.lab.perProvider',
    hidden: true,
    type: 'int',
    min: 1,
    advanced: true,
    description:
      "How many boxes of one provider a lab benchmark run measures at once (default 2). Lab boxes share the provider account's quota with the user's own boxes.",
  },
  {
    key: 'bench.lab.retentionDays',
    hidden: true,
    type: 'int',
    min: 1,
    advanced: true,
    description:
      'How many days the hub keeps lab benchmark runs and their per-box results (default 400). They are copied out of the 7-day perf tables when each box is measured, so they outlive `perf.retentionDays`.',
  },
  {
    key: 'bench.lab.schedule',
    hidden: true,
    type: 'enum',
    enumValues: ['off', 'daily', 'monthly'] as const,
    advanced: true,
    description:
      "Run the lab benchmark (`bench.lab.matrix`) on a schedule: `off` (default), `daily` or `monthly` (the 1st), at the UTC hour `bench.lab.at`. The first scheduled run is at the first such time after the schedule is turned on, never at once; a run missed while the hub was down runs once when it is back. Each run creates and destroys real boxes on this hub's providers, at their list prices (`agentbox bench run --dry-run` shows the estimate). Read by the hub from the GLOBAL config of its machine every few minutes (no restart needed).",
  },
  {
    key: 'bench.lab.at',
    hidden: true,
    type: 'int',
    min: 0,
    max: 23,
    advanced: true,
    description:
      'The UTC hour (0-23) a scheduled lab benchmark run starts (default 3). See `bench.lab.schedule`.',
  },
  {
    key: 'bench.lab.endpoint',
    globalOnly: true,
    hidden: true,
    type: 'string',
    advanced: true,
    description:
      "Where the hub posts its lab runs (owner-only, AGENTBOX_BENCH_LAB). Default `https://agent-box.sh/api/bench/lab`; for testing, a local or preview site's `/api/bench/lab`. Must be https (http only for localhost). Read from the hub machine's GLOBAL config.",
  },
  {
    key: 'bench.lab.role',
    hidden: true,
    type: 'enum',
    enumValues: ['auto', 'server', 'local'] as const,
    advanced: true,
    description:
      'Which cells the lab presets give this hub (owner-only, AGENTBOX_BENCH_LAB): `server` the cloud providers, `local` docker (sized as this machine, e.g. `apple-m3-8c-8g`) and the installed plugin providers. `auto` (default): a deployed or exposed hub is a server; otherwise macOS and Windows are local, and Linux is local only with Docker Desktop. Explicit cells run whatever the role.',
  },
];

/**
 * Every addressable key: the built-ins above plus the settings declared by
 * agents installed with `agentbox agent add`.
 *
 * Resolved once at module load, exactly like `AGENT_SPECS` and for the same
 * reason: this is read as a constant in dozens of places, and an agent
 * appearing halfway through a command would be worse than one that appears on
 * the next. Every CLI invocation is a fresh process, so "the next command" is
 * immediately; the long-lived hosts (relay, hub) pick it up on restart.
 */
export const KEY_REGISTRY: readonly KeyDescriptor[] = [
  ...BUILTIN_KEY_REGISTRY,
  ...installedAgentKeys(),
];

const REGISTRY_BY_KEY = new Map<string, KeyDescriptor>(KEY_REGISTRY.map((d) => [d.key, d]));

export function lookupKey(key: string): KeyDescriptor | undefined {
  return REGISTRY_BY_KEY.get(key);
}

export class UserConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UserConfigError';
  }
}

export type ConfigScope = 'global' | 'project';
