/**
 * The per-box state record persisted to `~/.agentbox/state.json`. Shared by
 * every provider: a box may be a local Docker container or a remote cloud
 * sandbox. The `provider` discriminator says which; provider-specific fields
 * live flat (Docker, for historical reasons) or under `cloud` (cloud backends).
 */

import { ownerStampOf } from './box-owner.js';
import type { TenantScope } from './tenant.js';
import type { InboundPolicy } from './cloud-backend.js';
import type { BoxRuntimeState } from './provider.js';
import type { SyncTopology } from './sync/types.js';
import type { AgentId } from './sync/agent-kind.js';

/** Sandbox backend a box runs on. Open-ended so future providers need no core change. */
export type ProviderName = 'docker' | 'daytona' | 'hetzner' | (string & {});

/**
 * Docker-backend-specific fields nested under `BoxRecord.docker` once 7.1
 * lands fully. Today every Docker box also keeps the flat copies of these
 * fields on `BoxRecord` directly for back-compat (state.json migration is
 * the rest of 7.1) — write sites populate both shapes; read sites still
 * use the flat fields. New code should target this interface so the
 * eventual flat-field removal is a search-and-replace, not a redesign.
 */
export interface DockerBoxFields {
  /** Docker container name (`agentbox-<id|name>`). */
  container: string;
  /** Base image / checkpoint image tag the container was started from. */
  image: string;
  /** Per-box scratch dir with the `cp -c` APFS clone (when --host-snapshot is on). */
  snapshotDir?: string | null;
  /** Host-side path to the agentbox-ctl unix socket bind-mounted into the container. */
  socketPath?: string;
  /** Docker volume mounted at /home/vscode/.claude inside the box. */
  claudeConfigVolume?: string;
  /** Docker volume mounted at /home/vscode/.codex inside the box. */
  codexConfigVolume?: string;
  /** Docker volume mounted at /home/vscode/.agents inside the box (Agent Skills). */
  agentsConfigVolume?: string;
  /** Docker volume mounted at /home/vscode/.local/share/opencode. */
  opencodeConfigVolume?: string;
  /**
   * Every agent's docker config volume, keyed by agent id.
   *
   * The three named fields above are a DERIVED mirror of this map, kept because
   * a box created by an older CLI has only them — read through
   * {@link agentConfigVolume}, never directly. The map is what makes a fourth or
   * plugin agent representable: `create` already resolves a volume for every
   * registered agent and used to discard all but three, which is why the
   * per-agent tables that consumed those fields answered opencode's volume for
   * anything they did not name.
   *
   * `agentsConfigVolume` is deliberately NOT in here: it is the shared
   * `~/.agents` skills volume, not an agent's.
   */
  agentConfigVolumes?: Record<string, string>;
  /** Per-box volume holding `.vscode-server`. */
  vscodeServerVolume?: string;
  /** Per-box volume holding `.cursor-server`. */
  cursorServerVolume?: string;
  /** Host port mapped to the noVNC web server. */
  vncHostPort?: number;
  /** Host port mapped to container :80. */
  webHostPort?: number;
  /** Portless route name registered for this box's web port. */
  portlessAlias?: string;
  /** Full user-facing URL the Portless proxy serves for this box. */
  portlessUrl?: string;
  /** Portless route name registered for this box's noVNC port (`vnc-<box-name>`). */
  portlessVncAlias?: string;
  /** Full user-facing URL the Portless proxy serves for this box's VNC. */
  portlessVncUrl?: string;
  /** Volume mounted at /var/lib/docker for the in-box dockerd. */
  dockerVolume?: string;
  /** True when this box's `dockerVolume` is the shared cache. */
  dockerCacheShared?: boolean;
  /** Checkpoint image tag this box was started from. */
  checkpointImage?: string;
}

/**
 * Cloud-backend-specific fields for a box. Populated only when
 * `BoxRecord.provider` is a cloud provider; `undefined` for Docker boxes.
 */
