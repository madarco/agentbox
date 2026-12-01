import type { HostSessionsBackend } from '../backend/history-host';
import type { AddBoxAgentResult } from '../backend/box-agents';
import type { SwitchRequest, SwitchResult } from '../backend/account-switch';
import type { SkillsBackend } from '../backend/skills-backend';
import type { PcSkillsBackend } from '../backend/skills-pc';
import type {
  HubState,
  ManagerView,
  ProviderOption,
  ProviderSizeCheck,
  WorkspaceView,
} from './types';
import type { AgentId } from '@agentbox/core';
import type { GitAccountView } from '@agentbox/relay';
import type {
  ManagerBackend,
  TimelineBackend,
  TimelineMeta,
  WorkspaceBackend,
} from '../../app/(workspaces)/lib/backend-types';

export type * from '../../app/(workspaces)/lib/backend-types';
import type {
  AddWorkspaceInput,
  BoxTaskSummary,
  CheckoutFilter,
  CheckoutRecord,
  CheckoutReport,
  HostSession,
  ManagerBoxTarget,
  ManagerHeartbeat,
  ManagerRegistration,
  ManagerStatus,
  TimelineEvent,
  TimelineEventInput,
  TimelineEventType,
  TimelineNoteKind,
  TimelinePr,
  TimelineStamp,
  WorkspaceProjectInput,
  WorkTask,
  WorkTaskExternalRef,
  WorkTaskStatus,
} from '@agentbox/relay';

// Result of a lifecycle server action.
// `refused`: the hub said no before trying (an unknown box, a box mid account
// switch, an op the provider lacks). Not a lifecycle failure, so the activity
// ledger keeps it out of the failure rates (benchmark Phase 1).
export type ActionResult = { ok: true } | { ok: false; error: string; refused?: true };

// Result of registering or creating a project: the registry id (hash of the
// canonical root) and that root, so a client can select the project without a
// second `GET /projects`.
export type ProjectResult = { ok: true; id: string; path: string } | { ok: false; error: string };

// `POST /projects` create shape: make `<parent>/<name>` and register it.
export interface CreateProjectInput {
  parent: string;
  name: string;
  // `git init` + a `.gitignore` (`.agentbox/`) + an initial commit on `main`, so
  // an in-container worktree has a HEAD to branch from. Off = an empty folder.
  git: boolean;
}

// Result of a box git/service operation that runs a command in the box. On
// success it carries the command's stdout/stderr so the UI can surface git's
// output; on failure `error` is the trimmed stderr (or a resolve error).
// `exitCode` is the failing box command's own exit code when the failure came
// from a non-zero exec (not a resolve error) — carried so a client can surface a
// faithful exit (e.g. 64 for `git push --host-only` with no host checkout), which
// the /api/v1 code→exit table can't otherwise express.
export type BoxOpResult =
  | { ok: true; stdout?: string; stderr?: string }
  | { ok: false; error: string; exitCode?: number; refused?: true };

// Host apps a box can be opened in (`agentbox open --in <app>`). Mirrors the
// CLI's OPEN_IN_APPS (apps/cli/src/commands/_open-in.ts); duplicated here to keep
// @agentbox/* packages out of the Next bundle, like AGENTS/PROVIDERS in validate.ts.
export type OpenInApp = 'claude' | 'codex' | 'herdr' | 'cmux' | 'vscode' | 'iterm2' | 'finder';

// One app's install/eligibility, as reported by the CLI's `open --targets --json`.
// `providers` (when present) limits the app to boxes on those providers (e.g.
// codex -> ['hetzner']); omitted means any provider.
export interface OpenTargetInfo {
  available: boolean;
  /** Why the app is unavailable (install hint); present only when !available. */
  reason?: string;
  providers?: string[];
}

export type OpenTargetsReport = Record<OpenInApp, OpenTargetInfo>;

// `supported` is false when the hub can't launch host GUI apps at all (a remote
// hub profile, or a non-macOS host) — the UI then shows no Open-in controls.
// `targets` is null in that case, or when the host probe failed.
export interface OpenTargets {
  supported: boolean;
  targets: OpenTargetsReport | null;
}

// One supervised service, normalized from either a live `agentbox-ctl status`
// pull or the persisted box-status snapshot. Fields absent in the persisted
// snapshot (pid/restarts/lastExitCode/command) are filled with nulls/defaults.
export interface ServiceView {
  name: string;
  state: string;
  pid: number | null;
  restarts: number;
  lastExitCode: number | null;
  blockedOn: string[];
  command: string;
  /**
   * Whether the service declares a `ready_when` probe. A probed service enters
   * `running` when its process spawns and only reaches `ready` once the probe
   * passes, so a caller waiting for it to be UP must not accept `running` here.
   *
   * Optional because a box whose ctl predates the field sends neither half;
   * absent means "treat as unprobed", matching `BoxStatusServiceEntry.probed`.
   */
  probed?: boolean;
}

export interface TaskView {
  name: string;
  state: string;
}

export interface PortView {
  port: number;
  service: string | null;
}

// A box's agentbox.yaml task/service/port status. `source` says where it came
// from: a live in-box pull, the persisted snapshot (box paused/stopped), or
// unavailable (box gone / never reported).
export interface ServicesResult {
  source: 'live' | 'persisted' | 'unavailable';
  services: ServiceView[];
  tasks: TaskView[];
  ports: PortView[];
  error?: string;
}

// A minted, ready-to-open noVNC viewer URL. Cloud signed URLs carry a TTL
// (default 3600s), so this is resolved ON DEMAND and never persisted onto the
// Box payload — which is why its `vncUrl` is null for daytona/vercel/e2b.
export type VncUrlResult = { ok: true; url: string; ttl?: number } | { ok: false; error: string };

/**
 * A service agent's web URL, plus the sign-in link when its UI takes an auth
 * token from the URL fragment.
 *
 * `signInUrl` is null for a box whose agent declares no such field, and for one
 * whose daemon has not written its token yet — the caller opens `url` and the
 * user is asked for the token, which is exactly the old behaviour.
 *
 * `signInPending` separates those two: TRUE means this box hosts a daemon that
 * DOES have a token and could not give one — it is still starting, or still
 * onboarding — so `url` right now opens its sign-in prompt at best and a dead
 * port at worst. A client that opens the link anyway shows the user a broken
 * page and no reason for it; one that reads this can say "not ready yet" and
 * offer to wait. FALSE means the plain `url` is the right and complete answer.
 */
export type BoxWebUrlResult =
  | { ok: true; url: string; signInUrl: string | null; signInPending: boolean }
  | { ok: false; error: string };

// Live git summary for the box detail panel. `box.branch` from getData() goes
// stale after a checkout, so the panel reads this instead.
export interface GitInfo {
  ok: boolean;
  branch?: string;
  dirty?: boolean;
  ahead?: number;
  behind?: number;
  error?: string;
}

