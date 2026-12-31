// DownloadKind's canonical decision home is `@agentbox/core`'s sync/files.ts;
// imported here so DownloadRpcParams below can reference it, re-exported below
// so existing `./types.js` importers stay unchanged.
import type {
  DownloadKind,
  PromptDetail,
  PromptKind as CorePromptKind,
  SkillSelection,
  LlmProxyRecord,
  TenantScope,
} from '@agentbox/core';

export type { SkillSelection };

export const DEFAULT_RELAY_PORT = 8787;
/**
 * In-box relay port — distinct from {@link DEFAULT_RELAY_PORT} so a nested
 * agentbox run (developing agentbox inside a box) can bind its own host
 * relay on 8787 inside the outer box without colliding with the in-box
 * supervisor's relay. ctl always binds this port — as a real `mode: 'box'`
 * relay in cloud sandboxes, or a transparent forwarder to the host relay in
 * docker boxes. Override with `AGENTBOX_BOX_RELAY_PORT`.
 */
export const DEFAULT_BOX_RELAY_PORT = 8788;
export const RELAY_CONTAINER_NAME = 'agentbox-relay';
export const RELAY_NETWORK_NAME = 'agentbox-net';
export const RELAY_IMAGE_REF = 'agentbox/relay:dev';
export const RELAY_EVENT_RING_SIZE = 1000;

export type BoxKind = 'docker' | 'cloud';