export interface CloudBoxFields {
  /** Cloud backend name, e.g. 'daytona'. Mirrors `BoxRecord.provider`. */
  backend: string;
  /** Provider-native sandbox id (the handle the backend SDK resolves). */
  sandboxId: string;
  /** Resolved base image / snapshot ref the sandbox was provisioned from. */
  image?: string;
  /**
   * In-box port the web service is exposed on (the supervisor's WebProxy
   * listen port). Cloud boxes bind a non-privileged port; Docker boxes use 80.
   */
  webPort?: number;
  /**
   * Token-authed preview URLs keyed by in-box port. Resolved at create and
   * refreshed on every start (preview tokens can rotate across stop/start).
   */
  previewUrls?: Record<number, string>;
  /**
   * Preview URL of the in-sandbox relay's `/bridge/*` surface — the channel the
   * host CloudBoxPoller drains. Refreshed on start alongside `previewUrls`.
   */
  relayPreviewUrl?: string;
  /**
   * Daytona-style preview-proxy token for `relayPreviewUrl` (sent as
   * `x-daytona-preview-token` header). Persisted so a relay restart can
   * rehydrate the poller without re-resolving from the SDK.
   */
  relayPreviewToken?: string;
  /**
   * Bearer secret authenticating the host poller to the in-sandbox relay's
   * `/bridge/*` routes. Distinct from `BoxRecord.relayToken` (the per-box token
   * the in-box agent sees) so a compromised agent cannot impersonate the host.
   */
  bridgeToken?: string;
  /**
   * User-facing checkpoint name this box was provisioned from (e.g. `setup`),
   * when `agentbox create --checkpoint <name>` resolved to a cloud snapshot.
   * Surfaces in `agentbox status --inspect` so the user can tell which
   * checkpoint a box is currently running.
   */
  snapshotRef?: string;
  /**
   * Last lifecycle state agentbox itself drove this box to (running on
   * create/start/resume, paused on pause/stop/vercel-checkpoint). `listBoxes`
   * shows this for cloud boxes so `agentbox list` stays instant — no SDK probe.
   * It reflects the last *host-initiated* op, not the authoritative live state
   * (a platform-side stop won't update it); `agentbox list --live` probes for
   * the real state. Absent on pre-feature records → treated as `running`.
   */
  lastState?: BoxRuntimeState;
  /**
   * Effective per-session timeout (ms) the sandbox was created with, when the
   * backend models one (vercel `Sandbox.create({ timeout })`). Recorded so the
   * host keepalive loop can seed its tracked death-time accurately (the
   * effective value can be project/workspace-overridden, not the global
   * default). Absent on backends without a session timeout / pre-feature records.
   */
  sessionTimeoutMs?: number;
  /**
   * Absolute death-time (epoch ms) last applied to the sandbox — written on
   * create and re-written on every start/resume, where the session window is
   * re-applied from scratch. The keepalive loop seeds its tracked deadline from
   * this in preference to `createdAt + sessionTimeoutMs`, which goes stale the
   * moment a box is paused and resumed (and after a relay restart mid-session).
   * Absent on backends without a session timeout / pre-feature records.
   */
  sessionDeadlineEpochMs?: number;
  /**
   * How long the box's agent may sit idle before the host stops the box, for
   * an `inactivity`-model backend (daytona, e2b), whose own idle timer never
   * fires while the host polls it. Written at create from the effective
   * timeout; `0` = never. Absent on records written before it: the keepalive
   * then falls back to `sessionTimeoutMs`, but only for a box whose pause keeps
   * its processes (`CloudBackend.pauseKeepsProcesses`), so an older daytona
   * container box is never idle-stopped.
   */
  idleStopMs?: number;
  /**
   * Actual resources the backend provisioned, read back from the create
   * response (Hetzner reports the real `server_type` cores/memory/disk). Shown
   * by `agentbox status --inspect`. Absent on backends that can't report it and
   * on pre-feature records → readers fall back to the provider's static defaults.
   */
  resources?: { cpu?: number; memory?: number; disk?: number };
  /**
   * Public IP/host of the box's VM (direct-SSH backends: hetzner /
   * digitalocean), read from the provision response. Persisted so the plane
   * re-registration on resume — and a PC adopting a hub-created box — can
   * rebuild the SSH target without a provider API call. Absent for SDK-reached
   * backends and pre-feature records.
   */
  publicHost?: string;
  /**
   * Inbound-access policy for VPS boxes (hetzner / digitalocean per-box
   * firewall). Persisted so a host-egress-IP drift re-sync (`repairReachability`
   * / `agentbox inbound`) recomputes `sources ∪ current-host-egress` without
   * losing the whitelist, and so `agentbox inbound --show` / `connect` can
   * report the box's current exposure. Absent on non-VPS backends / pre-feature
   * records → treated as `locked`.
   */
  inbound?: InboundPolicy;
  /**
   * Daytona sandbox class this box actually booted as (`linux-vm` | `container`).
   * Recorded from the class of the *snapshot* it booted from, not from config —
   * a user who flips `box.daytonaClass` while `box.imageDaytona` still points at
   * a snapshot of the other class must not have us lie about the running box.
   *
   * Threaded back into `CloudHandle.sandboxClass` so lifecycle ops can branch:
   * a VM pauses and cannot be archived, a container archives and cannot be
   * paused. Absent on non-Daytona backends and pre-feature records.
   */
  sandboxClass?: string;
  /**
   * The `--size` / `box.size<P>` this box was created with, as the provider
   * reads it (hetzner server type, daytona `cpu-mem-disk`, …). Recorded so a
   * clone asks for the same size. Absent → the provider default.
   */
  size?: string;
  /** The `--location` this box was created in. Absent → the provider default. */
  location?: string;
  /**
   * Where the provider reported the box runs, recorded for display (status, the
   * Box payload). Unlike `location` it is set on a default placement too, and a
   * clone never replays it.
   */
  landedLocation?: string;
  /**
   * The size the provider gave the box, the default included (benchmark Phase
   * 4). Like `landedLocation`, for display and the perf ledger; a clone replays
   * `size`, never this.
   */
  landedSize?: string;
  /**
   * True when this box's `/workspace` was seeded from the host checkout (the
   * laptop `create` path), i.e. it has a real fork base shared with the host.
   * Left unset for `inBoxClone` / plane boxes (they clone in-box from a leased
   * URL with no host fork base). Gates the session-start live-box resync — only
   * host-seeded boxes can merge the host's current state back in (Phase 7.5).
   */
  hostSeeded?: boolean;
  /**
   * The box's per-box branch (`agentbox/<name>`, or `--use-branch <b>`). The
   * merge target branch for the live-box resync; re-derived layout aside, this
   * is the one piece resync can't recover from the box alone.
   */
  workspaceBranch?: string;
  /**
   * Last branch the HOST sanctioned for this cloud box (defaults to
   * `workspaceBranch`, updated by host `agentbox git checkout`/`branch`/`pull
   * <branch>`). The cloud push gate auto-approves a push only to a scratch
   * branch OR this value — the cloud analogue of the docker registry's
   * `BoxWorktree.sanctionedBranch`. Absent → treated as `workspaceBranch`.
   */
  sanctionedBranch?: string;
  /**
   * The box's resolved sync federation shape (`resolveSyncTopology`). `'cloud'`
   * for a classic host-synced box, `'control-plane'` when its live relay is a
   * hosted control plane (the box forwards `/rpc` to the plane and leases push
   * tokens directly). Persisted so the value is stable across resumes.
   */
  topology?: SyncTopology;
  /**
   * The hosted control-plane base URL this box points at, when
   * `topology === 'control-plane'`. Persisted (not re-derived from config) so a
   * resume re-kick on a host whose config has changed/lacks the URL still
   * re-threads the box's forwarder upstream + `AGENTBOX_GIT_LEASE` correctly.
   */
  controlPlaneUrl?: string;
  /**
   * Git push routing (`git.pushMode`): `'auto' | 'relay' | 'lease' | 'direct'`.
   * Persisted (not re-derived from config) so a resume re-kick re-threads
   * `AGENTBOX_GIT_LEASE` / `AGENTBOX_GIT_DIRECT` correctly even if the host
   * config changed. Mirrors config's `GitPushMode`.
   */
  gitPushMode?: 'auto' | 'relay' | 'lease' | 'direct';
  /**
   * The hub's git-auth mode at create time (`hub.gitAuth`). Persisted for the
   * same reason as `gitPushMode`: a resume re-kick must re-derive the same
   * routing even if the host config has since changed. Mirrors config's
   * `HubGitAuthMode`.
   */
  hubGitAuth?: 'gh' | 'app';
}

