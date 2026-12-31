// Box view model — normalized shape the UI renders, produced by
// lib/boxes/source.ts from the host's ~/.agentbox state (state.json + statuses).
import type { AgentId, AgentMode } from '@agentbox/core';
import type {
  BoxTaskSummary,
  HostSession,
  ManagerStatus,
  ManagerView,
  TimelineEvent,
  TimelineEventType,
  TimelineNoteKind,
  TimelinePr,
  TimelineStamp,
  Workspace,
  WorkTask,
  WorkTaskStatus,
} from '@agentbox/relay';
import type { AuthMode } from '@/lib/auth-config';

// The workspace domain's wire types are the store's own — re-exported here so
// UI/route code imports one place and @agentbox/relay stays a type-only edge.
export type {
  BoxTaskSummary,
  HostSession,
  ManagerStatus,
  ManagerView,
  TimelineEvent,
  TimelineEventType,
  TimelineNoteKind,
  TimelinePr,
  TimelineStamp,
  Workspace,
  WorkTask,
  WorkTaskStatus,
};

/** A workspace as the API serves it: the record plus its derived counts. */
export interface WorkspaceView extends Workspace {
  taskCounts: { open: number; done: number };
  /** How many manager sessions this workspace has, and how many are running now. */
  managers: { running: number; total: number };
}

export type BoxStatus = 'running' | 'paused' | 'stopped' | 'creating' | 'error';

/** One repo of a multi-repo box (`Box.repos`). */
export interface BoxRepoView {
  /** `.` for the repo at /workspace, else its folder under it. */
  path: string;
  repoKey?: string;
  /** Its host-sanctioned branch, else its create-time one. */
  branch: string;
  primary?: true;
  pr?: BoxPr;
}

export interface BoxPr {
  /** `owner/name`. */
  repo: string;
  number: number;
  url?: string;
  state: 'open' | 'ready' | 'merged' | 'closed';
}

/**
 * Token usage of an agent's current session (docs/agent-live-status-plan.md,
 * Phase 3), derived hub-side from the shipped transcript. Absent means "no
 * data", never zero.
 */
export interface AgentLiveUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  reasoning?: number;
  /** Size of the last request's context (not for pi). */
  contextTokens?: number;
  contextWindow?: number;
  /** Only when the agent records a cost (opencode, pi). */
  costUsd?: number;
  /** ISO time of the newest counted value. */
  updatedAt: string;
}

/** One agent's entry in `Box.agentStatus`. */
export interface AgentStatusWire {
  state: string;
  /** ISO time of the agent's last state report (every hook report, same state or not). */
  updatedAt?: string;
  /**
   * The current session's title: the transcript's (AI title, rename, session
   * name) once the hub has it, else the agent's cleaned pane title.
   */
  sessionTitle?: string;
  /** Opaque id of the session the agent is in now (box-side). */
  sessionId?: string;
  /**
   * The link that takes the session over from another device, when the agent
   * runs with Remote Control (antigravity). Read from the agent's pane in the box.
   */
  remoteControlUrl?: string;
  /** What the agent is doing: one line, at most 120 chars, redacted. */
  activity?: string;
  usage?: AgentLiveUsage;
}

/** A person as a payload names them: their id and display name. */
export interface UserRef {
  id: string;
  name: string;
}

/**
 * What the caller may do with a box, computed by the hub so clients do not
 * repeat the rules (lib/authz.ts decides them).
 */
export interface BoxAccess {
  /** Open a terminal on the box: its owner, a box with no owner, or an operator key. */
  attach: boolean;
  /** Reassign it: any signed-in member (the owner too, to hand it over). */
  reassign: boolean;
  /** Start, stop, pause, resume, rename, services, checkpoints. Absent from older hubs. */
  manage?: boolean;
  /** Git push, pull and branch ops. Absent from older hubs. */
  push?: boolean;
  /** Destroy the box. Absent from older hubs. */
  destroy?: boolean;
}

export interface BoxMemory {
  usedMiB: number;
  sizeMiB: number;
  /** What the guest itself has in use, from its latest resource sample. */
  guestUsedMiB?: number;
}