// Box-shaping knobs the CLI's `agentbox create` resolves before enqueuing, so a
// create routed through the hub builds the SAME box the old inline path did.
// Mirrors @agentbox/relay's QueueJobCreateOpts (kept import-free here, like
// OpenInApp/PROVIDERS, so the heavy packages stay out of the Next bundle). Every
// field is optional; absent → the worker's config default. The web UI sends none
// of these (its create is a plain default box).
export interface CreateBoxOpts {
  image?: string;
  /** Start from this checkpoint (`--snapshot`); else the project's default. */
  snapshot?: string;
  /**
   * Whether `snapshot` is the `--snapshot` flag (`flag`: not found fails the
   * create) or a configured default (`default`: not found → base + warning).
   * Absent = `default`. docs/hub-checkpoints-plan.md.
   */
  snapshotSource?: 'flag' | 'default';
  hostSnapshot?: boolean;
  withPlaywright?: boolean;
  withEnv?: boolean;
  /** Gitignore-bypassing env/config files to copy in (`--with-env` / wizard picks). */
  envFiles?: string[];
  vnc?: boolean;
  /** `--persistent` / `--no-persistent`: always-on box (config `box.persistent`). */
  persistent?: boolean;
  /** Library skill selection (`--skills`, `--skip-skills`, `--no-skills`). */
  skills?: { none?: boolean; include?: string[]; exclude?: string[] };
  /** Other agents' host logins to seed as model auth (`--model-auth`; service agents). */
  borrowCredentials?: string[];
  /**
   * Named LLM account per agent (`--account`). Resolved and validated against
   * THIS machine's account store; agents left out fall back to `<agent>.account`.
   */
  accounts?: Record<string, string>;
  /**
   * `--llm-proxy`: route the box's LLM traffic through this hub's egress proxy
   * (llm-accounts Phase 7). Absent → the project's `llm.proxy`. The upstream is
   * resolved here, from this hub's own `llm.proxyPort` / `llm.proxyUrl`.
   */
  llmProxy?: 'off' | 'forward';
  /**
   * The requester's committer identity (the CLI's project `git config`). Absent
   * → this hub's `git.identity.*` default, then this machine's own git config.
   */
  gitIdentity?: { name: string; email: string };
  resync?: boolean;
  sharedDockerCache?: boolean;
  portless?: boolean;
  memory?: string;
  cpus?: string;
  pidsLimit?: string;
  disk?: string;
  /** Cap commits in the cloud-seed git bundle (0 = full history). */
  bundleDepth?: number;
  /** VM size for cloud providers (hetzner type / daytona cpu-mem-disk / vercel vCPU). */
  size?: string;
  /**
   * The provider-shaped knobs the submitting machine resolved, allowlisted on
   * the way in. Carried as one blob because enumerating them key by key is what
   * kept going stale.
   */
  providerOptions?: Record<string, string | number | boolean>;
  /** Datacenter / region (hetzner / digitalocean). */
  location?: string;
  /** `location` came from a typed `--location`: a pin, never failed over. */
  locationPinned?: boolean;
  /** VPS firewall access policy (locked | open | CIDR list). */
  inbound?: string;
  /** `-b`: reuse an existing branch instead of forking agentbox/<name>. */
  useBranch?: string;
  /** `--build`: force a local docker base build instead of pulling. */
  build?: boolean;
  /** `--no-credential-sync` → false. */
  credentialSync?: boolean;
  /** GHCR ref the base is pulled from (docker + daytona). */
  imageRegistry?: string;
  /** `git.pushMode` (`--dangerously-with-credentials` → 'direct'); cloud only. */
  gitPushMode?: 'auto' | 'relay' | 'lease' | 'direct';
  /** SSH destination whose docker engine runs a remote-docker box. */
  remoteHost?: string;
  /** Per-box `--no-dangerously-skip-permissions` opt-out. */
  dangerouslySkipPermissions?: boolean;
  sessionName?: string;
  /**
   * carry: entries the CLI resolved + approved on the host (`ResolvedCarryEntry[]`
   * from @agentbox/core — typed `unknown[]` here to keep that package out of the
   * Next bundle; the backend re-casts). Host-path metadata the worker reads at
   * create time — only meaningful when the worker runs on the same machine as the
   * files (the local file-queue path).
   */
  carry?: unknown[];
  /**
   * Approve the project's `carry:` block without asking — the API equivalent of
   * the CLI's `--carry-yes`. `clone` sets it: it has no human to ask, and it
   * inherits the grant the source box already holds for this project.
   */
  carryYes?: boolean;
  /**
   * Decline the project's `carry:` block without asking — the API equivalent of
   * the CLI's `--carry skip` / `AGENTBOX_CARRY=skip`. A CLI create runs the gate
   * on the host and posts its ANSWER here; without this the hub would re-ask a
   * `required` prompt with nobody to answer it and refuse the create.
   */
  carrySkip?: boolean;
  /**
   * Re-open a carry approval this project already gave — the API equivalent of
   * `--carry ask`. A standing approval is otherwise invisible to a GUI client,
   * which would leave no way to review or withdraw permission to copy host
   * secrets from the web UI or the tray.
   */
  carryAsk?: boolean;
  /**
   * Answers to the questions GET/POST create-preflight returned
   * (`PromptAnswer[]` from @agentbox/core — typed `unknown[]` here to keep that
   * package out of the Next bundle). A create that omits an answer to a
   * `required` prompt is refused rather than silently defaulted.
   */
  promptAnswers?: unknown[];
  /**
   * Put a backed-up bot's IDENTITY back after the box is up — set only by
   * `POST /projects/:id/restore`, never by a plain create.
   *
   * The workspace half needs nothing here: the staged tree IS the new box's
   * project, so it rides the ordinary create. The state half cannot, because it
   * belongs inside the agent's own config dir and the daemon must already own
   * that dir — so the worker waits for the service to come up ON ITS OWN, stops
   * it, pushes `<bundleDir>/state` in, and restarts. That ordering is forced by
   * openclaw's `run_once: marker` onboard task, whose marker lives on the box
   * ROOTFS and therefore fires on every fresh box whatever the volume holds:
   * letting it run and then replacing what it wrote is the only sequence that
   * survives later boots.
   */
  restore?: {
    /** Absolute bundle dir on the HUB's machine (`…/bots/<bot>/<stamp>`). */
    bundleDir: string;
    /** The agent whose state dir the bundle carries. */
    agent: string;
  };
}

// What a create would ask the user, before anything is provisioned. `prompts`
// is a `PromptRequest[]` (typed `unknown[]` to keep @agentbox/core out of the
// Next bundle); `unavailable` names each gate this hub cannot run and why — a
// remote control box cannot read the caller's files, and saying so is better
// than silently dropping them.
export interface CreatePreflightResult {
  prompts: unknown[];
  unavailable: { topic: string; reason: string }[];
}

export interface CreatePreflightInput {
  projectId: string;
  agent: string;
  provider?: string;
  /**
   * Re-open a carry approval this project already gave, so the table is shown
   * again — the API equivalent of `--carry ask`, and the only way a GUI client
   * can review or withdraw a standing permission to copy host files.
   */
  carryAsk?: boolean;
}