/**
 * Last resolved SSH connection target for a box — host/user, the per-box
 * identity file (identity-authed providers: docker localhost sshd, Hetzner),
 * and an optional port (docker publishes its sshd on an ephemeral loopback
 * port; cloud providers use the default 22). Persisted on `BoxRecord.ssh`
 * whenever we're already online (create/start/code/open/shell) so
 * `~/.agentbox/ssh/config` can be regenerated purely from state — the
 * regenerate never hits a provider API or wakes a paused box. The host IP /
 * loopback port can change across stop/start, so it is refreshed on start/resume.
 * Absent for providers with no SSH.
 */
export interface SshTargetRecord {
  host: string;
  user: string;
  identityFile?: string;
  port?: number;
  /**
   * SSH jump host (`ProxyJump`), for a box that is not directly reachable but
   * sits behind a machine that is. remote-docker's box is a container on someone
   * else's engine: its sshd is published on THAT machine's loopback, so ssh
   * hops through the engine and dials `127.0.0.1:<port>` from there. Spelled as
   * an ssh destination (`[user@]host[:port]` or an `~/.ssh/config` alias).
   * Absent for providers whose box is directly reachable.
   */
  proxyJump?: string;
}

export interface GitWorktreeRecord {
  kind: 'root' | 'nested';
  /** Host path to the main repo whose `.git/` is the source of the worktree. */
  hostMainRepo: string;
  /**
   * Agent-visible container path of the worktree (`/workspace` for root,
   * `/workspace/<sub>` for nested).
   */
  containerPath: string;
  /**
   * Per-box unique path where git registered the worktree. Docker boxes
   * register against the bind-mounted host `.git/`; cloud boxes clone into the
   * sandbox so this is a sandbox-local path. `destroyBox` uses it to deregister
   * a Docker worktree on the host.
   */
  gitWorktreePath: string;
  /** Branch the worktree was created on, e.g. `agentbox/<box-name>`. */
  branch: string;
  /**
   * The last branch the HOST put this box on — its create-time `branch`,
   * updated by host-driven `agentbox git checkout`/`branch`/`pull <branch>`.
   * Distinct from `branch` (which stays the immutable scratch identity used by
   * host-only land, checkout guards, and upstream-sync skip): the relay
   * auto-approves a push only to a scratch branch OR this sanctioned branch,
   * so an in-box agent self-switching to `main` and pushing still prompts.
   * Absent on records written before this field existed → treated as `branch`.
   */
  sanctionedBranch?: string;
  /** Workspace-relative path the repo was found at (empty string for root). */
  relPathFromWorkspace: string;
  /**
   * This repo's `origin`, credential-free, recorded by the host at create. Push,
   * lease, account pin and gh act on THIS repo's remote. Absent on records
   * written before it existed: a root entry then uses the box's `originUrl`.
   */
  originUrl?: string;
  /** `repoKey` of `originUrl`, computed on the machine that recorded it. */
  repoKey?: string;
  /**
   * Set on every entry of a list that names ALL the box's repos (a cloud box
   * recorded since multi-repo Phase 3). A cloud registration without it is the
   * old single `/workspace` entry, whose nested repos are re-read from the
   * host folder.
   */
  listed?: boolean;
}