export interface Box {
  id: string;
  projectId: string;
  /** What to call the project: its card's `name`, unique over the listing. */
  projectName?: string;
  repo: string;
  branch: string;
  task: string;
  // Cosmetic user-set label (via rename), null when unset. `task` already folds
  // this in as the primary label; kept separate so the rename UI can seed its input.
  displayName?: string | null;
  agent: AgentMode;
  status: BoxStatus;
  createdAt: number;
  lastActivity: number;
  host: string;
  // Sandbox provider (docker | daytona | hetzner | vercel | e2b). Drives which
  // host "open in" targets are offered for this box on the detail page.
  provider: string;
  /**
   * The size the box was created with, in the provider's own grammar (hetzner
   * server type, DigitalOcean size slug, daytona `cpu-mem-disk`, vercel vCPUs).
   * Absent = not recorded (docker, or created with the provider default before
   * a size was passed).
   */
  size?: string;
  /**
   * Where the box runs, as the provider names it (hetzner location, DigitalOcean
   * region, daytona region). The LANDED location: hetzner can fail over from the
   * one asked for. Absent = the provider has no location, or not recorded.
   */
  location?: string;
  /**
   * Epoch ms the create finished, agent start included; `readyAt - createdAt`
   * is the boot time (benchmark Phase 1). Absent on boxes created before it.
   */
  readyAt?: number;
  // null when the metric has no host-side source yet (rendered as "—").
  commits: number | null;
  filesTouched: number | null;
  error?: string | null;
  // Host-openable URLs for the box's web service / VNC desktop. Null when the
  // box has no such endpoint or it isn't reachable (e.g. paused/stopped).
  // A RECORDED value: where the URL is an SSH forward, the port can differ from
  // the live one once the session has been re-established. Fine for rendering a
  // link or gating "has a web service"; resolve `GET /boxes/:id/web` before
  // opening one.
  webUrl?: string | null;
  vncUrl?: string | null;
  // ── Raw host-side fields (host/localhost topology only; the hosted/Postgres
  // source leaves them all undefined). Native clients (the tray app) key off
  // these instead of the UI-normalized fields above. ──
  // Raw provider runtime state. ABSENT on synthetic job boxes — its presence is
  // how a client tells a real box whose agent errored (state 'running', status
  // 'error') from a failed create job (no state). 'destroyed' exists only for
  // assignability from BoxState; the list never emits it.
  state?: 'running' | 'paused' | 'stopped' | 'missing' | 'destroyed';
  name?: string;
  // Absolute host path of the project — host topology only, never hosted.
  projectRoot?: string;
  projectIndex?: number;
  vncEnabled?: boolean;
  // Always-on box (`BoxRecord.persistent`, from `box.persistent`/`--persistent`):
  // never auto-paused, never idle-lapsed, skipped by prune, restarted by the
  // relay's boot reconcile. Absent/false = an ordinary expendable box.
  persistent?: boolean;
  gitWorktrees?: Array<{ kind?: string; branch?: string }>;
  // Does this box's workspace have a git repo AT ALL? False means no worktree,
  // no branch, nothing for pull/push/checkout to act on — clients HIDE their git
  // UI on it. Derived host-side on read (recorded worktrees, else a `.git` probe
  // of the project root) rather than persisted, so it is right for boxes that
  // already existed and stays right if the project later gains a repo.
  //
  // `undefined` is NOT false: the hosted/Postgres source and synthetic job rows
  // say nothing, and a client must treat silence as "show", never as "hide".
  hasGit?: boolean;
  // Roll-up of the workspace tasks assigned to this box, so a list row can show
  // "3 / 4" and what the box is on without a second request. Absent when the box
  // has no tasks AND on the hosted/Postgres path (which holds no workspaces) —
  // like `hasGit`, silence means "no data", never "zero tasks".
  tasks?: BoxTaskSummary;
  // The manager session (a host claude/codex session, or one the hub runs) that
  // created this box. Like `tasks`, silence means "no data": a box made from the
  // web UI or the tray has no manager, and the hosted path holds none at all.
  managerId?: string;
  // Whose box it is and who asked for it, as user ids, on a hub with users.
  // Internal: the boxes procedures turn them into `owner`, `createdBy` and
  // `access` for the caller (`app/(boxes)/lib/box-owner.ts`) and drop them.
  ownerUserId?: string;
  createdByUserId?: string;
  triggeredByUserId?: string;
  owner?: UserRef;
  createdBy?: UserRef;
  triggeredBy?: UserRef;
  access?: BoxAccess;
  // A reassign that failed part-way: the box refuses attach until one finishes.
  assignIncomplete?: { to: UserRef; step?: string; error: string };
  // The box's pull request, from the workspace timeline (matched by box id, else
  // by branch) and the last GitHub sync. Like `tasks`, silence means "no data":
  // no known PR, no workspace, or the hosted path.
  pr?: BoxPr;
  // One entry per repo, ONLY on a box with two or more (multi-repo-plan §5);
  // absent on a single-repo box, whose `branch`/`pr` say it all. `branch`/`pr`
  // above stay the primary's.
  repos?: BoxRepoView[];
  // The box's agent declares a state backup (`AgentSyncSpec.stateBackup`), so
  // `POST /boxes/{id}/backup` captures its IDENTITY and not merely a workspace.
  // True for a service bot (openclaw); absent for a coding-agent box, whose
  // backup would be a directory copy nobody asked for.
  supportsBackup?: boolean;
  // This hub owns and runs the box itself (`boxOwningHubIsLocal`): docker or a vz
  // VM it built. A PC reads it from its own hub to tell its boxes from adopted
  // control-box copies. Absent on the hosted plane.
  hostedHere?: boolean;
  // The box's web/VNC URLs are SSH forwards on the resolving hub's loopback
  // (hetzner, DO): a client on another machine resolves them through its own hub.
  sshForwardLinks?: boolean;
  // The box opens in a native window on the hub's Mac (`POST /boxes/{id}/display`):
  // vz-macos and vz-omarchy. Absent for everything else.
  nativeScreen?: boolean;
  // A running vz box's memory on the hub's Mac (vz-memory-plan Phase 1): what the
  // VM holds, counted as the plan says, against its configured size. Absent for
  // any other box and when the helper does not answer.
  memory?: BoxMemory;
  // Every reporting agent's activity + session title, keyed by agent id. THE
  // source; the five named fields below are its derived projection, kept because
  // the macOS tray decodes the three title keys BY NAME and a client older than
  // this build reads nothing else. An agent outside the built-in three appears
  // only here.
  agentStatus?: Record<string, AgentStatusWire>;
  claudeSessionTitle?: string;
  codexSessionTitle?: string;
  opencodeSessionTitle?: string;
  claudeActivity?: string;
  codexActivity?: string;
  opencodeActivity?: string;
  // Live shell-session count (docker only; the persisted status has none for
  // cloud/registered boxes). Drives `agentbox list`'s SHELLS column. Absent →
  // the CLI renders `-`.
  shellCount?: number;
  // ── Adoption / reconstruction fields. A thin CLI (`agentbox ls`, and Step 4's
  // box resolution) rebuilds a drivable local record from THIS payload instead
  // of the internal `/admin/store` registration wire, so the API carries every
  // NON-SECRET field `registrationToBoxRecord` needs. Tokens (relay/bridge/
  // preview) are deliberately omitted — a fresh adoption re-mints them. Populated
  // for cloud boxes; absent (undefined) for docker and synthetic `job:` rows. ──
  // Provider-native sandbox id (the handle the backend SDK resolves).
  sandboxId?: string;
  // The box repo's origin remote URL, from its registration. Lets project-scoped
  // `ls` match a box to the cwd's repo by identity — needed for a registered box
  // with no local `projectRoot`, and for ANY box seen through a REMOTE hub, whose
  // `projectRoot` is the control box's path and so can't match this laptop's.
  originUrl?: string | null;
  // The machine the box was created from (multi-PC host-reach goes there first),
  // from its registration: `getMachineId()` of that PC and its hostname.
  // Absent for a box built on the hub with no requesting PC, or registered
  // before origins were recorded.
  originMachineId?: string;
  originMachineLabel?: string;
  // Public IP/host of the box's VM (direct-SSH providers: hetzner/digitalocean).
  publicHost?: string;
  // Daytona sandbox class (`container` | `linux-vm`). A PC adopting the box
  // needs it: exec, pause and attach branch on it and no SDK call reads it back.
  sandboxClass?: string;
  // Resolved base image / snapshot ref the sandbox booted from.
  image?: string;
  // In-box WebProxy port (cloud boxes bind a non-privileged port).
  webPort?: number;
  // Token-authed preview URLs keyed by in-box port (mirrors CloudBoxFields).
  previewUrls?: Record<number, string>;
  // The agent the box was created for → BoxRecord.lastAgent.
  lastAgent?: AgentId;
  // The agents the box was created for, service agents included (openclaw is
  // dropped from a registration's normalised `lastAgent`). What `hub adopt` re-registers the box with.
  agents?: string[];
  /** Other agents' logins this box borrows as model auth (`--model-auth`). Read-only. */
  borrowedCredentials?: string[];
  /**
   * Named LLM account per agent (`{ claude: 'work' }`), raw from the record or
   * registration; absent = every agent on its default login. Read-only.
   * (llm-accounts Phase 3; labels/kinds arrive with Phase 5's `accounts` list.)
   */
  accounts?: Record<string, string>;
  /**
   * The kind of each entry of `accounts`, from the hub machine's account
   * store (`[{ agent, account, kind? }]`). An account the store does not
   * have keeps only its id. Read-only. (llm-accounts Phase 5.)
   */
  accountsInfo?: Array<{
    agent: string;
    account: string;
    kind?: 'login' | 'setup-token' | 'api-key';
  }>;
  /**
   * The subscription each of the box's agents runs on, `<agent>/<account>`
   * (`{ claude: 'claude/work', openclaw: 'codex/default' }`; a borrower counts
   * under its lender). Derived from `accounts` + `borrowedCredentials` with no
   * extra read, so `agentbox ls` can show it. Read-only. (credentials-tui Phase 1.)
   */
  subscriptions?: Record<string, string>;
  /** The library MCP servers the box was served, with placement and `behind`. */
  mcpServers?: { name: string; placement: 'box' | 'hub' | 'pc'; behind?: boolean }[];
  /**
   * The box's account switches, newest last, at most 10 (hub settings 3c):
   * `how` is `env` (restarted with the token) or `file` (the login written into
   * the box's own credential file); `reason` is `manual` or `limit`. Read-only.
   */
  accountSwitches?: Array<{
    at: string;
    agent: string;
    from: string;
    to: string;
    how: 'env' | 'file';
    reason: 'manual' | 'limit';
  }>;
  /**
   * The hub egress proxy this box's agents use (`{ mode: 'forward', upstream }`,
   * `upstream` = the hub proxy's `host:port` as the box dials it); absent = LLM
   * traffic goes direct. Fixed at create. Read-only. (llm-accounts Phase 7.)
   */
  llmProxy?: { mode: 'forward'; upstream: string };
  /** Per agent, the create-time skip-permissions choice every relaunch follows. */
  skipPermissions?: Record<string, boolean>;
  /** Per agent, `true` when it was launched at create with Remote Control; every relaunch adds it. */
  remoteControl?: Record<string, boolean>;
  // Sync federation shape ('cloud' | 'control-plane'); a hub-created box is
  // 'control-plane'. Absent for docker.
  topology?: string;
}