// Input for creating a box. The client sends EITHER a `projectId` (a registered
// project on the hub's machine — resolved to its absolute path server-side, never
// a client path) OR a `repoUrl` (origin URL the control-plane worker clones when
// there is no local checkout). `agent` selects the coding agent to start detached
// in the box; `prompt` is an optional seed turn (empty = just start the agent).
export interface CreateBoxInput {
  // Exactly one of projectId / repoUrl. projectId → local workspace → file queue;
  // repoUrl (or a projectId with no local folder) → control-plane clone queue.
  projectId?: string;
  repoUrl?: string;
  // `repoUrl`'s key as the sender computed it (ssh aliases expanded on its
  // machine). With repoUrl only; the hub uses it to find the seed the PC pushed.
  repoKey?: string;
  // The origin exactly as the PC's checkout spells it, when `repoUrl` is its
  // `~/.ssh/config` alias expansion (the PC expands; this hub cannot). With
  // repoUrl only. Named in a failed clone's error.
  repoUrlAsWritten?: string;
  // The PC that asked for the box (machine id, label, checkout folder), with
  // repoUrl only: the box registers with it as its origin machine. The route
  // replaces machineId with the caller's verified device id when it has one.
  requester?: { machineId: string; label?: string; folder?: string };
  // The project's folder inside the repo (with repoUrl only): part of the box's
  // checkpoint key, so two projects of one repo keep separate checkpoints.
  projectSubdir?: string;
  // 'none' = just create the box (like `agentbox create`), don't start an agent.
  agent: AgentId | 'none';
  // Sandbox provider to create on. Defaults to 'docker'. A bare provider name
  // (ProviderKind) OR a host-qualified `docker:<alias>` / `remote-docker:<alias>`
  // spec targeting a registered remote-docker host. The backend rejects a provider
  // that isn't configured (baked) on this host, or an unknown host alias.
  provider?: string;
  name?: string;
  prompt?: string;
  // Fully-processed agent argv (post-`--`, incl. skip-permissions) for a hub-routed
  // `-i` run. Carried end-to-end so a hub create keeps the same args a local one
  // does — dropping it silently broke flags like --dangerously-skip-permissions.
  agentArgs?: string[];
  // Start the agent in-box even without a seed prompt (the web-UI "create a box"
  // means a box with its agent running). Inert for agent === 'none'.
  startAgent?: boolean;
  // A FOREGROUND create (interactive `agentbox create`) — the file-queue scheduler
  // runs it in its own lane, ungated by queue.maxConcurrent (see QueueJob.foreground).
  foreground?: boolean;
  // Base ref the box's per-box branch forks from (branch / tag / SHA), instead
  // of the project's current HEAD. Mirrors the CLI's `--from-branch`. The
  // backend validates it against the host repo before enqueuing (local path).
  fromBranch?: string;
  // Seed the agent's first turn with the setup-wizard prompt (generate
  // `agentbox.yaml`). The UI defaults this on for projects that need setup
  // (no `agentbox.yaml` + no default snapshot). Inert for agent === 'none'.
  setupWizard?: boolean;
  // Box-shaping knobs the CLI resolved (see CreateBoxOpts). Absent for a web-UI create.
  opts?: CreateBoxOpts;
  // The manager session the create came from; the job is attached to it so the
  // box groups under that manager. Absent for a web-UI / tray create.
  managerId?: string;
}

// Branch listing for a project's create-box base-branch picker: the current
// HEAD (the default base) plus local + remote branch names.
export type BranchList =
  | { ok: true; current: string | null; branches: string[] }
  | { ok: false; error: string };

// Create returns immediately with the background job id — the box is built by a
// detached queue worker; progress streams over the per-job log SSE.
export type CreateBoxResult = { ok: true; jobId: string } | { ok: false; error: string };

// One subdirectory in the server-side folder browser. `isProject` flags a folder
// that already looks like a project root (has a .git or agentbox.yaml) so the UI
// can hint which folders are ready to host a box.
export interface DirEntry {
  name: string;
  path: string;
  isProject: boolean;
}

// Listing of one directory on the hub host: the resolved absolute path, its
// parent (null at the filesystem root), and its immediate subdirectories.
export type BrowseDirResult =
  | { ok: true; path: string; parent: string | null; entries: DirEntry[] }
  | { ok: false; error: string };

// Claude re-login sub-state surfaced from the job manifest (see QueueJobLogin).
// worker → UI: phase/url/error; UI → worker: the code (via submitLoginCode).
export interface JobLoginView {
  required: boolean;
  phase: 'starting' | 'awaiting-code' | 'exchanging' | 'done' | 'error';
  url?: string;
  error?: string;
  lastError?: string;
}

// Minimal job view for the log-stream route: the log file to tail, the terminal
// status (so the SSE knows when to stop), the box id once the worker writes it
// back, and (when a re-login is in flight) the login sub-state. Status is a plain
// string to keep this module free of relay imports. `error` carries a failed
// job's reason so the CLI create path can report a failure faithfully rather than
// a silent "done"; `provider`/`name`/`agent`/`createdAt` render the queue listing.
export interface JobView extends JobTimingView {
  id: string;
  status: string;
  logPath: string;
  boxId?: string;
  login?: JobLoginView;
  error?: string;
  // A control-plane create's warnings (CreateJobResult.warnings).
  warnings?: string[];
  provider?: string;
  name?: string;
  agent?: string;
  createdAt?: string;
}

// One create step's timing (docs/sandbox-benchmark-plan.md, Phase 1). `step` is
// from core's LIFECYCLE_STEPS; plain types keep this module free of imports.
export interface JobStepView {
  step: string;
  ms: number;
  ok: boolean;
}

// A job's timing and failure category, shared by the job view and the listing.
// All optional: a job written before Phase 1, or still queued, has none.
export interface JobTimingView {
  startedAt?: string;
  finishedAt?: string;
  // In order; a failed create ends with its failing step `ok: false`.
  steps?: JobStepView[];
  // `error`'s category, one of core's LIFECYCLE_ERROR_CATEGORIES.
  errorCategory?: string;
}

// One row in the unified job listing (`GET /api/v1/jobs`). Same shape as JobView
// minus the log path (a listing doesn't stream). Covers both the local file queue
// and, on a control box, the control-plane create queue.
export interface JobListItem extends JobTimingView {
  id: string;
  status: string;
  boxId?: string;
  error?: string;
  // A control-plane create's warnings (CreateJobResult.warnings).
  warnings?: string[];
  provider?: string;
  name?: string;
  agent?: string;
  createdAt?: string;
}

// ── checkpoints (durable project assets) ──

// Result of capturing a box state as a project checkpoint. `kind` is the docker
// manifest type ('layered' / 'merged') or 'snapshot' for a cloud backend.
// `setDefaultKey` is the config key written when --set-default was requested.
export type CheckpointCreateResult =
  | {
      ok: true;
      name: string;
      kind: string;
      ref: string;
      provider: string;
      dir?: string;
      setDefaultKey?: string;
      /**
       * `hub` when `--set-default` was stored as this hub's default for the box's
       * repo (a worker-built box) rather than in a project config.
       */
      defaultStore?: 'hub';
      /** The repo (`host/path`) and folder a worker-built box's checkpoint is filed under. */
      repo?: string;
      subdir?: string;
    }
  | { ok: false; error: string; refused?: true };

// One checkpoint row for the listing (docker or a cloud backend). `provider` is
// 'docker' or the backend name; `isDefault` is resolved server-side against the
// project's effective config so the CLI need not re-resolve it.
export interface CheckpointItemView {
  name: string;
  provider: string;
  kind: string;
  sourceBoxName: string;
  createdAt: string;
  isDefault: boolean;
}

// A project's checkpoints, grouped for the `-g` (all-projects) listing. `label`
// is the display name (project basename, or the store segment when the project
// config was GC'd); `projectRoot` is absent for an orphan segment.
export interface CheckpointProjectView {
  segment: string;
  projectRoot?: string;
  label: string;
  // Set for the checkpoints of boxes a hub worker built from a repo: the repo
  // (`host/path`) and the project's folder inside it (docs/hub-checkpoints-plan.md).
  repo?: string;
  subdir?: string;
  // A group with neither a project config nor a repo (an old worker clone's
  // path): removable only by `segment`.
  unmatched?: boolean;
  items: CheckpointItemView[];
}

export interface CheckpointListing {
  projects: CheckpointProjectView[];
}

// Result of deleting a checkpoint from every store that had it. `removed` lists
// the providers it was deleted from; `clearedKeys` / `warnedKeys` are the default-
// checkpoint config pointers this delete swept (cleared in the project layer, or
// warned when the dangling pointer lives in a layer we can't auto-edit).
export type CheckpointRemoveResult =
  | {
      ok: true;
      removed: string[];
      clearedKeys: string[];
      warnedKeys: string[];
      // Providers whose hub repo default named the removed checkpoint (cleared).
      clearedHubDefaults?: string[];
    }
  | { ok: false; error: string };

// Result of setting / clearing the hub's default checkpoint for a repo + provider.
export type CheckpointDefaultResult =
  | {
      ok: true;
      provider: string;
      ref: string | null;
      repo: string;
      subdir?: string;
      previous?: string;
    }
  | { ok: false; error: string };

// ── prune (fleet cleanup) ──