export interface BoxRegistration {
  boxId: string;
  token: string;
  name: string;
  /** ISO-8601 time the relay received this registration. */
  registeredAt: string;
  /**
   * Which sandbox backend the box runs on. Drives whether the host relay
   * spawns a `CloudBoxPoller` for it. Absent on legacy registrations →
   * treated as 'docker'.
   */
  kind?: BoxKind;
  /**
   * For `kind === 'cloud'`: which cloud backend the executor must resolve
   * (e.g. 'daytona'). The host action executor lazy-imports
   * `@agentbox/sandbox-{backend}` to drive the in-sandbox channel.
   */
  backend?: string;
  /**
   * For `kind === 'cloud'`: the provider-native sandbox id (e.g. the Hetzner
   * server id). The per-box SSH key material lives on disk keyed by this id
   * (`~/.agentbox/boxes/<sandboxId>/ssh/`), so a PC that adopts a hub-created
   * box (`agentbox hub pull`) writes the downloaded keys under the same id, and
   * a reap can locate the box's custody `boxes/<sandboxId>/` subtree. Absent for
   * providers that mint no keypair (e2b/vercel) and legacy registrations.
   */
  sandboxId?: string;
  /** Docker container name; the relay needs it to `docker pause` an idle box. */
  containerName?: string;
  /** ISO-8601 box-creation time (BoxRecord.createdAt); used as a tie-break in auto-pause ordering. */
  createdAt?: string;
  /**
   * 1-based per-project box index (`agentbox list`'s `N` column). When set,
   * the relay writes status.json under `~/.agentbox/boxes/<id>-<n>-<mnemonic>/`
   * to match the host's `boxDirSegment` helper. Absent for legacy
   * (pre-feature) boxes; absent registrations fall back to `<id>-<mnemonic>`.
   */
  projectIndex?: number;
  /**
   * Container-path → host-worktree-dir mapping the host uses to resolve
   * git.pull/git.push RPCs. Empty when the box has no git repos.
   */
  worktrees?: BoxWorktree[];
  /**
   * Preview URL of the in-sandbox relay's `/bridge/*` surface. Set by cloud
   * registrations; the host's `CloudBoxPoller` long-polls it for status +
   * queued host-only RPCs.
   */
  previewUrl?: string;
  /**
   * Provider-proxy token for `previewUrl` (e.g. Daytona's
   * `x-daytona-preview-token`). The host poller attaches it as a header so
   * Daytona's preview proxy lets the request reach the in-sandbox relay.
   */
  previewToken?: string;
  /**
   * Bearer secret authenticating the host poller to `/bridge/*` on the
   * in-sandbox relay. Distinct from `token` (which the in-box agent sees)
   * so a compromised agent can't impersonate the host.
   */
  bridgeToken?: string;
  /**
   * When true, host-action confirm prompts for this box (git push, cp,
   * gh writes, checkpoint, browser.open) resolve to `y` without a human/orchestrator
   * answering. Set at registration from `box.autoApproveHostActions`. Off by
   * default; every auto-approval still emits a `host-action-auto-approved`
   * relay event so the bypass is auditable.
   */
  autoApproveHostActions?: boolean;
  /**
   * Mirrors `box.autoApproveSafeHostActions` (default true). When not `false`,
   * the SAFE subset of host actions (open PR, PR/review comments,
   * sanctioned-branch push, contained non-secret file copy/download, CI rerun,
   * checkpoint, granted host-tool calls, opening a link on the host browser)
   * auto-resolves without a prompt — each still emits a
   * `host-action-auto-approved` event. Absent → enabled.
   */
  autoApproveSafeHostActions?: boolean;
  /**
   * Which of the hub's library skills this box gets (`--skills`, `--skip-skills`,
   * `--no-skills` at create). Absent = every library skill. Resolved against the
   * library's current versions on each `skills.get`.
   */
  skills?: SkillSelection;
  /**
   * Which of the hub's library MCP servers this box gets (`--mcp`, `--skip-mcp`,
   * `--no-mcp` at create), on top of the MCP bindings. Absent = its bindings alone.
   */
  mcp?: SkillSelection;
  /**
   * The box repo's origin remote URL (any git URL shape). The hosted control
   * plane resolves owner/repo from THIS registered value when leasing a
   * GitHub-App token (never from box-supplied RPC params). Absent for boxes
   * without a git origin.
   */
  originUrl?: string;
  /**
   * Public IP/host of the box's VM for direct-SSH providers (hetzner,
   * digitalocean). Lets a PC adopting this box (`agentbox hub adopt`)
   * reconstruct the `BoxRecord.ssh` target without asking the provider API.
   * Absent for SDK-reached providers (e2b/vercel/daytona) and legacy rows.
   */
  publicHost?: string;
  /**
   * Daytona sandbox class (`container` | `linux-vm`), mirrors
   * `CloudBoxFields.sandboxClass`. A PC adopting the box needs it: exec,
   * pause and attach branch on it, and no SDK call can read it back.
   */
  sandboxClass?: string;
  /** Resolved image/snapshot ref the box booted from (mirrors `CloudBoxFields.image`). */
  image?: string;
  /** In-box WebProxy port (mirrors `CloudBoxFields.webPort`), for `url` reconstruction. */
  webPort?: number;
  /** Agent the box was created for — an `AgentId` → `BoxRecord.lastAgent`. */
  agent?: string;
  /**
   * Every agent the box runs (`BoxRecord.agents`), `agent` first. An agent
   * added to a running box (`agentbox openclaw <box>`) is here, so a
   * re-registration keeps handing it its service units (`agents.list`).
   */
  agents?: string[];
  /**
   * Named LLM account per agent (`BoxRecord.accounts`; llm-accounts Phase 3).
   * Carried so a PC that adopts the box — and the credential fan-out guard —
   * know it does not run on the default login.
   */
  accounts?: Record<string, string>;
  /**
   * The hub egress proxy the box was created with (`BoxRecord.llmProxy`;
   * llm-accounts Phase 7). Carried so a PC that adopts or relaunches the box
   * starts its agent behind the proxy instead of silently direct.
   */
  llmProxy?: LlmProxyRecord;
  /**
   * Per agent, whether it was launched at create with its skip-permissions flag
   * (`BoxRecord.skipPermissions`). Carried so a relaunch from another PC or the
   * hub follows the create-time choice instead of its own config default.
   */
  skipPermissions?: Record<string, boolean>;
  /**
   * Per agent, `true` when it was launched at create with its Remote Control
   * flag (`BoxRecord.remoteControl`), carried for the same reason.
   */
  remoteControl?: Record<string, boolean>;
  /**
   * Custody `projects/<slug>` key of the box's project (owner__repo). Links a
   * registration to its seed material and secrets without re-deriving the slug
   * from `originUrl` on every consumer.
   */
  projectSlug?: string;
  /**
   * The repo key (`repoKey` in `@agentbox/config`) of `originUrl`, computed on
   * the registering machine with its `~/.ssh/config` aliases expanded. The hub
   * never re-derives it from an aliased URL.
   */
  repoKey?: string;
  /**
   * `getMachineId()` of the machine the box's workspace was seeded from. The
   * FIRST registration's stamp is kept: a later re-register from another PC
   * (start, resume) does not move it. Absent for hub-built boxes (their clone
   * is deleted) and for boxes registered before the field existed.
   */
  originMachineId?: string;
  /** Hostname of the origin machine, display only. */
  originMachineLabel?: string;
  /**
   * The folder on the origin machine the box was seeded from (kept with
   * `originMachineId`). The origin serves host paths from it; a worktree's
   * `hostMainRepo` cannot say this for a hub-built box (it is the hub's clone).
   */
  originFolder?: string;
  /**
   * The multi-repo project a hub built the box for (`mr-…`; multi-repo plan
   * §3.5). A hub-built box has no origin folder to join it through. Kept from
   * the first registration, like the origin stamp.
   */
  projectId?: string;
  /**
   * Whose box it is, on a hub with users. Kept from the first registration that
   * names one (`mergeRegistrationOrigin`): only a reassign changes it.
   */
  ownerUserId?: string;
  /** Who asked for the box, on a hub with users. Kept like `ownerUserId`. */
  createdByUserId?: string;
  /** Whose tasks the box was created for, when not the creator's. Kept like `ownerUserId`. */
  triggeredByUserId?: string;
}

