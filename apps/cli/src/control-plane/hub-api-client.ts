/**
 * The PC's client for a hub's public REST API (`/api/v1`) — the SAME surface the
 * tray and web UI speak. Its only local⇄remote difference is the base URL + token
 * (a control box's `AGENTBOX_HUB_API_KEY`, or a local hub's token), so a command
 * built on this client works against either by swapping the target.
 *
 * This is the CLI's ONE client. The internal relay wire (`/admin/*` + `/remote/*`)
 * is the box↔hub + credential plane — not a client API — and after the `/api/v1`
 * consolidation the CLI no longer holds a client for it (a guard test enforces
 * this; see `test/no-internal-wire-client.test.ts`). Every client-facing box and
 * fleet operation (list, lifecycle, git, approvals, custody) goes through here.
 */
import { parseAgentStatusEntry } from '@agentbox/core';
import { isEphemeralWorkerClone, projectBaseName } from '@agentbox/config';
import { BOX_WORKSPACE, openOnHost } from '@agentbox/sandbox-core';
import type {
  AgentId,
  AgentLiveUsageView,
  AgentMode,
  AgentStatusMap,
  BoxRepoSource,
} from '@agentbox/core';
import type { CreateJobRequestOpts } from '@agentbox/relay';
import type { UsageShare, UsageStats } from '@agentbox/usage-view';
import type {
  BoxInstructionsView,
  BoxMcpStatusView,
  BoxMcpSyncView,
  LabScheduleInput,
  LabStartInput,
  McpListingView,
  McpRequestView,
  McpSecretStatusView,
  McpServerRecordView,
} from '@agentbox/hub-api';
import type { PerfBootReport, PerfBoxRow, PerfTurnGroup } from '../lib/perf-format.js';
import type { HubContractClient } from './hub-contract-client.js';

/**
 * A hub box as the `/api/v1` list/get returns it (the UI view + raw host fields).
 * Mirrors the hub's own `Box` for the fields a CLI/tray client reads. The
 * "adoption / reconstruction" block is what lets a thin CLI (`agentbox ls`, and
 * Step 4's box resolution) rebuild a drivable local record from THIS payload
 * instead of the internal `/admin/store` registration wire — it carries every
 * NON-SECRET field `registrationToBoxRecord` needs. Tokens (relay/bridge/preview)
 * are deliberately absent: a fresh adoption re-mints them.
 */
export interface HubApiBox {
  id: string;
  /** Whose box it is and who asked, on a hub with users (absent elsewhere). */
  owner?: { id: string; name: string };
  createdBy?: { id: string; name: string };
  /** What the caller may do with it, computed by the hub. */
  access?: { attach: boolean; reassign: boolean };
  /** A reassign that failed part-way: nobody attaches until `agentbox assign` finishes it. */
  assignIncomplete?: { to: { id: string; name: string }; step?: string; error: string };
  /** A box with two or more repos: each one's folder (`.` at /workspace), key and branch. */
  repos?: Array<{ path: string; repoKey?: string; branch: string; primary?: boolean }>;
  /** Named LLM account per agent (`{ claude: 'work' }`); absent = default logins. */
  accounts?: Record<string, string>;
  /**
   * Each agent's subscription, `<agent>/<account>` (a borrower under its lender);
   * `none` when the account was deleted from the hub.
   */
  subscriptions?: Record<string, string>;
  /** The kind of each entry of `accounts`, from the hub machine's store. */
  accountsInfo?: Array<{ agent: string; account: string; kind?: string }>;
  /** The hub egress proxy the box was created with (llm-accounts Phase 7). */
  llmProxy?: { mode: 'forward'; upstream: string };
  /** Per agent, the create-time skip-permissions choice (see `BoxRecord.skipPermissions`). */
  skipPermissions?: Record<string, boolean>;
  /** Per agent, the create-time Remote Control choice (see `BoxRecord.remoteControl`). */
  remoteControl?: Record<string, boolean>;
  name?: string;
  /** Cosmetic user label (set via rename); the CLI prefers it over `name`. */
  displayName?: string | null;
  /** The hub's computed primary label (displayName || session title || name). */
  task: string;
  provider: string;
  /** Size the box was created with, in the provider's grammar (hetzner server type, …). */
  size?: string;
  /** Where the box runs (hetzner location, DigitalOcean region, daytona region). */
  location?: string;
  /** Raw provider runtime state; absent on synthetic in-flight `job:` boxes. */
  state?: 'running' | 'paused' | 'stopped' | 'missing' | 'destroyed';
  /** Normalized lifecycle status (running | paused | stopped | creating | error). */
  status: string;
  branch: string;
  projectId?: string;
  /** What to call the box's project; read it through `hubBoxProjectName` (older hubs send none). */
  projectName?: string;
  /** Absolute host path of the box's project — host topology only. */
  projectRoot?: string;
  projectIndex?: number;
  createdAt?: number;
  /** Normalized primary agent for display — mirrors the hub's `Box.agent`. */
  agent?: AgentMode;
  // ── Agent activity / session titles (the AGENT column + cmux dock). ──
  /**
   * Every reporting agent's activity + session title, keyed by id. THE source;
   * the named fields below are its derived projection, kept because the macOS
   * tray decodes those three title keys by name and a hub older than this build
   * sends only them.
   *
   * Read it through `hubBoxAgentStatus`, never directly — that helper falls back
   * to the named fields so an older hub still renders.
   */
  agentStatus?: Record<
    string,
    {
      state?: string;
      updatedAt?: string;
      sessionTitle?: string;
      sessionId?: string;
      /** The Remote Control takeover link the agent printed (antigravity). */
      remoteControlUrl?: string;
      /** Hub-derived working-on line (Phase 3); see `liveActivity` for when it applies. */
      activity?: string;
      usage?: AgentLiveUsageView;
    }
  >;
  claudeActivity?: string;
  codexActivity?: string;
  opencodeActivity?: string;
  claudeSessionTitle?: string;
  codexSessionTitle?: string;
  opencodeSessionTitle?: string;
  /** Live shell-session count (docker only); absent → the CLI renders `-`. */
  shellCount?: number;
  // ── Endpoints (the URL column; Step 7's `url`/`screen`). ──
  webUrl?: string | null;
  vncUrl?: string | null;
  vncEnabled?: boolean;
  /**
   * This hub runs the box itself (docker, a vz VM); `false` for a cloud box and
   * an adopted control-box copy. Absent on older hubs. Read only from the local hub.
   */
  hostedHere?: boolean;
  /** Web/VNC URLs are SSH forwards on the resolving hub's loopback (hetzner, DO). */
  sshForwardLinks?: boolean;
  /** The box opens in a native window on the hub's Mac (vz-macos, vz-omarchy). */
  nativeScreen?: boolean;
  /** A running vz box's memory on the hub's Mac: what the VM holds against its size, MiB. */
  memory?: { usedMiB: number; sizeMiB: number };
  /** Always-on box (`box.persistent`); `agentbox list` marks it. */
  persistent?: boolean;
  // ── Adoption / reconstruction fields (non-secret; cloud boxes only, EXCEPT
  //    originUrl which is populated for any registered box, docker included). ──
  sandboxId?: string;
  // Repo origin URL — the cross-machine project key `list` scopes by when a box's
  // projectRoot names no local directory (it's a remote hub's own path).
  originUrl?: string | null;
  publicHost?: string;
  /** Daytona sandbox class; exec/pause/attach branch on it (see `CloudBoxFields.sandboxClass`). */
  sandboxClass?: string;
  image?: string;
  webPort?: number;
  previewUrls?: Record<number, string>;
  lastAgent?: AgentId;
  /** Every agent the box was created for, service agents (openclaw) included. */
  agents?: string[];
  /** Other agents' logins this box borrows as model auth. */
  borrowedCredentials?: string[];
  topology?: string;
}

/**
 * What to call a hub row's project, or undefined when nothing says. A hub that
 * predates `projectName` gets the same rules minus the tie-break, which needs
 * the whole project list.
 */
export function hubBoxProjectName(b: HubApiBox): string | undefined {
  if (b.projectName) return b.projectName;
  const name = projectBaseName({
    folder: hubBoxFolder(b),
    originUrl: b.originUrl,
    fallback: '',
  });
  return name || undefined;
}

/**
 * The project folder a hub row names, on whichever machine. Not the `/workspace`
 * of a cloud box adopted with no checkout (its path inside the box), nor a
 * worker's throwaway clone.
 */
export function hubBoxFolder(b: HubApiBox): string | undefined {
  if (!b.projectRoot || isEphemeralWorkerClone(b.projectRoot)) return undefined;
  const inBox = b.projectRoot === BOX_WORKSPACE && b.provider !== 'docker' && b.originUrl;
  return inBox ? undefined : b.projectRoot;
}

/**
 * What to group a hub row under. An older hub gives every box adopted with no
 * checkout one project id, so there the repo tells them apart.
 */
export function hubBoxProjectKey(b: HubApiBox): string {
  if (!b.projectName && !hubBoxFolder(b)) return hubBoxProjectName(b) ?? '';
  return b.projectId ?? b.projectRoot ?? '';
}

/**
 * A hub row's effective runtime state: the host-only raw `state`, else the
 * topology-agnostic `status` (the plane view and synthetic `job:` rows carry
 * only that). Every "is it running" gate on a hub row reads this.
 */
export function hubBoxState(b: Pick<HubApiBox, 'state' | 'status'>): string {
  return b.state ?? b.status;
}

/**
 * The per-agent status map for a hub row, however that hub spells it.
 *
 * A current hub sends `agentStatus`; one older than this build sends only the
 * five named fields, and a laptop CLI is routinely a different build from the
 * control box it points at. Reconstructing from the named fields keeps `list`,
 * the dashboard and the cmux dock rendering against either.
 *
 * `sessionRunning`/`updatedAt` are not on the wire in either shape, so they come
 * back as their neutral values — callers here only read state + title.
 */
export function hubBoxAgentStatus(b: HubApiBox): AgentStatusMap {
  if (b.agentStatus) {
    const out: AgentStatusMap = {};
    for (const [agent, body] of Object.entries(b.agentStatus)) {
      const entry = parseAgentStatusEntry({
        state: body?.state ?? 'unknown',
        sessionRunning: false,
        ...(body?.sessionTitle ? { sessionTitle: body.sessionTitle } : {}),
        ...(body?.sessionId ? { sessionId: body.sessionId } : {}),
        ...(body?.remoteControlUrl ? { remoteControlUrl: body.remoteControlUrl } : {}),
      });
      if (entry) out[agent] = entry;
    }
    return out;
  }
  const named: Array<[string, string | undefined, string | undefined]> = [
    ['claude', b.claudeActivity, b.claudeSessionTitle],
    ['codex', b.codexActivity, b.codexSessionTitle],
    ['opencode', b.opencodeActivity, b.opencodeSessionTitle],
  ];
  const out: AgentStatusMap = {};
  for (const [agent, state, sessionTitle] of named) {
    if (state === undefined && sessionTitle === undefined) continue;
    const entry = parseAgentStatusEntry({
      state: state ?? 'unknown',
      sessionRunning: false,
      ...(sessionTitle ? { sessionTitle } : {}),
    });
    if (entry) out[agent] = entry;
  }
  return out;
}

/** A create-job's status as `/api/v1/jobs/:id` (and each row of `/api/v1/jobs`) returns it. */
export interface HubApiJob {
  id: string;
  status: 'queued' | 'running' | 'done' | 'failed' | string;
  boxId?: string;
  /** A failed job's reason — surfaced so a create reports a failure, not a silent "done". */
  error?: string;
  /** What the create did differently from what was asked (e.g. a default checkpoint the hub lacks). */
  warnings?: string[];
  provider?: string;
  name?: string;
  agent?: string;
  createdAt?: string;
  login?: {
    required?: boolean;
    phase?: string;
    url?: string;
    error?: string;
    lastError?: string;
  };
}

/**
 * What `POST /api/v1/boxes` accepts, mirroring the hub's own `CreateBoxOpts`:
 * everything portable (`CreateJobRequestOpts`) plus the knobs only a hub with a
 * local checkout can honour. A control box drops that second group — and says
 * so, rather than building something quietly different.
 */
export interface HubApiCreateBoxOpts extends Omit<CreateJobRequestOpts, 'llmProxy'> {
  /** `--llm-proxy`: a mode; the hub resolves the upstream from its own address. */
  llmProxy?: 'off' | 'forward';
  memory?: string;
  cpus?: string;
  pidsLimit?: string;
  disk?: string;
  hostSnapshot?: boolean;
  sharedDockerCache?: boolean;
  portless?: boolean;
  resync?: boolean;
  envFiles?: string[];
  carry?: unknown[];
  carryYes?: boolean;
  carrySkip?: boolean;
  carryAsk?: boolean;
  gitPushMode?: string;
  remoteHost?: string;
  dangerouslySkipPermissions?: boolean;
  promptAnswers?: { id: string; value: string; cancelled?: boolean }[];
  /** The repos resolved on this machine (`--repo` / `repos:`); host folders, so local hub only. */
  localRepos?: BoxRepoSource[];
}

