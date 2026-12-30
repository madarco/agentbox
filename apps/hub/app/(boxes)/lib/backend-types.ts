// The boxes domain's slice of the host backend, and the shapes its methods take
// and answer. Types only: Next bundles this, and `@agentbox/*` runtime code must
// stay out of it.
import type { AgentId, BoxOwnerStamp, TenantFilter, TenantScope } from '@agentbox/core';
import type { SwitchRequest, SwitchResult } from '../../(subscriptions)/lib/account-switch';
import type { BoxSkillsStatus } from '../../(skills)/lib/skill-boxes';
import type { TimelineMeta } from '../../(workspaces)/lib/backend-types';
import type { HubState } from '../../../lib/boxes/types';
import type { AddBoxAgentResult } from './box-agents';

// Result of a lifecycle operation.
// `refused`: the hub said no before trying (an unknown box, a box mid account
// switch, an op the provider lacks). Not a lifecycle failure, so the activity
// ledger keeps it out of the failure rates (benchmark Phase 1).
export type ActionResult = { ok: true } | { ok: false; error: string; refused?: true };

// Result of a box git/service operation that runs a command in the box. On
// success it carries the command's stdout/stderr so the UI can surface git's
// output; on failure `error` is the trimmed stderr (or a resolve error).
// `exitCode` is the failing box command's own exit code when the failure came
// from a non-zero exec (not a resolve error) — carried so a client can surface a
// faithful exit (e.g. 64 for `git push --host-only` with no host checkout), which
// the /api/v1 code→exit table can't otherwise express.
export type BoxOpResult =
  | { ok: true; stdout?: string; stderr?: string }
  | { ok: false; error: string; exitCode?: number; refused?: true; invalid?: true };

// Host apps a box can be opened in (`agentbox open --in <app>`). Mirrors the
// CLI's OPEN_IN_APPS (apps/cli/src/commands/_open-in.ts); duplicated here to keep
// @agentbox/* packages out of the Next bundle, like AGENTS/PROVIDERS in input.ts.
export type OpenInApp = 'claude' | 'codex' | 'herdr' | 'cmux' | 'vscode' | 'iterm2' | 'finder';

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

// The box's native window on the hub's Mac (vz-macos, vz-omarchy).
export type BoxDisplayResult =
  | { ok: true; windowOpen: boolean; opened?: boolean }
  | { ok: false; error: string };

// A PNG of the box's native window.
export type BoxScreenshotResult =
  | { ok: true; png: Buffer; width?: number; height?: number }
  | { ok: false; error: string };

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
  /** Library MCP server selection (`--mcp`, `--skip-mcp`, `--no-mcp`). */
  mcp?: { none?: boolean; include?: string[]; exclude?: string[] };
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
  /**
   * The repos the submitting PC resolved (`--repo` / `repos:`), mirroring
   * `BoxRepoSource`. Host folders, so only meaningful on the PC's own hub.
   */
  localRepos?: {
    path: string;
    folder?: string;
    url?: string;
    base?: string;
    from: 'folder' | 'checkout' | 'clone';
    untrusted?: boolean;
  }[];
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
  /** The submitter's own `--remote-control`, recorded on the box (`BoxRecord.remoteControl`). */
  remoteControl?: boolean;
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
/** One repo of a several-repo create, as the client sent it (checked by the backend). */
export interface CreateRepoInput {
  url: string;
  path?: string;
  base?: string;
  primary?: boolean;
}