export interface BoxWorktree {
  /** Path inside the container (e.g. /workspace, /workspace/app). */
  containerPath: string;
  /**
   * Absolute host path of the main repo whose `.git/` is shared with the
   * container. `git push/fetch` RPCs run with `git -C <hostMainRepo>` — the
   * worktree's working tree lives inside the container's writable layer, but
   * refs/objects are in this shared `.git/`, so push from the main repo dir
   * sees the in-container commits.
   */
  hostMainRepo: string;
  /** Branch the in-container worktree was created on (`agentbox/<box-name>`). */
  branch: string;
  /**
   * Last branch the HOST sanctioned for this box (create-time `branch`, updated
   * by host `agentbox git checkout`/`branch`/`pull <branch>`). The push gate
   * auto-approves only a scratch branch or this value; absent → treated as
   * `branch`.
   */
  sanctionedBranch?: string;
  /**
   * This repo's `origin` (credential-free), registered by the host. The relay
   * pushes, leases, pins the git account and targets gh from it, never from a
   * URL the box sends. Absent on older registrations: the primary then uses
   * the registration's `originUrl`.
   */
  originUrl?: string;
  /** `repoKey` of `originUrl`, computed on the registering machine. */
  repoKey?: string;
  /**
   * Set on every entry of a list that names ALL the box's repos (a cloud box
   * recorded since multi-repo Phase 3). A cloud registration without it is the
   * old single `/workspace` entry, whose nested repos are re-read from the
   * host folder.
   */
  listed?: boolean;
}

export interface RelayEvent {
  /** Monotonic per-relay-process id, useful for `since=` polling. */
  id: number;
  /** Box id that posted the event. */
  boxId: string;
  /** Free-form event type, e.g. 'service-state', 'task-state', 'notify'. */
  type: string;
  /** ISO-8601 timestamp the relay assigned on receipt. */
  receivedAt: string;
  /** ISO-8601 client-supplied timestamp, if any. */
  ts?: string;
  /** Arbitrary JSON payload. */
  payload?: unknown;
}

export interface PostEventBody {
  type: string;
  ts?: string;
  payload?: unknown;
}