/** Body for `POST /api/v1/boxes` — mirrors the hub's `CreateBoxInput`. */
export interface HubApiCreateBoxInput {
  /** The member the box is for (`--owner`); default the caller. */
  ownerUserId?: string;
  /** The same member by email (`--owner a@example.com`); give one of the two. */
  ownerEmail?: string;
  /** The workspace tasks the box is for (`--tasks`): checked against its owner, author recorded. */
  tasks?: { workspaceId: string; ids: string[] };
  /** Exactly one of projectId / repoUrl / repos; `repos` may narrow a multi-repo projectId. */
  projectId?: string;
  repoUrl?: string;
  /** Several repos, each cloned into `/workspace/<path>` (multi-repo plan §4.3). */
  repos?: { url: string; path?: string; base?: string; primary?: boolean }[];
  /** The box's top agentbox.yaml (with `repos` only): wins over the project's stored file. */
  config?: string;
  /**
   * The origin as the checkout spells it, when it is an `~/.ssh/config` alias
   * and `repoUrl` carries the expansion (with repoUrl only).
   */
  repoUrlAsWritten?: string;
  /** `repoUrl`'s key with this machine's ssh aliases expanded (with repoUrl only). */
  repoKey?: string;
  /** This PC, as the box's origin machine (with repoUrl only). */
  requester?: { machineId: string; label?: string; folder?: string };
  /** The project's folder inside the repo: part of the box's checkpoint key (with repoUrl only). */
  projectSubdir?: string;
  agent: AgentId | 'none';
  provider?: string;
  name?: string;
  prompt?: string;
  agentArgs?: string[];
  startAgent?: boolean;
  /** A foreground (interactive) create — the hub runs it in the ungated lane. */
  foreground?: boolean;
  fromBranch?: string;
  setupWizard?: boolean;
  /**
   * Box-shaping knobs. Deliberately not `Record<string, unknown>` any more: an
   * untyped bag is how two senders drifted apart and how `size` reached every
   * layer but the one that mattered — a typo here is now a build failure
   * instead of a field that silently does nothing.
   */
  opts?: HubApiCreateBoxOpts;
  /** The manager session this create came from (`detectManager`). */
  managerId?: string;
}

/**
 * A sandbox provider as `/api/v1/providers` returns it. Mirrors the hub's own
 * `ProviderOption`; only the fields a CLI/tray client reads are named here.
 */
export interface HubApiProvider {
  id: string;
  label: string;
  /** Base baked (or, for remote-docker, at least one host registered). */
  configured: boolean;
  hasCredentials?: boolean;
  /** Id of a bake already in flight for this provider, if any. */
  jobId?: string;
  reason?: string;
  /** Only present when the caller asked for `?freshness=1`. */
  baseStatus?: 'fresh' | 'stale' | 'unprepared' | 'unknown';
  baseStaleReason?: string;
}

/** A remote-docker host alias as `/api/v1/hosts` returns it. */
export interface HubApiHost {
  alias: string;
  ssh?: string;
  baked?: boolean;
  default?: boolean;
  /** The hub holds its own key for this host (it was shared with it). */
  managedKey?: boolean;
}

/** What a PC sends to share one of its own engines with a control box. */
export interface HubApiHostShare {
  alias: string;
  /** Human-facing connection string, as the sharer wrote it. */
  ssh: string;
  /** The `ssh -G` expansion — what the hub actually dials. */
  connection: { host: string; user?: string; port?: number };
  /** PEM of the key minted for the hub. Never returned by the API. */
  identity?: string;
  default?: boolean;
}

/** A pending host-action approval as `/api/v1/approvals` returns it. */
export interface HubApiApproval {
  id: string;
  boxId: string;
  /** Absent means `confirm`. `open-link` carries a `url` to open HERE. */
  kind?: 'confirm' | 'select' | 'text' | 'open-link';
  message: string;
  detail?: string;
  command?: string;
  cwd?: string;
  argv?: string[];
  defaultAnswer: 'y' | 'n';
  createdAt: number;
  /** `open-link` only: the http(s) URL the box wants opened on your machine. */
  url?: string;
  /** `open-link` only: already cleared host-side — open it without asking. */
  autoOpen?: boolean;
  /** `open-link` only: `['host', 'box']` when the box has a desktop to open it on. */
  targets?: ('host' | 'box')[];
  /** `open-link` only, with `targets`: the `box.openLinksIn` pick. */
  preferredTarget?: 'host' | 'box';
  /** `open-link` only: the login callback on the box's loopback, and whether the hub forwards it. */
  callback?: { port: number; path: string; forwarded: boolean; reason?: string };
}

/** Result of a box git/service op (mirrors the backend `BoxOpResult`). */
export interface HubApiOpResult {
  ok: boolean;
  stdout?: string;
  stderr?: string;
  error?: string;
}

/** One supervised service, as `GET /boxes/:id/services` returns it (mirrors the
 * backend `ServiceView`). The persisted-snapshot source fills pid/restarts/
 * lastExitCode/command with nulls/defaults. */
/** `POST /api/v1/boxes/:id/upload` — the result of one host->box push. */
export interface HubApiUploadResult {
  /** Which leg ran: a git merge+overlay, or a plain file overlay. */
  mode: 'git' | 'files';
  /** Files copied into the box (always 0 on the git leg). */
  copied: number;
  /** Host paths skipped to keep the box's version. */
  conflicts: string[];
}

/** Body for `POST /api/v1/boxes/:id/clone`. */
export interface HubApiCloneInput {
  name?: string;
  provider?: string;
  /**
   * Dir for the clone's workspace, ON THE HUB'S MACHINE. Must be ABSOLUTE — the
   * hub has no notion of the caller's working directory, so it rejects a
   * relative path rather than resolving it somewhere arbitrary (`resolveIntoDir`
   * in `commands/clone.ts` is what makes it absolute).
   */
  into?: string;
  all?: boolean;
  /**
   * `--persistent` / `--no-persistent`. Absent inherits the SOURCE box's
   * persistence; `false` is only ever an explicit opt-out.
   */
  persistent?: boolean;
  /** Who the clone commits as: the requester's identity (`readProjectGitIdentity`). */
  gitIdentity?: { name: string; email: string };
}

/** `POST /api/v1/boxes/:id/clone` — the staged clone plus its create job. */
export interface HubApiCloneResult {
  /** The create job; stream it with {@link HubApiClient.streamJobLog}. */
  jobId: string;
  name: string;
  /** Absolute dir the workspace was exported to, on the hub's machine. */
  workspace: string;
  provider: string;
  /** Files exported out of the source box. */
  files: number;
  /**
   * The agent the clone runs. Set only when the source box ran a SERVICE agent,
   * whose identity IS the box; a TUI box's clone is agentless as before.
   */
  agent?: string;
  /** Always-on flag the hub resolved for the clone, when it had an opinion. */
  persistent?: boolean;
}

export interface HubApiServiceView {
  name: string;
  state: string;
  pid: number | null;
  restarts: number;
  lastExitCode: number | null;
  blockedOn: string[];
  command: string;
  /**
   * Whether the service declares a `ready_when` probe. `running` means "up" only
   * for an UNPROBED service; a probed one is up at `ready`. Absent (a box whose
   * ctl predates the field) is read as unprobed.
   */
  probed?: boolean;
}

/**
 * A box's agentbox.yaml task/service/port status (mirrors the backend
 * `ServicesResult`). `source` says whether it came from a live in-box pull, the
 * persisted snapshot (box paused/stopped), or is unavailable (box gone / never
 * reported).
 */
export interface HubApiServices {
  source: 'live' | 'persisted' | 'unavailable';
  services: HubApiServiceView[];
  tasks: { name: string; state: string }[];
  ports: { port: number; service: string | null }[];
  error?: string;
}

// `screen` is the open-VNC prep step (points the in-box browser at the web app),
// not a state transition — it rides the same route as the lifecycle actions.
export type HubLifecycleAction = 'start' | 'pause' | 'resume' | 'stop' | 'destroy' | 'screen';
export type HubGitOp = 'checkout' | 'branch' | 'pull' | 'push' | 'push-host';

/** Result of `POST /boxes/:id/checkpoint` (a captured project checkpoint). */
export interface HubApiCheckpointCreate {
  ok: true;
  name: string;
  /** docker manifest type ('layered'/'merged') or 'snapshot' for a cloud backend. */
  kind: string;
  ref: string;
  provider: string;
  dir?: string;
  /** The default-checkpoint config key written when --set-default was requested. */
  setDefaultKey?: string;
  /** `hub`: --set-default was stored as the hub's default for the box's repo. */
  defaultStore?: 'hub';
  /** The repo (`host/path`) and folder a worker-built box's checkpoint is filed under. */
  repo?: string;
  subdir?: string;
}

/** One checkpoint row from `GET /checkpoints` (defaults resolved server-side). */
export interface HubApiCheckpointItem {
  name: string;
  provider: string;
  kind: string;
  sourceBoxName: string;
  createdAt: string;
  isDefault: boolean;
}

export interface HubApiCheckpointProject {
  segment: string;
  projectRoot?: string;
  label: string;
  /** Set for the checkpoints of boxes the hub's worker built from a repo. */
  repo?: string;
  subdir?: string;
  /** No project config and no repo: removable only by `segment`. */
  unmatched?: boolean;
  items: HubApiCheckpointItem[];
}

export interface HubApiCheckpointListing {
  projects: HubApiCheckpointProject[];
}

/** Result of `DELETE /checkpoints` (removed backends + swept default pointers). */
export interface HubApiCheckpointRemove {
  ok: true;
  removed: string[];
  clearedKeys: string[];
  warnedKeys: string[];
  /** Providers whose hub repo default named the removed checkpoint (cleared). */
  clearedHubDefaults?: string[];
}

/** Result of `PUT /checkpoints/default`. */
export interface HubApiCheckpointDefault {
  ok: true;
  provider: string;
  ref: string | null;
  repo: string;
  subdir?: string;
  previous?: string;
}

/** Which checkpoint store a query names: a project path, a repo (+ folder), or a bare segment. */
export type HubApiCheckpointScope =
  | { project: string }
  | { repo: string; subdir?: string }
  | { segment: string };

/** The local (docker) prune tally — mirrors the backend PruneResultView. */
export interface HubApiPruneResult {
  removedRecords: string[];
  removedContainers: string[];
  removedVolumes: string[];
  removedSnapshotDirs: string[];
  removedBoxDirs: string[];
  removedCheckpointImages: string[];
  dryRun: boolean;
}

export interface HubApiPruneGeneral {
  kind: 'general';
  result: HubApiPruneResult;
  projectConfigs: string[];
}

export interface HubApiCloudOrphan {
  sandboxId: string;
  name?: string;
  state?: string;
  createdAt?: string;
}

export interface HubApiPruneCloud {
  kind: 'cloud';
  provider: string;
  dryRun: boolean;
  orphans: HubApiCloudOrphan[];
  deleted: number;
  failed: number;
  reaped: number;
}

export type HubApiPruneView = HubApiPruneGeneral | HubApiPruneCloud;

/** `GET /boxes/:id/agent` — the box's raw agent snapshot (null bodies = none yet). */
export interface HubApiAgentState {
  /** Every reporting agent, keyed by id. Absent from a hub older than this build. */
  agents?: Record<string, unknown>;
  /** Claude's body, kept for clients that predate `agents`. */
  claude: unknown;
}

/** The unauthenticated liveness probe (`GET /api/v1/health`). */
export interface HubApiHealth {
  ok: boolean;
  /** The API contract the hub serves, e.g. `v1`. Gated against {@link SUPPORTED_HUB_API_VERSIONS}. */
  apiVersion: string;
  /** The AgentBox version the hub runs (a control box may differ from this CLI). */
  version?: string;
  profile?: string;
}

/**
 * The `/api/v1` contract versions this CLI knows how to speak. The hub reports its
 * own on `GET /api/v1/health` (`apiVersion`); a hub outside this set is refused up
 * front with an upgrade hint rather than failing on a missing/changed field later.
 */
// ── workspaces / tasks / manager ──

/** A folder on the hub host grouping one or more projects (`GET /workspaces`). */
export interface HubApiWorkspaceProject {
  id: string;
  name: string;
  repoUrl?: string;
}

/** Where one machine keeps a workspace's folders. */
export interface HubApiWorkspaceHost {
  root: string;
  /** Project id -> absolute path on that machine. */
  projectRoots: Record<string, string>;
  seenAt: string;
  /** That machine's hostname, on an entry keyed by its machine id. */
  label?: string;
}

export interface HubApiWorkspace {
  id: string;
  name: string;
  projects: HubApiWorkspaceProject[];
  /**
   * Keyed by machine id (hostname for an entry written before machine ids); a
   * workspace can be checked out on several machines.
   */
  hosts: Record<string, HubApiWorkspaceHost>;
  /** The HUB's own folder for it; absent when the hub holds no checkout. */
  root?: string;
  projectIds: string[];
  taskCounts?: { open: number; done: number };
  managers?: { running: number; total: number };
  createdAt: string;
  updatedAt: string;
}

/**
 * Fill in the collections a workspace payload must have. A hub one release older
 * serves the folder-keyed record (no `hosts`, no `projects`) and still reports
 * `apiVersion: 'v1'`, so the compat gate passes it and every `ws.hosts[...]` /
 * `ws.projects.length` in the CLI would throw. Normalised at the ONE seam that
 * parses the payload, so a pre-v2 hub degrades to "no workspace contains this
 * folder" instead of a TypeError.
 */
function normalizeWorkspace(ws: HubApiWorkspace): HubApiWorkspace {
  return {
    ...ws,
    projects: ws.projects ?? [],
    hosts: ws.hosts ?? {},
    projectIds: ws.projectIds ?? [],
  };
}

/** `POST /workspaces`: the scan the client ran on its own machine. */
export interface HubApiWorkspaceAdd {
  host: string;
  /** This machine's `getMachineId()`: the key its folders are stored under. */
  machineId?: string;
  root: string;
  name?: string;
  /** `repos` marks a container folder of clones: the hub links it to its multi-repo project. */
  projects: {
    path: string;
    name?: string;
    repoUrl?: string;
    repos?: { url: string; path?: string; primary?: boolean }[];
  }[];
  /** Refresh this record instead of matching by (host, root) then by repo. */
  id?: string;
}

/** One repo of a multi-repo project. */
export interface HubApiProjectRepo {
  url: string;
  path: string;
  primary?: true;
}

/** A multi-repo project record (`POST /projects/multi-repo`). */
export interface HubApiMultiRepoProject {
  id: string;
  name: string;
  repos: HubApiProjectRepo[];
  hosts: Record<string, { folder: string; label?: string; seenAt: string }>;
  configUpdatedAt?: string;
  createdAt: string;
  updatedAt: string;
}