// Local (docker) prune outcome — mirrors sandbox-docker's PruneResult (duplicated
// to keep @agentbox/* out of the Next bundle, like OPEN_IN_APPS above) plus the
// orphan per-project config dirs the --all tier removes.
export interface PruneResultView {
  removedRecords: string[];
  removedContainers: string[];
  removedVolumes: string[];
  removedSnapshotDirs: string[];
  removedBoxDirs: string[];
  removedCheckpointImages: string[];
  dryRun: boolean;
}

export interface PruneGeneralView {
  kind: 'general';
  result: PruneResultView;
  projectConfigs: string[];
}

// One untracked cloud sandbox the credentials can see but this fleet doesn't track.
export interface CloudOrphanView {
  sandboxId: string;
  name?: string;
  state?: string;
  createdAt?: string;
}

export interface PruneCloudView {
  kind: 'cloud';
  provider: string;
  dryRun: boolean;
  orphans: CloudOrphanView[];
  deleted: number;
  failed: number;
  // Control-box registrations reaped for the deleted sandboxes (0 on a dry run).
  reaped: number;
}

export type PruneView = PruneGeneralView | PruneCloudView | { kind: 'error'; error: string };

// ── agent state ──

// The box's in-box coding-agent status snapshot. Bodies are typed `unknown` here
// so this pure-type module stays free of @agentbox/ctl; the CLI re-casts them.
export interface AgentStateResult {
  // Every reporting agent, keyed by id. THE source — `agent state`/`wait-for`
  // used to be able to read only claude, so those commands were silently
  // meaningless on a codex or opencode box.
  agents: Record<string, unknown>;
  // Claude's body, kept so a client older than this build keeps working.
  // null = no snapshot yet, or claude is not the agent in this box.
  claude: unknown;
}

// ── box service logs ──

// A follow-mode log stream spec: the argv to spawn on the hub and pipe to SSE,
// plus an optional cleanup (e.g. a cloud SSH token teardown). Built from
// provider.buildAttach (cloud) or a docker exec (docker).
export type BoxLogAttachSpec =
  | { ok: true; argv: string[]; env?: Record<string, string>; cleanup?: () => Promise<void> }
  | { ok: false; error: string };