export interface CreateBoxInput {
  // The member the box is for (default: the caller). The procedure checks it
  // and passes the resolved stamp to `create`; the backend never reads this.
  ownerUserId?: string;
  // The same member named by email (`agentbox <agent> --owner a@example.com`).
  ownerEmail?: string;
  // Exactly one of projectId / repoUrl. projectId → local workspace → file queue;
  // repoUrl (or a projectId with no local folder) → control-plane clone queue.
  projectId?: string;
  repoUrl?: string;
  // Several repos, each cloned into /workspace/<path> (multi-repo plan §4.3).
  // Alone, or narrowing a multi-repo projectId to a subset of its repos.
  repos?: CreateRepoInput[];
  // The box's top agentbox.yaml from the sender's folder of clones (with
  // `repos` only); it wins over a multi-repo project's stored file.
  config?: string;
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

// Create returns immediately with the background job id — the box is built by a
// detached queue worker; progress streams over the per-job log SSE.
export type CreateBoxResult = { ok: true; jobId: string } | { ok: false; error: string };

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
  // Whose box the job builds and who asked; the procedures name them.
  ownerUserId?: string;
  createdByUserId?: string;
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
  // Whose box the job builds and who asked; the procedures name them.
  ownerUserId?: string;
  createdByUserId?: string;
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

// ── reassign (app/(boxes)/lib/assign.ts) ──

export interface AssignBoxInput {
  /** The member who gets the box; default the caller. */
  userId?: string;
}

export interface AssignCaller {
  userId: string | null;
  tenant: TenantScope;
}

export interface AssignStepView {
  name: string;
  ok: boolean;
  ms: number;
  note?: string;
}

/** A reassign as the backend keeps it: user ids, which the procedure names. */
export interface AssignJobView {
  jobId: string;
  boxId: string;
  status: 'running' | 'done' | 'failed';
  from?: string;
  to: string;
  by?: string;
  startedAt: string;
  finishedAt?: string;
  error?: string;
  /** A failed reassign that leaves the box refusing attach until one finishes. */
  incomplete?: boolean;
  steps: AssignStepView[];
}

/** A reassign that did not finish every step: the box refuses attach until one does. */
export interface AssignIncompleteView {
  to: string;
  from?: string;
  /** The step that failed (`subscriptions`, `skills (check)`, ...); absent when the hub stopped mid-run. */
  step?: string;
  error: string;
}

export type AssignBoxResult =
  | { ok: true; job: AssignJobView }
  | { ok: false; code: 'invalid_request' | 'not_found' | 'reassigning'; error: string };

export type BoxInstructionsApplyResult =
  | { ok: true; boxId: string; status: 'applied' | 'not-running'; detail?: string }
  | { ok: false; code: 'not_found' | 'conflict'; error: string };

export interface BoxesBackend {
  /** Write the box owner's own instructions into the running box (never another person's). */
  applyBoxInstructions(id: string): Promise<BoxInstructionsApplyResult>;
  // Make a box another member's, as a job of steps; `assignStatus` reads its
  // latest one, `boxReassigning` holds attach off while one runs.
  assignBox(id: string, input: AssignBoxInput, caller: AssignCaller): Promise<AssignBoxResult>;
  assignStatus(id: string): AssignJobView | null;
  boxReassigning(id: string): boolean;
  /** The box's reassign that did not finish; null for a box with none (or one running now). */
  assignIncomplete(id: string): Promise<AssignIncompleteView | null>;
  /** Every box's unfinished reassign, in one read (a listing). */
  assignIncompleteAll(): Promise<Map<string, AssignIncompleteView>>;
  /**
   * Before an attach: a box that still holds a removed person's login is
   * started through the hub, which deletes it first (`box-removal.ts`).
   * `ok` with nothing to do for every other box.
   */
  clearLoginsBeforeAttach(id: string): Promise<ActionResult>;
  // authMode is an env-derived concern layered on by source.ts, not the host
  // backend — so the backend produces everything else. `live` (opt-in, expensive
  // — mirrors providers' `?freshness=1`) refreshes each cloud box's `state` with
  // an SDK probe; omitted/false serves the fast persisted state.
  // `tenant`: whose boxes, jobs and approvals (the default organization's when
  // omitted); projects, workspaces and providers are hub-wide files.
  getData(opts?: { live?: boolean; tenant?: TenantFilter }): Promise<Omit<HubState, 'authMode'>>;
  // Whether a box (or a `job:` row) belongs to the organization. A route that
  // acts on a box id asks first: another organization's box does not exist for it.
  boxInOrganization(id: string, filter: TenantFilter): Promise<boolean>;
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
  // Open (`show`) or close (`hide`) the box's VM window on the Mac running this
  // hub. Only a box whose provider has `nativeScreen`; refused otherwise, and
  // when the box is not running.
  display(id: string, action: 'show' | 'hide'): Promise<BoxDisplayResult>;
  // Capture the box's VM window as a PNG (opening it for the capture when it is
  // closed). Fails while the Mac's screen is locked.
  screenshot(id: string): Promise<BoxScreenshotResult>;
  // Enqueue a background create job for a registered project; returns the jobId.
  // `scope`: the organization and team the box registers under. `owner`: whose
  // box it is and who asked (`box-owner.ts` resolves it from the caller).
  create(
    input: CreateBoxInput,
    meta?: TimelineMeta,
    scope?: TenantScope,
    owner?: BoxOwnerStamp,
  ): Promise<CreateBoxResult>;
  // What would a create for this project + agent ask the user? Runs the real
  // gates with a collecting asker, so the questions returned here are by
  // construction the questions `create` asks.
  createPreflight(
    input: CreatePreflightInput,
    tenant: TenantFilter,
  ): Promise<CreatePreflightResult>;
  // Read a background job (log path + status + login sub-state + failure reason)
  // for the per-job log SSE and the create-path verdict poll. null when gone.
  // Another organization's create job does not exist for `filter`; a bake is hub-wide.
  getJob(id: string, filter?: TenantFilter): Promise<JobView | null>;
  // The unified job listing (`agentbox queue list` / `hub jobs`): the local file
  // queue's create jobs plus, on a control box, the control-plane create queue.
  // Newest first.
  listJobs(filter?: TenantFilter): Promise<JobListItem[]>;
  // Deliver a pasted OAuth code to a create job that is awaiting a Claude
  // re-login (writes it onto the manifest for the worker to consume).
  submitLoginCode(id: string, code: string, filter?: TenantFilter): Promise<ActionResult>;
  // Stop a queued or running create job (relay `cancelQueueJob`); resolves once
  // the worker has finished tearing down. null when there is no such job.
  cancelJob(
    id: string,
    filter?: TenantFilter,
  ): Promise<
    | { ok: true; status: 'queued' | 'running' | 'done' | 'failed' | 'cancelled'; boxId?: string }
    | { ok: false; error: string; code: 'conflict' }
    | null
  >;