/** A project as `GET /projects` lists it (the fields the CLI reads). */
export interface HubApiProject {
  id: string;
  name: string;
  repo?: string;
  kind?: 'multi-repo';
  repos?: HubApiProjectRepo[];
  hosts?: Record<string, { folder: string; label?: string; seenAt: string }>;
  workspaceId?: string;
}

/** One machine's checkout of one repo (`GET /checkouts`). */
export interface HubApiCheckout {
  repoKey: string;
  machineId: string;
  folder: string;
  label: string;
  seenAt: string;
  head?: string;
}

/** `PUT /checkouts`: this machine's report. */
/** One named LLM account (`/api/v1/accounts`). */
export interface HubApiAccount {
  agent: string;
  id: string;
  kind: 'login' | 'setup-token' | 'api-key';
  identity?: { email?: string; org?: string; plan?: string };
  hasSecret: boolean;
  /** The boxes that record this account (running it, or borrowing it). */
  boxes: string[];
  /** Plan limits, one window per limit the source reports; absent = no data. */
  limits?: {
    windows: Array<{ id: string; label: string; pct: number; resetsAt?: string }>;
    atLimit: boolean;
    updatedAt: string;
    stale?: boolean;
  };
  /** Absent from an older hub. */
  auth?: { state: 'ok' | 'expiring' | 'revoked'; since?: string; box?: string; detail?: string };
  default?: { global?: boolean; project?: boolean };
  /** The PC accounts imported into this hub account (a remote hub; llm-accounts Phase 9). */
  importedFrom?: Array<{ machine: string; machineLabel?: string; id: string }>;
  /** Whose subscription it is, on a hub with accounts. */
  owner?: { id: string; name: string };
  /** The name its owner asked for, when the id had to differ (`work_2` for `work`). */
  name?: string;
  /** A person's own default login: shown as "<owner>'s default". */
  personalDefault?: true;
}

/** One login or key a PC hands a remote hub (`POST /api/v1/accounts/import`). */
export interface HubApiAccountImportItem {
  agent: string;
  /** This PC's own name (`default` for the agent's own login). */
  id: string;
  kind: 'login' | 'setup-token' | 'api-key';
  identity?: { email?: string; org?: string; plan?: string };
  secret: string;
  machine: string;
  machineLabel?: string;
  force?: boolean;
}

export interface HubApiAccountImportResult {
  agent: string;
  id: string;
  hubId?: string;
  action: 'created' | 'merged' | 'updated' | 'kept' | 'renamed' | 'removed' | 'refused';
  reason: string;
}

/** Where a new box's account for one agent comes from (`GET /accounts/default`). */
export interface HubApiAccountDefault {
  account: string;
  source: 'project' | 'global' | 'default';
  project?: string;
  global?: string;
}

export interface HubApiAccountList {
  accounts: HubApiAccount[];
  agents: Array<{ id: string; kinds: ReadonlyArray<'login' | 'setup-token' | 'api-key'> }>;
  /** Absent from an older hub, or when the config can't be read (`defaultsError`). */
  defaults?: Record<string, HubApiAccountDefault>;
  defaultsError?: string;
  /** The hub machine's id (its own named logins sit under it in custody). */
  machine?: string;
  /** `accounts.json` cannot be trusted (the message names the file); only the `default`s are listed. */
  storeError?: string;
}

/** A per-owner GitHub account on a control-box hub (never carries the token). */
export interface HubApiGitAccount {
  host: string;
  login: string;
  owners: string[];
  source: 'device' | 'token' | 'gh-user' | 'hub-default';
  addedAt: string;
  lastCheck?: { at: string; ok: boolean; login?: string; error?: string };
}

export interface HubApiGitAccountList {
  available: boolean;
  reason?: string;
  accounts: HubApiGitAccount[];
}

export interface HubApiGitAccountCheck {
  host: string;
  login: string;
  scopes: string[];
  overbroad: string[];
  access: { repo: string; ok: boolean; status: number }[];
  warnings: string[];
}

export interface HubApiGitAccountAddResult {
  account: HubApiGitAccount;
  check: HubApiGitAccountCheck;
  warnings: string[];
  moved: { owner: string; from: string }[];
}

export interface HubApiGitAccountLogin {
  session: string;
  host: string;
  owners: string[];
  state: 'starting' | 'waiting' | 'saving' | 'done' | 'error' | 'cancelled';
  userCode?: string;
  url?: string;
  result?: HubApiGitAccountAddResult;
  error?: string;
  startedAt: string;
  updatedAt: string;
  expiresAt: string;
}

export interface HubApiGitAccountRemoved {
  host: string;
  login: string;
  owners: string[];
  accountRemoved: boolean;
}

export interface HubApiCheckoutReport {
  machineId: string;
  label: string;
  entries: { repoKey: string; folder: string; head?: string }[];
  removed?: { repoKey: string; folder: string }[];
}

export type HubApiTaskStatus = 'todo' | 'in_progress' | 'blocked' | 'done';

/** A unit of work. Many tasks map to one box (`GET /workspaces/:id/tasks`). */
export interface HubApiTask {
  id: string;
  workspaceId: string;
  projectId?: string;
  title: string;
  description?: string;
  status: HubApiTaskStatus;
  order: number;
  boxId?: string;
  boxJobId?: string;
  managerId?: string;
  dependsOn?: string[];
  createdBy: 'human' | 'manager' | 'api';
  /** The person whose list it is on (a hub with users). */
  assigneeUserId?: string;
  assignee?: { id: string; name: string };
  /** The person who added it (a hub with users). */
  authorUserId?: string;
  author?: { id: string; name: string };
  externalRef?: { kind: string; id: string; url?: string };
  createdAt: string;
  updatedAt: string;
  doneAt?: string;
}

export interface HubApiTaskCreate {
  title: string;
  description?: string;
  projectId?: string;
  dependsOn?: string[];
  createdBy?: 'human' | 'manager' | 'api';
  boxId?: string;
  boxJobId?: string;
  managerId?: string;
  /** Put it on this member's list (default: the caller's). */
  assigneeUserId?: string;
  /** The same, by email. */
  assigneeEmail?: string;
  /** Why: recorded on the workspace timeline next to the create. */
  note?: string;
}

export interface HubApiTaskUpdate {
  title?: string;
  description?: string;
  status?: HubApiTaskStatus;
  /** `null` clears the project scope. */
  projectId?: string | null;
  dependsOn?: string[];
  /** `null` clears the manager. */
  managerId?: string | null;
  /** Move it to this member's list; `null` clears the assignee. */
  assigneeUserId?: string | null;
  assigneeEmail?: string;
  note?: string;
}

/** A box that exists, or the create job that will become one. */
export type HubApiAssignTarget = { boxId: string } | { boxJobId: string };

/** A host agent session that creates and watches boxes (`GET /managers`). */
export interface HubApiManager {
  id: string;
  workspaceId: string;
  workspaceName: string;
  agent: string;
  /**
   * `external`: a session in someone's terminal. `pty`: one a hub runs on an
   * AgentBox pty host (what a start produces). `tmux`: the older carrier.
   */
  kind: 'external' | 'tmux' | 'pty';
  status: 'running' | 'stopped';
  /** Whether `POST /managers/{id}/resume` would be accepted now. */
  resumable?: boolean;
  /** Why `resumable` is false; absent when it is true. */
  resumeBlockedBy?: 'running' | 'unsupported-agent' | 'no-session';
  cwd: string;
  sessionId?: string;
  title?: string;
  /** The machine the session runs on (its hostname label): only there can it be attached, resumed or typed into. */
  host: string;
  /** That machine's id; absent on a record from before machine ids, which `host` then identifies. */
  machineId?: string;
  /** Whether the hub that answered is that machine. */
  hostIsHub: boolean;
  pid?: number;
  pidStartedAt?: string;
  tmuxSession?: string;
  /** Ready-to-run tmux attach command: a running hub-run manager, or an attached background session. */
  attachCommand?: string;
  /** A detached Claude background session `POST /managers/{id}/attach` can open. */
  background?: { id: string; status?: string; state?: string; name?: string };
  /** An unclaimed AgentBox tmux session in the manager's folder. */
  terminalSession?: string;
  /** How to open a `pty` manager's terminal: an absolute argv, plus its socket. */
  ptyAttach?: { command: string[]; socket: string; protocol: number };
  /** Keep the session alive even when no client holds a lease on it. */
  pinned?: boolean;
  boxIds: string[];
  boxJobIds: string[];
  taskCounts: { open: number; done: number };
  createdAt: string;
  lastSeenAt: string;
  startedAt?: string;
  stoppedAt?: string;
  lastExit?: number;
}

/** Body for `POST /managers/detect`. */
export interface HubApiManagerDetect {
  agent: string;
  sessionId: string;
  cwd: string;
  pid?: number;
  host?: string;
  machineId?: string;
  managerId?: string;
  tmuxPane?: string;
  tmuxSession?: string;
  boxId?: string;
  boxJobId?: string;
  /** This machine's scan of `cwd`, for the workspace the hub may have to create. */
  projects?: { path: string; name?: string; repoUrl?: string }[];
  /** This machine's `$HOME`, so the hub refuses a workspace at (or above) it. */
  home?: string;
}

/** One event on a workspace timeline (`POST /managers/{id}/notes` answers with it). */
export interface HubApiTimelineEvent {
  id: string;
  at: string;
  type: string;
  actor: 'human' | 'manager' | 'box' | 'hub' | 'github';
  managerId?: string;
  turn?: number;
  prompt?: string;
  taskIds?: string[];
  text?: string;
  noteKind?: 'note' | 'replan' | 'plan';
}

export interface HubApiManagerMessage {
  /** How it was delivered: the manager's tmux session, its terminal's pane, or a resume. */
  delivered: 'session' | 'pane' | 'resumed';
  manager: HubApiManager;
  event: HubApiTimelineEvent | null;
}

export interface HubApiManagerFilter {
  workspaceId?: string;
  status?: 'running' | 'stopped';
}

export interface HubApiManagerStart {
  agent: string;
  sessionId?: string;
  restart?: boolean;
}

export interface HubApiHostSession {
  id: string;
  agent: string;
  title: string;
  updatedAt: string;
}

export interface HubApiManagerSessions {
  agent: string;
  /** False when this agent's session format is not one the hub can resume. */
  supported: boolean;
  sessions: HubApiHostSession[];
}

export interface HubApiTaskFilter {
  workspaceId?: string;
  projectId?: string;
  boxId?: string;
  status?: HubApiTaskStatus;
  managerId?: string;
  assigneeUserId?: string;
}

/** One row of `GET /api/v1/skills` (mirrors the hub's `SkillSummary`). */
export interface HubApiSkill {
  name: string;
  description: string;
  /** Tree hash of the current version. */
  current: string;
  size: number;
  files: number;
  tarballBytes: number;
  updatedAt: string;
  source: { host?: string; machineId?: string; path?: string };
  versions: number;
  /** Absent from hubs before Phase 5 (reads as an upload). */
  origin?: HubApiSkillOrigin;
  policy?: 'auto' | 'manual';
  /** A newer version waiting for approval: the skill is behind. */
  pending?: { version: string; uploadedAt: string; size: number; files: number; commit?: string };
}

export type HubApiSkillOrigin =
  | { kind: 'upload' }
  | { kind: 'folder'; linked: true; path: string; host?: string; machineId?: string }
  | { kind: 'git'; url: string; ref?: string; path?: string; commit: string }
  | {
      kind: 'marketplace';
      marketplace: string;
      url: string;
      ref?: string;
      plugin: string;
      commit: string;
    };

export interface HubApiSkillCandidate {
  name: string;
  description: string;
  path: string;
  size: number;
  files: number;
  problems: string[];
  findings: { rule: string; path: string; line: number }[];
}

export interface HubApiSkillAddResult {
  commit: string;
  candidates: HubApiSkillCandidate[];
  imported: {
    name: string;
    version: string;
    changed: boolean;
    held: boolean;
    skill: HubApiSkill;
  }[];
  skipped: { name: string; reason: string }[];
}

export interface HubApiSkillRefresh {
  name: string;
  status: 'up-to-date' | 'pending' | 'applied' | 'blocked' | 'failed' | 'not-refreshable';
  from?: string;
  to?: string;
  commit?: string;
  reason?: string;
}

export interface HubApiSkillDiff {
  name: string;
  from: string;
  to: string;
  files: {
    path: string;
    status: 'added' | 'removed' | 'modified';
    modeOnly?: boolean;
    binary?: boolean;
    before?: string;
    after?: string;
  }[];
}

export interface HubApiBoxSkills {
  boxId: string;
  recordedAt?: string;
  skills: { name: string; version: string; current?: string; pending?: string; behind: boolean }[];
}

export interface HubApiSkillSync {
  boxId: string;
  status: 'synced' | 'failed' | 'not-running';
  detail?: string;
}

export interface HubApiSkillsListing {
  /** True once any skill was ever imported, even if all were since discarded. */
  seeded: boolean;
  skills: HubApiSkill[];
  /** Names marked "never sync". Absent from a hub older than the skip. */
  skipped?: string[];
}

/** `GET|PUT|DELETE /api/v1/skill-skips[/{name}]`. */
export interface HubApiSkillSkips {
  changed?: boolean;
  skipped: { name: string; at: string }[];
}

export type HubApiSkillBindingScope = 'global' | 'workspace' | 'project' | 'box';
export type HubApiSkillBindingMode = 'include' | 'exclude';
export interface HubApiSkillBindingTarget {
  scope: HubApiSkillBindingScope;
  scopeId?: string;
}
/** `GET /api/v1/skill-bindings` (mirrors `SkillBindingsDoc` in @agentbox/core). */
export interface HubApiSkillBindingsDoc {
  schema: 1;
  global: Record<string, HubApiSkillBindingMode>;
  workspace: Record<string, Record<string, HubApiSkillBindingMode>>;
  project: Record<string, Record<string, HubApiSkillBindingMode>>;
  box: Record<string, Record<string, HubApiSkillBindingMode>>;
}
/** `GET /api/v1/skill-bindings/resolve`. */
export interface HubApiSkillSetPreview {
  library: boolean;
  projectKey?: string;
  skills: {
    name: string;
    description: string;
    included: boolean;
    from: HubApiSkillBindingScope | 'default' | 'flags';
  }[];
}