// The host-facing backend. Implemented in lib/hub-backend.ts (Node-only, imports
// the sandbox/relay toolchain) and constructed by the custom server, which sets
// it on `globalThis.__AGENTBOX_HUB_BACKEND`. Next server code (source.ts /
// actions.ts) reaches it ONLY through that global, so the heavy Node/docker
// packages never enter Next's bundle. This is a pure-type module (no runtime
// imports) so both the implementation and the ambient global can share it.
export interface HubBackend
  extends
    WorkspaceBackend,
    ManagerBackend,
    TimelineBackend,
    CheckoutBackend,
    AccountBackend,
    AccountLoginBackend,
    GitIdentityBackend,
    GitAccessBackend,
    GitAccountsBackend,
    SkillsBackend,
    PcSkillsBackend,
    HostSessionsBackend {
  // authMode is an env-derived concern layered on by source.ts, not the host
  // backend — so the backend produces everything else. `live` (opt-in, expensive
  // — mirrors providers' `?freshness=1`) refreshes each cloud box's `state` with
  // an SDK probe; omitted/false serves the fast persisted state.
  getData(opts?: { live?: boolean }): Promise<Omit<HubState, 'authMode'>>;
  // Start a fully-stopped box (resumes when paused, no-op when running). This is
  // the box's *compute* lifecycle only; restoring the agent's tmux session is box
  // IO (it reads the box's per-box session pointers and relaunches a detached
  // tmux over exec), which stays on the direct IO plane — the CLI layers it on
  // after this returns, the way it layers its own-machine ssh-config write.
  start(id: string, meta?: TimelineMeta): Promise<ActionResult>;
  pause(id: string, meta?: TimelineMeta): Promise<ActionResult>;
  resume(id: string, meta?: TimelineMeta): Promise<ActionResult>;
  stop(id: string, meta?: TimelineMeta): Promise<ActionResult>;
  // `keepSnapshot` preserves a docker box's local snapshot dir (the CLI's
  // `--keep-snapshot`); default (false) deletes it, matching `agentbox destroy`.
  destroy(
    id: string,
    opts?: { keepSnapshot?: boolean },
    meta?: TimelineMeta,
  ): Promise<ActionResult>;
  // Set (or clear, when displayName is empty) a box's cosmetic display label.
  // Pure state — does not touch the container, git branch, or URL.
  rename(id: string, displayName: string): Promise<ActionResult>;
  // Point the box's in-box browser at its web app so the VNC desktop shows the
  // app instead of a blank X screen (the `agentbox screen` prep step). Called
  // by open-VNC surfaces (hub UI, tray) right before opening the viewer URL.
  // Best-effort on the browser launch; only errors when the box is unusable.
  screen(id: string): Promise<ActionResult>;
  // Mint the host-openable noVNC viewer URL for a box. Docker/hetzner boxes
  // resolve to their stable Portless/OrbStack/loopback URL; cloud boxes to a
  // freshly signed preview URL on 6080, because those expire and so can never
  // ride the Box payload. Read-only: it never starts or resumes the box, so a
  // non-running box is refused rather than silently woken.
  vncUrl(id: string, opts?: { ttl?: number; loopback?: boolean }): Promise<VncUrlResult>;
  // The box's web URL and, for a service agent whose UI reads a token from the
  // URL fragment (openclaw's Control UI), a link that opens it already signed
  // in. Minted at CLICK TIME like `vncUrl`, and for the same two reasons: the
  // token is an exec into the box, and it is a live credential that has no
  // business on every poll of every box.
  webUrl(id: string): Promise<BoxWebUrlResult>;
  // Answer a pending host-action approval; resolves the parked in-box RPC.
  // `cancelled` marks a dismissal distinctly from a plain deny in the audit
  // trail (the `agent approve --cancel` capability); both resolve as not-approved.
  // `openedByClient` is for `open-link` only: the caller already opened the URL
  // on its own machine, so the host must not open it again. Answering is also
  // the CLAIM — `ok: false` means another surface got there first.
  answerApproval(
    id: string,
    answer: 'y' | 'n',
    cancelled?: boolean,
    openedByClient?: boolean,
  ): Promise<ActionResult>;
  // Provider list enriched with base-image freshness (`baseStatus`/
  // `baseStaleReason`). Off the getData() hot path — computing it loads provider
  // code + hashes the runtime build context (memoized with a short TTL). Backs
  // GET /api/v1/providers?freshness=1 so the default endpoint stays fast.
  // `expandRemoteDockerHosts` (create pickers only) replaces the single
  // remote-docker entry with one `docker:<alias>` option per registered host.
  providersWithFreshness(opts?: { expandRemoteDockerHosts?: boolean }): Promise<ProviderOption[]>;
  // Enqueue a background create job for a registered project; returns the jobId.
  create(input: CreateBoxInput, meta?: TimelineMeta): Promise<CreateBoxResult>;
  // What would a create for this project + agent ask the user? Runs the real
  // gates with a collecting asker, so the questions returned here are by
  // construction the questions `create` asks.
  createPreflight(input: CreatePreflightInput): Promise<CreatePreflightResult>;
  // Persist a provider's credentials (validated against the cloud, then written
  // to ~/.agentbox/secrets.env). `fields` is provider-specific (e.g. { apiKey },
  // { token }, { token, teamId?, projectId? }). Never returns secret values.
  setProviderCredentials(id: string, fields: Record<string, string>): Promise<ActionResult>;
  // Would creating a box at `size` on this provider actually get that size?
  // Most backends honour a size per create and answer `false`. Daytona and e2b
  // fix resources when the base is baked and discard anything else, so they
  // answer `true` with the sentence to show the user — which is what lets a
  // create form re-bake only when it has to, instead of on every size change.
  // A provider with no `sizeIgnoredReason` hook answers `false`.
  // With `location`, also asks the provider's live catalog (`checkPlacement`)
  // whether that size (empty = the configured default) exists there.
  checkProviderSize(
    id: string,
    size: string,
    where?: { location?: string; agent?: string; projectId?: string },
  ): Promise<ProviderSizeCheck>;
  // Enqueue a background image-bake (prepare) job for a provider; returns the
  // jobId (progress streams over the per-job log SSE, like create). Reuses an
  // in-flight bake for the same provider if one exists.
  prepareProvider(
    id: string,
    opts?: {
      force?: boolean;
      /** Each agent's declared settings, keyed by agent id. */
      agentSettings?: Readonly<Record<string, Readonly<Record<string, string | boolean>>>>;
      /** Agents to bake into the base. Omitted/empty = agentless. */
      agents?: string[];
      build?: boolean;
      size?: string;
      location?: string;
      name?: string;
    },
  ): Promise<CreateBoxResult>;
  // List a project's branches (local + remote) + its current HEAD, for the
  // create-box base-branch picker. Resolves the project by id server-side.
  listBranches(projectId: string): Promise<BranchList>;
  // Register a folder (absolute path) as a project so it can host boxes.
  addProject(absPath: string): Promise<ProjectResult>;
  // Create `<parent>/<name>` (empty, or a fresh git repo) and register it.
  // Refuses an existing target and a parent that sits inside another project.
  createProject(input: CreateProjectInput): Promise<ProjectResult>;
  // Unregister a project by id (hash). Refuses if the project still has boxes or
  // in-flight create jobs — only an empty project can be removed.
  removeProject(projectId: string): Promise<ActionResult>;
  // List a directory on the hub host for the folder picker. `dir` defaults to the
  // user's home; entries are the immediate subdirectories.
  browseDir(dir?: string): Promise<BrowseDirResult>;
  // Read a background job (log path + status + login sub-state + failure reason)
  // for the per-job log SSE and the create-path verdict poll. null when gone.
  getJob(id: string): Promise<JobView | null>;
  // The unified job listing (`agentbox queue list` / `hub jobs`): the local file
  // queue's create jobs plus, on a control box, the control-plane create queue.
  // Newest first.
  listJobs(): Promise<JobListItem[]>;
  // Deliver a pasted OAuth code to a create job that is awaiting a Claude
  // re-login (writes it onto the manifest for the worker to consume).
  submitLoginCode(id: string, code: string): Promise<ActionResult>;

  // ── box git operations ──
  // Change the box's working branch (git checkout, local to the worktree).
  // `args` are extra flags forwarded to `git checkout` (e.g. a pathspec).
  gitCheckout(
    id: string,
    branch: string,
    args?: string[],
    meta?: TimelineMeta,
  ): Promise<BoxOpResult>;
  // Create a fresh agentbox/* branch from HEAD (or `from`) and switch onto it.
  gitNewBranch(
    id: string,
    input: { name: string; from?: string },
    meta?: TimelineMeta,
  ): Promise<BoxOpResult>;
  // Push the box's branch to the remote via the host relay. `args` are extra
  // flags forwarded to the host-built `git push` (e.g. --tags, --force-with-lease).
  gitPush(
    id: string,
    input?: { remote?: string; force?: boolean; args?: string[] },
    meta?: TimelineMeta,
  ): Promise<BoxOpResult>;
  // Fetch via the relay then merge locally in the box. `args` forward to the op.
  gitPull(
    id: string,
    input?: { remote?: string; ffOnly?: boolean; args?: string[] },
  ): Promise<BoxOpResult>;
  // Land the box's branch in the host's local repo only (publishes nothing).
  gitPushHost(
    id: string,
    input?: { as?: string; force?: boolean; args?: string[] },
    meta?: TimelineMeta,
  ): Promise<BoxOpResult>;
  // Live git summary (current branch + dirty/ahead/behind) for the detail panel.
  getGit(id: string): Promise<GitInfo>;

  // ── box service control ──
  // Live (or persisted) status of the box's agentbox.yaml services/tasks/ports.
  getServices(id: string): Promise<ServicesResult>;
  // Restart one service by name, or every service when name is omitted.
  restartService(id: string, name?: string): Promise<BoxOpResult>;

  // ── checkpoints (durable project assets) ──
  // Capture a box's state as a project checkpoint (docker commit / cloud snapshot).
  // Ensures the box is running first; --set-default writes the provider-specific
  // default-checkpoint config key on the hub's machine.
  createCheckpoint(
    id: string,
    opts: { name?: string; merged?: boolean; setDefault?: boolean; replace?: boolean },
  ): Promise<CheckpointCreateResult>;
  // List a project's checkpoints (docker + every cloud backend), or all projects'
  // when `global`. `project` is an absolute project root on the hub's machine.
  // `repo` (+ `subdir`) lists the cloud checkpoints of the boxes this hub's worker
  // built from that repo instead (docs/hub-checkpoints-plan.md).
  listCheckpoints(opts: {
    project?: string;
    repo?: string;
    subdir?: string;
    global?: boolean;
  }): Promise<CheckpointListing>;
  // Delete a checkpoint from every store that has it (or just `provider`'s store),
  // clearing any dangling default-checkpoint config pointer. Exactly one of
  // `project`, `repo` (+ `subdir`) or `segment` (an unmatched `-g` group).
  removeCheckpoint(opts: {
    project?: string;
    repo?: string;
    subdir?: string;
    segment?: string;
    ref: string;
    provider?: string;
  }): Promise<CheckpointRemoveResult>;
  // Set (`ref`) or clear (`null`) this hub's default checkpoint for a repo
  // (+ folder) and provider: what a worker create from that repo starts from
  // when the requester sends no snapshot.
  setCheckpointDefault(opts: {
    repo: string;
    subdir?: string;
    provider: string;
    ref: string | null;
  }): Promise<CheckpointDefaultResult>;

  // ── prune (fleet cleanup) ──
  // Without `provider` (or provider === 'docker'): remove orphan docker records/
  // resources (`pruneBoxes`) + orphan project configs. With a cloud provider:
  // enumerate untracked sandboxes, and (when !dryRun) delete them + reap their
  // control-box registrations.
  pruneFleet(opts: { all?: boolean; dryRun?: boolean; provider?: string }): Promise<PruneView>;

  // ── agent state ──
  // The box's in-box coding-agent status snapshot (from the persisted status
  // store). null when the hub doesn't know the box; `{ claude: null }` when it
  // knows the box but no snapshot has been reported yet.
  getAgentState(id: string): Promise<AgentStateResult | null>;
  // Add an agent to an existing box: this hub records it and re-registers the
  // box with its own token, so `agents.list` hands the box that agent's units
  // (`agentbox openclaw <box>`; the box's ctl then runs `reload --agents`).
  addBoxAgent(id: string, agent: string): Promise<AddBoxAgentResult>;
  // Switch the box's agent to another LLM account (hub settings 3c): a token
  // restarts the agent with it, a login is written into the box's own file.
  switchBoxAccount(id: string, req: SwitchRequest): Promise<SwitchResult>;

  // ── box service logs ──
  // Non-follow tail of a service log (or the ctl-daemon log with `daemon`).
  boxLogSnapshot(
    id: string,
    opts: { service?: string; tail: number; daemon?: boolean },
  ): Promise<BoxOpResult>;
  // Follow-mode: build the argv to spawn on the hub and stream to SSE. null-box
  // returns { ok:false }. Returned to the route, which owns the spawn + stream.
  boxLogAttach(
    id: string,
    opts: { service?: string; tail: number; daemon?: boolean },
  ): Promise<BoxLogAttachSpec>;

  // ── host "open in" launchers (localhost hub on macOS only) ──
  // Which host apps are installed + provider-eligible, for the detail-page menu.
  // `supported: false` when the hub can't launch host GUIs (remote/non-macOS).
  openTargets(): Promise<OpenTargets>;
  // Launch the box in a host app by re-shelling the installed `agentbox open
  // <id> --in <app>` (which owns all the SSH-alias / deep-link / terminal-spawn
  // logic). Refuses when openTargets() would report unsupported.
  openIn(id: string, app: OpenInApp): Promise<ActionResult>;

  // ── remote-docker host aliases (~/.agentbox/remote-docker-hosts.json) ──
  // List the registered remote-docker host aliases with their baked/default state.
  listRemoteDockerHosts(): Promise<RemoteDockerHostView[]>;
  // Register an alias -> SSH connection: validates + probes the host (ssh + docker)
  // before saving. Does NOT bake the image (would block for minutes). `default`
  // also pins it as box.remoteDockerHost (global).
  //
  // `connection` + `identity` arrive when another machine SHARES one of its
  // engines with this hub: the ssh string may be an alias only that machine can
  // resolve, so the sender includes the `ssh -G` expansion and a private key
  // minted for us. The key is written to this hub's own key dir (0600) and the
  // probe runs with it, so success means WE can reach the engine.
  addRemoteDockerHost(
    alias: string,
    ssh: string,
    opts?: {
      default?: boolean;
      connection?: { host: string; user?: string; port?: number };
      identity?: string;
    },
  ): Promise<ActionResult>;
  // Forget an alias: drops it from the registry + baked-image record, clears the
  // global default if it pointed here. Returns the box names created against the
  // alias (now unreachable) so the caller can warn. Local record only.
  removeRemoteDockerHost(
    alias: string,
  ): Promise<{ ok: true; boxesAffected: string[] } | { ok: false; error: string }>;
  // Enqueue a background bake of the box image on one host (async; returns the
  // jobId — progress streams over GET /jobs/{id}/logs, like prepareProvider).
  // Reuses an in-flight bake for the same host if one exists.
  bakeRemoteDockerHost(alias: string): Promise<CreateBoxResult>;

  // ── workspace sync / clone (host <-> live box) ──

  // Push the host workspace into a live box (`agentbox sync`). Merges through
  // git when the workspace is a repo, else overlays the plain files; the BOX
  // wins every conflict either way, and the skipped host paths come back so the
  // caller can surface them.
  uploadBox(id: string, opts?: UploadBoxInput): Promise<UploadBoxResult>;
  // Stage a clone: export the source box's workspace files into a fresh host
  // dir and register it as a project. Returns what `create` needs to build the
  // new box; the agent's config volume and credential are deliberately NOT
  // copied, so the clone onboards with its own identity.
  prepareClone(id: string, input?: CloneBoxInput): Promise<PrepareCloneResult>;

  // ── bot backups (a service bot's workspace + its identity) ──

  // Capture a box into `<project>/.agentbox/bots/<bot>/<stamp>/`: the workspace
  // half, plus — when the box's agent declares a state backup — its whole state
  // dir, IDENTITY INCLUDED (gateway token, pairings, history). The state half is
  // best-effort: a box whose agent cannot be reached still yields a usable
  // workspace bundle, and the manifest records `state: false` so a later restore
  // knows what it holds rather than discovering it halfway through.
  backupBox(id: string, input?: BackupBoxInput): Promise<BackupBoxResult>;
  // Every bot a project holds a backup of, each with its stamps newest first and
  // its manifest folded in — the restore picker's source. Read-only.
  listBots(projectId: string): Promise<BotsResult>;
  // Stage a restore: resolve the bundle, refuse when it would produce two live
  // gateways on one identity, and copy the workspace half into the live dir the
  // new box will run on. Returns what `create` needs; the STATE half rides
  // `CreateBoxOpts.restore` and is applied by the worker once the box is up.
  prepareRestore(projectId: string, input: RestoreProjectInput): Promise<PrepareRestoreResult>;
}