export interface Project {
  id: string;
  name: string;
  repo: string;
  defaultBranch: string;
  /**
   * The workspace this project was discovered under, when one lists it. Lets a
   * client group projects by workspace without fetching the workspace listing.
   */
  workspaceId?: string;
  /**
   * `multi-repo`: a hub record holding several repos (`mr-` id,
   * docs/plans/multi-repo-plan.md §3.5). Absent on a repo project.
   */
  kind?: 'multi-repo';
  /** A multi-repo project's repos; `repo` and `originUrl` are the primary's. */
  repos?: { url: string; path: string; primary?: true }[];
  /** A multi-repo project's container folder per machine id. */
  hosts?: Record<string, { folder: string; label?: string; seenAt: string }>;
  /**
   * The host repo's currently checked-out branch (`git rev-parse --abbrev-ref HEAD`),
   * i.e. the base a new box would fork from. `null` when detached, unavailable, or on
   * the hosted/Postgres path (no local host repo). Only the localhost hub populates it.
   */
  currentBranch?: string | null;
  /**
   * The host project has no `agentbox.yaml` and no default snapshot, so a new
   * box starts from a bare base. The create modal offers the setup wizard (seed
   * the agent's first turn to generate `agentbox.yaml`) when this is true. Only
   * the localhost hub populates it; undefined on the hosted/Postgres path.
   */
  needsSetup?: boolean;
  provider: string;
  createdAt: number;
  /**
   * The project repo's origin remote URL, when known. Populated by the hosted
   * (control-box) source from the box registration so the remote hub's project
   * page can show where the repo lives; undefined on the localhost path (the
   * page falls back to `repo`).
   */
  originUrl?: string | null;
  /**
   * Custody `projects/<slug>` key (`owner__repo`) for the project's seed
   * material, when a box registered one. The project page joins on this to read
   * the seed/custody status. Hosted source only.
   */
  projectSlug?: string | null;
  /**
   * Every custody `projects/<slug>` key this project's files may sit under,
   * best first (repo key alias-expanded where the folder is, origin-derived,
   * registered, legacy `owner__repo`). Clients join custody on these rather
   * than re-deriving repo keys. Empty when the project has no git identity.
   */
  custodySlugs?: string[];
  /**
   * What the last create for this project picked — the pre-selection a create
   * picker should open on. Advisory, never a contract: `lastProvider` may be a
   * `docker:<alias>` host spec and either may name a provider/agent this host no
   * longer offers, so clamp both against the live catalogs (see
   * `project-defaults.ts`). Absent when nothing has been recorded yet.
   */
  lastProvider?: string | null;
  lastAgent?: string | null;
  /** Epoch ms of that create (`createdAt` is epoch ms too). */
  lastUsedAt?: number | null;
}