/**
 * The box's primary repo: the `kind: 'root'` entry, else (a folder of clones,
 * where `/workspace` is not a repo) the first recorded entry. Creates record
 * repos in a stable order, so the primary never changes by itself.
 */
export function primaryGitWorktree<T extends { kind: 'root' | 'nested' }>(
  worktrees: readonly T[] | undefined,
): T | undefined {
  return worktrees?.find((w) => w.kind === 'root') ?? worktrees?.[0];
}

/** A box's choice of the hub's library skills, from its create flags. */
export interface SkillSelection {
  /** `--no-skills`: none at all. */
  none?: boolean;
  /** `--skills`: only these (names). */
  include?: string[];
  /** `--skip-skills`: all but these (names). */
  exclude?: string[];
}

/** A box's choice of the hub's library MCP servers (`--mcp`, `--skip-mcp`, `--no-mcp`). */
export type McpSelection = SkillSelection;

/** A library MCP server a box was given, as `Box.mcpServers` shows it. */
export interface BoxMcpServerRecord {
  name: string;
  placement: 'box' | 'hub' | 'pc';
}

/** One account switch of a box's agent (hub settings Phase 3c). */
export interface AccountSwitchRecord {
  at: string; // ISO-8601
  agent: string;
  from: string;
  to: string;
  /** `env`: the agent restarted with the new token in its env; `file`: the account's login was written into the box's own credential file. */
  how: 'env' | 'file';
  /** `manual`: a person asked; `limit`: the old account was at its limit. */
  reason: 'manual' | 'limit';
}

/** How many switches a box keeps in `accountSwitches`. */
export const ACCOUNT_SWITCH_HISTORY = 10;