/** What `PUT /api/v1/skills/{name}` is told about the tarball it receives. */
export interface HubApiSkillUploadMeta {
  sha256: string;
  description: string;
  size: number;
  files: number;
  source?: { host?: string; machineId?: string; path?: string };
  /** A linked-folder upload (`agentbox skills import --link`). */
  linked?: boolean;
}

/** `POST /api/v1/skills/{name}/propose` metadata (Phase 7). */
export interface HubApiSkillProposalMeta {
  box: { id: string; name: string };
  agent?: string;
  source?: { host?: string; machineId?: string; path?: string };
}

export interface HubApiSkillProposal {
  name: string;
  /** Tree hash the hub derived from the tarball. */
  version: string;
  status: 'pending' | 'unchanged';
  isNew: boolean;
  findings: { rule: string; path: string; line: number }[];
}

export const SUPPORTED_HUB_API_VERSIONS = ['v1'] as const;

export interface HubApiTarget {
  url: string;
  apiKey: string;
  fetchImpl?: typeof fetch;
  /**
   * The `X-AgentBox-Session` value to send. Undefined detects the host agent
   * session this process runs inside; `null` sends none.
   */
  session?: string | null;
  /**
   * The `X-AgentBox-Session-Turn` value (`<turn>[;<prompt>]`). Undefined reads
   * it from this machine's transcript; `null` sends none. Only sent alongside a
   * session header, which is what gives it a meaning.
   */
  sessionTurn?: string | null;
}

// ── agent memory (/api/v1/history/memory) ──

export interface HubApiMemoryKey {
  repoKey: string;
  agent: string;
  scope: 'project' | 'global';
}

export interface HubApiMemoryFile {
  path: string;
  version: number;
  sha256: string;
  size: number;
  deleted: boolean;
  updatedAt: string;
  origin: {
    boxId: string | null;
    boxName: string | null;
    provider: string | null;
    hostId: string | null;
  };
}

export interface HubApiMemoryQuery {
  repo: string;
  agent?: string;
  scope?: 'project' | 'global';
}

// ── session history (/api/v1/history) ──

export interface HubApiHistorySession {
  id: string;
  key: string;
  agent: string;
  boxId: string | null;
  boxName: string | null;
  provider: string | null;
  hostId: string | null;
  projectRepoUrl: string | null;
  /**
   * The subscription the session ran on, `<agent>/<account>` (the lender's for
   * an agent on a borrowed login); null when the box was unknown.
   */
  account?: string | null;
  parentSessionId: string | null;
  title: string | null;
  firstTs: string | null;
  lastTs: string | null;
  turns: number;
  inputTokens: number;
  outputTokens: number;
  createdAt: string;
  updatedAt: string;
}

export interface HubApiHistoryDetail {
  session: HubApiHistorySession;
  files: Array<{ path: string; child: boolean; bytes: number }>;
  turns: number;
  tools: Array<{ name: string; count: number }>;
  firstPrompt: string | null;
  lastReply: string | null;
}

export interface HubApiHistoryTurn {
  index: number;
  kind: 'turn' | 'tool';
  role: 'user' | 'assistant' | null;
  name: string | null;
  text: string | null;
  ts: string | null;
  path: string;
  at: number;
}

export interface HubApiHistoryHit {
  session: {
    id?: string;
    key?: string;
    agent?: string;
    boxName?: string | null;
    title?: string | null;
  };
  role: 'user' | 'assistant' | null;
  ts: string | null;
  snippet: string;
}

export interface HubApiHistoryFilter {
  agent?: string;
  box?: string;
  project?: string;
  host?: string;
  since?: string;
  q?: string;
  limit?: number;
}

// ── usage (/api/v1/usage) ──

/** `POST /api/v1/usage/contributions/sync`'s answer (a failure is an error envelope). */
export type HubApiUsageSyncResult =
  | { status: 'pushed'; target: string; days: number; intervals: number; bytes: number }
  | { status: 'unchanged'; target: string }
  | { status: 'disabled' | 'no-remote' | 'no-machine-id' };

export interface HubApiUsageStatsQuery {
  /** A local day, or `<n>d`. */
  since?: string;
  until?: string;
  /** IANA zone. */
  tz?: string;
  subscription?: string;
  range?: '1d' | '7d' | '30d' | 'month' | '90d' | 'year';
}

export interface HubApiUsageShareListing {
  id: string;
  url: string;
  endpoint: string;
  origin: string;
  createdAt: string;
}

export interface HubApiUsageShareSettings {
  /** Null when the hub's share.endpoint is invalid; `endpointError` says why. */
  endpoint: string | null;
  endpointError?: string;
  /** The shares this hub made, newest first (never their delete secrets). */
  shares: HubApiUsageShareListing[];
  lastName: string | null;
}

export interface HubApiUsageSharePreview {
  share: UsageShare;
  endpoint: string;
  bytes: number;
}

export interface HubApiUsageSharePosted {
  url: string;
  id: string;
  createdAt: string;
}

export type HubApiUsageDimension =
  | 'day'
  | 'agent'
  | 'account'
  | 'box'
  | 'project'
  | 'host'
  | 'model'
  | 'session';

export interface HubApiUsageTotals {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  totalTokens: number;
  messages: number;
  sessions: number;
}

export interface HubApiUsageGroup extends HubApiUsageTotals {
  keys: Partial<Record<HubApiUsageDimension, string | null>>;
  labels: Partial<Record<HubApiUsageDimension, string | null>>;
}

export interface HubApiUsageReport {
  by: HubApiUsageDimension[];
  since: string | null;
  until: string | null;
  tzOffset: number;
  totals: HubApiUsageTotals;
  groups: HubApiUsageGroup[];
  truncated: boolean;
}

export interface HubApiUsageQuery {
  by?: HubApiUsageDimension[];
  since?: string;
  until?: string;
  tzOffset?: number;
  agent?: string;
  account?: string;
  box?: string;
  project?: string;
  host?: string;
  model?: string;
  limit?: number;
}

/** `POST /api/v1/boxes/{id}/account`: what a switch did. */
export interface BoxAccountSwitchView {
  boxId: string;
  agent: string;
  from: string;
  to: string;
  /** `env`: restarted with the token; `file`: the login written into the box's own file. */
  how: 'env' | 'file';
  /** False when the box was not running: the switch applies at its next start. */
  restarted: boolean;
}

/** A box's reassign, as `POST`/`GET /boxes/{id}/assign` answer it. */
export interface HubApiAssignJob {
  jobId: string;
  boxId: string;
  status: 'running' | 'done' | 'failed';
  from?: { id: string; name: string };
  to: { id: string; name: string };
  by?: { id: string; name: string };
  startedAt: string;
  finishedAt?: string;
  error?: string;
  /** On a failed reassign: the box is left half-moved and refuses attach (absent on an older hub). */
  incomplete?: boolean;
  steps: Array<{ name: string; ok: boolean; ms: number; note?: string }>;
}

/** An error carrying the `/api/v1` envelope's code + HTTP status (+ optional details). */
export class HubApiError extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly status: number,
    /**
     * The envelope's `error.details`, when present. Git ops carry the box
     * command's own `exitCode` here so a caller can surface a faithful exit
     * (e.g. 64 for `push --host-only` with no host checkout) that the coarse
     * code→exit mapping can't express.
     */
    readonly details?: unknown,
  ) {
    super(message);
    this.name = 'HubApiError';
  }
}

interface ApiErrorBody {
  error?: { code?: string; message?: string; details?: unknown };
}

/** The answer's JSON, or the envelope's refusal. A 204 has no body. */
async function readAnswer(res: Response): Promise<unknown> {
  if (res.status === 204) return undefined;
  const text = await res.text();
  let parsed: unknown;
  try {
    parsed = text.length > 0 ? JSON.parse(text) : {};
  } catch {
    throw new HubApiError(`unexpected non-JSON response (${res.status})`, 'internal', res.status);
  }
  if (!res.ok) {
    const err = (parsed as ApiErrorBody).error;
    throw new HubApiError(
      err?.message ?? `request failed: ${res.status}`,
      err?.code ?? 'internal',
      res.status,
      err?.details,
    );
  }
  return parsed;
}

/** {@link readAnswer} for the contract's link, which decodes a `Response`. */
async function settleAnswer(res: Response): Promise<Response> {
  const parsed = await readAnswer(res);
  return parsed === undefined
    ? new Response(null, { status: 204 })
    : Response.json(parsed, { status: res.status });
}

/**
 * Opt-in per call: a half-open socket (a killed hub still holding the
 * connection, a laptop that slept) otherwise hangs a caller forever. A poll loop
 * that must re-check its own wall clock passes one.
 */
function callSignal(opts: { timeoutMs?: number; signal?: AbortSignal }): { signal?: AbortSignal } {
  if (opts.signal) return { signal: opts.signal };
  return opts.timeoutMs !== undefined ? { signal: AbortSignal.timeout(opts.timeoutMs) } : {};
}

/** A query without its empty fields: an empty filter is no filter. */
function filled<T extends object>(q: T): T {
  return Object.fromEntries(
    Object.entries(q).filter(([, v]) => v !== undefined && v !== ''),
  ) as unknown as T;
}

/** {@link filled}, each value as the query string carries it (a list comma-separated). */
function filledText<T extends object>(q: T): { [K in keyof T]?: string } {
  return Object.fromEntries(
    Object.entries(filled(q)).map(([k, v]) => [k, Array.isArray(v) ? v.join(',') : String(v)]),
  ) as { [K in keyof T]?: string };
}

function repoScope(repo: string, subdir: string | undefined): { repo: string; subdir?: string } {
  return { repo, ...(subdir ? { subdir } : {}) };
}

export class HubApiClient {
  private readonly base: string;
  private readonly token: string;
  private readonly fetchImpl: typeof fetch;
  private readonly sessionOverride: string | null | undefined;
  private readonly sessionTurnOverride: string | null | undefined;
  private sessionValue: Promise<string | undefined> | undefined;
  private sessionTurnValue: Promise<string | undefined> | undefined;

  constructor(target: HubApiTarget) {
    this.base = target.url.replace(/\/+$/, '');
    this.token = target.apiKey;
    this.fetchImpl = target.fetchImpl ?? fetch;
    this.sessionOverride = target.session;
    this.sessionTurnOverride = target.sessionTurn;
  }

  /** The hub this client talks to (shown to the user before a credential is sent). */
  get url(): string {
    return this.base;
  }

  /** Which host agent session is calling, so the hub can stamp its timeline. */
  private sessionHeader(): Promise<string | undefined> {
    if (this.sessionOverride !== undefined) {
      return Promise.resolve(this.sessionOverride ?? undefined);
    }
    // Loaded lazily: host-session imports this module for its error type.
    this.sessionValue ??= import('../lib/host-session.js')
      .then((m) => m.currentSessionHeader())
      .catch(() => undefined);
    return this.sessionValue;
  }

  /**
   * Which turn that session is on, read from the transcript on THIS machine. A
   * hub holding the manager record on another host cannot read it, so the caller
   * states it; the hub trusts it only for a manager whose store is elsewhere.
   */
  private sessionTurnHeader(): Promise<string | undefined> {
    if (this.sessionTurnOverride !== undefined) {
      return Promise.resolve(this.sessionTurnOverride ?? undefined);
    }
    this.sessionTurnValue ??= import('../lib/host-session.js')
      .then((m) => m.currentSessionTurnHeader())
      .catch(() => undefined);
    return this.sessionTurnValue;
  }

  private async requestHeaders(method = 'GET'): Promise<Record<string, string>> {
    const session = await this.sessionHeader();
    // Only with a session: a turn on its own names nobody. Only on a write: the
    // turn stamps the timeline entry a change makes, and reading it parses the
    // session's whole transcript, a second of CPU in a long session that a
    // bounded read (`ls`, 1.5 s) cannot spend.
    const write = method !== 'GET' && method !== 'HEAD';
    const turn = session && write ? await this.sessionTurnHeader() : undefined;
    return {
      Authorization: `Bearer ${this.token}`,
      ...(session ? { 'X-AgentBox-Session': session } : {}),
      ...(turn ? { 'X-AgentBox-Session-Turn': turn } : {}),
    };
  }

  /** One call on the contract's client, refusals as {@link HubApiError}. */
  private async call<T>(
    fn: (api: HubContractClient) => Promise<T>,
    extraHeaders: Record<string, string> = {},
  ): Promise<T> {
    const { contractClient } = await import('./hub-contract-client.js');
    // Before `fn`: a call's timeout must not spend itself on detecting the session.
    const base = { ...(await this.requestHeaders()), ...extraHeaders };
    const api = contractClient(this.base, {
      fetchImpl: this.fetchImpl,
      headers: async (method) =>
        method === 'GET' || method === 'HEAD'
          ? base
          : { ...(await this.requestHeaders(method)), ...extraHeaders },
      settle: settleAnswer,
    });
    return fn(api);
  }

  /** The MCP library routes (`/api/v1/mcp/*`), as the contract types them. */
  mcp<T>(fn: (api: HubContractClient['mcp']) => Promise<T>): Promise<T> {
    return this.call((api) => fn(api.mcp));
  }

  /**
   * Liveness + API-version probe. Unauthenticated on the hub (the Bearer we send
   * is harmless), so it also confirms the hub is reachable before an authed call.
   * Throws `HubApiError` on a non-2xx (e.g. a hub too old to expose `/api/v1`).
   */
  health(): Promise<HubApiHealth> {
    return this.call((api) => api.system.health());
  }