export interface User {
  login: string;
  name: string;
}

// A pending host-action approval, flattened from the relay's in-process prompt
// map. The UI joins `boxId` to a Box (from the same HubState) for display.
export interface Approval {
  id: string;
  boxId: string;
  /**
   * Which widget to draw. Absent means `confirm` (older hubs). `open-link` is
   * not a question: it carries a `url` the client is asked to open on ITS own
   * machine, answering with `openedByClient` so the host doesn't open it too.
   */
  kind?: 'confirm' | 'select' | 'text' | 'open-link';
  message: string;
  detail?: string;
  command?: string;
  cwd?: string;
  argv?: string[];
  defaultAnswer: 'y' | 'n';
  createdAt: number;
  /** `open-link` only: the http(s) URL to open. */
  url?: string;
  /** `open-link` only: the host already approved it — open without asking. */
  autoOpen?: boolean;
  /** `open-link` only: present when the box has a desktop, so "open in the box" is a choice. */
  targets?: ('host' | 'box')[];
  /** `open-link` only, with `targets`: the `box.openLinksIn` pick, drawn as the primary button. */
  preferredTarget?: 'host' | 'box';
  /** `open-link` only: the link's login callback on the box's loopback, and whether it is forwarded here. */
  callback?: {
    port: number;
    path: string;
    forwarded: boolean;
    reason?: 'port-in-use' | 'remote-hub' | 'unsupported' | 'failed';
  };
  /** The box owner's, on a hub with users. */
  owner?: UserRef;
  /** The box is the viewer's; absent on a hub without users or for a box with no owner. */
  mine?: boolean;
}