export interface BoxRecord {
  id: string;
  name: string;
  /**
   * Cosmetic user-chosen label, set via `agentbox status <box> --set-name`.
   * Purely for display and lookup — unlike `name` it does NOT drive the
   * container, git branch, or Portless URL. Absent means "fall back to name".
   * See docs/architecture.md ("Where state lives").
   */
  displayName?: string;
  /**
   * Sandbox backend the box runs on. Absent on records written before the
   * multi-provider split — `readState` migrates those to `'docker'` on read.
   */
  provider?: ProviderName;
  /**
   * Unique runtime identifier. For docker records: the container name
   * (`agentbox-<id|name>`) — what `docker exec` resolves. For cloud
   * records: the backend sandbox id, prefixed with `cloud:` so a grep
   * for "agentbox-cloud-*" finds nothing (post 7.2) — the cloud
   * sandbox is not a docker container and shouldn't look like one.
   * Docker-internal code should only ever reach this via
   * `requireDockerProvider(box, ...)` first.
   */
  container: string;
  /**
   * The image the box was started from. Docker: base image or checkpoint
   * image tag. Cloud: the resolved sandbox image / snapshot ref (mirrors
   * `box.cloud.image`).
   */
  image: string;
  workspacePath: string;
  /**
   * Optional per-box scratch dir holding a `cp -c` APFS clone of the host
   * workspace, made at create time when `--host-snapshot` is on. Docker only.
   */
  snapshotDir?: string | null;
  /**
   * Host-side path to the agentbox-ctl unix socket bind-mounted into the
   * container at /run/agentbox/ctl.sock. Docker only.
   */
  socketPath?: string;
  /** Docker volume mounted at /home/vscode/.claude inside the box. Docker only. */
  claudeConfigVolume?: string;
  /** Docker volume mounted at /home/vscode/.codex inside the box. Docker only. */
  codexConfigVolume?: string;
  /** Docker volume mounted at /home/vscode/.agents inside the box (Agent Skills). Docker only. */
  agentsConfigVolume?: string;
  /** Docker volume mounted at /home/vscode/.local/share/opencode. Docker only. */
  opencodeConfigVolume?: string;
  /** Every agent's docker config volume, keyed by agent id. Docker only. */
  agentConfigVolumes?: Record<string, string>;
  /** Per-box volume holding `.vscode-server`. Docker only. */
  vscodeServerVolume?: string;
  /** Per-box volume holding `.cursor-server`. Docker only. */
  cursorServerVolume?: string;
  /**
   * Bearer token the in-box supervisor uses to authenticate with the relay.
   * Generated at create time and forwarded as AGENTBOX_RELAY_TOKEN.
   */
  relayToken?: string;
  /** Per-box git worktrees. Empty/absent when the host workspace is not a git checkout. */
  gitWorktrees?: GitWorktreeRecord[];
  /** True when the box was created with --with-playwright. */
  withPlaywright?: boolean;
  /** True when the box was created with --with-env. */
  withEnv?: boolean;
  /**
   * Resolved `box.autoApproveHostActions` at create time. Forwarded to the
   * host relay so host-action confirms (git push, cp, gh writes, checkpoint)
   * auto-resolve to `y` for this box — with an audit event per bypass.
   * Persisted so a `relay` rehydrate re-registers with the same policy.
   */
  autoApproveHostActions?: boolean;
  /**
   * Resolved `box.autoApproveSafeHostActions` at create time (default true).
   * Forwarded to the relay so the SAFE subset of host actions (open PR, PR
   * comments, sanctioned-branch push, contained non-secret file copy, CI
   * rerun, checkpoint, granted host-tool calls) auto-resolves without a prompt.
   * Absent is treated as enabled (default on) by the relay. Persisted so a
   * `relay` rehydrate re-registers with the same policy.
   */
  autoApproveSafeHostActions?: boolean;
  /**
   * Which of the hub's library skills this box gets (`--skills`, `--skip-skills`,
   * `--no-skills` at create). Absent = every library skill. Forwarded to the
   * relay's registration, which resolves it on each `skills.get`.
   */
  skills?: SkillSelection;
  /** Which of the hub's library MCP servers this box gets; absent = its bindings alone. */
  mcp?: McpSelection;
  /**
   * The organization and team the box is registered under, when it is not the
   * default one. A box never moves: this is what a registry rebuilt from the records restores.
   */
  tenant?: TenantScope;
  /** Whose box it is, on a hub with users (`BoxOwnerStamp`). Only a reassign changes it. */
  ownerUserId?: string;
  /** Who asked for it, on a hub with users. */
  createdByUserId?: string;
  /** Whose tasks it was created for, when not the creator's (`BoxOwnerStamp`). */
  triggeredByUserId?: string;
  /**
   * Resolved `box.persistent` at create time (`--persistent`). A persistent box
   * is always-on: autopause never pauses it, the cloud keepalive never lets it
   * lapse, `prune` skips it, `destroy` asks even under `-y`, and the relay's
   * boot reconcile starts it again after a host reboot.
   *
   * Persisted on the RECORD rather than read from project config because the
   * relay reads records, not the project's `agentbox.yaml`/config layers — the
   * same reason `autoApproveHostActions` lives here. Absent → not persistent.
   */
  persistent?: boolean;
  /**
   * Per agent id: whether the agent was launched at create with its
   * skip-permissions flag (`--dangerously-skip-permissions` and the like).
   * Every relaunch (stop/start, unpause, recover, the hub's restart) follows it
   * instead of the config default, so a box created with
   * `--no-dangerously-skip-permissions` keeps prompting. Absent for an agent:
   * the config decides, as before.
   */
  skipPermissions?: Record<string, boolean>;
  /**
   * Per agent id: `true` when the agent was launched at create with its Remote
   * Control flag (antigravity's `--remote-control`). Every relaunch adds it
   * again, as for {@link skipPermissions}; a flag on the relaunch wins. Absent:
   * the agent's `<agent>.remoteControl` setting decides.
   */
  remoteControl?: Record<string, boolean>;
  /**
   * Carry summary recorded at create time: which host paths were copied into
   * the box from `agentbox.yaml`'s `carry:` block. Audit trail for inspect
   * (the actual file content is not retained — only the src/dest pairs and
   * sizes). Absent when no carry: block was applied.
   */
  carry?: {
    count: number;
    /**
     * `hash` is a content hash of the host source at copy time, used by the
     * on-start resync to re-copy only entries whose host source changed.
     * Absent on records written before resync existed (treated as "changed").
     */
    entries: Array<{ src: string; dest: string; bytes: number; hash?: string }>;
  };
  /** VNC stack (Xvnc + websockify + noVNC) is enabled for this box. */
  vncEnabled?: boolean;
  /** Container-side noVNC web port. */
  vncContainerPort?: number;
  /** Host port mapped to the noVNC web server (Docker), or preview port (cloud). */
  vncHostPort?: number;
  /** Per-box password baked into Xvnc's PasswordFile and the auto-connect URL. */
  vncPassword?: string;
  /** Container port reserved for the web service `expose:` forward. */
  webContainerPort?: number;
  /** Host port mapped to container :80 (Docker). */
  webHostPort?: number;
  /** In-box localhost sshd is enabled for this box (Docker). */
  sshEnabled?: boolean;
  /** Container-side sshd port (22). Docker. */
  sshContainerPort?: number;
  /** Ephemeral loopback host port mapped to the container's sshd (Docker). */
  sshHostPort?: number;
  /**
   * Last resolved SSH connection target. Regenerated into `~/.agentbox/ssh/config`
   * by `syncAgentboxSshConfig`. Docker: `127.0.0.1` + the per-box key + the
   * ephemeral `sshHostPort`; cloud (Hetzner): the VPS IP + per-box key.
   */
  ssh?: SshTargetRecord;
  /** Portless route name registered for this box's web port. Docker only. */
  portlessAlias?: string;
  /** Full user-facing URL the Portless proxy serves for this box. Docker only. */
  portlessUrl?: string;
  /** Portless route name registered for this box's noVNC port (`vnc-<box-name>`). */
  portlessVncAlias?: string;
  /** Full user-facing URL the Portless proxy serves for this box's VNC. */
  portlessVncUrl?: string;
  /** Volume mounted at /var/lib/docker for the in-box dockerd. Docker only. */
  dockerVolume?: string;
  /** True when this box's `dockerVolume` is the shared cache. Docker only. */
  dockerCacheShared?: boolean;
  /** Absolute host path of the project this box belongs to. */
  projectRoot?: string;
  /**
   * The key this box's cloud checkpoints are stored and looked up under, when it
   * is not `projectRoot`: a hub worker builds from a throwaway clone, so it sets
   * a repo scope (`repo:<key>/<name>[/<subdir>]`) computed from the origin it
   * registered. Hub-side state the box cannot write. Absent = `projectRoot`
   * (docs/hub-checkpoints-plan.md).
   */
  checkpointScope?: string;
  /** Monotonic 1-based index within `projectRoot`. Never recycled. */
  projectIndex?: number;
  /** The checkpoint image tag this box was started from. Docker only. */
  checkpointImage?: string;
  /** Lineage of the checkpoint this box was started from. */
  checkpointSource?: {
    ref: string;
    type: 'layered' | 'flattened';
    /** Checkpoint refs composing the chain, base-most last. */
    chain: string[];
  };
  /** Resource ceilings actually applied at create. */
  resourceLimits?: {
    memoryBytes?: number;
    cpus?: number;
    pidsLimit?: number;
    disk?: string;
  };
  /**
   * Docker-backend-specific fields. Populated alongside the flat fields
   * during the 7.1 transition; once readers migrate, the flat fields go
   * away. New code SHOULD prefer `box.docker?.<field>` and fall back to
   * the flat field via the `dockerField()` helper in `@agentbox/core`.
   */
  docker?: DockerBoxFields;
  /** Cloud-backend-specific fields. Present only for cloud providers. */
  cloud?: CloudBoxFields;
  /**
   * The agent last launched in this box (`agentbox claude` / `codex` /
   * `opencode`). Recorded on every launch (foreground + queued). Durable, unlike
   * the in-box session pointers which are cleared on the running->stopped tmux
   * edge — so it's the signal `agentbox recover` uses to know which agent to
   * relaunch/attach, and the only such signal for an adopted box with no live
   * session.
   */
  lastAgent?: AgentId;
  /**
   * The agents this box was created FOR, as passed to `create`.
   *
   * Durable because the selection has to outlive the create: the resume path
   * re-reconciles agent credentials on every start, and without knowing the set
   * it would re-acquire every agent's tokens and undo the isolation. Absent on
   * boxes created before per-agent selection, which correctly means "all".
   */
  agents?: string[];
  /**
   * Other agents' logins seeded into this box as model-provider auth, as
   * passed to `create` (`borrowCredentials`). Durable so the credential
   * fan-out can reach a box that consumes a login it does not run, and so a
   * clone can borrow the same set. One-way: never a source for extraction.
   */
  borrowedCredentials?: string[];
  /**
   * The box repo's `origin` URL and its repo key, as registered at create.
   * Durable because every later registration (start, resume, a relay or hub
   * restart's rehydrate) replaces the relay's entry, and the box's MCP scope
   * and skill bindings are keyed by them. Read from the record, never from a
   * live `git remote get-url`: a docker box mounts the repo's `.git` read-write
   * and could repoint `origin`. Absent on a box with no origin, and on boxes
   * created before this field.
   */
  originUrl?: string;
  repoKey?: string;
  /**
   * The origin-machine stamp registered at create (the PC the box was seeded
   * from, and its folder): host-reach routes the box's host actions there.
   * Durable for the same reason as `originUrl`.
   */
  originMachineId?: string;
  originMachineLabel?: string;
  originFolder?: string;
  /**
   * The multi-repo project a hub built the box for (`mr-…`;
   * docs/plans/multi-repo-plan.md §3.5). Registered with the box, so the hub
   * groups it there although it has no origin folder.
   */
  projectId?: string;
  /**
   * The NAMED LLM account each agent runs on, chosen at create
   * (docs/llm-accounts-plan.md, Phase 3). An agent absent here runs on its
   * `default` account. Every later seam — mounts, the launch env, the
   * credential fan-out — reads this, never current config.
   */
  accounts?: Record<string, string>;
  /**
   * The box's account switches, newest last, at most `ACCOUNT_SWITCH_HISTORY`
   * (hub settings Phase 3c). `accounts` is the current state; this is what the
   * box page shows as its history.
   */
  accountSwitches?: AccountSwitchRecord[];
  /**
   * Docker: the agents whose credential file is this box's own (a host file
   * bind-mounted over `credential.boxAbsPath`), not the shared config volume's.
   * Only these can switch to another login, by writing that file
   * (docs/hot-switch-subscriptions-plan.md). Absent on boxes created before it.
   */
  credentialFiles?: string[];
  /**
   * The hub egress proxy this box's agents use (llm-accounts Phase 7),
   * resolved at create: `upstream` is the `host:port` of the hub's CONNECT
   * proxy as the box dials it. Absent = LLM traffic goes direct.
   */
  llmProxy?: LlmProxyRecord;
  createdAt: string; // ISO-8601
  /**
   * When the create finished, agent start included (ISO-8601). `readyAt -
   * createdAt` is the box's boot time (docs/sandbox-benchmark-plan.md, Phase 1).
   * Absent on boxes created before it and on a create that failed.
   */
  readyAt?: string;
}