export interface PostRpcBody {
  method: string;
  params?: unknown;
}

export interface RegisterBoxBody {
  boxId: string;
  token: string;
  name: string;
  /** Sandbox backend kind. Defaults to 'docker' when absent (legacy). */
  kind?: BoxKind;
  /** For cloud boxes: which backend (e.g. 'daytona'). Drives executor lazy-import. */
  backend?: string;
  /** For cloud boxes: provider-native sandbox id (SSH-key + custody dir key). */
  sandboxId?: string;
  containerName?: string;
  createdAt?: string;
  /**
   * 1-based per-project box index. Optional — additive; older boxes and
   * legacy (pre-feature) records register without it and the status path
   * falls back to `<id>-<mnemonic>`.
   */
  projectIndex?: number;
  worktrees?: BoxWorktree[];
  /** Required when `kind === 'cloud'`: in-sandbox relay's /bridge URL. */
  previewUrl?: string;
  /** When the cloud provider's proxy needs a token (Daytona) — attached as a header. */
  previewToken?: string;
  /** Required when `kind === 'cloud'`: bearer for /bridge/* auth. */
  bridgeToken?: string;
  /**
   * Mirrors `box.autoApproveHostActions`: when true, host-action confirm
   * prompts auto-resolve to `y` (audited via a relay event).
   */
  autoApproveHostActions?: boolean;
  /** Mirrors `box.autoApproveSafeHostActions` (default true; absent → enabled). */
  autoApproveSafeHostActions?: boolean;
  /** Library skill selection (see `BoxRegistration.skills`). */
  skills?: SkillSelection;
  /** Library MCP server selection (see `BoxRegistration.mcp`). */
  mcp?: SkillSelection;
  /**
   * The organization and team a new box registers under; absent = the default.
   * Ignored on a re-register: a box never moves.
   */
  tenant?: TenantScope;
  /** The box repo's origin remote URL (for GitHub-App lease repo resolution). */
  originUrl?: string;
  /** Public VM IP/host for direct-SSH providers (PC adoption). */
  publicHost?: string;
  /** Daytona sandbox class (PC adoption; see `BoxRegistration.sandboxClass`). */
  sandboxClass?: string;
  /** Resolved image/snapshot ref the box booted from. */
  image?: string;
  /** In-box WebProxy port. */
  webPort?: number;
  /** Agent the box was created for. */
  agent?: string;
  /** Every agent the box runs (see `BoxRegistration.agents`). */
  agents?: string[];
  /** Named LLM account per agent (see `BoxRegistration.accounts`). */
  accounts?: Record<string, string>;
  /** The hub egress proxy (see `BoxRegistration.llmProxy`). */
  llmProxy?: LlmProxyRecord;
  /** The create-time skip-permissions choice per agent (see `BoxRegistration.skipPermissions`). */
  skipPermissions?: Record<string, boolean>;
  /** The create-time Remote Control choice per agent (see `BoxRegistration.remoteControl`). */
  remoteControl?: Record<string, boolean>;
  /** Custody `projects/<slug>` key of the box's project. */
  projectSlug?: string;
  /** Alias-expanded repo key, computed by the registering machine. */
  repoKey?: string;
  /** Origin machine id (kept from the first registration). */
  originMachineId?: string;
  /** Origin machine hostname, display only. */
  originMachineLabel?: string;
  /** Folder on the origin machine the box was seeded from. */
  originFolder?: string;
  /** The multi-repo project a hub built the box for (see `BoxRegistration.projectId`). */
  projectId?: string;
  /** See `BoxRegistration.ownerUserId`; read only when the box has no owner yet. */
  ownerUserId?: string;
  createdByUserId?: string;
}

/**
 * A host-only RPC the in-sandbox relay (box mode) parked while waiting for
 * the host poller to drain, execute on the host, and post back a result.
 * Equivalent of an in-flight `/rpc` call queued through the bridge.
 */