// A provider the box could be created on. `configured` = usable on this host
// (docker always; a cloud provider needs its base baked — see app/(system)/lib/provider-list.ts). The
// modal disables unconfigured options and shows `reason`.
/** Answer to `POST /api/v1/providers/{id}/size-check`. */
export interface ProviderSizeCheck {
  /**
   * The size will NOT take effect on a plain create — the base has to be
   * re-baked at it first (`prepare` with `{ size, force: true }`).
   */
  rebakeRequired: boolean;
  /** Why, in the provider's own words. Present only when `rebakeRequired`. */
  reason?: string;
  /**
   * Only when a `location` was asked about and the provider has a live catalog
   * (hetzner, digitalocean, daytona): whether a box of this size (empty = the
   * configured default) can be created there. Absent = nothing to say.
   */
  offered?: boolean;
  /** Why not, and what is offered there instead. Present only when `offered` is false. */
  offeredReason?: string;
}

export interface ProviderOption {
  id: string;
  label: string;
  configured: boolean;
  /** Set on the row this hub's `box.provider` names; absent on every other row. */
  default?: boolean;
  // ── the provider's declarative descriptor, straight through ──
  // Sourced from a sync snapshot (the built-in table, or `~/.agentbox/plugins.json`
  // for a community provider), so these are always present and cost nothing to
  // serve. Clients use them INSTEAD of hardcoding provider names: render the
  // credential form from `credentials.fields`, pace a progress bar with
  // `bake.*ProgressSteps`, gate capability-specific UI on `capabilities`.
  kind?: 'local' | 'cloud';
  credentials?: {
    envKeys: readonly string[];
    fields: readonly {
      key: string;
      label: string;
      optional?: boolean;
      /** Absent means secret — mask it. */
      secret?: boolean;
      hint?: string;
    }[];
  };
  bake?: {
    required: boolean;
    approxMinutes: string;
    createProgressSteps?: number;
    bakeProgressSteps?: number;
  };
  capabilities?: {
    checkpoints: boolean;
    checkpointReboots: boolean;
    ssh: boolean;
    persistentSsh: boolean;
    directBoxSsh: boolean;
    inbound: boolean;
    directGit: boolean;
    resync: boolean;
    prune: boolean;
    vnc: boolean;
    dind: boolean;
    /** 'stop' = pause powers the box off. Relabel the control; don't hide it. */
    pauseSemantics: 'freeze' | 'stop';
    hubRoutable: boolean;
    timeoutModel?: 'absolute' | 'inactivity';
    /** A desktop the hub's Mac can open in a window (vz-macos, vz-omarchy). */
    nativeScreen?: boolean;
  };
  sizes?: readonly { key: string; label: string }[];
  /**
   * Placeholder for a free-text size. Its PRESENCE is what says `sizes` is an
   * open list — render a custom-value field only when there is a hint for it.
   */
  sizeHint?: string;
  /**
   * 'bake' = the size is fixed when the base is baked and rejected per-create,
   * so a change has to go through `POST /providers/{id}/prepare` with
   * `{ size, force: true }` first. Absent/'create' = it rides the create.
   */
  sizeAppliesAt?: 'create' | 'bake';
  /**
   * Locations to offer in a create picker, most common first. Each key is a
   * literal `--location` value for THIS backend. Absent = no location knob. The
   * picker's default is "send no location" (configured/provider placement),
   * never `regions[0]`.
   */
  regions?: readonly {
    key: string;
    label: string;
    /**
     * Sizes to offer when this region is chosen, replacing `sizes` (hetzner's
     * cx line is EU-only). The first is the region's default size.
     */
    sizes?: readonly { key: string; label: string }[];
  }[];
  /** Placeholder for a free-text location. Its PRESENCE says `regions` is an open list. */
  regionHint?: string;
  // Whether the provider has credentials on this host (docker: always true). A
  // cloud provider can have credentials but not yet be `configured` (baked).
  hasCredentials?: boolean;
  // Id of an in-flight bake (prepare) job for this provider, if any — lets the
  // settings UI resume the streamed progress.
  jobId?: string;
  reason?: string;
  // Freshness of an already-baked base image/snapshot vs the current runtime
  // build context. Only populated when the client asks (GET /api/v1/providers
  // ?freshness=1) — computing it loads provider code + hashes the build context,
  // so it stays OFF the default fast path. 'stale' means `agentbox prepare
  // --provider <id>` should be re-run; 'unknown' = couldn't verify (e.g. a dev
  // tree without a built runtime); absent = not requested. Docker reports real
  // freshness too ('unprepared'/'stale' = the next create will bake first) —
  // it stays `configured: true` regardless, since its base self-heals.
  baseStatus?: 'fresh' | 'stale' | 'unprepared' | 'unknown';
  // Human-readable reason when baseStatus === 'stale' (the fingerprint delta).
  baseStaleReason?: string;
  // Which files actually differ, when baseStatus === 'stale'. Only computed for
  // stale rows (it re-hashes the build context).
  bakeDiff?: BakeDiff;
  // WHICH MACHINE this row describes. 'hub' means the state was read from the
  // configured control box, because that is where boxes on this provider are
  // actually created and baked (`cloud.viaHub`) — so this host's own bake is
  // irrelevant to it. Docker and remote-docker are always 'local': their bases
  // are local images, not portable snapshots. Absent = local (the plain,
  // no-control-box case).
  origin?: 'local' | 'hub';
  // The control box's URL, for the out-links on an `origin: 'hub'` row. Actions
  // on a remote provider belong to the remote hub's own UI.
  hubUrl?: string;
}