/**
 * Read a Docker-specific field with fallback to the legacy flat slot.
 * Prefer this over `box.field` directly while the 7.1 migration is in
 * flight — once the flat fields are removed, this collapses to
 * `box.docker?.[key]` and the migration is mechanical.
 */
export function dockerField<K extends keyof DockerBoxFields>(
  box: BoxRecord,
  key: K,
): DockerBoxFields[K] | undefined {
  if (box.docker && box.docker[key] !== undefined) return box.docker[key];
  // Fall back to the flat copy. Container / image are required at the
  // BoxRecord top level so they always exist as flat fields today.
  return (box as unknown as Record<string, unknown>)[key as string] as
    | DockerBoxFields[K]
    | undefined;
}

/**
 * One agent's docker config volume, or undefined when the box has none for it.
 *
 * Prefers the keyed map and falls back to the three legacy named fields, so a
 * box recorded before the map existed keeps answering. Every consumer goes
 * through here: the per-agent `switch` statements this replaced had a `default:`
 * arm returning opencode's volume, which silently handed a fourth agent
 * someone else's credentials store.
 */
export function agentConfigVolume(box: BoxRecord, agent: string): string | undefined {
  const map = dockerField(box, 'agentConfigVolumes');
  const fromMap = map?.[agent];
  if (fromMap !== undefined) return fromMap;
  if (agent === 'claude') return dockerField(box, 'claudeConfigVolume');
  if (agent === 'codex') return dockerField(box, 'codexConfigVolume');
  if (agent === 'opencode') return dockerField(box, 'opencodeConfigVolume');
  return undefined;
}