  /**
   * All boxes the hub knows (its own + registered). Topology-agnostic read.
   * `live` (opt-in, expensive — mirrors `listProviders({ freshness })`) asks the
   * hub to refresh each cloud box's `state` with an authoritative SDK probe; the
   * default serves the fast persisted state.
   */
  async listBoxes(opts: { live?: boolean } = {}): Promise<HubApiBox[]> {
    const query = opts.live ? ({ live: '1' } as const) : {};
    return (await this.call((api) => api.boxes.list({ query }))).boxes as HubApiBox[];
  }

  /** One box by id (throws HubApiError 'not_found' when absent). */
  getBox(id: string): Promise<HubApiBox> {
    return this.call((api) => api.boxes.get({ params: { id } }) as Promise<HubApiBox>);
  }

  /**
   * Resolve the box's web URL live, plus the sign-in link when its agent's UI
   * takes a token the box generated for itself (a service agent's daemon).
   *
   * Preferred over the Box payload's `webUrl`, which is a recorded value: where
   * the URL is an SSH forward the live port differs once that session has been
   * re-established. Throws HubApiError 'conflict' when the box is not running.
   */
  webUrl(id: string): Promise<{ url: string; signInUrl: string | null }> {
    return this.call((api) => api.boxes.web({ params: { id } }));
  }

  /**
   * Mint the box's ready-to-open noVNC viewer URL. Resolves live rather than
   * reading the Box payload's `vncUrl`, which is null for daytona/vercel/e2b:
   * their signed preview URLs expire, so they can't ride a listing. Throws
   * HubApiError 'conflict' when the box isn't running or has VNC disabled.
   */
  vncUrl(id: string, opts: { ttl?: number } = {}): Promise<{ url: string; ttl?: number }> {
    const query = opts.ttl === undefined ? {} : { ttl: opts.ttl };
    return this.call((api) => api.boxes.vnc({ params: { id }, query }));
  }

  /**
   * Open (`show`) or close (`hide`) the box's VM window on the Mac running the
   * hub. Throws HubApiError 'conflict' for a box with no native screen or one
   * that is not running.
   */
  display(id: string, action: 'show' | 'hide'): Promise<{ windowOpen: boolean; opened?: boolean }> {
    return this.call((api) => api.boxes.display({ params: { id }, body: { action } }));
  }

  /** A PNG of the box's VM window on the hub's Mac (`GET /boxes/{id}/screenshot`). */
  async screenshot(id: string): Promise<Buffer> {
    const res = await this.fetchImpl(
      `${this.base}/api/v1/boxes/${encodeURIComponent(id)}/screenshot`,
      { headers: { Authorization: `Bearer ${this.token}` } },
    );
    if (!res.ok) await readAnswer(res);
    return Buffer.from(await res.arrayBuffer());
  }

  /**
   * Resolve a box ref (`id | name | sandbox id | index`) server-side, mirroring
   * the CLI's local `findBox`. Returns the match SET: `[]`=none, `[box]`=unique,
   * `[…]`=an ambiguous id prefix (the caller disambiguates). `project` (an
   * absolute host project root) enables numeric project-index resolution.
   */
  async resolveBox(ref: string, project?: string): Promise<HubApiBox[]> {
    const query = { ref, ...(project !== undefined ? { project } : {}) };
    return (await this.call((api) => api.boxes.list({ query }))).boxes as HubApiBox[];
  }

  /**
   * Add an agent to an existing box: the owning hub records it and re-registers
   * the box with its own token (`agentbox openclaw <box>`).
   */
  addBoxAgent(id: string, agent: string): Promise<{ boxId: string; agents: string[] }> {
    return this.call(
      (api) =>
        api.boxes.agent.add({ params: { id }, body: { agent } }) as Promise<{
          boxId: string;
          agents: string[];
        }>,
    );
  }

  /** Switch the box's agent to another LLM account (hub settings 3c). */
  switchBoxAccount(
    id: string,
    body: { account: string; agent?: string },
  ): Promise<BoxAccountSwitchView> {
    return this.call((api) => api.boxes.account({ params: { id }, body }));
  }

  /** Lifecycle action on a box. Reverse-adoption lets the hub drive registered-only boxes. */
  async lifecycle(id: string, action: HubLifecycleAction): Promise<void> {
    await this.call((api) => api.boxes.action({ params: { id, action } }));
  }

  /**
   * Real destroy: tears down the cloud resource AND reaps the hub's
   * registration/custody. `keepSnapshot` preserves a docker box's local snapshot
   * dir (mirrors the CLI's `--keep-snapshot`), so it travels on the request body.
   */
  async destroy(id: string, opts: { keepSnapshot?: boolean } = {}): Promise<void> {
    // The contract's action documents no body; destroy is the one that takes it.
    const input = { params: { id, action: 'destroy' as const }, body: opts };
    await this.call((api) => api.boxes.action(input));
  }

  /** A git op against the box's branch. */
  git(id: string, op: HubGitOp, body: Record<string, unknown> = {}): Promise<HubApiOpResult> {
    return this.call((api) => api.boxes.git.run({ params: { id, op }, body }));
  }

  /**
   * Create a box (async). Forks server-side: a `projectId` with a local workspace
   * → the file queue; a `repoUrl` (or a projectId with no local folder) → the
   * control-plane clone queue. Returns the background job id; progress streams
   * over {@link streamJobLog} and the verdict comes from {@link getJob}.
   */
  createBox(body: HubApiCreateBoxInput): Promise<{ jobId: string }> {
    // Spread: an interface has no index signature, the contract's open `opts` does.
    const opts = body.opts && { ...body.opts };
    return this.call((api) => api.boxes.create({ body: { ...body, opts } }));
  }

  /** Make box `id` a member's (default: the caller's). A job: follow it with `assignStatus`. */
  assignBox(id: string, userId?: string): Promise<HubApiAssignJob> {
    return this.call((api) => api.boxes.assign({ params: { id }, body: userId ? { userId } : {} }));
  }

  /** The box's latest reassign. */
  assignStatus(id: string): Promise<HubApiAssignJob> {
    return this.call((api) => api.boxes.assignStatus({ params: { id } }));
  }

  /** Whether the caller may attach to box `id`; throws `not_box_owner` / `reassigning` if not. */
  attachCheck(id: string): Promise<{ ok: true }> {
    return this.call((api) => api.boxes.attach({ params: { id } }));
  }

  /** Create-job status (poll until done/failed). */
  getJob(id: string, opts: { timeoutMs?: number } = {}): Promise<HubApiJob> {
    return this.call((api) => api.jobs.get({ params: { id } }, callSignal(opts)));
  }

  /** The unified background-job listing (`queue list` / `hub jobs`). Newest first. */
  async listJobs(): Promise<HubApiJob[]> {
    return (await this.call((api) => api.jobs.list())).jobs;
  }

  /**
   * Deliver a pasted OAuth code to a create job awaiting a Claude re-login (the
   * one interactive create affordance). The worker consumes it from the manifest.
   */
  async submitLoginCode(id: string, code: string): Promise<void> {
    await this.call((api) => api.jobs.loginCode({ params: { id }, body: { code } }));
  }

  /**
   * Stop a queued or running create (`POST /jobs/{id}/cancel`). The hub waits
   * for the worker to tear down what it provisioned (about two minutes at most).
   */
  cancelJob(
    id: string,
  ): Promise<{ id: string; status: string; boxId?: string; boxDestroyed?: boolean }> {
    return this.call((api) =>
      api.jobs.cancel({ params: { id } }, callSignal({ timeoutMs: 180_000 })),
    );
  }

  /**
   * The hub's sandbox providers. `freshness` additionally reports base staleness
   * (`baseStatus`/`baseStaleReason`), which the hub computes by hashing its own
   * build context — the expensive path, so it stays opt-in there too.
   */
  async listProviders(opts: { freshness?: boolean } = {}): Promise<HubApiProvider[]> {
    const q = opts.freshness ? ({ freshness: '1' } as const) : {};
    return (await this.call((api) => api.system.providers.list(q))).providers;
  }

  /** The remote-docker host aliases the hub itself has registered. */
  async listHosts(): Promise<HubApiHost[]> {
    return (await this.call((api) => api.system.hosts.list())).hosts;
  }

  /**
   * Register one of THIS machine's remote-docker engines on the hub, with the
   * connection + key it needs to reach it itself. The hub probes ssh + docker
   * before saving, so a resolved promise means the hub really got there.
   */
  async addHost(body: HubApiHostShare): Promise<void> {
    await this.call((api) => api.system.hosts.add(body));
  }

  /** Forget a host on the hub. Boxes already created against it are reported. */
  removeHost(alias: string): Promise<{ boxesAffected?: string[] }> {
    return this.call((api) => api.system.hosts.remove({ alias }));
  }

  /**
   * Bake the box image on one of the HUB's remote-docker hosts. Returns a job id
   * that streams over {@link streamJobLog}, exactly like a provider bake.
   */
  async bakeHost(alias: string): Promise<string> {
    return (await this.call((api) => api.system.hosts.bake({ alias }))).jobId;
  }

  /**
   * Persist a provider's credentials ON the hub: the hub validates the given
   * canonical fields (e.g. `{ apiKey }`, `{ token, teamId?, projectId? }`) against
   * the cloud, then writes them to its own `~/.agentbox/secrets.env`. Never echoes
   * secret values. A rejected token surfaces as `HubApiError('invalid_request')`.
   */
  async setProviderCredentials(id: string, fields: Record<string, string>): Promise<void> {
    await this.call((api) => api.system.providers.credentials({ params: { id }, body: fields }));
  }

  /**
   * Bake a provider's base ON the hub. Async: returns the id of a background job
   * whose progress streams over {@link streamJobLog}.
   */
  async prepareProvider(
    id: string,
    body: {
      force?: boolean;
      agentSettings?: Readonly<Record<string, Readonly<Record<string, string | boolean>>>>;
      agents?: string[];
      build?: boolean;
      size?: string;
      location?: string;
      name?: string;
    } = {},
  ): Promise<string> {
    return (await this.call((api) => api.system.providers.prepare({ params: { id }, body }))).jobId;
  }