export interface HostAction {
  /** Server-generated uuid; the host poller echoes it back in the result. */
  id: string;
  /** Box that initiated the in-sandbox `/rpc`. */
  boxId: string;
  /** Original `/rpc` method (e.g. 'git.push', 'cp.toHost'). */
  method: string;
  /** Original `/rpc` params payload, opaque to the queue. */
  params: unknown;
  /** ISO-8601 enqueue time. */
  createdAt: string;
  /**
   * Host-reach only: custody prefix under which the executing machine should
   * cache what it copies out, so the same request still answers when that
   * machine is offline. Carried beside `params` rather than inside it — the
   * executor hands `params` to the normal RPC path untouched, and the box must
   * never be able to name a custody location.
   */
  cachePrefix?: string;
  /**
   * Host-reach only, set by the hub per delivery: the repo this action is about
   * and the RECEIVING machine's own checkout of it (checkouts registry). The PC
   * resolves host paths against `folder`, never against the box record's
   * workspace path, which may be another machine's folder (or `/workspace`).
   * Absent on an unrouted action (a box from before origin machines existed).
   */
  route?: {
    repoKey?: string;
    folder?: string;
    role?: 'origin' | 'has-repo' | 'owner';
    box?: {
      name: string;
      backend?: string;
      originMachineId?: string;
      autoApproveSafeHostActions?: boolean;
      agent?: string;
      agents?: string[];
    };
  };
}

export interface HostActionResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

/** Response shape for `GET /bridge/poll`. */
export interface BridgePollResponse {
  /** Newly-queued host actions the poller hasn't drained yet. */
  actions: HostAction[];
  /** Events appended since `?since=<id>`. */
  events: RelayEvent[];
  /** Latest box-status snapshot, when one has been pushed. */
  status: unknown | null;
  /** Highest event id seen — the poller's next `?since=`. */
  cursor: number;
}

/** Body of `POST /bridge/action-result`. */
export interface BridgeActionResultBody {
  id: string;
  exitCode: number;
  stdout: string;
  stderr: string;
  /**
   * Host-reach only: which polling process is answering. The control box drops a
   * result from a machine that no longer owns the action, so a previous owner
   * still finishing after a re-offer cannot settle the box's request.
   */
  poller?: string;
}

// GitRpcParams's canonical wire-type home is `@agentbox/core`'s sync/git-refs.ts
// (shared with the in-box ctl); re-exported here so `./types.js` importers stay unchanged.
export type { GitRpcParams } from '@agentbox/core';

export interface GitRpcResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export interface CheckpointRpcParams {
  /** Checkpoint name; defaults host-side to `<box-name>-<next>`. */
  name?: string;
  /** Flatten lower+upper into one tree instead of a layered delta. */
  merged?: boolean;
  /** Mark the new checkpoint as the project default. */
  setDefault?: boolean;
  /**
   * If a checkpoint with the same name exists, rm it (manifest + image)
   * before capturing. Makes the call safe to retry — useful when the
   * agent's harness lost the previous invocation's stdout and can't tell
   * whether it succeeded.
   */
  replace?: boolean;
}

/**
 * Host-action prompt UX is a y/N confirmation in the host wrapper's footer.
 * `select` / `text` exist because {@link PromptRequest} — the create-time
 * prompt schema every front-end renders — shares this union; no host-action
 * gate emits them today. A wrapper that meets a kind it cannot render falls
 * back to the confirm shape, so an older box against a newer relay degrades
 * rather than breaks (and vice-versa).
 */
export type PromptKind = CorePromptKind;

export interface PromptContext {
  /** Short label, e.g. "git push" or "cp toHost: /workspace/x -> ~/dl/x". */
  command?: string;
  /** Container path of the calling cwd, when known. */
  cwd?: string;
  /** Full argv; wrapper truncates for the footer. */
  argv?: string[];
}

/**
 * The shape pushed over SSE on `event: prompt-ask`. Also the shape the
 * relay-internal `askPrompt()` helper produces. Not a /rpc method — the
 * relay generates these itself when it is about to take a host-side
 * action; the in-box ctl never asks for prompts directly.
 */