/** `BoxRecord.llmProxy`. */
export interface LlmProxyRecord {
  mode: 'forward';
  /** `host:port` of the hub's CONNECT proxy, as the box reaches it. */
  upstream: string;
}

export interface StateFile {
  version: 1;
  boxes: BoxRecord[];
}

export type FindBoxResult =
  | { kind: 'ok'; box: BoxRecord }
  | { kind: 'none' }
  | { kind: 'ambiguous'; matches: BoxRecord[] };

/**
 * The agent a box is registered under: the first agent it was created for,
 * else the last one that ran. EVERY registration of an existing box (start,
 * resume, rehydrate, branch sanction) must send this, because the relay hands
 * a `surface: 'service'` agent's units (openclaw's gateway) only to a box whose
 * registration names that agent, and a re-registration without one replaces
 * the entry: the box then looks agentless and its service is never started.
 */
export function primaryAgent(box: {
  agents?: readonly string[];
  lastAgent?: string;
}): string | undefined {
  const first = box.agents?.find((a) => a.length > 0 && a !== 'none');
  return first ?? box.lastAgent;
}

/**
 * The fields every re-registration of an existing box (start, resume, a relay
 * or hub restart's rehydrate, a branch sanction) sends from its record. A
 * registration REPLACES the relay's entry, so a field left out here is lost:
 *  - `agents`: every agent the box runs (claude plus an added openclaw, whose
 *    gateway `agents.list` hands only to a box that names it);
 *  - the repo identity and origin stamp: the MCP history scope, skill
 *    bindings and host-reach routing are keyed by them;
 *  - skills, MCP servers, accounts, the egress proxy and the skip-permissions
 *    flag: the box's create-time choices.
 */