export type BotsResult =
  | {
      ok: true;
      bots: Array<{
        bot: string;
        /** The stamp `latest` resolves to, when the link is there and intact. */
        latest?: string;
        backups: Array<{
          stamp: string;
          agent?: string;
          /**
           * False when the bundle carries only a workspace. A picker must show
           * this: restoring one gives a working box with a FRESH identity, which
           * is not what "restore this bot" promises.
           */
          state: boolean;
          boxName?: string;
          provider?: string;
        }>;
      }>;
    }
  | { ok: false; error: string };

// Options for POST /projects/:id/restore.
export interface RestoreProjectInput {
  /** Which bot to bring back. Required. */
  bot: string;
  /** Which backup (default: whatever `latest` points at). */
  stamp?: string;
  /** Name for the new box (default: the bot name). */
  name?: string;
  /** Provider for the new box (default: the one the bundle was captured on). */
  provider?: string;
  /**
   * Dir for the restored workspace ON THE HUB'S MACHINE (default
   * `<project>/.agentbox/bots/<bot>/workspace`). MUST be absolute, for the same
   * reason clone's `into` must be: this process's cwd is wherever the hub daemon
   * was started, so a relative path has no defensible meaning.
   */
  into?: string;
  /**
   * Proceed even when the source box is still running, or the destination dir is
   * not empty. Both defaults refuse — the first because two live gateways cannot
   * share one identity, the second because a non-empty destination is usually an
   * earlier restore still in use.
   */
  force?: boolean;
  persistent?: boolean;
}

export type PrepareRestoreResult =
  | {
      ok: true;
      /** Registered project id for the staged dir — feed straight to create. */
      projectId: string;
      /** Absolute host dir the bundle's workspace was staged into. */
      workspace: string;
      /** Absolute bundle dir, so the worker can find the state half. */
      bundleDir: string;
      name: string;
      provider: string;
      bot: string;
      stamp: string;
      /** Files staged from the bundle's workspace half. */
      files: number;
      /** The agent whose identity this restores. */
      agent: string;
      persistent?: boolean;
    }
  | { ok: false; error: string };

// Options for POST /boxes/:id/backup.
export interface BackupBoxInput {
  /** Bot name the bundle is filed under (default: the box name). */
  name?: string;
  /** Backups to keep for this bot; older ones are pruned (default 3). */
  keep?: number;
  /** Whose state to capture (default: the box's own recorded agent). */
  agent?: string;
  all?: boolean;
}

export type BackupBoxResult =
  | {
      ok: true;
      bot: string;
      stamp: string;
      /** Absolute host dir of the bundle, on the HUB's machine. */
      dir: string;
      /** The agent whose state was targeted; absent when the box has none. */
      agent?: string;
      /** False when only the workspace was captured — no identity in this bundle. */
      state: boolean;
      /** Relative paths taken through SQLite's online-backup API. */
      databases?: string[];
      /** Workspace files exported. */
      files: number;
      /** Older bundles removed to honour `keep`. */
      pruned: string[];
      /** The hub wrote `.agentbox/` into the project's .gitignore. */
      wroteGitignore: boolean;
    }
  | { ok: false; error: string };

// Options for POST /boxes/:id/sync.
export interface UploadBoxInput {
  /** Push the generated dirs (`node_modules`, `dist`, `.venv`, ...) too (non-git only). */
  all?: boolean;
}

export type UploadBoxResult =
  | {
      ok: true;
      /** Which leg ran: a git merge+overlay, or a plain file overlay. */
      mode: 'git' | 'files';
      /** Files copied into the box (always 0 on the git leg). */
      copied: number;
      /** Host paths skipped to keep the box's version. */
      conflicts: string[];
    }
  | { ok: false; error: string };