export interface PromptAskEvent {
  /** Relay-generated UUIDv4 (the wrapper echoes it back in the answer). */
  id: string;
  kind: PromptKind;
  /** Primary question; wrapper truncates to footer width. */
  message: string;
  /** Optional second-line context; wrapper may show or skip. */
  detail?: string;
  /** Default when the user just hits Enter; default 'n' so y/N is the safe shape. */
  defaultAnswer?: 'y' | 'n';
  context?: PromptContext;
  /**
   * `kind: 'open-link'` only: the http(s) URL to open. The client that claims
   * the prompt opens THIS on its own machine and answers with
   * `openedByClient: true`; the relay opens it host-side only for a plain `y`
   * (an older client that rendered a confirm).
   */
  url?: string;
  /**
   * `kind: 'open-link'` only: no human needed — the host already decided this
   * link may open (safe subset + rate budget), so a client that can open a URL
   * should claim it and open it straight away instead of showing a card. Absent
   * means a human has to act (over budget, or strict mode).
   */
  autoOpen?: boolean;
  /**
   * `kind: 'open-link'` only: where the link may open. Present (and then always
   * `['host', 'box']`) when the box has a desktop of its own a browser can open
   * on (a vz-macos / vz-omarchy screen, an Xvnc box with VNC on); absent means
   * the human's machine is the only choice, which is the pre-choice behavior.
   * Answer `openIn: 'box'` to open it in the box. See docs/plans/box-links-plan.md.
   */
  targets?: OpenLinkTarget[];
  /**
   * `kind: 'open-link'` only, with {@link targets}: the pick `box.openLinksIn`
   * makes when nobody chooses. A surface draws it as the primary button.
   */
  preferredTarget?: OpenLinkTarget;
  /**
   * `kind: 'open-link'` only: the link is an authorize URL whose `redirect_uri`
   * is the box's own loopback (a CLI login). Absent for any other link.
   */
  callback?: OpenLinkCallback;
  /**
   * Structured content a client MAY render richly (a file table, a credential
   * card) instead of the flat `detail` line. Shared with the create-time prompt
   * schema so the hub web and the tray need ONE renderer for both surfaces. No
   * host-action gate sets it yet; a client that meets an unknown variant renders
   * its `summary`.
   */
  richDetail?: PromptDetail;
}

/** Body of `POST /admin/prompts/answer`. */
export interface PromptAnswerBody {
  id: string;
  answer: 'y' | 'n';
  /** Set when the user dismissed the prompt (Esc / Ctrl-c); treated as 'n'. */
  cancelled?: boolean;
  /**
   * `kind: 'open-link'` only: "I already opened this URL on my own machine."
   * Suppresses the relay's host-side fallback opener — without it a `y` opens
   * the link on whatever machine the relay runs on, which is the control box
   * rather than the human's laptop on a remote hub.
   */
  openedByClient?: boolean;
  /**
   * `kind: 'open-link'` only, with `answer: 'y'`: where the human chose to open
   * it. `box` makes the relay launch the box's own desktop browser (the client
   * opens nothing); absent or `host` is the classic open-on-this-machine.
   */
  openIn?: OpenLinkTarget;
}

/** Where an `open-link` offer opens: the human's machine, or the box's own desktop. */
export type OpenLinkTarget = 'host' | 'box';

/**
 * The loopback callback an `open-link` URL redirects to, and whether opening it
 * on the human's machine will work.
 */
export interface OpenLinkCallback {
  /** The box port the redirect names (`http://localhost:<port><path>`). */
  port: number;
  path: string;
  /**
   * True when the hub listens on its own `127.0.0.1:<port>` and carries the
   * callback into the box, so "open here" completes the login. False when it
   * could not (see {@link reason}): "open here" then strands the redirect, and a
   * surface should steer to the box or say so.
   */
  forwarded: boolean;
  /**
   * Why it is not forwarded: `port-in-use` (something on this machine already
   * has the port), `remote-hub` (the hub is a control box, not the machine the
   * browser runs on), `unsupported` (this provider cannot carry a box port yet),
   * `failed` (the listener could not start for another reason).
   */
  reason?: 'port-in-use' | 'remote-hub' | 'unsupported' | 'failed';
}