export function registrationFromRecord(
  box: Pick<
    BoxRecord,
    | 'agents'
    | 'lastAgent'
    | 'originUrl'
    | 'repoKey'
    | 'originMachineId'
    | 'originMachineLabel'
    | 'originFolder'
    | 'projectId'
    | 'skills'
    | 'mcp'
    | 'tenant'
    | 'ownerUserId'
    | 'createdByUserId'
    | 'triggeredByUserId'
    | 'accounts'
    | 'llmProxy'
    | 'skipPermissions'
    | 'remoteControl'
  >,
): {
  agent?: string;
  agents?: string[];
  originUrl?: string;
  repoKey?: string;
  originMachineId?: string;
  originMachineLabel?: string;
  originFolder?: string;
  projectId?: string;
  skills?: BoxRecord['skills'];
  mcp?: BoxRecord['mcp'];
  tenant?: TenantScope;
  ownerUserId?: string;
  createdByUserId?: string;
  triggeredByUserId?: string;
  accounts?: Record<string, string>;
  llmProxy?: BoxRecord['llmProxy'];
  skipPermissions?: Record<string, boolean>;
  remoteControl?: Record<string, boolean>;
} {
  const agents = box.agents?.filter((a) => a.length > 0 && a !== 'none') ?? [];
  const agent = primaryAgent(box);
  return {
    ...(agent ? { agent } : {}),
    ...(agents.length > 0 ? { agents } : {}),
    ...(box.originUrl ? { originUrl: box.originUrl } : {}),
    ...(box.repoKey ? { repoKey: box.repoKey } : {}),
    ...(box.originMachineId
      ? {
          originMachineId: box.originMachineId,
          ...(box.originMachineLabel ? { originMachineLabel: box.originMachineLabel } : {}),
          ...(box.originFolder ? { originFolder: box.originFolder } : {}),
        }
      : {}),
    ...(box.projectId ? { projectId: box.projectId } : {}),
    ...(box.skills ? { skills: box.skills } : {}),
    ...(box.mcp ? { mcp: box.mcp } : {}),
    ...(box.tenant ? { tenant: box.tenant } : {}),
    ...ownerStampOf(box),
    ...(box.accounts && Object.keys(box.accounts).length > 0 ? { accounts: box.accounts } : {}),
    ...(box.llmProxy ? { llmProxy: box.llmProxy } : {}),
    ...(box.skipPermissions && Object.keys(box.skipPermissions).length > 0
      ? { skipPermissions: box.skipPermissions }
      : {}),
    ...(box.remoteControl && Object.keys(box.remoteControl).length > 0
      ? { remoteControl: box.remoteControl }
      : {}),
  };
}