// Options for POST /boxes/:id/clone.
export interface CloneBoxInput {
  /** Name for the new box (default `<source>-clone`). */
  name?: string;
  /** Provider for the new box (default: the source box's). */
  provider?: string;
  /**
   * Dir for the clone's workspace ON THE HUB'S MACHINE (default
   * `~/.agentbox/clones/<name>`, in the hub user's home). MUST be absolute: this
   * process's cwd is wherever the hub daemon was started, so a relative path has
   * no defensible meaning. `parseCloneBox` enforces it at the API boundary.
   */
  into?: string;
  all?: boolean;
  /**
   * `--persistent` / `--no-persistent` on the clone. Absent inherits the SOURCE
   * box's persistence — cloning an always-on service box gives an always-on
   * clone, and cloning an expendable box does not.
   */
  persistent?: boolean;
  /**
   * The requester's committer identity (the CLI's `readProjectGitIdentity`).
   * Absent (web, tray) → the hub default, then the clone folder's git config.
   */
  gitIdentity?: { name: string; email: string };
}

export type PrepareCloneResult =
  | {
      ok: true;
      /** Registered project id for the exported dir — feed straight to create. */
      projectId: string;
      /** Absolute host dir the workspace was exported to. */
      workspace: string;
      name: string;
      provider: string;
      /** Files exported. */
      files: number;
      /**
       * The agent the clone should run — set only when the source box runs a
       * SERVICE agent, whose identity IS the box. Absent means the historical
       * agentless clone.
       */
      agent?: string;
      /**
       * Resolved always-on flag for the create, or undefined to leave it to the
       * hub's config layers. Explicit input wins; else the source box's.
       */
      persistent?: boolean;
      /** The source box's id (its box-scope skill bindings follow the clone). */
      sourceBoxId: string;
      /**
       * Everything else the clone inherits from its source — skills, LLM proxy,
       * accounts, limits, size… — from `cloneCarryOpts` (`clone-carry.ts`).
       */
      carried: CreateBoxOpts;
    }
  | { ok: false; error: string };

// One remote-docker host alias, as surfaced by the hub API.
export interface RemoteDockerHostView {
  alias: string;
  /** The SSH connection string the alias resolves to. */
  ssh: string;
  /** Whether the box image is baked on this host (from the prepared-state record). */
  baked: boolean;
  bakedImageRef?: string;
  /** Whether this alias is the configured default (box.remoteDockerHost). */
  default: boolean;
  /**
   * True when this hub holds its own key for the host — i.e. the entry was
   * shared with it rather than registered from its own `~/.ssh/config`.
   */
  managedKey?: boolean;
}

/** The checkouts registry (`apps/hub/lib/backend/checkouts.ts`). */
export interface CheckoutBackend {
  listCheckouts(filter?: CheckoutFilter): Promise<CheckoutRecord[]>;
  /** Apply one machine's report (idempotent; only its own rows are touched). */
  reportCheckouts(
    report: CheckoutReport,
  ): Promise<{ ok: true; checkouts: CheckoutRecord[] } | { ok: false; error: string }>;
  /** Record folders on THIS hub's own disk (project registration). Best-effort. */
  recordLocalCheckouts(folders: readonly string[]): Promise<void>;
}


// Named LLM accounts (docs/llm-accounts-plan.md, Phase 5): `/api/v1/accounts`.
// The accounts of the machine whose store this hub owns. Never a secret.
/** One account as the API shows it. */
export interface AccountView {
  agent: string;
  id: string;
  kind: AccountKind;
  identity?: AccountIdentity;
  /** Whether a secret is stored for it (a login whose capture failed has none). */
  hasSecret: boolean;
  /**
   * Names of the boxes whose usage counts under this account: running it
   * (the default account included), or borrowing it as model auth.
   */
  boxes: string[];
  /**
   * Plan limits, one window per limit the source reports (hub settings 3b).
   * Absent = no data (an API key, a claude login with no running box yet, a
   * codex account with no session), never 0%.
   */
  limits?: AccountLimits;
  /** Whether the credential works, from what the boxes saw (docs/credentials-tui-plan.md). */
  auth: AccountAuthView;
  /** Set when this account is the agent's default for new boxes, per config layer. */
  default?: { global?: true; project?: true };
  /**
   * The PC accounts imported into this hub account (llm-accounts Phase 9):
   * the PC's machine id, its label, and the PC's own name for it. Absent on a
   * hub nothing was imported into (a local hub).
   */
  importedFrom?: Array<{ machine: string; machineLabel?: string; id: string }>;
}

/** One item's outcome of `POST /api/v1/accounts/import`. */
export interface AccountImportResultView {
  agent: string;
  /** The PC's own name. */
  id: string;
  /** The hub account it is now (absent when refused or removed). */
  hubId?: string;
  action: 'created' | 'merged' | 'updated' | 'kept' | 'renamed' | 'removed' | 'refused';
  reason: string;
}

/**
 * `revoked`: a box's agent had the credential refused, and no real reply or new
 * secret has landed since. `expiring`: a setup token within 30 days of its
 * one-year life. `ok`: no evidence against it.
 */
export interface AccountAuthView {
  state: 'ok' | 'expiring' | 'revoked';
  /** ISO time of the evidence (the refusal, or the token's expiry). */
  since?: string;
  /** The box whose agent saw the refusal. */
  box?: string;
  /** The agent's own error code (`authentication_failed`), or `credentials-dead`. */
  detail?: string;
  /**
   * The signal: `transcript` (the agent's refusal on a turn) or `box` (ctl saw
   * the box's login file signed out, no turn needed).
   */
  source?: 'transcript' | 'box';
}

/** Where a new box's account for one agent comes from (`credentials use`). */
export interface AccountDefaultView {
  account: string;
  source: 'project' | 'global' | 'default';
  project?: string;
  global?: string;
}

/** `PUT /api/v1/accounts/default`. */
export interface SetAccountDefaultInput {
  agent: string;
  /** null clears the setting in that layer. */
  account: string | null;
  scope: 'global' | 'project';
  /** The project folder (absolute), for `scope: 'project'`. */
  project?: string;
}

/** `POST /api/v1/accounts/:agent/:id/renew`: the fan-out's outcome. */
export interface AccountRenewView {
  pushed: number;
  failed: number;
  /** The fan-out's own lines (one per target). */
  output: string[];
}

/**
 * A hub-driven sign-in (`/api/v1/accounts/:agent/:id/login`). `state`:
 * `starting` (preparing the login container) → `awaiting-code` (open `url`,
 * then post the code) or `awaiting-approval` (open `url`, enter `userCode`;
 * nothing to post) → `exchanging` → `pushing` (stored; fanning it out to the
 * account's boxes) → `done`; or `error` (`error` says why; `cancelled` after a
 * DELETE). Never carries a secret.
 */
export interface AccountLoginView {
  session: string;
  agent: string;
  account: string;
  /** `add`: a new account; `renew`: a new login for an existing one. */
  mode: 'add' | 'renew';
  state:
    | 'starting'
    | 'awaiting-code'
    | 'awaiting-approval'
    | 'exchanging'
    | 'pushing'
    | 'done'
    | 'error';
  url?: string;
  userCode?: string;
  /** With `awaiting-code`: the browser's code, or a secret the agent asks for. */
  input?: { kind: 'code' } | { kind: 'secret'; label: string };
  /** A refused code; the sign-in still waits for a fresh one. */
  lastError?: string;
  error?: string;
  identity?: AccountIdentity;
  /**
   * With `error`: the browser signed in another identity than the account
   * holds; nothing was stored. Start again with `replace: true` to store it.
   */
  mismatch?: { stored: AccountIdentity; signedIn: AccountIdentity };
  /** With `done`: the fan-out to the account's boxes. */
  renew?: AccountRenewView & { error?: string };
  startedAt: string;
  updatedAt: string;
}