  // ── box git operations ──
  // `repo` (every git op) names one repo of a box with several
  // (docs/plans/multi-repo-plan.md §5); without it such a box gets the
  // defaults: push/pull/branch on every repo, checkout refused. A box with one
  // repo ignores the defaults and behaves exactly as before.
  //
  // Change the box's working branch (git checkout, local to the worktree).
  // `args` are extra flags forwarded to `git checkout` (e.g. a pathspec).
  gitCheckout(
    id: string,
    branch: string,
    args?: string[],
    meta?: TimelineMeta,
    repo?: string,
  ): Promise<BoxOpResult>;
  // Create a fresh agentbox/* branch from HEAD (or `from`) and switch onto it.
  gitNewBranch(
    id: string,
    input: { name: string; from?: string; repo?: string },
    meta?: TimelineMeta,
  ): Promise<BoxOpResult>;
  // Push the box's branch to the remote via the host relay. `args` are extra
  // flags forwarded to the host-built `git push` (e.g. --tags, --force-with-lease).
  gitPush(
    id: string,
    input?: { remote?: string; force?: boolean; args?: string[]; repo?: string },
    meta?: TimelineMeta,
  ): Promise<BoxOpResult>;
  // Fetch via the relay then merge locally in the box. `args` forward to the op.
  // `branch`: check it out first (on a box with several repos, only in the
  // repos that have it).
  gitPull(
    id: string,
    input?: { remote?: string; ffOnly?: boolean; args?: string[]; repo?: string; branch?: string },
  ): Promise<BoxOpResult>;
  // Land the box's branch in the host's local repo only (publishes nothing).
  gitPushHost(
    id: string,
    input?: { as?: string; force?: boolean; args?: string[]; repo?: string },
    meta?: TimelineMeta,
  ): Promise<BoxOpResult>;
  // Live git summary (current branch + dirty/ahead/behind) for the detail panel.
  getGit(id: string, repo?: string): Promise<GitInfo>;
  // One repo's branches (local + remote-tracking) and HEAD, read in the box, for
  // the branch picker of a box with several repos.
  listRepoBranches(
    id: string,
    repo: string,
  ): Promise<
    { ok: true; current: string | null; branches: string[] } | { ok: false; error: string }
  >;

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
    meta?: TimelineMeta,
  ): Promise<CheckpointCreateResult>;

  // ── agent state ──
  // The box's in-box coding-agent status snapshot (from the persisted status
  // store). null when the hub doesn't know the box; `{ claude: null }` when it
  // knows the box but no snapshot has been reported yet.
  getAgentState(id: string): Promise<AgentStateResult | null>;
  /**
   * The skill set the CONTROL BOX last served a box of its own that this hub
   * also lists, or null (not such a box, no control box, or no answer).
   */
  controlBoxSkills(id: string): Promise<BoxSkillsStatus | null>;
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
  // Launch the box in a host app by re-shelling the installed `agentbox open
  // <id> --in <app>` (which owns all the SSH-alias / deep-link / terminal-spawn
  // logic). Refuses when openTargets() would report unsupported.
  openIn(id: string, app: OpenInApp): Promise<ActionResult>;

  // ── workspace sync / clone (host <-> live box) ──

  // Push the host workspace into a live box (`agentbox sync`). Merges through
  // git when the workspace is a repo, else overlays the plain files; the BOX
  // wins every conflict either way, and the skipped host paths come back so the
  // caller can surface them.
  uploadBox(id: string, opts?: UploadBoxInput): Promise<UploadBoxResult>;

  // ── a docker:hub box, driven for a computer that cannot dial its engine ──

  // Run one command in a remote-docker box this hub owns (`bash -lc`, as the
  // backend's own exec). Refused for every other provider: a computer reaches
  // those directly.
  execInBox(id: string, input: BoxExecInput): Promise<BoxExecResult>;
  // Write one file into such a box from `localPath` on this machine.
  putBoxFile(id: string, remotePath: string, localPath: string): Promise<ActionResult>;
  // Read one file out of such a box into `localPath` on this machine.
  getBoxFile(id: string, remotePath: string, localPath: string): Promise<ActionResult>;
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
}

export interface BoxExecInput {
  cmd: string;
  user?: string;
  cwd?: string;
  env?: Record<string, string>;
  timeoutMs?: number;
}

export type BoxExecResult =
  | { ok: true; exitCode: number; stdout: string; stderr: string }
  | { ok: false; error: string };