/**
 * The per-file explanation behind a `stale` verdict.
 *
 * `hasManifest: false` means the base was baked before per-file manifests were
 * recorded, so there is nothing to diff against — the UI says so and points at a
 * re-bake rather than guessing which file moved.
 */
export interface BakeDiff {
  hasManifest: boolean;
  /**
   * A manifest exists but the CURRENT hashes couldn't be computed (e.g. a dev
   * tree with no staged runtime), so there is nothing to diff against. Distinct
   * from `hasManifest: false`, which means a re-bake would actually help.
   */
  liveUnavailable?: boolean;
  changed?: { rel: string; from: string; to: string }[];
  added?: string[];
  removed?: string[];
}

/**
 * One agent the hub can start (`GET /api/v1/agents`).
 *
 * Read this INSTEAD of hardcoding agent names: the hub builds it from the agent
 * registry, so an agent installed with `agentbox agent add` appears with no UI
 * change — the same rule {@link ProviderOption} carries for community providers.
 */
export interface AgentOption {
  id: string;
  label: string;
  /**
   * Whether this machine holds the agent's config dir or a saved AgentBox login.
   * A hint for what to offer first, NOT a gate — an agent installs on demand in
   * the box. Absent means the hub has no host to answer for (the hosted plane),
   * which is unknown rather than false.
   */
  installed?: boolean;
  /**
   * What the agent IS: a `tui` agent is a session you attach to, a `service`
   * agent is a daemon the box hosts. Absent means unknown (a catalog served
   * with no host scope), never `tui`.
   *
   * A client needs it to show the defaults the API will apply — most visibly,
   * a service agent's box is always-on unless the caller says otherwise.
   */
  surface?: 'tui' | 'service';
}

export interface HubState {
  user: User;
  projects: Project[];
  /** Registered workspaces. Empty on the hosted/Postgres path (host state only). */
  workspaces: WorkspaceView[];
  boxes: Box[];
  approvals: Approval[];
  providers: ProviderOption[];
  // Active gate: 'password' (hetzner/vercel) drives the topbar sign-out; 'token'
  // (localhost) and 'off' show none.
  authMode: AuthMode;
  // The control box this hub operates through (`relay.controlPlaneUrl`), when
  // configured. Present on the PC's localhost hub; null on the control box
  // itself. The topbar links to it so the local hub doesn't pretend to be the
  // brain when a control box holds the shared state.
  controlPlane?: { url: string } | null;
}

export const statusMeta: Record<BoxStatus, { label: string; badgeClass: string }> = {
  running: { label: 'running', badgeClass: 'badge-run' },
  paused: { label: 'paused', badgeClass: 'badge-pause' },
  stopped: { label: 'stopped', badgeClass: 'badge-stop' },
  creating: { label: 'creating', badgeClass: 'badge-create' },
  error: { label: 'error', badgeClass: 'badge-err' },
};