export interface AccountLoginBackend {
  /**
   * Body `{ mode?: 'add' | 'renew', replace?: boolean }`; a new name is
   * normalized like `POST /accounts`. `replace` stores a login of another
   * identity than the account's (refused otherwise).
   */
  startAccountLogin(
    agent: string,
    id: string,
    input: unknown,
  ): Promise<AccountResult<AccountLoginView>>;
  getAccountLogin(
    agent: string,
    id: string,
    session?: string,
  ): Promise<AccountResult<AccountLoginView>>;
  /** Body `{ code, session? }`; answers once the code is taken, refused or failed. */
  submitAccountLoginCode(
    agent: string,
    id: string,
    input: unknown,
  ): Promise<AccountResult<AccountLoginView>>;
  /** `session`: cancel only that sign-in (another client's stays). */
  cancelAccountLogin(
    agent: string,
    id: string,
    session?: string,
  ): Promise<AccountResult<AccountLoginView>>;
}

/** An agent that can hold named accounts, and which kinds. */
export interface AccountAgentView {
  id: string;
  kinds: readonly AccountKind[];
}

export type AccountResult<T> =
  | { ok: true; value: T }
  | { ok: false; code: 'invalid_request' | 'not_found' | 'conflict'; error: string };

/** What the hub does when a box's account is at its limit. */
export interface AccountPolicyView {
  onLimit: 'ask' | 'switch';
}

/** `GET/PUT /api/v1/settings/git-identity`: the hub's default committer identity. */
export interface GitIdentityView {
  identity: { name: string; email: string } | null;
  /** Set on an `ifUnset` write that found an identity already in force. */
  unchanged?: true;
}

export interface GitIdentityBackend {
  getHubGitIdentity(): Promise<GitIdentityView>;
  /** `{ identity: {name, email} | null, ifUnset? }`. */
  setHubGitIdentity(input: unknown): Promise<AccountResult<GitIdentityView>>;
}

/** Where a GitHub App is installed (`GET /app/installations`). */
export interface GitAccessInstallation {
  account: string;
  repositories: 'all' | 'selected';
}

export interface GitAccessApp {
  id: string;
  name?: string;
  slug?: string;
  url?: string;
  owner?: string;
  installations?: GitAccessInstallation[];
}

/**
 * `GET /api/v1/settings/git-access`: how this hub reaches GitHub. `local` = the
 * PC's own git and `gh`; `gh` = a token `hub setup` copied to the control box;
 * `app` = a GitHub App leasing 1-hour single-repo tokens. Never carries a token.
 */
export interface GitAccessView {
  mode: 'local' | 'gh' | 'app';
  /** The GitHub host the credential is for (`github.com` unless `GH_HOST`). */
  host: string;
  /** `local`: the PC's `gh` login; `gh`: the account the hub's token resolves to. */
  login?: string;
  /** `gh` only: whether the hub holds a token at all. */
  tokenPresent?: boolean;
  /** `gh` only: GitHub answered 401 for the token. */
  tokenRejected?: true;
  /**
   * `app`: the App boxes lease from. `gh`: present (id only) when an App is
   * configured too, because the create worker clones through it.
   */
  app?: GitAccessApp;
  /** Why `login` / `app` details are missing, when a lookup failed. */
  error?: string;
}

export interface GitAccessBackend {
  getGitAccess(): Promise<GitAccessView>;
}

/** `GET /api/v1/settings/git-accounts` (docs/hub-git-accounts-plan.md). Never a token. */
export interface GitAccountsListView {
  /** False off a control box in `hub.gitAuth=gh` mode; `reason` says why. */
  available: boolean;
  reason?: string;
  accounts: GitAccountView[];
}

/** What GitHub said about a token, before anything is stored. */
export interface GitAccountCheckView {
  host: string;
  login: string;
  /** Classic token scopes (`X-OAuth-Scopes`); empty for fine-grained tokens. */
  scopes: string[];
  /** The scopes far beyond what the hub needs. */
  overbroad: string[];
  /** Read access to the known repos of the named owners. */
  access: { repo: string; ok: boolean; status: number }[];
  warnings: string[];
}

export interface GitAccountAddView {
  account: GitAccountView;
  check: GitAccountCheckView;
  warnings: string[];
  /** Owners `replace` moved off another login. */
  moved: { owner: string; from: string }[];
}

export interface GitAccountRemoveView {
  host: string;
  login: string;
  owners: string[];
  /** The whole account went (not just one owner). */
  accountRemoved: boolean;
}

/** A hub-run `gh auth login` device sign-in. Never carries the token. */
export interface GitAccountLoginView {
  session: string;
  host: string;
  owners: string[];
  /**
   * `starting` until gh prints the code; `waiting` for the user to approve it;
   * `saving` while the token is checked and stored; then `done`, `error` or
   * `cancelled`.
   */
  state: 'starting' | 'waiting' | 'saving' | 'done' | 'error' | 'cancelled';
  userCode?: string;
  url?: string;
  /** Set on `done`. */
  result?: GitAccountAddView;
  error?: string;
  startedAt: string;
  updatedAt: string;
  expiresAt: string;
}

export interface GitAccountsBackend {
  listGitAccounts(): Promise<GitAccountsListView>;
  checkGitAccountToken(input: unknown): Promise<AccountResult<GitAccountCheckView>>;
  addGitAccount(input: unknown): Promise<AccountResult<GitAccountAddView>>;
  removeGitAccount(
    host: string,
    login: string,
    owner?: string,
  ): Promise<AccountResult<GitAccountRemoveView>>;
  startGitAccountLogin(input: unknown): Promise<AccountResult<GitAccountLoginView>>;
  getGitAccountLogin(session: string): Promise<AccountResult<GitAccountLoginView>>;
  cancelGitAccountLogin(session: string): Promise<AccountResult<GitAccountLoginView>>;
}

export interface AccountBackend {
  /** `project`: an absolute folder, to mark (and report) that project's defaults too. */
  listAccounts(opts?: { project?: string }): Promise<{
    accounts: AccountView[];
    agents: AccountAgentView[];
    /** Per agent, the account a new box gets and where that comes from. */
    defaults?: Record<string, AccountDefaultView>;
    /** Set instead of `defaults` when the config can't be read. */
    defaultsError?: string;
    /**
     * `accounts.json` exists but cannot be trusted (the message names the file).
     * Only the `default`s are listed then, and every change is refused.
     */
    storeError?: string;
    /** The machine id these accounts belong to (custody keys named accounts by it). */
    machine?: string;
  }>;
  getAccountDefaults(opts?: {
    project?: string;
  }): Promise<AccountResult<Record<string, AccountDefaultView>>>;
  setAccountDefault(input: unknown): Promise<AccountResult<Record<string, AccountDefaultView>>>;
  /** Fan the account's stored login out to the boxes on it. */
  renewAccount(agent: string, id: string): Promise<AccountResult<AccountRenewView>>;
  /** `accounts.onLimit` from this machine's global config (hub settings 3c). */
  getAccountPolicy(): Promise<AccountPolicyView>;
  setAccountPolicy(input: unknown): Promise<AccountResult<AccountPolicyView>>;
  /** A pasteable kind (`api-key` / `setup-token`); a login is interactive only. */
  addPastedAccount(input: unknown): Promise<AccountResult<AccountView>>;
  /** A PC's logins and keys into this hub's store (Phase 9). */
  importAccounts(input: unknown): Promise<AccountResult<AccountImportResultView[]>>;
  removeAccount(
    agent: string,
    id: string,
  ): Promise<
    AccountResult<{
      volumeRemoved: boolean;
      volumeError?: string;
      defaultsCleared?: string[];
      defaultsError?: string;
    }>
  >;
}

export type AccountKind = 'login' | 'setup-token' | 'api-key';

export type { AccountLimits, AccountLimitWindow } from '../backend/account-limits';
import type { AccountLimits } from '../backend/account-limits';

export interface AccountIdentity {
  email?: string;
  org?: string;
  plan?: string;
}