/**
 * Notice kinds. `checkpoint` is the first — a box is transiently frozen
 * while a checkpoint is captured (`docker commit` pauses the container).
 * Kept open-ended like {@link PromptKind} so an older wrapper degrades
 * gracefully (renders the message) when a newer relay sends a new kind.
 */
export type NoticeKind = 'checkpoint';

/**
 * The shape pushed over SSE on `event: notice-set`. Unlike a prompt, a
 * notice is purely informational — there is no answer and the box's RPC
 * is not blocked on it. The host wrapper renders it as an animated footer
 * line so the user knows the box is busy, not stuck. Cleared by a
 * `notice-clear` event carrying `{ id }`.
 */
export interface BoxNoticeEvent {
  /** Relay-generated UUIDv4. */
  id: string;
  kind: NoticeKind;
  /** Warning text; the wrapper truncates to footer width. */
  message: string;
}

/** Body of `POST /admin/notices/set`; the response is `{ id }`. */
export interface SetNoticeBody {
  boxId: string;
  kind: NoticeKind;
  message: string;
  /** Auto-expiry backstop in ms; defaults relay-side. */
  ttlMs?: number;
}

/** Body of `POST /admin/notices/clear`. */
export interface ClearNoticeBody {
  boxId: string;
  id: string;
}

export interface CpRpcParams {
  /**
   * Source path(s): box paths for `cp.toHost`, host paths for `cp.fromHost`.
   * The host CLI side is what carries the `<box>:` prefix when re-shelled.
   */
  sources?: string[];
  /** Destination path: host path for `cp.toHost`, box path for `cp.fromHost`. */
  dest?: string;
  /**
   * Legacy single-source wire shape (older in-box `agentbox-ctl` baked into a
   * box image before multi-source support). The relay normalizes these into
   * `sources`/`dest`. `boxPath` is the container path; `hostPath` the host path
   * (dst for toHost, src for fromHost).
   */
  boxPath?: string;
  hostPath?: string;
  /** Defaults true; relay always uses `docker exec tar` (recursive). */
  recursive?: boolean;
  /** tar glob patterns / bare dir names to exclude, forwarded to `agentbox cp --exclude`. */
  exclude?: string[];
  /** false → forward `--no-default-excludes` (keep heavy dirs the host CLI drops). */
  defaultExcludes?: boolean;
  /** true → forward `--yes` (copy past the host's size limit). */
  yes?: boolean;
}

export interface BrowserOpenRpcParams {
  /** Absolute http(s) URL to open in the host's default browser. */
  url: string;
}

/**
 * The relay's 200 for `browser.open`. `routed: true` means the relay now owns
 * where the link opens (the human's machine, the box's own screen, or a choice
 * of the two, per `box.openLinksIn`), so the box must not also open it itself.
 * Absent (an older relay, or one that mirrors nothing): the box opens it in its
 * own browser as it always did.
 */
export interface BrowserOpenRpcResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  routed?: boolean;
}

export type { DownloadKind };

export interface DownloadRpcParams {
  kind: DownloadKind;
  /**
   * Host destination override. Reserved — the v1 relay ignores it and uses
   * the host CLI's defaults (`box.workspacePath`, or `~/.claude`). Kept in
   * the wire so a later upgrade can land without bumping the type.
   */
  hostPath?: string;
  /** Reserved for per-kind flags (e.g. workspace: includeNodeModules). */
  options?: Record<string, unknown>;
}

/**
 * Header the host poller sends its bridge token in (lowercase, as Node reports
 * request headers). A Daytona v2 preview proxy strips `Authorization: Bearer`
 * before the request reaches the box, so the bearer alone never arrives there.
 */
export const BRIDGE_TOKEN_HEADER = 'x-agentbox-bridge-token';