  /**
   * Stream a job's log lines until the server closes the SSE stream.
   *
   * Deliberately NOT routed through `call`: the response is an event stream,
   * not JSON, and consuming it as text would buffer the whole bake (minutes of
   * silence) before printing anything. Resolves when the stream ends; the caller
   * still polls {@link getJob} for the terminal verdict, since a dropped
   * connection must not read as a successful bake.
   */
  async streamJobLog(
    id: string,
    onLine: (line: string) => void,
    signal?: AbortSignal,
  ): Promise<void> {
    const res = await this.fetchImpl(`${this.base}/api/v1/jobs/${encodeURIComponent(id)}/logs`, {
      headers: { Authorization: `Bearer ${this.token}`, Accept: 'text/event-stream' },
      signal,
    });
    if (!res.ok || !res.body) return;
    const decoder = new TextDecoder();
    let buffer = '';
    for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
      buffer += decoder.decode(chunk, { stream: true });
      // SSE frames are blank-line separated; a partial trailing frame stays in
      // the buffer until the rest of it arrives.
      const frames = buffer.split('\n\n');
      buffer = frames.pop() ?? '';
      for (const frame of frames) {
        let event = '';
        let data = '';
        for (const raw of frame.split('\n')) {
          if (raw.startsWith('event:')) event = raw.slice(6).trim();
          else if (raw.startsWith('data:')) data = raw.slice(5).trim();
        }
        // `open`/`end`/`login` carry structured state the caller gets from
        // getJob instead; only the log lines belong on screen.
        if (event !== 'log' || data.length === 0) continue;
        try {
          const line = JSON.parse(data) as unknown;
          if (typeof line === 'string' && line.length > 0) onLine(line);
        } catch {
          /* a frame we can't parse is not worth failing a bake over */
        }
      }
    }
  }

  /** Pending host-action approvals across every box. */
  async listApprovals(): Promise<HubApiApproval[]> {
    return (await this.call((api) => api.approvals.list())).approvals as HubApiApproval[];
  }

  /**
   * Answer a pending approval by id. `cancelled` marks a dismissal distinctly
   * from a plain deny in the audit trail (the `agent approve --cancel` capability);
   * it still resolves the parked action as not-approved.
   */
  async answerApproval(
    id: string,
    answer: 'y' | 'n',
    cancelled?: boolean,
    openedByClient?: boolean,
    openIn?: 'box',
  ): Promise<void> {
    await this.call((api) =>
      api.approvals.answer({
        id,
        answer,
        ...(cancelled === true ? { cancelled: true } : {}),
        // `open-link` only: open it in the box's own browser; we open nothing.
        ...(openIn ? { openIn } : {}),
        // `open-link` only: this machine opened the URL, so the hub's host must
        // not open a second copy (on a control box, one nobody can see).
        ...(openedByClient === true ? { openedByClient: true } : {}),
      }),
    );
  }

  /**
   * Answer `id` and, when it is an `open-link`, open the URL on THIS machine —
   * the CLI runs where the human is, which a control box does not. Answering
   * first is the claim: it throws `not_found` when another surface got there
   * first, so we only ever open a link we won. Returns the URL we opened.
   */
  async answerApprovalOpeningLinks(
    id: string,
    answer: 'y' | 'n',
    cancelled?: boolean,
    /** `box`: open an `open-link` in the box's own browser instead of here. */
    openIn?: 'box',
  ): Promise<string | undefined> {
    if (openIn === 'box' && answer === 'y' && cancelled !== true) {
      await this.answerApproval(id, answer, false, false, 'box');
      return undefined;
    }
    const link =
      answer === 'y' && cancelled !== true
        ? await this.listApprovals()
            .then((all) => all.find((a) => a.id === id))
            .catch(() => undefined)
        : undefined;
    const url = link?.kind === 'open-link' ? link.url : undefined;
    await this.answerApproval(id, answer, cancelled, url !== undefined);
    if (url !== undefined) openOnHost(url);
    return url;
  }

  /**
   * The box's agentbox.yaml service/task/port status — a live in-box pull when the
   * box is running, else the persisted snapshot (so a paused box still reports),
   * matching what `agentbox status` shows.
   */
  getServices(id: string): Promise<HubApiServices> {
    return this.call(
      (api) => api.boxes.services.list({ params: { id } }) as Promise<HubApiServices>,
    );
  }

  /** Restart one service by name, or every service when `name` is omitted. */
  restartService(id: string, name?: string): Promise<HubApiOpResult> {
    return this.call((api) =>
      api.boxes.services.restart({ params: { id }, body: name ? { name } : {} }),
    );
  }

  /**
   * Set (or clear, with an empty string) a box's cosmetic display label. Pure
   * state — the container / git branch / URL are untouched.
   */
  async rename(id: string, displayName: string): Promise<void> {
    await this.call((api) => api.boxes.rename({ params: { id }, body: { displayName } }));
  }

  /** Tell the hub `agent` refused its login in this box (`credentials ls` marks the account). */
  async loginRefused(id: string, agent: string): Promise<boolean> {
    const r = await this.call((api) => api.boxes.loginRefused({ params: { id }, body: { agent } }));
    return r.recorded;
  }

  // ── skills library (custody `skills` scope) ──

  listSkills(
    opts: { timeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<HubApiSkillsListing> {
    return this.call((api) => api.skills.list(undefined, callSignal(opts)));
  }

  /** Store one version of a skill: a gzip tarball body, metadata in a header. */
  async uploadSkill(
    name: string,
    tarball: Buffer,
    meta: HubApiSkillUploadMeta,
  ): Promise<{
    name: string;
    version: string;
    changed: boolean;
    held?: boolean;
    skill: HubApiSkill;
  }> {
    const res = await this.fetchImpl(`${this.base}/api/v1/skills/${encodeURIComponent(name)}`, {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${this.token}`,
        'Content-Type': 'application/gzip',
        'X-AgentBox-Skill-Meta': Buffer.from(JSON.stringify(meta), 'utf8').toString('base64'),
      },
      body: new Uint8Array(tarball),
    });
    return (await readAnswer(res)) as {
      name: string;
      version: string;
      changed: boolean;
      held?: boolean;
      skill: HubApiSkill;
    };
  }

  /**
   * Fetch a version's tarball (default: current) and the tree hash the hub says
   * it is. Byte reads are elevated on the hub: send the admin token when this PC
   * holds it, else this client's own token, which the hub accepts there when it
   * is an enrolled device's.
   */
  async downloadSkill(
    name: string,
    version?: string,
    opts: { adminToken?: string } = {},
  ): Promise<{ version: string; data: Buffer }> {
    const q = version ? `?version=${encodeURIComponent(version)}` : '';
    const res = await this.fetchImpl(
      `${this.base}/api/v1/skills/${encodeURIComponent(name)}/tarball${q}`,
      {
        headers: {
          Authorization: `Bearer ${this.token}`,
          'X-Agentbox-Admin-Token': opts.adminToken ?? this.token,
        },
      },
    );
    if (!res.ok) await readAnswer(res);
    return {
      version: res.headers.get('x-agentbox-skill-version') ?? '',
      data: Buffer.from(await res.arrayBuffer()),
    };
  }

  /**
   * Propose a skill read from a box for the library (Phase 7). The hub checks
   * the tarball itself and parks one approval; nothing is stored until a human
   * approves it.
   */
  async proposeSkill(
    name: string,
    tarball: Buffer,
    meta: HubApiSkillProposalMeta,
  ): Promise<HubApiSkillProposal> {
    const res = await this.fetchImpl(
      `${this.base}/api/v1/skills/${encodeURIComponent(name)}/propose`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.token}`,
          'Content-Type': 'application/gzip',
          'X-AgentBox-Skill-Proposal': Buffer.from(JSON.stringify(meta), 'utf8').toString('base64'),
        },
        body: new Uint8Array(tarball),
      },
    );
    return (await readAnswer(res)) as HubApiSkillProposal;
  }

  discardSkill(name: string): Promise<{ name: string; removed: number }> {
    return this.call((api) => api.skills.discard({ name }));
  }

  /** The hub fetches a git repo or a marketplace plugin and imports its skills. */
  addSkills(body: {
    git?: { url: string; ref?: string; path?: string };
    marketplace?: { marketplace: string; url: string; ref?: string; plugin: string };
    skills?: string[];
    policy?: 'auto' | 'manual';
    allowFindings?: boolean;
    dryRun?: boolean;
  }): Promise<HubApiSkillAddResult> {
    return this.call((api) => api.skills.add(body, callSignal({ timeoutMs: 300_000 })));
  }

  refreshSkill(name: string, opts: { allowFindings?: boolean } = {}): Promise<HubApiSkillRefresh> {
    return this.call((api) =>
      api.skills.refresh({ name, ...opts }, callSignal({ timeoutMs: 300_000 })),
    );
  }

  approveSkill(
    name: string,
  ): Promise<{ name: string; from: string; to: string; skill: HubApiSkill }> {
    return this.call((api) => api.skills.approve({ name }));
  }

  setSkillPolicy(name: string, policy: 'auto' | 'manual'): Promise<HubApiSkill> {
    return this.call((api) => api.skills.setPolicy({ name, policy }));
  }

  /** File content, so elevated like {@link downloadSkill}. */
  skillDiff(
    name: string,
    opts: { from?: string; to?: string; adminToken?: string } = {},
  ): Promise<HubApiSkillDiff> {
    return this.call(
      (api) =>
        api.skills.diff({
          name,
          ...(opts.from ? { from: opts.from } : {}),
          ...(opts.to ? { to: opts.to } : {}),
        }),
      { 'X-Agentbox-Admin-Token': opts.adminToken ?? this.token },
    );
  }

  boxSkills(boxId: string): Promise<HubApiBoxSkills> {
    return this.call(
      (api) =>
        api.boxes.skills.status({
          params: { id: boxId },
        }) as Promise<unknown> as Promise<HubApiBoxSkills>,
    );
  }

  // ── your own box instructions ──

  boxInstructions(): Promise<BoxInstructionsView> {
    return this.call((api) => api.system.settings.boxInstructions());
  }

  setBoxInstructions(text: string | null): Promise<BoxInstructionsView> {
    return this.call((api) => api.system.settings.setBoxInstructions({ text }));
  }

  /** Write the box OWNER's current instructions into the running box. */
  applyBoxInstructions(
    boxId: string,
  ): Promise<{ boxId: string; status: 'applied' | 'not-running'; detail?: string }> {
    return this.call((api) =>
      api.boxes.instructions.apply({ params: { id: boxId } }, callSignal({ timeoutMs: 120_000 })),
    );
  }

  syncBoxSkills(boxId: string): Promise<HubApiSkillSync> {
    return this.call(
      (api) =>
        api.boxes.skills.sync(
          { params: { id: boxId } },
          callSignal({ timeoutMs: 180_000 }),
        ) as Promise<unknown> as Promise<HubApiSkillSync>,
    );
  }

  /** The box's library MCP servers: held against what its bindings give it now. */
  boxMcpStatus(
    boxId: string,
    opts: { timeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<BoxMcpStatusView> {
    return this.call((api) =>
      api.boxes.mcp.status(
        { params: { id: boxId } },
        callSignal(opts.signal ? { signal: opts.signal } : { timeoutMs: opts.timeoutMs ?? 30_000 }),
      ),
    );
  }

  /** `agentbox-ctl mcp sync` in the box (a box that is not running is not woken). */
  syncBoxMcp(boxId: string): Promise<BoxMcpSyncView> {
    return this.call((api) =>
      api.boxes.mcp.sync({ params: { id: boxId } }, callSignal({ timeoutMs: 180_000 })),
    );
  }

  // ── skipped skills ("never sync") ──

  /** Skip (`true`) or sync again (`false`) one skill by name. */
  setSkillSkipped(name: string, skip: boolean): Promise<HubApiSkillSkips> {
    return this.call<HubApiSkillSkips>((api) =>
      skip ? api.skills.skip({ name }) : api.skills.unskip({ name }),
    );
  }

  // ── skill bindings (Phase 4) ──

  getSkillBindings(): Promise<HubApiSkillBindingsDoc> {
    // Without a scope the answer is the whole document.
    return this.call((api) => api.skills.bindings({}) as Promise<HubApiSkillBindingsDoc>);
  }

  /** Merge into one scope (`null` clears); returns that scope after the write. */
  putSkillBindings(
    target: HubApiSkillBindingTarget,
    bindings: Record<string, HubApiSkillBindingMode | null>,
  ): Promise<HubApiSkillBindingTarget & { bindings: Record<string, HubApiSkillBindingMode> }> {
    return this.call((api) =>
      api.skills.putBindings({
        query: { scope: target.scope, ...(target.scopeId ? { scopeId: target.scopeId } : {}) },
        body: { bindings },
      }),
    );
  }

  resolveSkillBindings(input: {
    repo?: string;
    projectKey?: string;
    workspaceId?: string;
    boxId?: string;
  }): Promise<HubApiSkillSetPreview> {
    return this.call((api) => api.skills.resolve(filled(input)) as Promise<HubApiSkillSetPreview>);
  }

  // ── MCP servers (docs/mcp-servers-plan.md) ──

  listMcpServers(): Promise<McpListingView> {
    return this.call((api) => api.mcp.list());
  }

  getMcpServer(name: string): Promise<McpServerRecordView> {
    return this.call((api) => api.mcp.get({ name }));
  }

  /** Create or replace; `secrets` are stored with it (write-only). */
  putMcpServer(
    def: Record<string, unknown> & { name: string },
    secrets?: Record<string, string | null>,
  ): Promise<McpServerRecordView> {
    return this.call((api) =>
      api.mcp.put({
        params: { name: def.name },
        body: { ...def, ...(secrets && Object.keys(secrets).length > 0 ? { secrets } : {}) },
      }),
    );
  }

  patchMcpServer(name: string, patch: Record<string, unknown>): Promise<McpServerRecordView> {
    return this.call((api) => api.mcp.patch({ params: { name }, body: patch }));
  }

  async removeMcpServer(name: string): Promise<void> {
    await this.call((api) => api.mcp.remove({ name }));
  }

  setMcpSecrets(
    name: string,
    secrets: Record<string, string | null>,
  ): Promise<{ name: string; version: string; secrets: McpSecretStatusView[] }> {
    return this.call((api) => api.mcp.putSecrets({ params: { name }, body: secrets }));
  }

  /** The first seed only; `seeded: false` on a library that was seeded already. */
  seedMcpLibrary(
    servers: Array<Record<string, unknown> & { name: string; secrets?: Record<string, string> }>,
  ): Promise<{ seeded: boolean; stored: string[]; skipped: { name: string; reason: string }[] }> {
    return this.call((api) => api.mcp.seed({ servers }));
  }

  /** A project's MCP requests (Phase 4): answers each with its state. */
  reportMcpRequests(input: {
    project: string;
    label?: string;
    requests: { name: string; origin: McpRequestView['origin']; def?: Record<string, unknown> }[];
  }): Promise<{ requests: McpRequestView[]; refused: { name: string; reason: string }[] }> {
    return this.call((api) => api.mcp.requestsReport(input));
  }

  listMcpRequests(
    filter: { state?: 'pending' | 'approved' | 'declined' | 'all'; project?: string } = {},
  ): Promise<McpRequestView[]> {
    return this.call(async (api) => (await api.mcp.requests(filter)).requests);
  }

  answerMcpRequest(
    id: string,
    body: { approve: boolean; remember?: boolean },
  ): Promise<{ request: McpRequestView; missingSecrets: string[]; canSetSecrets: boolean }> {
    return this.call((api) => api.mcp.requestAnswer({ params: { id }, body }));
  }

  /** Merge into one scope of the MCP bindings (`null` clears). */
  putMcpBindings(
    target: HubApiSkillBindingTarget,
    bindings: Record<string, HubApiSkillBindingMode | null>,
  ): Promise<HubApiSkillBindingTarget & { bindings: Record<string, HubApiSkillBindingMode> }> {
    return this.call((api) =>
      api.skills.putBindings({
        query: {
          kind: 'mcp',
          scope: target.scope,
          ...(target.scopeId ? { scopeId: target.scopeId } : {}),
        },
        body: { bindings },
      }),
    );
  }

  // ── agent memory ──

  async memorySets(): Promise<
    Array<HubApiMemoryKey & { files: number; versions: number; updatedAt: string }>
  > {
    const { sets } = await this.call((api) => api.history.memoryRepos());
    return sets as Array<HubApiMemoryKey & (typeof sets)[number]>;
  }

  /** The latest version of each path; `includeDeleted` adds tombstones (`deleted: true`). */
  memoryFiles(
    q: HubApiMemoryQuery,
    opts: { includeDeleted?: boolean } = {},
  ): Promise<HubApiMemoryKey & { files: HubApiMemoryFile[] }> {
    return this.call(
      (api) =>
        api.history.memory({
          ...filled(q),
          repo: q.repo,
          ...(opts.includeDeleted ? { deleted: '1' } : {}),
        }) as Promise<HubApiMemoryKey & { files: HubApiMemoryFile[] }>,
    );
  }

  async memoryVersions(q: HubApiMemoryQuery, path: string): Promise<HubApiMemoryFile[]> {
    return (
      await this.call((api) => api.history.memoryVersions({ ...filled(q), repo: q.repo, path }))
    ).versions;
  }

  async memoryFile(
    q: HubApiMemoryQuery,
    path: string,
    version?: number,
  ): Promise<{ file: HubApiMemoryFile; bytes: Buffer }> {
    const r = await this.call((api) =>
      api.history.memoryFile({
        ...filled(q),
        repo: q.repo,
        path,
        ...(version ? { version: String(version) } : {}),
      }),
    );
    return { file: r.file, bytes: Buffer.from(r.content, 'base64') };
  }

  // ── usage ──

  /**
   * Push this hub's usage contribution to its configured remote hub now
   * (usage dashboard Phase 4b). Called on the LOCAL hub.
   */
  syncUsageContribution(): Promise<HubApiUsageSyncResult> {
    return this.call(
      (api) => api.usage.sync({ query: {} }) as Promise<unknown> as Promise<HubApiUsageSyncResult>,
    );
  }

  usageStats(q: HubApiUsageStatsQuery = {}): Promise<UsageStats> {
    return this.call((api) => api.usage.stats(filled(q)) as Promise<UsageStats>);
  }

  usageShareSettings(): Promise<HubApiUsageShareSettings> {
    return this.call((api) => api.usage.shares());
  }

  async usageSharePreview(
    q: HubApiUsageStatsQuery & { name?: string },
  ): Promise<HubApiUsageSharePreview> {
    return (await this.call((api) => api.usage.share({ ...q, preview: true })))
      .body as unknown as HubApiUsageSharePreview;
  }

  /** Posts the window's public share to the hub's `share.endpoint`; returns the URL. */
  async usageShare(q: HubApiUsageStatsQuery & { name?: string }): Promise<HubApiUsageSharePosted> {
    return (await this.call((api) => api.usage.share(q))).body as HubApiUsageSharePosted;
  }

  /** Deletes one of the hub's shares on the site that holds it. */
  usageShareDelete(id: string): Promise<{ id: string; deleted: boolean }> {
    return this.call((api) => api.usage.deleteShare({ id }));
  }

  usage(q: HubApiUsageQuery = {}): Promise<HubApiUsageReport> {
    return this.call((api) => api.usage.tokens(filledText(q)) as Promise<HubApiUsageReport>);
  }

  // ── performance (docs/sandbox-benchmark-plan.md, Phase 4) ──

  perfBoot(q: { since?: string } = {}): Promise<PerfBootReport> {
    return this.call((api) => api.benchmarks.boot(filled(q)) as Promise<PerfBootReport>);
  }

  perfTurns(q: { since?: string } = {}): Promise<{ groups: PerfTurnGroup[] }> {
    return this.call(
      (api) => api.benchmarks.turns(filled(q)) as Promise<{ groups: PerfTurnGroup[] }>,
    );
  }

  perfBoxes(q: { since?: string } = {}): Promise<{ since: string; boxes: PerfBoxRow[] }> {
    return this.call(
      (api) => api.benchmarks.boxes(filled(q)) as Promise<{ since: string; boxes: PerfBoxRow[] }>,
    );
  }

  /** One box's resource timeline; shapes are documented in the hub's OpenAPI. */
  async perfBox<T>(id: string, q: { since?: string } = {}): Promise<T> {
    return (await this.call((api) => api.boxes.perf({ params: { id }, query: filled(q) }))) as T;
  }

  // ── lab benchmark runs (docs/bench-lab-plan.md): the contract leaves their
  // answers open, so the caller types what it reads ──

  async labRuns<T>(limit?: string): Promise<{ runs: T[] }> {
    return (await this.call((api) => api.benchmarks.labRuns(limit ? { limit } : {}))) as {
      runs: T[];
    };
  }

  async labRun<T>(id: string): Promise<{ run: T }> {
    return (await this.call((api) => api.benchmarks.labRun({ id }))) as { run: T };
  }

  /** Starts a run (`{ run }`), or plans one with `dryRun` (`{ plan }`). */
  async labStart<T>(body: Record<string, unknown>): Promise<T> {
    return (await this.call((api) => api.benchmarks.labStart(body as LabStartInput))).body as T;
  }

  async labCancel(id: string): Promise<void> {
    await this.call((api) => api.benchmarks.labCancel({ id }));
  }

  async labSend<T>(id: string): Promise<{ submission: T }> {
    return (await this.call((api) => api.benchmarks.labSend({ id }))) as { submission: T };
  }

  labToken(): Promise<{ set: boolean }> {
    return this.call((api) => api.benchmarks.labToken());
  }

  labSetToken(token: string): Promise<{ set: boolean }> {
    return this.call((api) => api.benchmarks.labSetToken({ token }));
  }

  labDeleteToken(): Promise<{ set: boolean }> {
    return this.call((api) => api.benchmarks.labDeleteToken());
  }

  async labSchedule<T>(body?: LabScheduleInput): Promise<T> {
    return (await this.call((api) =>
      body ? api.benchmarks.labSetSchedule(body) : api.benchmarks.labSchedule(),
    )) as T;
  }

  // ── session history ──

  async listHistorySessions(f: HubApiHistoryFilter = {}): Promise<HubApiHistorySession[]> {
    return (await this.call((api) => api.history.sessions(filledText(f)))).sessions;
  }

  historySession(ref: string): Promise<HubApiHistoryDetail> {
    return this.call((api) => api.history.session({ ref }));
  }

  async historyTurns(ref: string, from: number, to: number): Promise<HubApiHistoryTurn[]> {
    const { turns } = await this.call((api) =>
      api.history.turns({ ref, from: String(from), to: String(to) }),
    );
    return turns as HubApiHistoryTurn[];
  }

  async searchHistory(q: string, limit: number): Promise<HubApiHistoryHit[]> {
    const { hits } = await this.call((api) => api.history.search({ q, limit: String(limit) }));
    return hits as HubApiHistoryHit[];
  }

  /** One transcript file of a session, as a byte stream (the caller writes it). */
  async historyRaw(ref: string, path?: string): Promise<ReadableStream<Uint8Array>> {
    const qs = path ? `?path=${encodeURIComponent(path)}` : '';
    const res = await this.fetchImpl(
      `${this.base}/api/v1/history/sessions/${encodeURIComponent(ref)}/raw${qs}`,
      { headers: { Authorization: `Bearer ${this.token}` } },
    );
    if (!res.ok) await readAnswer(res);
    if (!res.body) throw new HubApiError('the hub sent an empty body', 'internal', res.status);
    return res.body;
  }

  // ── workspace upload / clone (host <-> live box) ──

  /**
   * Push the host workspace into a live box (`agentbox upload`). The BOX wins
   * every conflict, so nothing in it is overwritten or reset; the host paths
   * skipped to keep the box's version come back in `conflicts`.
   *
   * Reads files from the HUB's machine — see `remoteHubHostFileRefusal`, the
   * guard that keeps a remote control box from silently uploading its own
   * workspace instead of yours.
   */
  uploadBox(id: string, body: { all?: boolean } = {}): Promise<HubApiUploadResult> {
    return this.call((api) => api.boxes.upload({ params: { id }, body }));
  }

  /**
   * New box from this box's workspace files, with a FRESH agent identity
   * (`agentbox clone`). Two steps behind one call: the hub exports the source
   * box's workspace into a new project dir on its own machine, then enqueues a
   * normal create seeded from it — so the returned `jobId` streams through
   * {@link streamJobLog} like any other create.
   */
  cloneBox(id: string, body: HubApiCloneInput = {}): Promise<HubApiCloneResult> {
    return this.call((api) => api.boxes.clone({ params: { id }, body }));
  }

  // ── checkpoints (durable project assets) ──

  /** Capture the box state as a project checkpoint (docker commit / cloud snapshot). */
  createCheckpoint(
    id: string,
    body: { name?: string; merged?: boolean; setDefault?: boolean; replace?: boolean } = {},
  ): Promise<HubApiCheckpointCreate> {
    return this.call((api) => api.boxes.checkpoint({ params: { id }, body }));
  }

  /**
   * List a project's checkpoints (docker + cloud), the cloud checkpoints of the
   * boxes the hub's worker built from a `repo` (+ `subdir`), or every project's
   * with `global`.
   */
  listCheckpoints(
    opts: {
      project?: string;
      repo?: string;
      subdir?: string;
      projectId?: string;
      global?: boolean;
    } = {},
  ): Promise<HubApiCheckpointListing> {
    return this.call(
      (api) =>
        api.projects.checkpoints.list({
          ...(opts.global ? { global: '1' } : {}),
          ...(opts.project !== undefined ? { project: opts.project } : {}),
          ...(opts.projectId !== undefined ? { projectId: opts.projectId } : {}),
          ...(opts.repo !== undefined ? repoScope(opts.repo, opts.subdir) : {}),
        }) as Promise<HubApiCheckpointListing>,
    );
  }

  /** Delete a checkpoint from every store that has it (or just `provider`'s). */
  deleteCheckpoint(
    opts: HubApiCheckpointScope & { ref: string; provider?: string },
  ): Promise<HubApiCheckpointRemove> {
    const scope =
      'project' in opts
        ? { project: opts.project }
        : 'repo' in opts
          ? repoScope(opts.repo, opts.subdir)
          : { segment: opts.segment };
    return this.call((api) =>
      api.projects.checkpoints.remove({
        query: {
          ...scope,
          ref: opts.ref,
          ...(opts.provider !== undefined ? { provider: opts.provider } : {}),
        },
      }),
    );
  }

  /** Set (`ref`) or clear (`null`) the hub's default checkpoint for a repo (+ folder) and provider. */
  setCheckpointDefault(body: {
    repo: string;
    subdir?: string;
    provider: string;
    ref: string | null;
  }): Promise<HubApiCheckpointDefault> {
    return this.call((api) => api.projects.checkpoints.setDefault(body));
  }

  // ── prune (fleet cleanup) ──

  /**
   * Prune orphan fleet resources. Without `provider` (or provider === 'docker'):
   * orphan docker records/resources + project configs. With a cloud provider:
   * enumerate untracked sandboxes, deleting + reaping when !dryRun.
   */
  prune(
    body: { all?: boolean; dryRun?: boolean; provider?: string } = {},
  ): Promise<HubApiPruneView> {
    return this.call((api) => api.system.prune(body) as Promise<HubApiPruneView>);
  }

  // ── agent state ──

  /**
   * The box's in-box agent status snapshot (activity/plan/question, per agent).
   *
   * `timeoutMs` is for the wait loop: it re-checks its own deadline between
   * reads, which a hung socket would otherwise prevent it from ever doing.
   */
  getAgentState(id: string, opts: { timeoutMs?: number } = {}): Promise<HubApiAgentState> {
    return this.call((api) => api.boxes.agent.get({ params: { id } }, callSignal(opts)));
  }

  // ── box service logs ──

  /** Non-follow tail of a service log (or the ctl-daemon log with `daemon`). */
  async getBoxLogs(
    id: string,
    params: { service?: string; tail: number; daemon?: boolean },
  ): Promise<{ output: string }> {
    // The same route streams, so it stays outside the contract.
    const res = await this.fetchImpl(
      `${this.base}/api/v1/boxes/${encodeURIComponent(id)}/logs?${logQuery(params).toString()}`,
      { headers: await this.requestHeaders() },
    );
    return (await readAnswer(res)) as { output: string };
  }

  /**
   * Follow a service log over SSE, invoking `onLine` for each `log` event until the
   * hub closes the stream. Resolves with the terminal status (from the `end` event,
   * or 'gone' if the stream dropped). A non-2xx answer (e.g. box not found) throws
   * a {@link HubApiError} so `withOwningHub` can retry the other hub — mirrors
   * {@link streamJobLog}, which deliberately bypasses `call` for the same reason.
   */
  async streamBoxLog(
    id: string,
    params: { service?: string; tail: number; daemon?: boolean },
    onLine: (line: string) => void,
    signal?: AbortSignal,
  ): Promise<{ status: string }> {
    const res = await this.fetchImpl(
      `${this.base}/api/v1/boxes/${encodeURIComponent(id)}/logs?${logQuery({ ...params, follow: true }).toString()}`,
      { headers: { Authorization: `Bearer ${this.token}`, Accept: 'text/event-stream' }, signal },
    );
    if (!res.ok) {
      // The route answers a bad request / missing box with the JSON error envelope,
      // not an SSE stream — surface it as a HubApiError like `call` does.
      const text = await res.text().catch(() => '');
      let body: ApiErrorBody = {};
      try {
        body = text.length > 0 ? (JSON.parse(text) as ApiErrorBody) : {};
      } catch {
        /* non-JSON error body */
      }
      throw new HubApiError(
        body.error?.message ?? `request failed: ${res.status}`,
        body.error?.code ?? 'internal',
        res.status,
        body.error?.details,
      );
    }
    if (!res.body) return { status: 'gone' };
    const decoder = new TextDecoder();
    let buffer = '';
    let status = 'gone';
    try {
      for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
        buffer += decoder.decode(chunk, { stream: true });
        const frames = buffer.split('\n\n');
        buffer = frames.pop() ?? '';
        for (const frame of frames) {
          let event = '';
          let data = '';
          for (const raw of frame.split('\n')) {
            if (raw.startsWith('event:')) event = raw.slice(6).trim();
            else if (raw.startsWith('data:')) data = raw.slice(5).trim();
          }
          if (data.length === 0) continue;
          if (event === 'log') {
            try {
              const line = JSON.parse(data) as unknown;
              if (typeof line === 'string') onLine(line);
            } catch {
              /* a frame we can't parse is not worth aborting the stream over */
            }
          } else if (event === 'end') {
            try {
              const parsed = JSON.parse(data) as { status?: string };
              if (typeof parsed.status === 'string') status = parsed.status;
            } catch {
              /* keep the default */
            }
          }
        }
      }
    } catch (err) {
      // A caller-requested abort (Ctrl-C on a `-f` follow) surfaces as an
      // AbortError from the streaming read — that's a clean stop, not a failure,
      // so don't let it bubble to withHubClient's "can't reach the hub" mapper.
      if (signal?.aborted) return { status: 'aborted' };
      throw err;
    }
    return { status };
  }

  // ── workspaces / tasks / manager ──

  /** Workspaces the hub has registered. Empty on a hosted hub (host state only). */
  async listWorkspaces(): Promise<HubApiWorkspace[]> {
    const res = await this.call((api) => api.workspaces.list());
    return (res.workspaces ?? []).map(normalizeWorkspace);
  }

  async getWorkspace(id: string): Promise<HubApiWorkspace> {
    return normalizeWorkspace(await this.call((api) => api.workspaces.get({ params: { id } })));
  }

  /**
   * Register a workspace from a scan this machine ran (`scanWorkspace`). The hub
   * stores the folders under the host that has them and never stats them, so a
   * remote hub registers the CALLER's folders, not its own.
   */
  async addWorkspace(body: HubApiWorkspaceAdd): Promise<HubApiWorkspace> {
    return normalizeWorkspace(await this.call((api) => api.workspaces.add({ body })));
  }

  async listCheckouts(
    filter: { repoKey?: string; machineId?: string } = {},
  ): Promise<HubApiCheckout[]> {
    const res = await this.call((api) => api.projects.checkouts.list(filled(filter)));
    return res.checkouts ?? [];
  }

  /** The named LLM accounts of the hub's machine (`GET /api/v1/accounts`). Never a secret. */
  listAccounts(opts: { project?: string } = {}): Promise<HubApiAccountList> {
    return this.call((api) => api.accounts.list(filled(opts)));
  }

  /** Per-owner GitHub accounts on this hub (docs/hub-git-accounts-plan.md). */
  listGitAccounts(): Promise<HubApiGitAccountList> {
    return this.call((api) => api.system.settings.gitAccounts());
  }

  /** What GitHub says about a token; the hub stores nothing. */
  checkGitAccountToken(body: {
    host?: string;
    token: string;
    owners?: string[];
  }): Promise<HubApiGitAccountCheck> {
    return this.call((api) =>
      api.system.settings.checkGitAccount(body, callSignal({ timeoutMs: 60_000 })),
    );
  }

  addGitAccount(body: {
    host?: string;
    owners: string[];
    token: string;
    source: 'token' | 'gh-user' | 'hub-default';
    replace?: boolean;
  }): Promise<HubApiGitAccountAddResult> {
    return this.call((api) =>
      api.system.settings.addGitAccount(body, callSignal({ timeoutMs: 60_000 })),
    );
  }

  removeGitAccount(host: string, login: string, owner?: string): Promise<HubApiGitAccountRemoved> {
    return this.call((api) =>
      api.system.settings.removeGitAccount({
        params: { host, login },
        query: owner ? { owner } : {},
      }),
    );
  }

  startGitAccountLogin(body: {
    host?: string;
    owners: string[];
    replace?: boolean;
  }): Promise<HubApiGitAccountLogin> {
    return this.call((api) =>
      api.system.settings.startGitAccountLogin(body, callSignal({ timeoutMs: 60_000 })),
    );
  }

  getGitAccountLogin(session: string): Promise<HubApiGitAccountLogin> {
    return this.call((api) =>
      api.system.settings.gitAccountLogin({ session }, callSignal({ timeoutMs: 30_000 })),
    );
  }

  cancelGitAccountLogin(session: string): Promise<HubApiGitAccountLogin> {
    return this.call((api) =>
      api.system.settings.cancelGitAccountLogin({ session }, callSignal({ timeoutMs: 30_000 })),
    );
  }

  /** Store a setup token or API key account (`POST /api/v1/accounts`). */
  async addPastedAccount(body: {
    agent: string;
    id: string;
    kind: 'setup-token' | 'api-key';
    token: string;
    /** A new token for an existing account of the same kind. */
    replace?: boolean;
  }): Promise<
    HubApiAccount & {
      /** `replace`: the boxes on it, one line each (an older hub sends none). */
      applied?: { pushed: number; failed: number; output: string[] };
    }
  > {
    const r = await this.call((api) => api.accounts.add(body));
    return { ...r.account, ...(r.applied ? { applied: r.applied } : {}) };
  }

  /**
   * Import this PC's logins and keys into the hub's store (a remote hub owns
   * its subscriptions). An older hub answers 404 (`not_found`).
   */
  async importAccounts(items: HubApiAccountImportItem[]): Promise<HubApiAccountImportResult[]> {
    return (await this.call((api) => api.accounts.import({ items }))).results ?? [];
  }

  /** Set (or with `account: null` clear) an agent's default account in one config layer. */
  async setAccountDefault(body: {
    agent: string;
    account: string | null;
    scope: 'global' | 'project';
    project?: string;
  }): Promise<Record<string, HubApiAccountDefault>> {
    return (await this.call((api) => api.accounts.setDefault(body))).defaults;
  }

  /** Fan an account's stored login out to the boxes on it. */
  renewAccount(
    agent: string,
    id: string,
    boxIds?: readonly string[],
  ): Promise<{ pushed: number; failed: number; output: string[] }> {
    return this.call((api) =>
      api.accounts.renew({ agent, id, ...(boxIds?.length ? { boxIds: [...boxIds] } : {}) }),
    );
  }

  removeAccount(
    agent: string,
    id: string,
  ): Promise<{
    volumeRemoved: boolean;
    volumeError?: string;
    /** The `<agent>.account` settings that named it: `global` or a project folder. */
    defaultsCleared?: string[];
    /** Those it could not check (an unreadable config). */
    defaultsError?: string;
  }> {
    return this.call((api) => api.accounts.remove({ agent, id }));
  }

  async reportCheckouts(report: HubApiCheckoutReport): Promise<HubApiCheckout[]> {
    return (await this.call((api) => api.projects.checkouts.report(report))).checkouts ?? [];
  }

  async removeWorkspace(id: string, opts: { force?: boolean } = {}): Promise<void> {
    await this.call((api) =>
      api.workspaces.remove({ params: { id }, query: opts.force ? { force: '1' } : {} }),
    );
  }

  async renameWorkspace(id: string, name: string): Promise<HubApiWorkspace> {
    return normalizeWorkspace(
      await this.call((api) => api.workspaces.rename({ params: { id }, body: { name } })),
    );
  }

  /** Every project the hub lists, multi-repo ones included (`kind: 'multi-repo'`). */
  async listProjects(): Promise<HubApiProject[]> {
    return (await this.call((api) => api.projects.list({}))).projects as HubApiProject[];
  }

  /**
   * Create a multi-repo project, or with `host` find-or-create the one linked to
   * that machine's container folder.
   */
  createMultiRepoProject(body: {
    name: string;
    repos: { url: string; path?: string; primary?: boolean }[];
    host?: { machineId: string; folder: string; label?: string };
  }): Promise<{ project: HubApiMultiRepoProject; created: boolean }> {
    return this.call((api) => api.projects.createMultiRepo(body));
  }

  /**
   * Register a repo as a project on this hub (`POST /projects/repo`), idempotent
   * per organization. `repoUrl` must be credential-free, its ssh alias expanded.
   */
  registerRepoProject(body: { repoUrl: string; slug?: string }): Promise<{
    project: {
      id: string;
      name: string;
      originUrl: string;
      slug?: string;
      createdAt: string;
      updatedAt: string;
    };
    created: boolean;
  }> {
    return this.call((api) => api.projects.registerRepo(body));
  }

  /** A multi-repo project's stored agentbox.yaml; `config` is null when none is stored. */
  getProjectConfig(id: string): Promise<{ config: string | null; updatedAt?: string }> {
    return this.call((api) => api.projects.getConfig({ id }));
  }

  /** Store (empty clears) a multi-repo project's agentbox.yaml; unknown top-level keys come back as warnings. */
  putProjectConfig(
    id: string,
    config: string,
  ): Promise<{
    config: string | null;
    updatedAt?: string;
    warnings: string[];
    repos?: HubApiProjectRepo[];
  }> {
    return this.call((api) => api.projects.putConfig({ params: { id }, body: { config } }));
  }

  async listTasks(wsId: string, filter: HubApiTaskFilter = {}): Promise<HubApiTask[]> {
    const query = filled(filter);
    return (await this.call((api) => api.workspaces.listTasks({ params: { id: wsId }, query })))
      .tasks;
  }

  /** Tasks across every workspace — "what is assigned to this box" without knowing its workspace. */
  async listAllTasks(filter: HubApiTaskFilter = {}): Promise<HubApiTask[]> {
    return (await this.call((api) => api.tasks.list({ query: filled(filter) }))).tasks;
  }

  getTask(wsId: string, taskId: string): Promise<HubApiTask> {
    return this.call((api) => api.workspaces.getTask({ params: { id: wsId, taskId } }));
  }

  addTask(wsId: string, body: HubApiTaskCreate): Promise<HubApiTask> {
    return this.call((api) => api.workspaces.addTask({ params: { id: wsId }, body }));
  }

  updateTask(wsId: string, taskId: string, body: HubApiTaskUpdate): Promise<HubApiTask> {
    return this.call((api) => api.workspaces.updateTask({ params: { id: wsId, taskId }, body }));
  }

  completeTask(wsId: string, taskId: string): Promise<HubApiTask> {
    return this.call((api) => api.workspaces.completeTask({ params: { id: wsId, taskId } }));
  }

  async removeTask(wsId: string, taskId: string): Promise<void> {
    await this.call((api) => api.workspaces.removeTask({ params: { id: wsId, taskId } }));
  }

  /** Point tasks at a box (or the create job that will become one). */
  async assignTasks(
    wsId: string,
    ids: string[],
    target: HubApiAssignTarget,
    opts: { note?: string } = {},
  ): Promise<HubApiTask[]> {
    const body = { ids, ...target, ...(opts.note ? { note: opts.note } : {}) };
    return (await this.call((api) => api.workspaces.assignTasks({ params: { id: wsId }, body })))
      .tasks;
  }

  unassignTask(wsId: string, taskId: string): Promise<HubApiTask> {
    return this.call((api) => api.workspaces.unassignTask({ params: { id: wsId, taskId } }));
  }

  /** `ids` must be an exact permutation of the workspace's tasks. */
  async reorderTasks(
    wsId: string,
    ids: string[],
    opts: { note?: string } = {},
  ): Promise<HubApiTask[]> {
    const body = { ids, ...(opts.note ? { note: opts.note } : {}) };
    return (await this.call((api) => api.workspaces.reorderTasks({ params: { id: wsId }, body })))
      .tasks;
  }

  /** Record a note on the workspace timeline, stamped with the manager's current turn. */
  addManagerNote(
    id: string,
    body: { text: string; kind?: 'note' | 'replan' | 'plan' },
  ): Promise<HubApiTimelineEvent> {
    return this.call((api) => api.managers.notes({ params: { id }, body }));
  }

  /** Register (or refresh) the host agent session this CLI runs inside. */
  async detectManager(
    body: HubApiManagerDetect,
  ): Promise<{ manager: HubApiManager; workspace: HubApiWorkspace }> {
    const res = (await this.call((api) => api.managers.detect({ body }))).body;
    return {
      ...res,
      manager: res.manager as HubApiManager,
      workspace: normalizeWorkspace(res.workspace),
    };
  }

  async listManagers(filter: HubApiManagerFilter = {}): Promise<HubApiManager[]> {
    const { managers } = await this.call((api) => api.managers.list({ query: filled(filter) }));
    return managers as HubApiManager[];
  }

  getManager(id: string): Promise<HubApiManager> {
    return this.call((api) => api.managers.get({ params: { id } }) as Promise<HubApiManager>);
  }

  async listWorkspaceManagers(wsId: string): Promise<HubApiManager[]> {
    const { managers } = await this.call((api) =>
      api.workspaces.listManagers({ params: { id: wsId } }),
    );
    return managers as HubApiManager[];
  }

  /** Start a manager agent in a tmux session ON THE HUB'S machine. */
  startManager(wsId: string, body: HubApiManagerStart): Promise<HubApiManager> {
    return this.call(
      (api) =>
        api.workspaces.startManager({ params: { id: wsId }, body }) as Promise<HubApiManager>,
    );
  }

  /** Reopen a stopped manager's session in the hub's tmux. */
  resumeManager(id: string): Promise<HubApiManager> {
    return this.call((api) => api.managers.resume({ params: { id } }) as Promise<HubApiManager>);
  }

  /** Open a claude manager's Claude background session in a hub tmux session. */
  attachManager(id: string): Promise<HubApiManager> {
    return this.call((api) => api.managers.attach({ params: { id } }) as Promise<HubApiManager>);
  }

  stopManager(id: string): Promise<HubApiManager> {
    return this.call((api) => api.managers.stop({ params: { id } }) as Promise<HubApiManager>);
  }

  /** Keep a hub-run session alive with no client attached, or stop doing so. */
  pinManager(id: string, pinned: boolean): Promise<HubApiManager> {
    return this.call(
      (api) => api.managers.pin({ params: { id }, body: { pinned } }) as Promise<HubApiManager>,
    );
  }

  /** Type a message into the manager's session and submit it (resuming a stopped one with it). */
  sendManagerMessage(
    id: string,
    body: { text: string; prNumber?: number; repo?: string },
  ): Promise<HubApiManagerMessage> {
    return this.call(
      (api) => api.managers.message({ params: { id }, body }) as Promise<HubApiManagerMessage>,
    );
  }

  async removeManager(id: string, opts: { force?: boolean } = {}): Promise<void> {
    await this.call((api) =>
      api.managers.remove({ params: { id }, query: opts.force ? { force: '1' } : {} }),
    );
  }

  listManagerSessions(wsId: string, agent?: string): Promise<HubApiManagerSessions> {
    return this.call((api) =>
      api.workspaces.managerSessions({ params: { id: wsId }, query: agent ? { agent } : {} }),
    );
  }
}

/** Build the shared `/boxes/:id/logs` query string (service/tail/daemon/follow). */
function logQuery(params: {
  service?: string;
  tail: number;
  daemon?: boolean;
  follow?: boolean;
}): URLSearchParams {
  const q = new URLSearchParams();
  q.set('tail', String(params.tail));
  if (params.service !== undefined) q.set('service', params.service);
  if (params.daemon) q.set('daemon', '1');
  if (params.follow) q.set('follow', '1');
  return q;
}
