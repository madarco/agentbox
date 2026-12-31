import { loginClearOf } from './login-clear.js';
import {
  recordBoxGhResult,
  recordBoxGitPush,
  recordBoxPushed,
  type BoxPushNotice,
} from './timeline-hooks.js';
import { parsePushedTips, pushedRef, readRefTip } from './workspaces/push-stat.js';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import {
  boxCarriedHostPaths,
  boxWorkspacePath,
  executeCloudAction,
  isUndeliverable,
  refreshCloudPreviewUrl,
  resolveHostPath,
} from './host-actions.js';
import { canAutoApproveTransfer, downloadApprovalDetail } from './safe-transfer.js';
import { defaultBoxLinkOps } from './box-link-ops.js';
import { offerBrowserOpen, type BoxLinkOps } from './open-link.js';
import { HostActionQueue } from './host-action-queue.js';
import { HostReachQueue, type HostReachTried, type HostReachUnreachable } from './host-reach.js';
import { hostReachRouteFor } from './checkouts/route.js';
import { listCheckouts } from './checkouts/store.js';
import { cpCachePrefixes } from './cp-cache.js';
import { describeCpCacheEntries, lookupCpCache, serveCpFromCache } from './cp-cache-serve.js';
import { cpOutboxPrefix, listCpOutbox, parkCpOutbox, removeCpOutboxItem } from './cp-outbox.js';
import { HubNotifier } from './hub-notifier.js';
import { BoxNotices } from './notices.js';
import { boxOwner, parseTenant, tenantOfBox } from './box-tenant.js';
import { scopedStore } from './store/scoped-store.js';
import {
  buildAgentDescriptors,
  isValidLlmProxyUpstream,
  readAccounts,
} from '@agentbox/sandbox-core';
import { registrationAgents } from './registration-to-record.js';
import { mergeRegistrationOrigin } from './registration-origin.js';
import {
  isScratchBranch,
  landRefspec,
  parseDownloadKind,
  pushDestructiveReason,
  resolveLandDest,
  resolveRemote,
  sanitizeGitArgs,
  upstreamRef,
  accountIdProblem,
  realGit,
  namedAccounts,
  ALL_ORGANIZATIONS,
  DEFAULT_ORGANIZATION_ID,
  accountOwnedBy,
  custodyStoragePath,
  DEFAULT_ACCOUNT_ID,
  findAccount,
  isDefaultAccount,
  type CustodySlotScope,
  type TenantFilter,
  type TenantScope,
} from '@agentbox/core';
import {
  checkoutGuards,
  ghDestructiveTarget,
  ghRunContext,
  ghVerbArgv,
  injectPrCreateHead,
  PR_CREATE_NO_HEAD_REFUSAL,
  refusePrFillWithoutCheckout,
  prCreateNeedsHead,
  refuseBlockedGhCall,
  refuseForeignGhHost,
  refuseCheckoutByDefault,
  refuseGhApiInput,
  resolveGhTarget,
  runHostGh,
  type GhExecRpcParams,
} from './gh.js';
import { boxRemoteRefusal, isPlainBranchArg } from './git-argv.js';
import { hubGitEnv, isGitHubCredentialError } from './github-credentials.js';
import { decideHostInitiatedPush, hashRpcParams, HostInitiatedTokens } from './host-initiated.js';
import { GitHubAppLeaser, loadGitHubAppConfig, type GitHubAppConfig } from './github-app.js';
import { leaseTokenResult } from './lease.js';
import { gateApproval, type GateDeps, type PromptMode } from './permission.js';
import {
  hostRepoUnavailableReason,
  foreignRepoRefusal,
  noWorktreeMessage,
  resolveGitTarget,
  registeredOriginUrl,
  resolveProjectWorktree,
  sanitizeWorktrees,
  isMultiRepo,
  worktreeLabel,
  type GitTarget,
} from './worktree.js';
import { parseFetchFlags } from './fetch-bundle.js';
import {
  adminGateAllows,
  isLocalRequest,
  timingSafeEqualStr,
  type RelayDeviceAuth,
} from './admin-gate.js';
import {
  handleCustodyBlobRequest,
  handleCustodyRequest,
  isCustodyBlobPath,
} from './custody/routes.js';
import { handleRemoteBoxesRequest, isRemoteBoxesPath } from './remote-boxes.js';
import { readCreateJobLog } from './job-log-tail.js';
import { handleStoreRpcRequest, isStoreRpcPath } from './store/store-rpc-routes.js';
import { parseSkillSelection, runSkillsRpc, skillContextForRegistration } from './skills-rpc.js';
import { isMcpLibraryMethod, parseMcpSelection, runMcpLibraryRpc } from './mcp-servers-rpc.js';
import type { CustodyStore } from './custody/store.js';
import {
  custodySlugCandidates,
  isValidToolName,
  loadGrantedTools,
  resolveProjectToolsFile,
  stripRepoUrlCredentials,
  getMachineLabel,
  tryGetMachineId,
  writeToolGrant,
} from '@agentbox/config';
import { PcMcpHost } from './pc-mcp.js';
import { MCP_PC_CLOSE_METHOD, mcpPcHandler } from './mcp-pc-route.js';
import {
  argvIsExplicitlyAllowed,
  refuseCredentialArgv,
  refuseDeniedArgv,
  refuseIfGhDisabled,
  renderToolList,
  renderToolListJson,
  hostToolInstalled,
  resolveToolGrant,
  runGrantedTool,
  toolRequestsEnabled,
  type ToolRequestRpcParams,
} from './host-tools.js';
import {
  askPrompt,
  isPromptAnswerBody,
  PendingPrompts,
  PromptSubscribers,
  type PromptResolution,
} from './prompts.js';
import { randomUUID } from 'node:crypto';
import { BoxRegistry, EventBuffer } from './registry.js';
import {
  CREDENTIALS_UPDATED_EVENT,
  CredentialsFanout,
  registrationBoxAccount,
  type CredentialCustodyWriter,
} from './credentials-fanout.js';
import {
  CREDENTIALS_ALIVE_EVENT,
  CREDENTIALS_DEAD_EVENT,
  handleCredentialsDead,
} from './credentials-dead.js';
import type {
  HistoryIngestSink,
  HistoryMemorySink,
  LlmProxyRecord,
  McpBoxHandler,
  McpProxyHandler,
  McpCallAudit,
  McpBoxScope,
  McpBoxSkills,
} from '@agentbox/core';
import { HistoryRelay } from './history/history-relay.js';
import { runHistoryRpc } from './history/rpc.js';
import { askMcpApproval, runMcpRpc } from './mcp-rpc.js';
import { MemoryRelay } from './history/memory-relay.js';
import {
  BoxStatusStore,
  isValidBoxStatus,
  normalizeBoxStatus,
  type BoxStatusSnapshot,
} from './status-store.js';
import { MemoryStore } from './store/memory-store.js';
import { WriteThroughStore } from './store/write-through-store.js';
import type { Store } from './store/store.js';
import { BRIDGE_TOKEN_HEADER, DEFAULT_BOX_RELAY_PORT } from './types.js';
import { buildCpArgv, cpFlags, normalizeCpParams, type CpMethod } from './cp-rpc.js';
import type {
  BoxRegistration,
  BoxWorktree,
  PromptAskEvent,
  BridgeActionResultBody,
  BridgePollResponse,
  BrowserOpenRpcParams,
  BrowserOpenRpcResult,
  CheckpointRpcParams,
  ClearNoticeBody,
  CpRpcParams,
  DownloadKind,
  DownloadRpcParams,
  GitRpcParams,
  GitRpcResult,
  HostAction,
  HostActionResult,
  PostEventBody,
  PostRpcBody,
  PromptAnswerBody,
  RegisterBoxBody,
  RelayEvent,
  SetNoticeBody,
} from './types.js';

export type RelayMode = 'host' | 'box';

export interface RelayServerOptions {
  port: number;
  /** Bind address; defaults to '0.0.0.0' so containers can reach the relay across the local docker network OR the Daytona preview proxy can hit the in-sandbox box-mode relay. */
  host?: string;
  logger?: (line: string) => void;
  /**
   * 'host' (default): host relay process; executes host-only RPCs locally
   * via `spawn` and serves `/admin/*` to the CLI / wrapper.
   * 'box': in-sandbox relay; host-only RPCs enqueue on a `HostActionQueue`
   * for the host poller to drain via `/bridge/*`.
   */
  mode?: RelayMode;
  /**
   * Required when `mode === 'box'`: bearer for the box-only `/bridge/*`
   * routes. Distinct from per-box `BoxRegistration.token` so a compromised
   * in-box agent cannot impersonate the host poller.
   */
  bridgeToken?: string;
  /**
   * Persisted-state backend. Defaults to an in-memory store wrapping the
   * relay's historical in-memory structures (the laptop relay + tests). A
   * hosted control plane injects a Postgres-backed store; a federated laptop
   * relay injects a RemoteStore. See `./store/store.ts`.
   */
  store?: Store;
  /**
   * How host-action approvals are obtained. Defaults to 'block' (the
   * long-lived laptop relay blocks on a human). The stateless hosted plane
   * uses 'poll' via its own handler, not this server. See `./permission.ts`.
   */
  promptMode?: PromptMode;
  /**
   * GitHub App config for `git.lease-token` (the hosted plane mints repo-scoped
   * installation tokens and leases them to boxes). Defaults to
   * {@link loadGitHubAppConfig} (`GITHUB_APP_ID` + `GITHUB_APP_PRIVATE_KEY`).
   * Null/absent → `git.lease-token` returns a clear "not configured" error.
   */
  githubApp?: GitHubAppConfig | null;
  /**
   * Custody store (agent creds / project secrets / box SSH keys). Absent → the
   * `/admin/custody/*` routes are not served here. The control box (hetzner
   * profile) wires an {@link FsCustodyStore}. See `./custody/routes.ts`.
   */
  custody?: CustodyStore | null;
  /**
   * Per-request body cap for custody PUTs (`relay.custodyMaxBodyBytes`).
   * Defaults to 32 MiB — big enough for a project's untracked-files seed tar,
   * and scoped to custody so the 1 MiB control-plane cap still governs every
   * other route.
   */
  custodyMaxBodyBytes?: number;
  /**
   * Cap for the streaming blob surface (`relay.custodyMaxBlobBytes`). Defaults
   * to 100 MiB to match `box.cpMaxBytes`, so a `carry:` entry the CLI accepted
   * at resolve time can actually be stored — the two caps disagreeing is what
   * let an approved 25.7 MiB file be promised to the user and then dropped.
   * Enforced mid-stream, so an over-cap body is cut off rather than landed.
   */
  custodyMaxBlobBytes?: number;
  /**
   * `skills.maxSkillBytes` of this hub: sizes the one host-reach result that
   * carries files, a `pcskills.export` (a skill's tarball, base64). Every other
   * result keeps the default body cap.
   */
  pcSkillsMaxBytes?: number;
  /**
   * Admin bearer that gates `/admin/custody/*` (the ONLY proof accepted — the
   * loopback bypass that covers the other `/admin/*` routes does not apply to
   * custody, since a control box behind Caddy makes every request look
   * loopback). Required for custody to serve; other admin routes are unaffected.
   */
  adminToken?: string;
  /**
   * Enrolled devices (the hub's password profile). A verified device token is
   * accepted everywhere the shared admin token is — host-reach, custody, the
   * store RPC, the create queue: in Stage 1 every device is the one owner's PC,
   * and what the token buys over the shared secret is that it is per PC and
   * revocable. Ignored when no admin token is configured.
   */
  deviceAuth?: RelayDeviceAuth;
  /**
   * A hub with users: `/admin/custody` files each person's agent logins in
   * their own slot (`custody-slots.ts` in core). A device reads and writes its
   * owner's; the shared admin token, and a device with no owner, the first
   * owner's (the person the old shared login was given to). Absent: paths are
   * stored as named.
   */
  custodySlots?: { firstOwner(): Promise<string | null> };
  /**
   * A box marked to lose an agent login (`login-clear.ts`) posted one, so it is
   * running: the hub deletes it now. Absent: the mark only refuses the post.
   */
  onPendingLoginClear?: (boxId: string, agent: string) => void;
  /**
   * True on a control box (the hub's password profile). Turns on the
   * `/admin/hostreach/*` surface and makes host actions that need the user's
   * own filesystem — `cp.*` — park for that machine instead of running here.
   *
   * They cannot run here: a control box's record of a box it created points at
   * the create job's temp clone, which the worker deletes, so executing locally
   * spawns the CLI with a cwd that no longer exists. Even when it does exist,
   * it is the wrong machine's files. See `docs/plans/box-cp-host-reach-plan.md`.
   */
  controlPlane?: boolean;
  /**
   * How long a parked host action waits for the user's machine before the
   * control box gives up on it (`relay.hostReachTimeoutMs`). Only meaningful
   * with `controlPlane`.
   */
  hostReachTimeoutMs?: number;
  /**
   * Optional delegate for requests that matched no relay route (e.g. Next's
   * `getRequestHandler()`). Invoked at the top-level 404 fallthrough, so every
   * relay route still matches first and the UI can never shadow `/admin`,
   * `/rpc`, etc. Lets the hub serve Next on the relay's own port.
   */
  uiHandler?: (req: IncomingMessage, res: ServerResponse) => void;
  /**
   * The hub's session-history ingest (docs/agent-history-plan.md). Present ⇒
   * this relay ships docker boxes' transcripts and accepts in-box shippers'
   * `history.*` RPCs; absent (a relay with no hub) ⇒ both answer `disabled`.
   */
  history?: HistoryIngestSink;
  /**
   * The hub's agent-memory store (docs/agent-history-plan.md, Phase 4). Absent
   * ⇒ `history.memory.seed` still answers with this machine's host copy, and
   * `history.memory.put` answers `disabled`.
   */
  memory?: HistoryMemorySink;
  /**
   * The hub's MCP server (docs/agent-history-plan.md, Phase 6). Present ⇒ a
   * box's `agentbox-ctl mcp` reaches it through `mcp.message`, scoped to the
   * box; absent (a relay with no hub) ⇒ every request answers a JSON-RPC error.
   */
  mcp?: McpBoxHandler;
  /**
   * The hub's upstream client for library servers in `hub` placement
   * (docs/mcp-servers-plan.md, Phase 2). Absent ⇒ `mcp.message` for such a
   * server answers a JSON-RPC error naming it.
   */
  mcpUpstream?: McpProxyHandler;
  /**
   * Record a `pc` server's tool call (decided and audited where it ran) where
   * the hub keeps its MCP call log. Absent: only the box's `mcp-call` event.
   */
  mcpAudit?: (scope: Pick<McpBoxScope, 'boxId' | 'boxName' | 'tenant'>, rec: McpCallAudit) => void;
  /**
   * Called with every `box-status` snapshot this relay stores (a box's direct
   * post and the cloud poller's), after it is normalized. The hub's perf store
   * folds the snapshot's `resources` sample (docs/sandbox-benchmark-plan.md,
   * Phase 2). Must not throw or block: it runs on the 15 s heartbeat path.
   */
  onBoxStatus?: (boxId: string, snapshot: BoxStatusSnapshot, tenant: TenantScope) => void;
  /**
   * Box-side link targets: open a box's link in its own desktop browser, and
   * carry a login's loopback callback into the box. Injected by the hub, which
   * owns the providers; absent, a link opens on this machine only.
   */
  boxLinks?: BoxLinkOps;
}

export interface RelayServerHandle {
  server: Server;
  /** The persisted-state backend the handlers use (memory by default). */
  store: Store;
  registry: BoxRegistry;
  events: EventBuffer;
  statusStore: BoxStatusStore;
  prompts: PendingPrompts;
  subscribers: PromptSubscribers;
  notices: BoxNotices;
  /** Fan-out for the embedded hub UI's SSE route (pending-approval changes). */
  hubNotifier: HubNotifier;
  /** The custody store, when wired (control box). Used by the hub backend's reap. */
  custody?: CustodyStore | null;
  /** Present only in `mode === 'box'`: the parking lot for host-only RPCs. */
  hostActions?: HostActionQueue;
  /**
   * Present only on a control box (`controlPlane`): the parking lot for actions
   * that need the user's own machine, drained by that machine's relay over
   * `/admin/hostreach/*`.
   */
  hostReach?: HostReachQueue;
  /** The library MCP servers this machine runs for boxes (`pc` placement); absent on a control box. */
  pcMcp?: PcMcpHost;
  url: string;
  /**
   * Wire a "kick the queue scheduler now" callback. Called by
   * `POST /admin/queue/enqueue` so a freshly-submitted background job doesn't
   * wait up to one tick for the relay to notice the new manifest.
   * No-op until set; the queue still picks the job up via the periodic tick.
   */
  setQueuePoke: (fn: () => void) => void;
  /**
   * Kick the queue scheduler in-process (same effect as `POST
   * /admin/queue/enqueue`, without a loopback round-trip). Used by the embedded
   * hub after it enqueues a create job via `enqueueQueueJob`. No-op until
   * `setQueuePoke` has wired the scheduler.
   */
  pokeQueue: () => void;
  /**
   * Stop the host-mode `CloudBoxPoller` for one box. The keepalive loop calls
   * this after it idle-pauses a box, because on a backend whose paused
   * sandboxes auto-resume on inbound traffic (e2b) the poller would otherwise
   * wake the box on its next long-poll. A no-op when no poller is running for
   * that box; a later `/admin/register-box` starts a fresh one.
   */
  stopCloudPoller: (boxId: string) => Promise<void>;
  /** Session-history shipping, when this relay has a hub sink. */
  history?: HistoryRelay;
  /**
   * The host-mode credential fan-out (null in box mode). The hub's renew joins
   * its per-(agent, account) chain so a renew and a refresh never push at once.
   */
  credentialsFanout?: CredentialsFanout | null;
  close: () => Promise<void>;
}

/** How long a revoked device's unanswered request may still answer (see `closeRevoked`). */
export const REVOKED_ANSWER_GRACE_MS = 2_000;

/** Event type whose payload is a durable BoxStatus snapshot (persisted, not ringed). */
const BOX_STATUS_EVENT = 'box-status';

const MAX_BODY_BYTES = 1024 * 1024; // 1 MiB hard cap; relay is for control-plane traffic, not payloads.
/**
 * Per-request cap for custody PUTs only. Custody carries project seed material
 * (an untracked-files tarball) as base64 JSON, which the 1 MiB control-plane cap
 * is far too small for — but raising {@link MAX_BODY_BYTES} would hand the same
 * budget to `/rpc` and `/events`, which have no business with payloads. Override
 * with `relay.custodyMaxBodyBytes`.
 */
const DEFAULT_CUSTODY_MAX_BODY_BYTES = 32 * 1024 * 1024; // 32 MiB
/** `skills.maxSkillBytes`'s default. */
const DEFAULT_PC_SKILLS_MAX_BYTES = 50 * 1024 * 1024;

/** Matches `box.cpMaxBytes` — see the `custodyMaxBlobBytes` option doc. */
const DEFAULT_CUSTODY_MAX_BLOB_BYTES = 100 * 1024 * 1024; // 100 MiB
const GIT_RPC_TIMEOUT_MS = 120_000; // git push/pull can be slow on big repos.
const CHECKPOINT_RPC_TIMEOUT_MS = 600_000; // capturing node_modules/build trees can be slow.
const DOWNLOAD_RPC_TIMEOUT_MS = 600_000; // claude/workspace pulls over rsync can take minutes.
const CP_RPC_TIMEOUT_MS = 300_000; // single-file/dir cp; tar pipe through docker exec.
const SSE_HEARTBEAT_MS = 15_000; // every 15s; wrapper reconnects if it sees no traffic for ~30s.
/** The `/admin/*` routes a device of a non-default organization may call. */
const TENANT_DEVICE_ROUTES: ReadonlySet<string> = new Set([
  'POST /admin/register-box',
  'POST /admin/forget-box',
  'POST /admin/stop-poller',
  'GET /admin/box-status',
  'GET /admin/events',
  'GET /admin/registry',
  'GET /admin/prompts',
  'GET /admin/prompts/stream',
  'POST /admin/prompts/answer',
]);

/** Default hold for an idle `/admin/hostreach/poll` — under Caddy's 30s idle default. */
const DEFAULT_HOSTREACH_WAIT_MS = 25_000;
/** Ceiling for a client-requested hold, for the same proxy reason. */
const MAX_HOSTREACH_WAIT_MS = 60_000;

function send(
  res: ServerResponse,
  status: number,
  body: unknown,
  contentType: string = 'application/json',
): void {
  const text = body == null ? '' : typeof body === 'string' ? body : JSON.stringify(body);
  res.statusCode = status;
  if (text.length > 0) {
    res.setHeader('Content-Type', contentType);
    res.setHeader('Content-Length', Buffer.byteLength(text).toString());
    res.end(text);
  } else {
    res.end();
  }
}

async function readJsonBody<T>(
  req: IncomingMessage,
  maxBytes: number = MAX_BODY_BYTES,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let total = 0;
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error('request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      if (text.length === 0) {
        resolve({} as T);
        return;
      }
      try {
        resolve(JSON.parse(text) as T);
      } catch (err) {
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
    req.on('error', reject);
  });
}

async function readRawBody(
  req: IncomingMessage,
  maxBytes: number = MAX_BODY_BYTES,
): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    let total = 0;
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error('request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

/**
 * Which device a host-reach poller runs on: the verified device of its token, or
 * — for a caller holding the shared admin token, who is trusted anyway — the
 * machine id it names in `X-Agentbox-Device`.
 */
function hostReachDeviceId(
  req: IncomingMessage,
  verified: { id: string } | null,
): string | undefined {
  if (verified) return verified.id;
  const claimed = req.headers['x-agentbox-device'];
  const v = typeof claimed === 'string' ? claimed.trim() : '';
  return /^[A-Za-z0-9-]{8,64}$/.test(v) ? v : undefined;
}

/**
 * The host poller's bridge token: its own header first, then the bearer. A
 * Daytona v2 preview proxy reads `Authorization: Bearer` as a Daytona access
 * token and strips it before the request reaches the box, so on Daytona the
 * bearer never arrives (every poll was "invalid bridge token").
 */
function bridgeTokenOf(req: IncomingMessage): string {
  const raw = req.headers[BRIDGE_TOKEN_HEADER];
  if (typeof raw === 'string' && raw.trim().length > 0) return raw.trim();
  return bearerToken(req);
}

function bearerToken(req: IncomingMessage): string {
  const raw = req.headers.authorization;
  if (typeof raw !== 'string') return '';
  const m = /^Bearer\s+(.+)$/i.exec(raw.trim());
  return m ? m[1]!.trim() : '';
}

/**
 * Build the relay HTTP server. Routes:
 *   POST /events                — bearer auth (box token), appends to ring buffer.
 *   POST /rpc                   — bearer auth; dispatches git.push/fetch, cp.*, download.*, checkpoint.create on the host.
 *   POST /admin/register-box    — local only.
 *   POST /admin/forget-box      — local only.
 *   POST /admin/stop-poller     — local only; stops one box's CloudBoxPoller, keeps the registration.
 *   GET  /admin/box-status      — local only; query `box`; latest snapshot.
 *   GET  /admin/events          — local only; query `box`, `since`.
 *   GET  /admin/registry        — local only; list registered boxes (token redacted).
 *   GET  /admin/prompts         — local only; query `boxId`; one-shot list of pending host-action approvals.
 *   GET  /admin/prompts/stream  — local only; SSE; pushes prompt-ask/prompt-resolved/notice-set/notice-clear/ping events.
 *   POST /admin/prompts/answer  — local only; resolves a pending prompt by id.
 *   POST /admin/host-initiated/mint — local only; mints a one-time token scoped to (boxId, method).
 *   POST /admin/notices/set     — local only; sets an informational box notice (returns {id}).
 *   POST /admin/notices/clear   — local only; clears a box notice by id.
 *   GET  /healthz               — liveness + capability probe (no auth); reports {pid, cliEntry}.
 */
export function createRelayServer(opts: RelayServerOptions): RelayServerHandle {
  const log = opts.logger ?? (() => {});
  const notifyBoxStatus = (
    boxId: string,
    snapshot: BoxStatusSnapshot,
    tenant: TenantScope,
  ): void => {
    try {
      opts.onBoxStatus?.(boxId, snapshot, tenant);
    } catch (e) {
      log(`box-status hook failed box=${boxId}: ${e instanceof Error ? e.message : String(e)}`);
    }
  };
  const registry = new BoxRegistry();
  const historyRelay =
    opts.history && (opts.mode ?? 'host') !== 'box'
      ? new HistoryRelay({
          sink: opts.history,
          // History ships from every box the relay holds, whichever organization.
          listBoxes: () => store.listBoxes(ALL_ORGANIZATIONS),
          tenantOf: (boxId) => tenantOfBox(store, boxId),
          log,
        })
      : null;
  historyRelay?.start();
  const memoryRelay =
    (opts.mode ?? 'host') !== 'box'
      ? new MemoryRelay({
          ...(opts.memory ? { sink: opts.memory } : {}),
          ...(historyRelay ? { redact: (b: Uint8Array) => historyRelay.redact(b) } : {}),
          tenantOf: (boxId) => tenantOfBox(store, boxId),
          log,
        })
      : null;
  const historyRpc = (reg: BoxRegistration) => (method: string, params: unknown) =>
    runHistoryRpc(historyRelay, memoryRelay, reg, method, params);
  const mcpIdentity = (reg: BoxRegistration): Pick<McpBoxScope, 'repoKey' | 'origin'> =>
    memoryRelay
      ? memoryRelay.boxIdentity(reg)
      : { repoKey: null, origin: { boxId: reg.boxId, boxName: reg.name } };
  // The library context `skills.get` resolves with, so MCP shows a box only
  // the skills its bindings let it see.
  const mcpSkills = (reg: BoxRegistration): McpBoxSkills => {
    const ctx = skillContextForRegistration(reg);
    return {
      boxId: reg.boxId,
      ...(ctx.projectKey ? { projectKey: ctx.projectKey } : {}),
      ...(ctx.workspaceId ? { workspaceId: ctx.workspaceId } : {}),
      ...(reg.skills ? { selection: reg.skills } : {}),
      ...(ctx.ownerUserId ? { ownerUserId: ctx.ownerUserId } : {}),
    };
  };
  // `prompts`/`subscribers` are read when a proposal is made, long after setup.
  const mcpScope = (reg: BoxRegistration) => async (): Promise<McpBoxScope> => ({
    kind: 'box',
    tenant: await tenantOfBox(store, reg.boxId),
    boxId: reg.boxId,
    boxName: reg.name,
    ...mcpIdentity(reg),
    approve: (req) =>
      askMcpApproval(prompts, subscribers, reg.boxId, req, {
        autoApproveSafe: reg.autoApproveSafeHostActions === true,
      }),
    redact: (bytes) => (historyRelay ? historyRelay.redact(bytes) : Promise.resolve(bytes)),
    skills: mcpSkills(reg),
  });
  const auditMcpCall = (
    scope: Pick<McpBoxScope, 'boxId' | 'boxName' | 'tenant'>,
    rec: McpCallAudit,
  ): void => {
    if (opts.mcpAudit) {
      opts.mcpAudit(scope, rec);
      return;
    }
    void store
      .appendEvent({ boxId: scope.boxId, type: 'mcp-call', payload: rec }, scope.tenant)
      .catch(() => undefined);
  };
  // `mcp.servers` / `mcp.env` are the box's share of the MCP library (custody);
  // `mcp.message` is the hub's own server, or a library server by placement.
  const mcpRpc = (reg: BoxRegistration) => (method: string, params: unknown) =>
    isMcpLibraryMethod(method)
      ? runMcpLibraryRpc(custody, reg.mcp, method, params, skillContextForRegistration(reg))
      : runMcpRpc(opts.mcp ?? null, mcpScope(reg), method, params, {
          library: custody,
          context: skillContextForRegistration(reg),
          ...(reg.mcp ? { selection: reg.mcp } : {}),
          handlers: {
            ...(opts.mcpUpstream ? { hub: opts.mcpUpstream } : {}),
            pc: mcpPcHandler({
              reg,
              machineId: tryGetMachineId,
              machineLabel: () => {
                try {
                  return getMachineLabel();
                } catch {
                  return undefined;
                }
              },
              local: pcMcp,
              localFolder: async () =>
                (await boxWorkspacePath(reg.boxId).catch(() => undefined)) ??
                reg.originFolder ??
                undefined,
              hostReach,
              checkouts: () => listCheckouts(),
              ...(deviceAuth?.ownerOf ? { deviceOwner: (id) => deviceAuth.ownerOf!(id) } : {}),
              ...(deviceAuth?.labelOf ? { deviceLabel: (id) => deviceAuth.labelOf!(id) } : {}),
              audit: auditMcpCall,
              noteDevice: (boxId, deviceId) => {
                const set = pcMcpDevices.get(boxId) ?? new Set<string>();
                set.add(deviceId);
                pcMcpDevices.set(boxId, set);
              },
            }),
          },
        });
  const events = new EventBuffer();
  const statusStore = new BoxStatusStore();
  const prompts = new PendingPrompts();
  const subscribers = new PromptSubscribers();
  const notices = new BoxNotices(subscribers);
  // Fan-out for the embedded hub UI: every change to the pending-approval set
  // pushes a refresh to browsers subscribed on the hub's SSE route. No-op when
  // no hub is attached (the CLI relay bin never subscribes).
  const hubNotifier = new HubNotifier();
  prompts.setOnChange(() => hubNotifier.notify());
  // The persisted-state seam. Defaults to a MemoryStore wrapping the concrete
  // instances above, so the laptop relay + tests behave exactly as before; a
  // hosted control plane injects a Postgres-backed store instead. Handlers go
  // through `store.*`; the concrete instances stay exposed on the handle for
  // the autopause / queue loops (bin.ts) and the unit tests that read them.
  // Persisted-state seam. localhost/tests get a MemoryStore wrapping the concrete
  // instances above (byte-identical to the pre-seam relay). A control box injects
  // a durable store (SQLite/Postgres); wrap it so every write also mirrors into
  // those instances — the daemon's loops + the hub backend read them synchronously
  // and would otherwise see an empty registry/statusStore (Backlog: phase-3
  // blocker A). `startRelayServer` hydrates the mirror from the store on boot.
  const store: Store = opts.store
    ? new WriteThroughStore(opts.store, { registry, events, statusStore })
    : new MemoryStore({ registry, events, statusStore });
  // Per-box `box.autoApproveHostActions`: when a box registered with the flag,
  // host-action confirms resolve to 'y' without a prompt, but every bypass
  // lands in the event ring buffer (visible via `/admin/events`) so it's
  // auditable. Reads the concrete registry/events synchronously (not the async
  // store): `askPrompt` broadcasts to SSE subscribers synchronously, so this
  // gate must stay sync. The MemoryStore wraps these same instances, so the
  // sync policy view and the async store view never diverge on the laptop relay.
  prompts.setAutoApprovePolicy({
    shouldAutoApprove: (boxId) => registry.get(boxId)?.autoApproveHostActions === true,
    audit: (boxId, params, reason) => {
      events.append({
        boxId,
        type: 'host-action-auto-approved',
        payload: {
          command: params.context?.command,
          argv: params.context?.argv,
          message: params.message,
          ...(reason ? { reason } : {}),
        },
      });
      log(
        `auto-approved host action for ${boxId}: ${params.context?.command ?? params.message}` +
          (reason ? ` (${reason})` : ''),
      );
    },
  });
  const hostInitiatedTokens = new HostInitiatedTokens();
  let queuePoke: (() => void) | null = null;
  const host = opts.host ?? '0.0.0.0';
  const mode: RelayMode = opts.mode ?? 'host';
  // The in-sandbox relay never offers a link itself (it queues the mirror for
  // the host), so only a host relay needs box-side link targets.
  const boxLinks: BoxLinkOps | undefined =
    opts.boxLinks ?? (mode === 'box' ? undefined : defaultBoxLinkOps());
  // Box mode parks host-only RPCs until the host poller answers; host mode
  // executes them inline (the historical behavior).
  const hostActions = mode === 'box' ? new HostActionQueue() : null;
  // A control box brokers rather than executes: actions that need the user's own
  // files park here for that machine's relay to drain.
  // Host-reach confirms a serving PC raised here (see host-reach-prompts.ts):
  // hub prompt id → the action it belongs to, its poller, and the answer.
  const reachPrompts = new Map<string, ReachPrompt>();
  // `pc` placement: a PC relay runs the servers itself; a control box routes
  // them, and remembers which devices it routed each box's to (closed on forget).
  const pcMcp =
    opts.controlPlane === true
      ? null
      : new PcMcpHost({
          log,
          boxExists: async (boxId) =>
            (await store.getBox(boxId, ALL_ORGANIZATIONS).catch(() => undefined)) !== undefined,
        });
  const pcMcpDevices = new Map<string, Set<string>>();
  /** A box is gone: stop its servers here, and on every PC a control box routed them to. */
  const closePcMcp = (boxId: string): void => {
    void pcMcp?.closeBox(boxId);
    const devices = pcMcpDevices.get(boxId);
    pcMcpDevices.delete(boxId);
    if (!hostReach || !devices) return;
    for (const deviceId of devices) {
      // Offline too: the queue holds it for its grace window, and a PC that
      // stays away longer reaps the box's servers when they go idle.
      void hostReach.request(
        boxId,
        MCP_PC_CLOSE_METHOD,
        {},
        {
          route: { candidates: [{ deviceId }] },
        },
      );
    }
  };
  const hostReach =
    opts.controlPlane === true
      ? new HostReachQueue({
          ...(typeof opts.hostReachTimeoutMs === 'number' && opts.hostReachTimeoutMs > 0
            ? { reachTimeoutMs: opts.hostReachTimeoutMs }
            : {}),
          // An action that ended (answered, gone, timed out) takes its pending
          // confirm out of the approvals list.
          // Taken back from a PC that went silent: its confirm (if it raised
          // one) is withdrawn, so one copy never shows two approval cards.
          onReoffer: (actionId, previousPoller) => {
            for (const [id, p] of reachPrompts) {
              if (p.actionId !== actionId || p.poller !== previousPoller) continue;
              if (prompts.resolve(id, 'n', true)) {
                subscribers.broadcast(p.boxId, 'prompt-resolved', { id });
              }
              reachPrompts.delete(id);
            }
          },
          onSettle: (actionId) => {
            for (const [id, p] of reachPrompts) {
              if (p.actionId !== actionId) continue;
              if (prompts.resolve(id, 'n', true)) {
                subscribers.broadcast(p.boxId, 'prompt-resolved', { id });
              }
              reachPrompts.delete(id);
            }
          },
        })
      : null;
  // Host-mode handler for refreshed agent credentials (newest-wins backup
  // write + debounced `agentbox credentials propagate` spawn). In box mode the
  // event rides the local ring buffer to the bridge instead — the host's
  // poller hands it to this handler on the other side.
  // `custody` is the control box's store — passing it is what lets an accepted
  // token reach custody, so the next hub create seeds a current credential
  // instead of the last one a PC pushed. Absent on a localhost relay (no store).
  const credentialsFanout =
    mode === 'box'
      ? null
      : new CredentialsFanout({
          log,
          custody: fanoutCustody(
            opts.custody ?? null,
            opts.custodySlots,
            async (boxId) => (await store.getBox(boxId, ALL_ORGANIZATIONS))?.ownerUserId,
            log,
          ),
          // The registration first: it exists before the box's first credential
          // post (state.json is written later on a cloud create), and it is the
          // only record a Store-only box has. Then the PC's own record.
          boxAccountFor: (boxId, agent) => registrationBoxAccount(store, boxId, agent),
          registeredAccounts: (agent) => registeredBoxAccounts(store, agent),
          ...(opts.custodySlots
            ? {
                ownerArgs: (agent, account) =>
                  propagateOwnerArgs(store, opts.custodySlots!, account, agent),
              }
            : {}),
          ...(opts.custodySlots
            ? {
                accountOwnership: accountOwnershipCheck(store, opts.custodySlots),
              }
            : {}),
          pendingLoginClear: async (boxId, agent) => (await loginClearOf(boxId)).includes(agent),
          ...(opts.onPendingLoginClear ? { onPendingLoginClear: opts.onPendingLoginClear } : {}),
        });
  if (mode === 'box' && (!opts.bridgeToken || opts.bridgeToken.length === 0)) {
    throw new Error("relay mode='box' requires a non-empty bridgeToken");
  }
  const bridgeToken = opts.bridgeToken ?? '';
  // The laptop relay blocks on a human for approvals (today's behavior). The
  // stateless hosted plane uses 'poll' via its own handler, not this server.
  const promptMode: PromptMode = opts.promptMode ?? 'block';
  const gateDeps: GateDeps = { mode: promptMode, store, prompts, subscribers };
  // GitHub App leaser for `git.lease-token` (hosted plane). Off when no App is
  // configured — the laptop relay never needs it (it pushes host-side / cloud
  // boxes reach it via the poller).
  const githubAppConfig = opts.githubApp === undefined ? loadGitHubAppConfig() : opts.githubApp;
  const leaser = githubAppConfig ? new GitHubAppLeaser(githubAppConfig) : null;
  const custody = opts.custody ?? null;
  const custodyAdminToken = opts.adminToken ?? '';
  const deviceAuth = custodyAdminToken.length > 0 ? opts.deviceAuth : undefined;
  /** A register body's owner stamp: a device's is its own person, whatever the body says. */
  const registerOwnerBody = <B extends object>(
    body: B,
    device: ReturnType<RelayDeviceAuth['verify']>,
  ): B => {
    if (!device) return body;
    const userId = device.userId ?? undefined;
    // Nor whose tasks it was made for: only the hub's create path stamps that.
    return { ...body, ownerUserId: userId, createdByUserId: userId, triggeredByUserId: undefined };
  };
  /** The enrolled device this request's Bearer belongs to, if any. */
  const deviceOf = (req: IncomingMessage): ReturnType<RelayDeviceAuth['verify']> => {
    const b = bearerToken(req);
    return b && deviceAuth ? deviceAuth.verify(b) : null;
  };
  /**
   * The Bearer to hand an admin-gated dispatcher: a verified device token is
   * swapped for the admin token, so the shared dispatchers (also mounted by the
   * hosted plane, which has no devices) keep a single comparison.
   */
  const adminBearer = (req: IncomingMessage): string =>
    deviceOf(req) ? custodyAdminToken : bearerToken(req);
  /** Whose custody slots an authenticated `/admin/custody*` request reads and writes. */
  const custodySlotOf = async (req: IncomingMessage): Promise<CustodySlotScope | undefined> => {
    if (!opts.custodySlots || custodyAdminToken.length === 0) return undefined;
    if (!timingSafeEqualStr(adminBearer(req), custodyAdminToken)) return undefined;
    const device = deviceOf(req);
    const organizationId = device?.tenant?.organizationId ?? DEFAULT_ORGANIZATION_ID;
    if (device?.userId) return { userId: device.userId, organizationId };
    return {
      userId: await opts.custodySlots.firstOwner(),
      organizationId,
      ...(device ? {} : { operator: true }),
    };
  };
  /** The store behind an admin surface: a device's own organization's, else all of it. */
  const adminStore = (req: IncomingMessage): Store => {
    const tenant = deviceOf(req)?.tenant;
    return tenant ? scopedStore(store, tenant) : store;
  };
  /** Which rows an `/admin/*` request may touch: a device's organization's, else every one. */
  const adminFilter = (req: IncomingMessage): TenantFilter =>
    deviceOf(req)?.tenant ?? ALL_ORGANIZATIONS;
  /** Whether a device may act on box `boxId`: a box registered elsewhere is not its. */
  const adminSeesBox = async (req: IncomingMessage, boxId: string): Promise<boolean> => {
    const tenant = deviceOf(req)?.tenant;
    if (!tenant) return true;
    return (await tenantOfBox(store, boxId)).organizationId === tenant.organizationId;
  };
  /**
   * Like adminSeesBox for the prompts under `boxId`: a create job's approval
   * carries its organization (its box id is a job id no box record has), and
   * that tag decides; otherwise the box's own organization does.
   */
  const adminSeesPromptsOf = async (req: IncomingMessage, boxId: string): Promise<boolean> => {
    const tenant = deviceOf(req)?.tenant;
    if (!tenant) return true;
    const tagged = prompts.organizationOfBox(boxId);
    if (tagged) return tagged === tenant.organizationId;
    return adminSeesBox(req, boxId);
  };
  /** A registration overwrites by id: never another organization's, by a device. */
  const adminMayRegister = async (req: IncomingMessage, boxId: string): Promise<boolean> => {
    const tenant = deviceOf(req)?.tenant;
    if (!tenant) return true;
    const held = await boxOwner(store, boxId);
    return !held || held.organizationId === tenant.organizationId;
  };
  const custodyMaxBodyBytes =
    typeof opts.custodyMaxBodyBytes === 'number' && opts.custodyMaxBodyBytes > 0
      ? opts.custodyMaxBodyBytes
      : DEFAULT_CUSTODY_MAX_BODY_BYTES;
  const custodyMaxBlobBytes =
    typeof opts.custodyMaxBlobBytes === 'number' && opts.custodyMaxBlobBytes > 0
      ? opts.custodyMaxBlobBytes
      : DEFAULT_CUSTODY_MAX_BLOB_BYTES;
  // base64 of a gzipped tarball of at most `skills.maxSkillBytes`: 4/3 of it,
  // plus room for tar headers, gzip's worst case and the JSON envelope.
  const pcSkillsResultCap =
    Math.ceil(
      ((typeof opts.pcSkillsMaxBytes === 'number' && opts.pcSkillsMaxBytes > 0
        ? opts.pcSkillsMaxBytes
        : DEFAULT_PC_SKILLS_MAX_BYTES) *
        1.01 *
        4) /
        3,
    ) +
    256 * 1024;
  const uiHandler = opts.uiHandler;

  // Host-mode pollers for cloud-tagged boxes; started on /admin/register-box,
  // stopped on /admin/forget-box. Lazy import to keep host-mode startup free
  // of cloud-poller deps until actually needed.
  type CloudPollersModule = typeof import('./cloud-poller.js');
  let pollers: InstanceType<CloudPollersModule['CloudBoxPollers']> | null = null;
  async function getPollers(): Promise<InstanceType<CloudPollersModule['CloudBoxPollers']>> {
    if (!pollers) {
      const mod: CloudPollersModule = await import('./cloud-poller.js');
      pollers = new mod.CloudBoxPollers();
    }
    return pollers;
  }

  /**
   * Close a revoked device's response. A stream that has started is cut at
   * once. One not answered yet may be the request that revoked the device (it
   * revoking itself must still get its answer), so it closes as soon as it is
   * answered, or after {@link REVOKED_ANSWER_GRACE_MS} (a long poll), whichever
   * comes first. Its next request is refused either way: the token is gone.
   */
  const closeRevoked = (res: ServerResponse): void => {
    if (res.headersSent || res.writableEnded) {
      res.destroy();
      return;
    }
    const timer = setTimeout(() => res.destroy(), REVOKED_ANSWER_GRACE_MS);
    timer.unref?.();
    res.once('finish', () => {
      clearTimeout(timer);
      res.destroy();
    });
    res.once('close', () => clearTimeout(timer));
  };

  // Every response a device is holding open, by device id. Revocation destroys
  // them all, whichever route served them — the relay's own streams and every
  // Next route behind `uiHandler` alike — so a future streaming route cannot
  // forget to honour it.
  const openByDevice = new Map<string, Set<ServerResponse>>();
  const trackDevice = (req: IncomingMessage, res: ServerResponse): void => {
    const device = deviceOf(req);
    if (!device) return;
    let set = openByDevice.get(device.id);
    if (!set) openByDevice.set(device.id, (set = new Set()));
    set.add(res);
    res.on('close', () => {
      set.delete(res);
      if (set.size === 0 && openByDevice.get(device.id) === set) openByDevice.delete(device.id);
    });
  };
  deviceAuth?.onRevoked((id) => {
    const set = openByDevice.get(id);
    if (!set) return;
    openByDevice.delete(id);
    for (const res of set) closeRevoked(res);
    log(`devices: closed ${String(set.size)} open request(s) of revoked device ${id.slice(0, 8)}`);
  });

  const server = createServer((req, res) => {
    trackDevice(req, res);
    handle(req, res).catch((err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      log(`relay: handler error: ${msg}`);
      if (!res.headersSent) send(res, 500, { error: 'internal error' });
      else res.end();
    });
  });

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'relay'}`);
    const route = `${req.method ?? 'GET'} ${url.pathname}`;

    if (route === 'GET /healthz') {
      // `cliEntry` and `pid` let the host-side `ensureRelay` distinguish a
      // *capable* relay from one that's merely alive: a relay spawned without
      // AGENTBOX_CLI_ENTRY silently fails every cp/download/checkpoint host
      // action (exit 64) for its whole lifetime. Reporting it here lets the
      // caller reclaim (kill by `pid`) and respawn instead of reusing it.
      send(res, 200, {
        ok: true,
        boxes: await store.countBoxes(ALL_ORGANIZATIONS),
        events: await store.countEvents(ALL_ORGANIZATIONS),
        pid: process.pid,
        // True when a Next UI is delegated here (the embedded hub) vs a bare relay.
        // Lets `agentbox hub` distinguish "a hub already runs" from "a lean relay
        // holds the port" (reclaim + respawn as the hub).
        ui: Boolean(uiHandler),
        cliEntry: Boolean(process.env.AGENTBOX_CLI_ENTRY),
        // The spawning CLI's version/commit (inherited via env at spawn time).
        // `version` lets host-side ensureRelay reclaim a relay left over from a
        // different agentbox version; `commit` is observability-only.
        version: process.env.AGENTBOX_CLI_VERSION || undefined,
        commit: process.env.AGENTBOX_CLI_COMMIT || undefined,
        // The running hub's profile + whether the resident create worker is on.
        // `agentbox hub expose` flips a localhost hub to the `hetzner` profile;
        // reporting it here lets host-side `ensureHub` reclaim a hub running in
        // the wrong mode (a plain localhost hub while deploy.json says exposed),
        // and `hub status` show what is actually running.
        profile: process.env.AGENTBOX_HUB_PROFILE || undefined,
        worker: process.env.AGENTBOX_HUB_WORKER === 'on' ? true : undefined,
      });
      return;
    }

    // Bridge routes are the host poller's view into an in-sandbox box-mode
    // relay. They are bearer-authed with the per-relay bridgeToken and
    // exist only when mode === 'box'. No loopback check: the Daytona
    // preview proxy reaches them from non-loopback IPs.
    if (url.pathname.startsWith('/bridge/')) {
      if (mode !== 'box' || !hostActions) {
        send(res, 404, { error: 'bridge routes available only in mode=box' });
        return;
      }
      if (bridgeTokenOf(req) !== bridgeToken) {
        send(res, 401, { error: 'invalid bridge token' });
        return;
      }
      if (route === 'GET /bridge/healthz') {
        send(res, 200, { ok: true, queued: hostActions.size(), events: events.size() });
        return;
      }
      if (route === 'GET /bridge/poll') {
        const since = Number.parseInt(url.searchParams.get('since') ?? '0', 10) || 0;
        const newEvents = await store.listEvents(since);
        const lastId = newEvents.length > 0 ? newEvents[newEvents.length - 1]!.id : since;
        const actions = hostActions.drain();
        // A box-mode relay only ever has one registered box (itself). The
        // status snapshot — if any has been pushed — belongs to that box.
        const only = (await store.listBoxes())[0];
        const status = only ? ((await store.getStatus(only.boxId)) ?? null) : null;
        const reply: BridgePollResponse = {
          actions,
          events: newEvents,
          status,
          cursor: lastId,
        };
        send(res, 200, reply);
        return;
      }
      if (route === 'POST /bridge/action-result') {
        const body = await readJsonBody<BridgeActionResultBody>(req);
        if (
          !body ||
          typeof body.id !== 'string' ||
          body.id.length === 0 ||
          typeof body.exitCode !== 'number'
        ) {
          send(res, 400, { error: 'expected {id, exitCode, stdout, stderr}' });
          return;
        }
        const ok = hostActions.resolve(body.id, {
          exitCode: body.exitCode,
          stdout: typeof body.stdout === 'string' ? body.stdout : '',
          stderr: typeof body.stderr === 'string' ? body.stderr : '',
        });
        if (!ok) {
          send(res, 404, { error: 'no parked action with that id' });
          return;
        }
        send(res, 204, null);
        return;
      }
      send(res, 404, { error: 'not found', route });
      return;
    }

    // The blob surface must be dispatched BEFORE the JSON one, because it is the
    // only path that does not buffer the body — handing a 100 MiB carry payload
    // to `readRawBody` below is exactly what this route exists to avoid. The
    // request object IS the stream; nothing has consumed it yet.
    if (isCustodyBlobPath(url.pathname)) {
      const blobRes = await handleCustodyBlobRequest(
        {
          method: req.method ?? 'GET',
          path: url.pathname,
          bearer: adminBearer(req),
          body: req.method === 'PUT' ? req : undefined,
          maxBytes: custodyMaxBlobBytes,
        },
        {
          custody,
          adminToken: custodyAdminToken,
          log,
          slot: await custodySlotOf(req),
          ...(opts.custodySlots
            ? { pathProblem: namedAccountCustodyProblem(opts.custodySlots) }
            : {}),
        },
      );
      if (blobRes) {
        if (blobRes.stream) {
          res.writeHead(blobRes.status, {
            'content-type': 'application/octet-stream',
            ...(blobRes.entry ? { 'content-length': String(blobRes.entry.size) } : {}),
            ...(blobRes.entry ? { 'x-agentbox-sha256': blobRes.entry.sha256 } : {}),
          });
          blobRes.stream.pipe(res);
          blobRes.stream.on('error', () => res.destroy());
        } else {
          send(res, blobRes.status, blobRes.body ?? null);
        }
        return;
      }
    }

    // The user's machine draining actions this control box parked for it.
    //
    // Admin-bearer-gated, NOT loopback-gated — the same rule, and the same
    // reason, as custody: on a control box every request arrives through Caddy
    // on the same host, so "looks loopback" proves nothing, and a box could
    // otherwise poll this surface to read other boxes' actions or forge their
    // results. Dispatched before the loopback gate below for that reason.
    if (url.pathname.startsWith('/admin/hostreach')) {
      if (!hostReach) {
        send(res, 404, { error: 'host-reach is served only by a control box' });
        return;
      }
      if (custodyAdminToken.length === 0) {
        send(res, 503, { error: 'host-reach not configured: admin token unset' });
        return;
      }
      const hostReachDevice = deviceOf(req);
      if (!hostReachDevice && !timingSafeEqualStr(bearerToken(req), custodyAdminToken)) {
        send(res, 401, { error: 'invalid admin token' });
        return;
      }
      // A result, a decline or a prompt names the poller it comes from: it must
      // be THIS caller's poller, or one device could settle (or refuse) another
      // device's routed work by quoting its poller id.
      const callerDevice = hostReachDeviceId(req, hostReachDevice);
      const callerOwnsPoller = (poller: unknown): boolean => {
        if (typeof poller !== 'string' || !callerDevice) return true;
        const bound = hostReach.deviceOf(poller);
        return bound === undefined || bound === callerDevice;
      };
      if (route === 'GET /admin/hostreach/events') {
        // The preferred shape: the machine holds one connection instead of
        // re-asking every 25s, and its presence becomes the connection itself.
        // The poll route below stays as the fallback — a proxy that buffers
        // event streams, or an older control box, must degrade rather than
        // break, so neither side may assume this route exists.
        const pollerId = url.searchParams.get('poller') ?? '';
        if (pollerId.length === 0) {
          send(res, 400, { error: 'missing poller query param' });
          return;
        }
        const streamDevice = hostReachDeviceId(req, hostReachDevice);
        if (streamDevice && !hostReach.identify(pollerId, streamDevice)) {
          send(res, 403, { error: 'this poller id belongs to another machine' });
          return;
        }
        res.statusCode = 200;
        res.setHeader('Content-Type', 'text/event-stream');
        res.setHeader('Cache-Control', 'no-cache');
        res.setHeader('Connection', 'keep-alive');
        // Same reason as the prompt stream: stop a proxy buffering the chunked
        // response into uselessness.
        res.setHeader('X-Accel-Buffering', 'no');
        if (typeof res.flushHeaders === 'function') res.flushHeaders();
        res.write(': connected\n\n');
        const unsubscribe = hostReach.subscribe(pollerId, (actions) => {
          try {
            for (const action of actions) {
              res.write(`event: action\ndata: ${JSON.stringify(action)}\n\n`);
            }
          } catch {
            /* dead socket; the close handler unsubscribes */
          }
        });
        const heartbeat = setInterval(() => {
          try {
            res.write(`event: ping\ndata: {"ts":"${new Date().toISOString()}"}\n\n`);
            // A quiet stream is still a present machine — without this the
            // sweep would decide the owner of an in-flight copy had vanished.
            hostReach.touch(pollerId);
          } catch {
            /* dead socket; the close handler unsubscribes */
          }
        }, SSE_HEARTBEAT_MS);
        if (typeof heartbeat.unref === 'function') heartbeat.unref();
        res.on('close', () => {
          clearInterval(heartbeat);
          unsubscribe();
          log(`host-reach: machine ${pollerId.slice(0, 8)} disconnected`);
        });
        log(`host-reach: machine ${pollerId.slice(0, 8)} streaming`);
        return;
      }
      if (route === 'GET /admin/hostreach/poll') {
        const requested = Number.parseInt(url.searchParams.get('wait') ?? '', 10);
        // Bounded server-side: a client asking to be held for an hour would tie
        // up a connection past every proxy's idle timeout.
        const waitMs = Number.isFinite(requested)
          ? Math.min(Math.max(requested, 0), MAX_HOSTREACH_WAIT_MS)
          : DEFAULT_HOSTREACH_WAIT_MS;
        // The polling process's identity, so a restarted relay is offered the
        // work its predecessor accepted but never finished.
        const pollerId = url.searchParams.get('poller') ?? undefined;
        const pollDevice = hostReachDeviceId(req, hostReachDevice);
        if (pollerId && pollDevice && !hostReach.identify(pollerId, pollDevice)) {
          send(res, 403, { error: 'this poller id belongs to another machine' });
          return;
        }
        const actions = await hostReach.poll(waitMs, pollerId);
        send(res, 200, { actions });
        return;
      }
      // The outbox: copies out of a box that were waiting for this machine.
      if (route === 'GET /admin/hostreach/outbox') {
        const items = custody ? await listCpOutbox(custody) : [];
        send(res, 200, { items });
        return;
      }
      if (req.method === 'DELETE' && url.pathname.startsWith('/admin/hostreach/outbox/')) {
        const id = decodeURIComponent(url.pathname.slice('/admin/hostreach/outbox/'.length));
        const items = custody ? await listCpOutbox(custody) : [];
        const hit = items.find((i) => i.meta.id === id);
        if (!hit || !custody) {
          send(res, 404, { error: 'no such parked copy' });
          return;
        }
        await removeCpOutboxItem(custody, hit);
        log(`cp outbox: ${id} landed and cleared`);
        send(res, 204, null);
        return;
      }
      // A serving PC raises its confirm here so it shows in /api/v1/approvals
      // (web, tray, any CLI) and can be answered from wherever the owner is.
      if (route === 'POST /admin/hostreach/prompt') {
        const body = await readJsonBody<{ id?: string; poller?: string; prompt?: unknown }>(req);
        const prompt = parseReachPrompt(body?.prompt);
        if (!body || typeof body.id !== 'string' || typeof body.poller !== 'string' || !prompt) {
          send(res, 400, { error: 'expected {id, poller, prompt: {message, detail?, ...}}' });
          return;
        }
        const owner = hostReach.ownerOf(body.id);
        if (!callerOwnsPoller(body.poller) || !owner || owner.pollerId !== body.poller) {
          send(res, 404, { error: 'no parked action with that id for this machine' });
          return;
        }
        const ev: PromptAskEvent = { id: randomUUID(), ...prompt };
        const entry: ReachPrompt = {
          actionId: body.id,
          boxId: owner.boxId,
          poller: body.poller,
          waiters: new Set(),
        };
        reachPrompts.set(ev.id, entry);
        const settle = (r: PromptResolution): void => {
          entry.resolution = r;
          for (const w of entry.waiters) w();
          entry.waiters.clear();
        };
        // No auto-approve here: the PC already applied its own policy and chose
        // to ask; letting this hub's policy answer would skip that decision.
        void prompts.add(owner.boxId, ev).then(settle);
        subscribers.broadcast(owner.boxId, 'prompt-ask', ev);
        send(res, 200, { id: ev.id });
        return;
      }
      if (url.pathname.startsWith('/admin/hostreach/prompt/')) {
        const rest = url.pathname.slice('/admin/hostreach/prompt/'.length);
        const [promptId = '', verb] = rest.split('/');
        const entry = reachPrompts.get(decodeURIComponent(promptId));
        if (!entry || !callerOwnsPoller(entry.poller)) {
          send(res, 404, { error: 'no such prompt' });
          return;
        }
        if (req.method === 'POST' && verb === 'cancel') {
          if (prompts.resolve(promptId, 'n', true)) {
            subscribers.broadcast(entry.boxId, 'prompt-resolved', { id: promptId });
          }
          reachPrompts.delete(promptId);
          send(res, 204, null);
          return;
        }
        if (req.method === 'GET' && verb === undefined) {
          const requested = Number.parseInt(url.searchParams.get('wait') ?? '', 10);
          const waitMs = Number.isFinite(requested)
            ? Math.min(Math.max(requested, 0), MAX_HOSTREACH_WAIT_MS)
            : DEFAULT_HOSTREACH_WAIT_MS;
          if (!entry.resolution) {
            await new Promise<void>((resolve) => {
              const timer = setTimeout(() => {
                entry.waiters.delete(wake);
                resolve();
              }, waitMs);
              const wake = (): void => {
                clearTimeout(timer);
                resolve();
              };
              entry.waiters.add(wake);
            });
          }
          if (!entry.resolution) {
            send(res, 200, { status: 'pending' });
            return;
          }
          // Kept until its action ends (onSettle) or the PC cancels it: if this
          // response is lost, the PC's retry must still read the answer.
          send(res, 200, {
            status: 'answered',
            answer: entry.resolution.answer,
            ...(entry.resolution.cancelled ? { cancelled: true } : {}),
          });
          return;
        }
        send(res, 404, { error: 'not found' });
        return;
      }
      if (route === 'POST /admin/hostreach/decline') {
        const body = await readJsonBody<{ id?: string; poller?: string; reason?: string }>(req);
        if (!body || typeof body.id !== 'string' || body.id.length === 0) {
          send(res, 400, { error: 'expected {id}' });
          return;
        }
        if (!callerOwnsPoller(body.poller)) {
          send(res, 403, { error: 'this poller id belongs to another machine' });
          return;
        }
        const ok = hostReach.decline(
          body.id,
          typeof body.poller === 'string' ? body.poller : undefined,
          typeof body.reason === 'string' ? body.reason.slice(0, 300) : undefined,
        );
        send(
          res,
          ok ? 204 : 404,
          ok ? null : { error: 'no parked action with that id for this machine' },
        );
        return;
      }
      if (route === 'POST /admin/hostreach/result') {
        // The poller names the action and itself in the query, so the hub
        // checks both BEFORE buffering a body, and sizes the cap by what the
        // action is: only a `pcskills.export` carries files. Without the query
        // (an older poller) the default cap applies.
        const qid = url.searchParams.get('id');
        const qpoller = url.searchParams.get('poller');
        let maxBytes = MAX_BODY_BYTES;
        if (qid) {
          const owner = hostReach.ownerOf(qid);
          if (!owner || (qpoller !== null && owner.pollerId !== qpoller)) {
            send(res, 404, { error: 'no parked action with that id for this machine' });
            return;
          }
          if (!callerOwnsPoller(qpoller ?? undefined)) {
            send(res, 403, { error: 'this poller id belongs to another machine' });
            return;
          }
          if (hostReach.peek(qid)?.method === 'pcskills.export') maxBytes = pcSkillsResultCap;
        }
        let body: BridgeActionResultBody;
        try {
          body = await readJsonBody<BridgeActionResultBody>(req, maxBytes);
        } catch (err) {
          if (err instanceof Error && err.message === 'request body too large' && qid) {
            // Settle it as failed: dropping it would leave the hub's request
            // (and that PC's queue behind it) waiting for an answer that came.
            hostReach.resolve(
              qid,
              {
                exitCode: 1,
                stdout: '',
                stderr: `the result was larger than this hub accepts (${String(maxBytes)} bytes)\n`,
              },
              qpoller ?? undefined,
            );
            send(res, 413, { error: 'result too large; the action was marked failed' });
            return;
          }
          throw err;
        }
        if (
          !body ||
          typeof body.id !== 'string' ||
          body.id.length === 0 ||
          typeof body.exitCode !== 'number' ||
          (qid !== null && body.id !== qid)
        ) {
          send(res, 400, {
            error: 'expected {id, exitCode, stdout, stderr} for the id in the query',
          });
          return;
        }
        if (!callerOwnsPoller(body.poller)) {
          send(res, 403, { error: 'this poller id belongs to another machine' });
          return;
        }
        const ok = hostReach.resolve(
          body.id,
          {
            exitCode: body.exitCode,
            stdout: typeof body.stdout === 'string' ? body.stdout : '',
            stderr: typeof body.stderr === 'string' ? body.stderr : '',
          },
          typeof body.poller === 'string' ? body.poller : undefined,
        );
        if (!ok) {
          // Also the answer for a poller whose copy was re-offered while it was
          // still working: its result is stale, and the current owner's counts.
          send(res, 404, { error: 'no parked action with that id for this machine' });
          return;
        }
        send(res, 204, null);
        return;
      }
      send(res, 404, { error: 'not found', route });
      return;
    }

    // Custody (`/admin/custody/*`) is admin-bearer-gated, NOT loopback-gated:
    // on the control box the hub sits behind Caddy on the same host, so every
    // proxied request looks loopback. The shared dispatcher enforces the bearer
    // (and fail-closes with 503 when custody or the admin token is unset), so
    // this must run BEFORE the loopback rejection below.
    if (url.pathname === '/admin/custody' || url.pathname.startsWith('/admin/custody/')) {
      const bodyText =
        req.method === 'PUT' || req.method === 'POST'
          ? await readRawBody(req, custodyMaxBodyBytes)
          : '';
      const custodyRes = await handleCustodyRequest(
        {
          method: req.method ?? 'GET',
          path: url.pathname,
          query: url.searchParams,
          bearer: adminBearer(req),
          bodyText,
        },
        {
          custody,
          adminToken: custodyAdminToken,
          log,
          slot: await custodySlotOf(req),
          ...(opts.custodySlots
            ? { pathProblem: namedAccountCustodyProblem(opts.custodySlots) }
            : {}),
        },
      );
      if (custodyRes) {
        send(res, custodyRes.status, custodyRes.body ?? null);
        return;
      }
    }

    // Create-queue surface (`/remote/boxes`) — admin-bearer-gated like custody
    // (not loopback: the control box is behind Caddy). The shared dispatcher is
    // the SAME one the Vercel plane's `core/handler.ts` mounts, so the PC can
    // `agentbox create --via-hub` against the control box exactly as against the
    // hosted plane. Runs before the loopback rejection below.
    if (isRemoteBoxesPath(url.pathname)) {
      const bodyText = req.method === 'POST' ? await readRawBody(req) : '';
      if (req.method === 'DELETE') {
        const boxId = decodeURIComponent(url.pathname.split('/').pop() ?? '');
        if (!(await adminSeesBox(req, boxId))) {
          send(res, 404, { error: 'no such box' });
          return;
        }
      }
      const remoteRes = await handleRemoteBoxesRequest(
        {
          method: req.method ?? 'GET',
          path: url.pathname,
          bearer: adminBearer(req),
          bodyText,
          query: url.searchParams,
        },
        {
          store: adminStore(req),
          adminToken: custodyAdminToken,
          custody,
          readJobLog: readCreateJobLog,
          log,
        },
      );
      if (remoteRes) {
        send(res, remoteRes.status, remoteRes.body ?? null);
        return;
      }
    }

    // Generic Store RPC (`/admin/store`) — admin-bearer-gated shared dispatcher,
    // the same one `core/handler.ts` mounts, so a PC's RemoteStore reads the
    // control box's registry/status/events over HTTP. Carries its own bearer
    // gate (not loopback: the control box is behind Caddy), so it runs before the
    // loopback rejection below. A laptop relay has no admin token → 503.
    if (isStoreRpcPath(url.pathname)) {
      const bodyText = req.method === 'POST' ? await readRawBody(req) : '';
      const storeRpcRes = await handleStoreRpcRequest(
        {
          method: req.method ?? 'GET',
          path: url.pathname,
          bearer: adminBearer(req),
          bodyText,
        },
        {
          store: adminStore(req),
          adminToken: custodyAdminToken,
          log,
          // Same gate and normalization as a box's own POST, so a hook sees one shape.
          onSetStatus: (boxId, snapshot) => {
            if (!isValidBoxStatus(snapshot)) return;
            const status = normalizeBoxStatus(snapshot);
            void tenantOfBox(store, boxId)
              .then((t) => notifyBoxStatus(boxId, status, t))
              .catch(() => {});
          },
        },
      );
      if (storeRpcRes) {
        send(res, storeRpcRes.status, storeRpcRes.body ?? null);
        return;
      }
    }

    // Admin endpoints are reachable from loopback, or — on a relay with an
    // admin token configured (the control box) — with that bearer. The relay
    // binds to 0.0.0.0 so containers can reach /events and /rpc via
    // host.docker.internal, but admin operations (register-box, forget-box,
    // list events, etc.) are for the host CLI / an authenticated admin and must
    // not be exposed to boxes. A laptop relay sets no admin token, so its gate
    // stays loopback-only. Any other `/remote/*` is a hosted-plane surface not
    // served by this relay.
    if (url.pathname.startsWith('/admin/') || url.pathname.startsWith('/remote/')) {
      if (url.pathname.startsWith('/remote/')) {
        send(res, 404, { error: 'not found', route });
        return;
      }
      // A tunnel or proxy on this host connects from loopback too: only a
      // request that is local end to end skips the bearer.
      const local = isLocalRequest(req.socket.remoteAddress, req.headers);
      if (!adminGateAllows(local, adminBearer(req), custodyAdminToken)) {
        send(res, 403, { error: 'admin endpoints need a local request or the admin bearer' });
        return;
      }
      // A device of another organization than the hub's own gets the routes that
      // are about its boxes, scoped; the rest drive the hub itself.
      const tenant = local ? undefined : deviceOf(req)?.tenant;
      if (
        tenant &&
        tenant.organizationId !== DEFAULT_ORGANIZATION_ID &&
        !TENANT_DEVICE_ROUTES.has(route)
      ) {
        send(res, 403, { error: 'not available to a device of this organization' });
        return;
      }
    }

    if (route === 'POST /events') {
      const reg = await authBox(req, res);
      if (!reg) return;
      const body = await readJsonBody<PostEventBody>(req);
      if (!body || typeof body.type !== 'string' || body.type.length === 0) {
        send(res, 400, { error: 'missing "type" string' });
        return;
      }
      // box-status is durable state, not an event: persist the latest snapshot
      // per box and skip the ring buffer (a 15s heartbeat per box would
      // otherwise evict the useful git/service events from the 1000-cap ring).
      if (body.type === BOX_STATUS_EVENT) {
        if (!isValidBoxStatus(body.payload)) {
          send(res, 400, { error: 'invalid box-status payload' });
          return;
        }
        // Normalize at the door, so the stored file, the memory store and the
        // broadcast below all carry the keyed agent map even when the box's
        // baked ctl still posts the old named blocks.
        const snapshot = normalizeBoxStatus(body.payload);
        const tenant = await tenantOfBox(store, reg.boxId);
        await store.setStatus(reg.boxId, reg.name, reg.projectIndex, snapshot, tenant);
        notifyBoxStatus(reg.boxId, snapshot, tenant);
        // Push it to attached wrappers. The durable file only serves a footer on
        // THIS machine; a box owned by a remote hub has no such file on the
        // user's laptop, so the stream is the only way its footer learns the
        // agent activity and the `starting N/M…` service count.
        subscribers.broadcast(reg.boxId, BOX_STATUS_EVENT, snapshot);
        log(`box-status box=${reg.boxId}`);
        send(res, 202, { ok: true });
        return;
      }
      // Refreshed agent credentials: handled out-of-band in host mode — the
      // payload is a secret and must never land in the event ring buffer. In
      // box mode it falls through to the ring so the bridge drains it to the
      // host poller (which routes it to the host relay's handler).
      if (body.type === CREDENTIALS_UPDATED_EVENT && credentialsFanout) {
        const verdict = await credentialsFanout.handle(reg.boxId, body.payload);
        log(
          `credentials-updated box=${reg.boxId} accepted=${String(verdict.accepted)} (${verdict.reason})`,
        );
        send(res, 202, { ok: true, accepted: verdict.accepted });
        return;
      }
      // A signed-out login (no secret in it): auth evidence on the box's account.
      // In box mode it rides the ring to the host poller, like the update above.
      if (
        (body.type === CREDENTIALS_DEAD_EVENT || body.type === CREDENTIALS_ALIVE_EVENT) &&
        mode !== 'box'
      ) {
        const verdict = await handleCredentialsDead(opts.history, reg, body.payload, {
          alive: body.type === CREDENTIALS_ALIVE_EVENT,
        });
        log(
          `${body.type} box=${reg.boxId} recorded=${String(verdict.recorded)} (${verdict.reason})`,
        );
        send(res, 202, { ok: true, recorded: verdict.recorded });
        return;
      }
      const ev = await store.appendEvent(
        {
          boxId: reg.boxId,
          type: body.type,
          ts: typeof body.ts === 'string' ? body.ts : undefined,
          payload: body.payload,
        },
        await tenantOfBox(store, reg.boxId),
      );
      log(`event ${String(ev.id)} box=${reg.boxId} type=${body.type}`);
      send(res, 202, { id: ev.id });
      return;
    }

    if (route === 'POST /rpc') {
      const reg = await authBox(req, res);
      if (!reg) return;
      const body = await readJsonBody<PostRpcBody>(req);
      if (!body || typeof body.method !== 'string' || body.method.length === 0) {
        send(res, 400, { error: 'missing "method" string' });
        return;
      }
      log(`rpc box=${reg.boxId} method=${body.method}`);
      // Box-mode: every host-only RPC (anything except the in-sandbox-local
      // `browser.open` notification) is parked on the HostActionQueue. The
      // host's CloudBoxPoller drains via `/bridge/poll`, executes on the
      // host (with the existing `askPrompt` gate for `git.push`), and POSTs
      // the result back to `/bridge/action-result`, which resolves the
      // awaited Promise here and unblocks the in-box `/rpc` caller.
      if (mode === 'box' && hostActions && body.method !== 'browser.open') {
        const queued = await hostActions.enqueue(reg.boxId, body.method, body.params);
        const status = queued.exitCode === 0 ? 200 : 500;
        send(res, status, queued);
        return;
      }
      // Read-only machine-global metadata: the agent registry ctl reconciles
      // against at daemon start. Dispatched HERE, before worktree resolution,
      // for two reasons: the registry is not project-scoped (a box with no
      // registered worktree must still get it), and it must never be gated
      // behind askPrompt — a prompt would hang every box's startup reconcile.
      // Same posture as `tool.list`, which is also read-only and unprompted.
      // Session history: unprompted and not worktree-scoped, like agents.list.
      if (body.method.startsWith('history.')) {
        send(res, 200, await historyRpc(reg)(body.method, body.params));
        return;
      }
      // The hub's MCP server, scoped to this box: unprompted reads (a
      // `memory_propose` asks through the approvals on its own).
      if (body.method.startsWith('mcp.')) {
        send(res, 200, await mcpRpc(reg)(body.method, body.params));
        return;
      }
      // The box's share of the skills library: unprompted, box-scoped by its
      // registration's selection, not worktree-scoped.
      if (body.method.startsWith('skills.')) {
        send(
          res,
          200,
          await runSkillsRpc(
            custody,
            reg.skills,
            body.method,
            body.params,
            skillContextForRegistration(reg),
          ),
        );
        return;
      }
      if (body.method === 'agents.list') {
        send(res, 200, {
          exitCode: 0,
          stdout: JSON.stringify(buildAgentDescriptors({ boxAgents: registrationAgents(reg) })),
          stderr: '',
        });
        return;
      }
      if (body.method === 'git.pushed') {
        // A REPORT, not a push: the box pushed with its own credentials (a
        // leased control-plane token, or `git.pushMode=direct`), so it never
        // reached the executor that records every other push. Nothing here runs
        // git or touches a remote — the host-repo guard on the real push stands
        // untouched — and it answers 0 either way: a row is not worth failing a
        // push that already succeeded.
        const notice = body.params as (GitRpcParams & BoxPushNotice) | undefined;
        // A cloud registration lists only `/workspace` until it records every
        // repo, so a seeded nested repo there keeps the row it always had.
        const pushedTarget = resolveGitTarget(reg, notice);
        const tree = pushedTarget.ok
          ? pushedTarget.worktree
          : reg.kind === 'cloud'
            ? resolveProjectWorktree(reg, notice?.path ?? '/workspace')
            : null;
        const sanctioned = tree?.sanctionedBranch ?? tree?.branch;
        const pushedOrigin = await hostOriginUrl(reg, tree);
        void recordBoxPushed(
          {
            boxId: reg.boxId,
            boxName: reg.name,
            hostPath: tree?.hostMainRepo ?? '',
            ...(sanctioned ? { branch: sanctioned } : {}),
            ...(pushedOrigin ? { originUrl: pushedOrigin } : {}),
          },
          notice ?? {},
        );
        send(res, 200, { exitCode: 0, stdout: '', stderr: '' });
        return;
      }
      if (body.method === 'git.push' || body.method === 'git.fetch') {
        // Cloud box reaching this host-mode relay directly over the forwarder
        // (rather than via the poller): run the cloud bundle pull-back executor,
        // which does its own gating and pushes via the host workspace.
        if (reg.kind === 'cloud') {
          const action: HostAction = {
            id: '',
            boxId: reg.boxId,
            method: body.method,
            params: body.params,
            createdAt: new Date().toISOString(),
          };
          const result = await executeCloudAction(action, {
            backendName: reg.backend ?? '',
            boxId: reg.boxId,
            boxName: reg.name,
            prompts,
            subscribers,
            hostInitiatedTokens,
            autoApproveSafeHostActions: reg.autoApproveSafeHostActions,
            controlPlane: opts.controlPlane === true,
            ...(boxLinks ? { boxLinks } : {}),
            originUrl: reg.originUrl,
            ...(reg.ownerUserId ? { ownerUserId: reg.ownerUserId } : {}),
            ...(reg.worktrees ? { worktrees: reg.worktrees } : {}),
            boxAgents: registrationAgents(reg),
            history: historyRpc(reg),
            mcp: mcpRpc(reg),
            skills: (method, params) =>
              runSkillsRpc(custody, reg.skills, method, params, skillContextForRegistration(reg)),
            log,
            // The poller answers an executor failure with its message; this path
            // must too, or the box sees a bare 500.
          }).catch((err: unknown): HostActionResult => {
            const msg = err instanceof Error ? err.message : String(err);
            log(`${body.method} for box ${reg.boxId} failed: ${msg}`);
            return {
              exitCode: 1,
              stdout: '',
              stderr: `host action handler crashed: ${msg}\n`,
            };
          });
          send(res, result.exitCode === 0 ? 200 : 500, result);
          return;
        }
        // A repo the box was not created with is refused here, before any
        // gate, so it is never offered for approval and never pushed as the
        // root branch. A box with no matching worktree at all keeps its old
        // path (the gate, then the executor's "no worktree" error).
        const gitParams = body.params as GitRpcParams | undefined;
        const foreignRepo = foreignRepoRefusal(reg, gitParams);
        if (foreignRepo) {
          send(res, 500, { exitCode: 64, stdout: '', stderr: `${foreignRepo}\n` });
          return;
        }
        const gitTarget: GitTarget = resolveGitTarget(reg, gitParams);
        const targetTree = gitTarget.ok ? gitTarget.worktree : null;
        // Only `push` mutates the user's remote; fetch is read-only and noisy.
        // Publishing commits is the whole point of agentbox, so an ordinary
        // push runs silently to ANY branch; only the irreversible asks (see
        // `pushDestructiveReason`).
        let pushHostInitiated = false;
        if (body.method === 'git.push') {
          const hostOnlyParams = body.params as GitRpcParams | undefined;
          if (hostOnlyParams?.hostOnly) {
            // Landing the branch in the host's local repo publishes nothing,
            // so the push-confirm gate doesn't apply. Land and return.
            // Ungated, so a token never rejects here; it only says the hub's
            // route drove this landing and records it itself.
            const landHostInitiated = decideHostInitiatedPush({
              bypassPushGate: true,
              tokenClaimed: typeof hostOnlyParams.hostInitiated === 'string',
              consume: () =>
                hostInitiatedTokens.consume(
                  hostOnlyParams.hostInitiated,
                  reg.boxId,
                  'git.push',
                  hashRpcParams(hostOnlyParams),
                ),
            }).hostInitiated;
            const saveResult = await handleGitSaveToHost(reg, hostOnlyParams);
            const landTree = targetTree;
            const landSrc = landTree ? (landTree.sanctionedBranch ?? landTree.branch) : undefined;
            const landDest = landSrc ? resolveLandDest(landSrc, hostOnlyParams.as) : undefined;
            // Landing a branch on itself moves nothing: the box's commits are in
            // the shared .git already.
            const landTips =
              landTree && landDest && landDest !== landSrc
                ? parsePushedTips(saveResult.stderr ?? '', landDest)
                : undefined;
            if (saveResult.exitCode === 0 && landTree && landDest && landTips) {
              void recordBoxGitPush(
                {
                  boxId: reg.boxId,
                  boxName: reg.name,
                  hostPath: landTree.hostMainRepo,
                  branch: landDest,
                },
                { hostInitiated: landHostInitiated, hostOnly: true },
                saveResult,
                {
                  repo: landTree.hostMainRepo,
                  ref: `refs/heads/${landDest}`,
                  branch: landDest,
                  ...(landTips.before ? { before: landTips.before } : {}),
                },
              );
            }
            send(res, saveResult.exitCode === 0 ? 200 : 500, saveResult);
            return;
          }
          const params = body.params as GitRpcParams | undefined;
          const worktree = targetTree;
          // Checked again where git runs; here so nobody is asked to approve a
          // push that is then refused.
          const badRemote = worktree
            ? await boxRemoteRefusal(worktree.hostMainRepo, params?.remote)
            : null;
          if (badRemote) {
            send(res, 500, { exitCode: 64, stdout: '', stderr: `git push: ${badRemote}\n` });
            return;
          }
          // The docker relay chooses the branch it pushes — the worktree's
          // host-selected `sanctionedBranch` (updated by `agentbox git
          // checkout`), falling back to the create-time `branch` — and then
          // appends the box's argv tail, which git may read as further
          // refspecs. `pushDestructiveReason` judges the assembled push: adding
          // commits to any branch is ordinary work and runs silently, while a
          // deletion, a rewrite of history the box did not create, or an argv
          // that escapes the target asks. The branch itself no longer decides,
          // so `box.autoApproveSafeHostActions` does not apply here.
          const dockerPushBranch = worktree?.sanctionedBranch ?? worktree?.branch;
          const destructiveWhy = pushDestructiveReason(
            sanitizeGitArgs(params?.args),
            dockerPushBranch,
          );
          const bypassPushGate = destructiveWhy === null;
          if (bypassPushGate) {
            prompts.noteAutoApprove(
              reg.boxId,
              {
                kind: 'confirm',
                message: `git push to ${dockerPushBranch ?? '(unregistered branch)'}${repoSuffix(reg, worktree)} from box ${reg.name}`,
                context: { command: 'git push', cwd: params?.path, argv: params?.args },
              },
              'safe: ordinary push',
            );
          }
          // Host-initiated pushes (driven by `agentbox git push <box>`) skip
          // the confirm prompt — but only if the host CLI minted a valid,
          // unexpired, scope-matched, params-hash-bound token via
          // /admin/host-initiated/mint. If a token is *present* but doesn't
          // validate (wrong scope, mutated params, expired, replayed), reject
          // hard: that's an attack signal (the only way to get a token is to
          // mint one host-side, and a legitimate host call always sends what
          // it minted for). Fall through to the prompt only when no token was
          // claimed — that's the normal agent-initiated path.
          //
          // The token is validated on the BYPASS path too (see
          // `decideHostInitiatedPush`): it is also the only way the relay knows
          // the host drove this push, which decides who owns its timeline row.
          // The hard rejection stays gate-only, so a scratch-branch push that
          // works today cannot start failing.
          const incomingHash = hashRpcParams(params);
          const decision = decideHostInitiatedPush({
            bypassPushGate,
            tokenClaimed: typeof params?.hostInitiated === 'string',
            consume: () =>
              hostInitiatedTokens.consume(
                params?.hostInitiated,
                reg.boxId,
                'git.push',
                incomingHash,
              ),
          });
          pushHostInitiated = decision.hostInitiated;
          if (decision.reject) {
            send(res, 500, {
              exitCode: 10,
              stdout: '',
              stderr:
                'host-initiated token rejected: invalid, expired, or bound to different params\n',
            });
            return;
          }
          if (!bypassPushGate && !decision.hostInitiated) {
            const gate = await gateApproval(gateDeps, reg.boxId, 'git.push', body.params, {
              kind: 'confirm',
              message: `Allow git push${repoSuffix(reg, worktree)} from box ${reg.name}? It ${destructiveWhy ?? 'needs confirmation'}.`,
              detail:
                `${resolveRemote(params?.remote)} ${dockerPushBranch ?? ''} ${(params?.args ?? []).join(' ')}`.trim(),
              defaultAnswer: 'n',
              context: {
                command: 'git push',
                cwd: params?.path,
                argv: params?.args,
              },
            });
            // Poll mode: parked — the box polls /rpc/status/<promptId> for the
            // verdict + result (the push runs there, on approval).
            if (gate.kind === 'pending') {
              send(res, 202, { status: 'pending', promptId: gate.promptId });
              return;
            }
            if (gate.kind === 'deny') {
              send(res, 500, { exitCode: 10, stdout: '', stderr: 'denied by user\n' });
              return;
            }
          }
        }
        const pushParams = body.params as GitRpcParams | undefined;
        const pushTree = body.method === 'git.push' ? targetTree : undefined;
        const pushBranch = pushTree ? (pushTree.sanctionedBranch ?? pushTree.branch) : undefined;
        // The old tip has to be read before the push moves it; only for a push
        // the timeline hook will record (a host-initiated one is the hub's).
        const pushStat =
          pushTree && pushBranch && !pushHostInitiated
            ? {
                repo: pushTree.hostMainRepo,
                ref: pushedRef(pushBranch, { remote: resolveRemote(pushParams?.remote) }),
                branch: pushBranch,
              }
            : undefined;
        const pushBefore = pushStat ? await readRefTip(pushStat.repo, pushStat.ref) : undefined;
        const result = await handleGitRpc(reg, body.method, pushParams);
        if (body.method === 'git.push' && result.exitCode === 0 && pushTree) {
          void recordBoxGitPush(
            {
              boxId: reg.boxId,
              boxName: reg.name,
              hostPath: pushTree.hostMainRepo,
              ...(pushBranch ? { branch: pushBranch } : {}),
            },
            { hostInitiated: pushHostInitiated, hostOnly: Boolean(pushParams?.hostOnly) },
            result,
            pushStat ? { ...pushStat, ...(pushBefore ? { before: pushBefore } : {}) } : undefined,
          );
        }
        const status = result.exitCode === 0 ? 200 : 500;
        send(res, status, result);
        return;
      }
      if (body.method === 'git.lease-token') {
        // The hosted-plane equivalent of git.push: instead of the relay pushing,
        // it leases a repo-scoped GitHub-App token and the box pushes directly.
        // This is the one push-shaped RPC that still gates on the branch rather
        // than on what the push does — because there IS no argv to judge here.
        // The leased token bypasses `pushDestructiveReason` entirely: with it
        // the box can delete or force-push any ref, and the relay never sees
        // the command. Handing it out is therefore the decision, so anything
        // but the box's own scratch branch asks.
        const params = body.params as GitRpcParams | undefined;
        const leaseRefusal = foreignRepoRefusal(reg, params);
        if (leaseRefusal) {
          send(res, 500, { exitCode: 64, stdout: '', stderr: `${leaseRefusal}\n` });
          return;
        }
        const leaseTarget = resolveGitTarget(reg, params);
        const worktree = leaseTarget.ok ? leaseTarget.worktree : null;
        const leaseOrigin = await hostOriginUrl(reg, worktree);
        const isAgentboxBranch = isScratchBranch(worktree?.branch);
        if (!isAgentboxBranch) {
          const gate = await gateApproval(gateDeps, reg.boxId, 'git.lease-token', body.params, {
            kind: 'confirm',
            message: `Allow box ${reg.name} to lease a push token for ${leaseOrigin ?? 'its repo'}?`,
            detail: `branch ${worktree?.branch ?? '(unregistered)'}`,
            defaultAnswer: 'n',
            context: { command: 'git lease-token', cwd: params?.path },
          });
          if (gate.kind === 'pending') {
            send(res, 202, { status: 'pending', promptId: gate.promptId });
            return;
          }
          if (gate.kind === 'deny') {
            send(res, 500, { exitCode: 10, stdout: '', stderr: 'denied by user\n' });
            return;
          }
        }
        const result = await leaseTokenResult(leaser, reg, leaseOrigin);
        send(res, result.exitCode === 0 ? 200 : 500, result);
        return;
      }
      if (
        hostReach &&
        brokersToHostReach({
          controlPlane: opts.controlPlane === true,
          boxKind: reg.kind,
          method: body.method,
          workspaceHere: reg.kind === 'cloud' && (await boxWorkspaceExistsHere(reg.boxId)),
        })
      ) {
        // A control box has neither the user's files nor a live checkout to
        // resolve them against, so it brokers instead of executing: park the
        // action for the machine that does, and let THAT machine gate it. The
        // gate belongs with the executor — deciding "contained in the project"
        // here would judge a path that does not exist on this disk (it is the
        // create job's deleted temp clone), which is how a copy the user never
        // saw got auto-approved as safe.
        //
        // `tool.*` travels for the same reason and lands in the same place: a
        // grant is a per-project file on the machine that made it, and the
        // binary it names is installed THERE. Executing here read grants from
        // that same deleted directory and would have run the control box's
        // binaries under the user's tool name.
        // Captures write under the first prefix; a cached read tries them all.
        const cachePrefixes = cpCachePrefixes(reg);
        // Which PCs may serve it (multi-PC Phase 4): the box's origin PC, then
        // another PC with a checkout of the repo. A PC with a different
        // checkout, or none, is never offered the action.
        // Host tools never consult the registry (origin only), so skip the read.
        const routing = hostReachRouteFor(
          reg,
          body.method,
          body.params,
          body.method.startsWith('cp.') ? await listCheckouts().catch(() => []) : [],
          deviceAuth?.ownerOf ? (id) => deviceAuth.ownerOf!(id) : undefined,
          reg.ownerUserId && deviceAuth?.devicesOf
            ? deviceAuth.devicesOf(reg.ownerUserId)
            : undefined,
        );
        if (routing.kind === 'refused') {
          send(res, 500, { exitCode: 64, stdout: '', stderr: `${routing.error}\n` });
          return;
        }
        const outcome = await hostReach.request(reg.boxId, body.method, body.params, {
          cachePrefix: cachePrefixes[0]!,
          ...(routing.kind === 'routed'
            ? {
                route: {
                  ...routing.route,
                  box: {
                    name: reg.name,
                    ...(reg.backend ? { backend: reg.backend } : {}),
                    ...(reg.originMachineId ? { originMachineId: reg.originMachineId } : {}),
                    ...(reg.agent ? { agent: reg.agent } : {}),
                    ...(reg.agents ? { agents: reg.agents } : {}),
                    ...(reg.autoApproveSafeHostActions === false
                      ? { autoApproveSafeHostActions: false }
                      : {}),
                  },
                },
              }
            : {}),
        });
        const tried = outcome.kind === 'unreachable' ? describeTried(outcome.tried) : '';
        // The lead names what happened: a machine that answered "no" was there,
        // so "not connected, start AgentBox" would send the user the wrong way.
        const reachReason: HostReachUnreachable =
          outcome.kind === 'unreachable' && outcome.tried?.some((t) => t.reason === 'declined')
            ? 'declined'
            : outcome.kind === 'unreachable'
              ? outcome.reason
              : 'never-connected';
        if (outcome.kind === 'result') {
          send(res, outcome.result.exitCode === 0 ? 200 : 500, outcome.result);
          return;
        }
        log(`${body.method} for ${reg.boxId}: host unreachable (${outcome.reason})`);
        // Tools have no fallback by design: a cached file is still that file,
        // but "some binary of the same name on another machine" is a different
        // program. Say the machine is offline and stop.
        if (body.method.startsWith('tool.')) {
          send(res, 500, {
            exitCode: 69,
            stdout: '',
            stderr: toolUnreachableMessage(reg.name, reachReason) + tried,
          });
          return;
        }
        // A download WRITES the box's files into the project it was created
        // from: only that computer may take it (another clone would have its
        // working tree overwritten), and there is nothing to cache or park.
        if (body.method.startsWith('download.')) {
          send(res, 500, {
            exitCode: 69,
            stdout: '',
            stderr:
              downloadUnreachableMessage(
                reg.name,
                reachReason,
                reg.originMachineLabel,
                parseDownloadKind(body.method),
              ) + tried,
          });
          return;
        }
        // The machine is offline — but a copy it made earlier may be in custody.
        // Only reads can be served that way: an outbound copy has nowhere to go
        // until that machine is back (see the outbox in `cp.toHost` below).
        if (body.method === 'cp.fromHost') {
          const cached = await serveCachedCp({
            params: body.params as CpRpcParams | undefined,
            reg,
            custody,
            cachePrefixes,
            prompts,
            subscribers,
            log,
          });
          if (cached) {
            send(res, cached.exitCode === 0 ? 200 : 500, cached);
            return;
          }
        } else {
          // Outbound: nothing to fall back to, but the bytes are still in the
          // box. Take them now and hold them for the machine, rather than
          // letting an agent's output evaporate because a laptop was shut.
          const parked = await parkOutboundCp({
            params: body.params as CpRpcParams | undefined,
            reg,
            custody,
            maxBytes: custodyMaxBlobBytes,
            log,
          });
          if (parked) {
            send(res, parked.exitCode === 0 ? 200 : 500, parked);
            return;
          }
        }
        send(res, 500, {
          exitCode: 69,
          stdout: '',
          stderr:
            cpUnreachableMessage(body.method as CpMethod, reg.name, reachReason, {
              cacheMiss: body.method === 'cp.fromHost',
            }) + tried,
        });
        return;
      }
      if (body.method === 'cp.toHost' || body.method === 'cp.fromHost') {
        const params = body.params as CpRpcParams | undefined;
        let norm: { sources: string[]; dest: string };
        try {
          norm = normalizeCpParams(body.method, params);
        } catch (err) {
          send(res, 400, { error: err instanceof Error ? err.message : String(err) });
          return;
        }
        if (
          params!.exclude !== undefined &&
          (!Array.isArray(params!.exclude) || params!.exclude.some((p) => typeof p !== 'string'))
        ) {
          send(res, 400, { error: 'cp.* exclude must be an array of strings' });
          return;
        }
        const direction = body.method === 'cp.toHost' ? 'box -> host' : 'host -> box';
        // Resolve host paths against THIS box's workspace so a relative path
        // doesn't land under the relay daemon's CWD (whichever project started
        // the relay), and so the consent prompt shows the real destination.
        const workspacePath = await boxWorkspacePath(reg.boxId);
        const {
          argv: cpArgs,
          detail,
          contextArgv,
        } = buildCpArgv({
          method: body.method,
          boxName: reg.name,
          sources: norm.sources,
          dest: norm.dest,
          resolveHost: (p) => resolveHostPath(workspacePath, p),
          flags: cpFlags(params!),
        });
        const detailParts = [detail];
        if (params!.exclude && params!.exclude.length > 0) {
          detailParts.push(`exclude: ${params!.exclude.join(', ')}`);
        }
        if (params!.defaultExcludes === false) detailParts.push('(default excludes off)');
        if (params!.yes) detailParts.push('(over size limit — confirmed)');
        // Auto-approve a transfer that stays inside the box's project folder
        // (box->host: check the dest; host->box: check the sources, keeping
        // secret files behind the prompt). Anything else prompts as before.
        const cpHostPaths =
          body.method === 'cp.toHost'
            ? [resolveHostPath(workspacePath, norm.dest)]
            : norm.sources.map((s) => resolveHostPath(workspacePath, s));
        const cpAuto = await canAutoApproveTransfer({
          enabled: reg.autoApproveSafeHostActions !== false,
          workspacePath,
          hostPaths: cpHostPaths,
          checkSecret: body.method === 'cp.fromHost',
          carried: body.method === 'cp.fromHost' ? await boxCarriedHostPaths(reg.boxId) : undefined,
        });
        if (cpAuto) {
          prompts.noteAutoApprove(
            reg.boxId,
            {
              kind: 'confirm',
              message: `cp (${direction}) on ${reg.name}`,
              detail: detailParts.join('\n'),
              context: { command: body.method, argv: contextArgv },
            },
            body.method === 'cp.toHost'
              ? 'safe: contained copy to host'
              : 'safe: contained copy from host',
          );
        } else {
          const verdict = await askPrompt(prompts, subscribers, reg.boxId, {
            kind: 'confirm',
            message: `Allow cp (${direction}) on ${reg.name}?`,
            detail: detailParts.join('\n'),
            defaultAnswer: 'n',
            context: {
              command: body.method,
              argv: contextArgv,
            },
          });
          if (verdict.answer !== 'y') {
            send(res, 500, { exitCode: 10, stdout: '', stderr: 'denied by user\n' });
            return;
          }
        }
        const result = await handleCpRpc(cpArgs, workspacePath);
        const status = result.exitCode === 0 ? 200 : 500;
        send(res, status, result);
        return;
      }
      if (body.method === 'gh.exec') {
        const ghParams = body.params as GhExecRpcParams | undefined;
        const result = await handleGhExecRpc(
          reg,
          ghParams,
          prompts,
          subscribers,
          hostInitiatedTokens,
        );
        const ghTree =
          result.exitCode === 0
            ? resolveProjectWorktree(reg, ghParams?.path ?? '/workspace')
            : undefined;
        const ghOrigin = ghTree ? await hostOriginUrl(reg, ghTree) : undefined;
        if (ghTree) {
          void recordBoxGhResult(
            {
              boxId: reg.boxId,
              boxName: reg.name,
              hostPath: ghTree.hostMainRepo,
              branch: ghTree.sanctionedBranch ?? ghTree.branch,
              ...(ghOrigin ? { originUrl: ghOrigin } : {}),
            },
            Array.isArray(ghParams?.args)
              ? ghParams.args.filter((a): a is string => typeof a === 'string')
              : [],
            result,
          );
        }
        const status = result.exitCode === 0 ? 200 : 500;
        send(res, status, result);
        return;
      }
      if (body.method.startsWith('tool.')) {
        const result = await handleToolRpc(
          body.method,
          reg,
          body.params as Record<string, unknown> | undefined,
          prompts,
          subscribers,
        );
        const status = result.exitCode === 0 ? 200 : 500;
        send(res, status, result);
        return;
      }
      if (body.method === 'git.clone' || body.method === 'gh.repo.clone') {
        // Clone bundle-ship-back machinery is deferred to a follow-up PR
        // The shim + ctl plumbing is in place so the next iteration only has
        // to land the relay-side host clone + bundle + box transfer.
        send(res, 501, {
          exitCode: 64,
          stdout: '',
          stderr: `${body.method}: not yet implemented for this box. Run \`gh\` / \`git\` on the host directly for now.\n`,
        });
        return;
      }
      if (
        body.method === 'download.workspace' ||
        body.method === 'download.env' ||
        body.method === 'download.config' ||
        body.method === 'download.claude'
      ) {
        const params = body.params as DownloadRpcParams | undefined;
        const kind = parseDownloadKind(body.method);
        // Always asked, even `download.workspace` under
        // `box.autoApproveSafeHostActions`: it lands in the user's own project and
        // the box decides what overwrites it. The prompt says so, and where.
        const verdict = await askPrompt(prompts, subscribers, reg.boxId, {
          kind: 'confirm',
          message: `Allow download (${kind}) from ${reg.name}?`,
          detail: downloadApprovalDetail(kind, await boxWorkspacePath(reg.boxId)),
          defaultAnswer: 'n',
          context: {
            command: body.method,
            argv: params?.hostPath ? [params.hostPath] : [],
          },
        });
        if (verdict.answer !== 'y') {
          send(res, 500, { exitCode: 10, stdout: '', stderr: 'denied by user\n' });
          return;
        }
        const result = await handleDownloadRpc(reg, kind);
        const status = result.exitCode === 0 ? 200 : 500;
        send(res, status, result);
        return;
      }
      if (body.method === 'checkpoint.create') {
        const result = await handleCheckpointRpc(
          reg,
          body.params as CheckpointRpcParams | undefined,
        );
        const status = result.exitCode === 0 ? 200 : 500;
        send(res, status, result);
        return;
      }
      if (body.method === 'browser.open') {
        const params = body.params as BrowserOpenRpcParams | undefined;
        const url = typeof params?.url === 'string' ? params.url.trim() : '';
        if (!isOpenableUrl(url)) {
          // The scheme guard keeps a box from handing the host's `open` a
          // file path or app instead of a URL.
          send(res, 400, {
            exitCode: 64,
            stdout: '',
            stderr: 'browser.open: only http/https URLs are allowed\n',
          });
          return;
        }
        // Record the event and answer at once — never block the box on the
        // host user's decision. `routed` tells a current ctl that this relay
        // decides where the link opens, so the box does not open it too (an
        // older ctl opened it in the box before calling, and still does).
        await store.appendEvent(
          { boxId: reg.boxId, type: 'browser-open', payload: { url } },
          await tenantOfBox(store, reg.boxId),
        );
        const routed =
          process.env.AGENTBOX_PROMPT !== 'off' && (mode !== 'box' || hostActions !== undefined);
        const reply: BrowserOpenRpcResult = { exitCode: 0, stdout: '', stderr: '', routed };
        send(res, 200, reply);
        // Mirror the link to the host browser. Part of the safe host-action
        // subset (`box.autoApproveSafeHostActions`), so it normally just opens
        // — `browserOpenBudget` is what keeps a looping agent from spraying
        // tabs now that no prompt stands in the way. Skipped under
        // AGENTBOX_PROMPT=off so a headless box can't open host tabs at all.
        if (process.env.AGENTBOX_PROMPT !== 'off') {
          if (mode === 'box' && hostActions) {
            // Cloud: the in-sandbox relay has no SSE subscribers (the host
            // wrapper attaches to the host relay, not the in-sandbox one).
            // Queue a `browser.open.mirror` host action — the host poller
            // drains it, applies the same budget + open against host
            // subscribers, and resolves the parked entry. We don't await;
            // the host's verdict isn't reported back to the in-box agent
            // and `HostActionQueue.maxAgeMs` GCs the entry if it lingers.
            void hostActions.enqueue(reg.boxId, 'browser.open.mirror', { url });
          } else {
            // Offer it to whichever surface the human is at (footer, dashboard,
            // tray, hub web); only when nothing is attached AND this relay is
            // the human's own machine does it open here. See ./open-link.ts.
            void offerBrowserOpen(
              {
                prompts,
                subscribers,
                boxId: reg.boxId,
                boxName: reg.name,
                autoApproveSafe: reg.autoApproveSafeHostActions !== false,
                controlPlane: opts.controlPlane === true,
                ...(boxLinks ? { links: boxLinks } : {}),
                log,
              },
              url,
            ).catch(() => {
              /* best-effort: the box never observes the outcome */
            });
          }
        }
        return;
      }
      await store.appendEvent(
        {
          boxId: reg.boxId,
          type: 'rpc-unknown',
          payload: { method: body.method },
        },
        await tenantOfBox(store, reg.boxId),
      );
      send(res, 501, { error: 'rpc method not implemented', method: body.method });
      return;
    }

    // Poll-mode verdict + result for a parked approval (see ./permission.ts).
    // The box polls this after a `/rpc` returned `202 {promptId}`:
    //   - pending          → keep polling
    //   - denied/cancelled → exit 10
    //   - approved         → run the action once, cache the result, return it
    if (req.method === 'GET' && url.pathname.startsWith('/rpc/status/')) {
      const reg = await authBox(req, res);
      if (!reg) return;
      const promptId = decodeURIComponent(url.pathname.slice('/rpc/status/'.length));
      const row = await store.getPrompt(promptId, ALL_ORGANIZATIONS);
      if (!row || row.boxId !== reg.boxId) {
        send(res, 404, { error: 'no such prompt', promptId });
        return;
      }
      if (row.status === 'pending') {
        send(res, 200, { status: 'pending' });
        return;
      }
      if (row.answer !== 'y' || row.cancelled) {
        send(res, 200, {
          status: 'done',
          result: { exitCode: 10, stdout: '', stderr: 'denied by user\n' },
        });
        return;
      }
      // Approved. Idempotent: a cached result short-circuits re-polls; the box
      // polls sequentially so there is no concurrent first-execute race here.
      const cached = row.result;
      const result = cached ?? (await dispatchApprovedAction(reg, row.method, row.params));
      if (!cached) await store.setPromptResult(promptId, result, ALL_ORGANIZATIONS);
      send(res, 200, { status: 'done', result });
      return;
    }

    if (route === 'POST /admin/register-box') {
      const body = await readJsonBody<RegisterBoxBody>(req);
      if (
        !body ||
        typeof body.boxId !== 'string' ||
        typeof body.token !== 'string' ||
        typeof body.name !== 'string' ||
        body.boxId.length === 0 ||
        body.token.length === 0
      ) {
        send(res, 400, { error: 'expected {boxId, token, name}' });
        return;
      }
      const worktrees = sanitizeWorktrees(body.worktrees);
      // Only accept a finite positive integer; everything else (including the
      // common `undefined` from legacy boxes) drops to `undefined` and the
      // status-store falls back to the `<id>-<mnemonic>` segment shape.
      const projectIndex =
        typeof body.projectIndex === 'number' &&
        Number.isFinite(body.projectIndex) &&
        body.projectIndex > 0
          ? Math.trunc(body.projectIndex)
          : undefined;
      const kind = body.kind === 'cloud' ? 'cloud' : 'docker';
      if (!(await adminMayRegister(req, body.boxId))) {
        send(res, 403, { error: 'the box is registered by another organization' });
        return;
      }
      const existingReg = await store.getBox(body.boxId, ALL_ORGANIZATIONS).catch(() => undefined);
      const skillSelection = parseSkillSelection(body.skills);
      const mcpSelection = parseMcpSelection(body.mcp);
      const reg: BoxRegistration = {
        boxId: body.boxId,
        token: body.token,
        name: body.name,
        kind,
        backend:
          typeof body.backend === 'string' && body.backend.length > 0 ? body.backend : undefined,
        sandboxId:
          typeof body.sandboxId === 'string' && body.sandboxId.length > 0
            ? body.sandboxId
            : undefined,
        registeredAt: new Date().toISOString(),
        containerName:
          typeof body.containerName === 'string' && body.containerName.length > 0
            ? body.containerName
            : undefined,
        createdAt:
          typeof body.createdAt === 'string' && body.createdAt.length > 0
            ? body.createdAt
            : undefined,
        projectIndex,
        worktrees,
        previewUrl:
          typeof body.previewUrl === 'string' && body.previewUrl.length > 0
            ? body.previewUrl
            : undefined,
        previewToken:
          typeof body.previewToken === 'string' && body.previewToken.length > 0
            ? body.previewToken
            : undefined,
        bridgeToken:
          typeof body.bridgeToken === 'string' && body.bridgeToken.length > 0
            ? body.bridgeToken
            : undefined,
        autoApproveHostActions: body.autoApproveHostActions === true,
        // Default on: only an explicit `false` disables the safe subset, so an
        // older wire body without the field stays relaxed.
        autoApproveSafeHostActions: body.autoApproveSafeHostActions !== false,
        ...(skillSelection ? { skills: skillSelection } : {}),
        ...(mcpSelection ? { mcp: mcpSelection } : {}),
        // Kept from the stored registration when a re-register omits it (like
        // `repoKey` in `mergeRegistrationOrigin`): the box's MCP history scope
        // and skill bindings are keyed by it.
        originUrl:
          typeof body.originUrl === 'string' && body.originUrl.length > 0
            ? body.originUrl
            : existingReg?.originUrl,
        publicHost:
          typeof body.publicHost === 'string' && body.publicHost.length > 0
            ? body.publicHost
            : undefined,
        sandboxClass:
          typeof body.sandboxClass === 'string' && body.sandboxClass.length > 0
            ? body.sandboxClass
            : existingReg?.sandboxClass,
        image: typeof body.image === 'string' && body.image.length > 0 ? body.image : undefined,
        webPort:
          typeof body.webPort === 'number' && Number.isFinite(body.webPort) && body.webPort > 0
            ? Math.trunc(body.webPort)
            : undefined,
        // Kept from the stored registration when a re-register omits it (a
        // start, resume or rehydrate from a record that never learned the
        // agent): a registration REPLACES the entry, and an agentless one would
        // strip a service agent's gateway (`agents.list`).
        agent:
          typeof body.agent === 'string' && body.agent.length > 0
            ? body.agent
            : (existingReg?.agent ?? undefined),
        // Every agent the box runs. Merged with the stored list, never
        // replaced: agents are only ever added to a box, and a re-register from
        // another PC's older record must not drop one the hub added since.
        agents: mergeAgents(
          existingReg ? registrationAgents(existingReg) : undefined,
          sanitizeAgents(body.agents),
        ),
        // Kept from the stored registration when a re-register omits the field
        // (a start or resume from an older record): the relay routes a box's
        // refreshes by these, and a box on `work` must not read as `default`.
        // A body that carries `accounts` (even with no named one) replaces them.
        accounts:
          body.accounts === undefined ? existingReg?.accounts : sanitizeAccounts(body.accounts),
        // Kept from the stored registration when a re-register omits it, like
        // `agent`: a relaunch from a record that predates it must not strip it.
        llmProxy: sanitizeLlmProxy(body.llmProxy) ?? existingReg?.llmProxy,
        // Kept the same way: a relaunch from a record that predates it must not
        // drop the create-time choice.
        skipPermissions:
          sanitizeSkipPermissions(body.skipPermissions) ?? existingReg?.skipPermissions,
        remoteControl: sanitizeSkipPermissions(body.remoteControl) ?? existingReg?.remoteControl,
        projectSlug:
          typeof body.projectSlug === 'string' && body.projectSlug.length > 0
            ? body.projectSlug
            : undefined,
        // An enrolled PC never says whose a box is in its body: a box it
        // registers is its own person's, owner and creator alike. A box that
        // already has an owner keeps it (only a reassign changes one).
        ...mergeRegistrationOrigin(registerOwnerBody(body, deviceOf(req)), existingReg),
      };
      // A PC registers for the organization it was enrolled in, whatever it says.
      await store.registerBox(reg, deviceOf(req)?.tenant ?? parseTenant(body.tenant));
      log(
        `registered ${kind} box ${reg.boxId} (${reg.name})` +
          (worktrees && worktrees.length > 0
            ? ` with ${String(worktrees.length)} worktree(s)`
            : ''),
      );
      // Cloud boxes get a host-side poller so the host relay can mirror their
      // status into its BoxStatusStore (and, once the executor is wired,
      // drain queued host-only RPCs and post results back).
      if (kind === 'cloud' && reg.previewUrl && reg.bridgeToken) {
        try {
          const set = await getPollers();
          let statusWrites = Promise.resolve();
          set.start(reg.boxId, {
            boxId: reg.boxId,
            previewUrl: reg.previewUrl,
            bridgeToken: reg.bridgeToken,
            previewToken: reg.previewToken,
            onEvents: async (evs) => {
              for (const ev of evs) {
                // Credential updates carry a secret blob — route to the
                // fan-out handler, never into the host event ring buffer.
                if (ev.type === CREDENTIALS_UPDATED_EVENT && credentialsFanout) {
                  const verdict = await credentialsFanout.handle(reg.boxId, ev.payload);
                  log(
                    `credentials-updated box=${reg.boxId} accepted=${String(verdict.accepted)} (${verdict.reason})`,
                  );
                  continue;
                }
                if (ev.type === CREDENTIALS_DEAD_EVENT || ev.type === CREDENTIALS_ALIVE_EVENT) {
                  const verdict = await handleCredentialsDead(opts.history, reg, ev.payload, {
                    alive: ev.type === CREDENTIALS_ALIVE_EVENT,
                  });
                  log(
                    `${ev.type} box=${reg.boxId} recorded=${String(verdict.recorded)} (${verdict.reason})`,
                  );
                  continue;
                }
                await store.appendEvent(
                  {
                    boxId: reg.boxId,
                    type: ev.type,
                    payload: ev.payload,
                    ts: ev.ts,
                  },
                  await tenantOfBox(store, reg.boxId),
                );
              }
            },
            onStatus: (status) => {
              if (isValidBoxStatus(status)) {
                const snapshot = normalizeBoxStatus(status);
                // One after another, so a slow lookup cannot store an old status last.
                statusWrites = statusWrites
                  .then(async () => {
                    const tenant = await tenantOfBox(store, reg.boxId);
                    notifyBoxStatus(reg.boxId, snapshot, tenant);
                    await store.setStatus(reg.boxId, reg.name, reg.projectIndex, snapshot, tenant);
                  })
                  .catch((err: unknown) => {
                    log(
                      `box-status box=${reg.boxId} not stored: ${err instanceof Error ? err.message : String(err)}`,
                    );
                  });
                // Same reason as the direct-POST path above: this is the only
                // status source an attached footer has for a cloud box.
                subscribers.broadcast(reg.boxId, BOX_STATUS_EVENT, snapshot);
              }
            },
            // Drained host-only RPCs (git.push, …) run on the host via the
            // executor and the result is POSTed back to /bridge/action-result.
            // No backend name → no executor; the poller's default respond
            // already returns a "no executor" error so the box unblocks.
            onAction: reg.backend
              ? async (action, respond, run) => {
                  try {
                    // The CURRENT registration, not the one this poller was
                    // started with: an agent added to a running box
                    // (`agentbox openclaw <box>`) is a store write, and the
                    // box's next `agents.list` must already see it. Same for
                    // a reassigned owner, whose GitHub login gh then uses.
                    const current =
                      (await store.getBox(reg.boxId, ALL_ORGANIZATIONS).catch(() => undefined)) ??
                      reg;
                    const result = await executeCloudAction(action, {
                      run,
                      backendName: reg.backend!,
                      boxId: reg.boxId,
                      boxName: reg.name,
                      prompts,
                      subscribers,
                      hostInitiatedTokens,
                      autoApproveSafeHostActions: reg.autoApproveSafeHostActions,
                      controlPlane: opts.controlPlane === true,
                      ...(boxLinks ? { boxLinks } : {}),
                      originUrl: reg.originUrl,
                      ...(current.ownerUserId ? { ownerUserId: current.ownerUserId } : {}),
                      ...(reg.worktrees ? { worktrees: reg.worktrees } : {}),
                      boxAgents: registrationAgents(current),
                      history: historyRpc(reg),
                      mcp: mcpRpc(reg),
                      skills: (method, params) =>
                        runSkillsRpc(
                          custody,
                          reg.skills,
                          method,
                          params,
                          skillContextForRegistration(reg),
                        ),
                      log,
                    });
                    if (isUndeliverable(result)) return;
                    await respond(result);
                  } catch (err) {
                    await respond({
                      exitCode: 1,
                      stdout: '',
                      stderr: `host executor failed: ${err instanceof Error ? err.message : String(err)}\n`,
                    });
                  }
                }
              : undefined,
            // Self-heal a dead preview transport (hetzner SSH `-L` after a
            // ControlMaster death). The relay strips the `cloud:` prefix
            // the cloud-provider tags onto BoxRecord.container — what the
            // backend's `get(sandboxId)` expects is the bare sandbox id.
            recoverPreviewUrl: reg.backend
              ? async () =>
                  refreshCloudPreviewUrl(reg.backend!, reg.boxId, DEFAULT_BOX_RELAY_PORT, {
                    ...(reg.sandboxId ? { sandboxId: reg.sandboxId } : {}),
                    ...(reg.sandboxClass ? { sandboxClass: reg.sandboxClass } : {}),
                  })
              : undefined,
            logger: log,
          });
        } catch (err) {
          log(
            `failed to start cloud poller for ${reg.boxId}: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
      send(res, 204, null);
      return;
    }

    if (route === 'POST /admin/forget-box') {
      const body = await readJsonBody<{ boxId?: string }>(req);
      if (!body || typeof body.boxId !== 'string' || body.boxId.length === 0) {
        send(res, 400, { error: 'expected {boxId}' });
        return;
      }
      if (!(await adminSeesBox(req, body.boxId))) {
        send(res, 204, null);
        return;
      }
      const existed = await store.forgetBox(body.boxId, ALL_ORGANIZATIONS);
      await store.deleteStatus(body.boxId, ALL_ORGANIZATIONS);
      if (pollers) await pollers.stop(body.boxId);
      closePcMcp(body.boxId);
      log(`forgot box ${body.boxId} (existed=${String(existed)})`);
      send(res, 204, null);
      return;
    }

    if (route === 'POST /admin/stop-poller') {
      const body = await readJsonBody<{ boxId?: string }>(req);
      if (!body || typeof body.boxId !== 'string' || body.boxId.length === 0) {
        send(res, 400, { error: 'expected {boxId}' });
        return;
      }
      // Deliberately NOT forget-box: the registration and status survive, so
      // `list`/the hub keep showing the box. This only silences the poller,
      // which has nothing to talk to while the box is paused — and on an
      // auto-resuming backend (e2b) would otherwise wake it right back up.
      if (pollers && (await adminSeesBox(req, body.boxId))) await pollers.stop(body.boxId);
      send(res, 204, null);
      return;
    }

    if (route === 'GET /admin/box-status') {
      const box = url.searchParams.get('box') ?? '';
      const status = box ? await store.getStatus(box, adminFilter(req)) : undefined;
      if (!status) {
        send(res, 404, { error: 'no status for box', box });
        return;
      }
      send(res, 200, status);
      return;
    }

    if (route === 'GET /admin/events') {
      const since = Number.parseInt(url.searchParams.get('since') ?? '0', 10) || 0;
      const box = url.searchParams.get('box') ?? undefined;
      const list = await store.listEvents(since, box ?? undefined, adminFilter(req));
      send(res, 200, { events: list });
      return;
    }

    if (route === 'GET /admin/registry') {
      // Redact tokens; callers on the admin path don't need them and we don't
      // want them showing up in logs if someone curls this.
      const redacted = (await store.listBoxes(adminFilter(req))).map((r) => ({
        boxId: r.boxId,
        name: r.name,
        registeredAt: r.registeredAt,
        containerName: r.containerName,
        createdAt: r.createdAt,
        projectIndex: r.projectIndex,
        worktrees: r.worktrees ?? [],
      }));
      send(res, 200, { boxes: redacted });
      return;
    }

    if (route === 'GET /admin/prompts') {
      // One-shot snapshot of pending host-action approvals for a box. The SSE
      // `/stream` variant is for long-lived wrappers; this is for an
      // orchestrator (or `agentbox agent approvals`) that wants to inspect the
      // backlog, answer via /admin/prompts/answer, and move on without holding
      // a stream open. `boxId=` required, same as /stream.
      const boxId = url.searchParams.get('boxId') ?? '';
      if (boxId.length === 0) {
        send(res, 400, { error: 'missing boxId query param' });
        return;
      }
      if (!(await adminSeesPromptsOf(req, boxId))) {
        send(res, 404, { error: 'no such box' });
        return;
      }
      // Poll mode parks prompts in the store; block mode keeps them in-process.
      const pending =
        promptMode === 'poll'
          ? (await store.listPendingPrompts(boxId, ALL_ORGANIZATIONS)).map((r) => r.ev)
          : prompts.forBox(boxId);
      send(res, 200, { prompts: pending });
      return;
    }

    if (route === 'GET /admin/prompts/stream') {
      // Per-box SSE channel. The wrapper (apps/cli/src/wrapped-pty) subscribes
      // and stays connected; we push prompt-ask events on broadcast and a
      // periodic ping so the wrapper can detect a dead socket without traffic.
      // `boxId=` is required so a host with multiple boxes only sees its own
      // box's prompts (the wrapper attaches per-box anyway).
      const boxId = url.searchParams.get('boxId') ?? '';
      if (boxId.length === 0) {
        send(res, 400, { error: 'missing boxId query param' });
        return;
      }
      if (!(await adminSeesPromptsOf(req, boxId))) {
        send(res, 404, { error: 'no such box' });
        return;
      }
      res.statusCode = 200;
      res.setHeader('Content-Type', 'text/event-stream');
      res.setHeader('Cache-Control', 'no-cache');
      res.setHeader('Connection', 'keep-alive');
      // Helps with proxies (e.g. nginx) that would otherwise buffer the
      // chunked response. The relay binds to loopback so this is belt-and-
      // suspenders, but the cost is one extra header.
      res.setHeader('X-Accel-Buffering', 'no');
      if (typeof res.flushHeaders === 'function') res.flushHeaders();
      res.write(': connected\n\n');
      subscribers.add(boxId, res);
      // Flush any prompts that arrived while no wrapper was attached — per
      // the design we block indefinitely on the in-box RPC, so a backlog can
      // build up between detach and reattach.
      for (const ev of prompts.forBox(boxId)) {
        res.write(`event: prompt-ask\ndata: ${JSON.stringify(ev)}\n\n`);
      }
      // Then any active notices, so a wrapper attaching mid-checkpoint still
      // sees the in-progress warning (prompts first — they outrank notices).
      for (const ev of notices.forBox(boxId)) {
        res.write(`event: notice-set\ndata: ${JSON.stringify(ev)}\n\n`);
      }
      const heartbeat = setInterval(() => {
        try {
          res.write(`event: ping\ndata: {"ts":"${new Date().toISOString()}"}\n\n`);
        } catch {
          /* dead socket; close handler below removes */
        }
      }, SSE_HEARTBEAT_MS);
      if (typeof heartbeat.unref === 'function') heartbeat.unref();
      res.on('close', () => {
        clearInterval(heartbeat);
        subscribers.remove(boxId, res);
      });
      return;
    }

    if (route === 'POST /admin/prompts/answer') {
      const body = await readJsonBody<PromptAnswerBody>(req);
      if (!isPromptAnswerBody(body)) {
        send(res, 400, { error: 'expected {id, answer:"y"|"n", cancelled?}' });
        return;
      }
      // Poll mode: the answer lands on the store row; the box's /rpc/status
      // poll picks it up and runs (or denies) the parked action.
      if (promptMode === 'poll') {
        const row = await store.getPrompt(body.id, adminFilter(req));
        const hit = await store.answerPrompt(
          body.id,
          body.answer,
          body.cancelled,
          adminFilter(req),
        );
        if (!hit) {
          send(res, 404, { error: 'no pending prompt with that id' });
          return;
        }
        if (row) subscribers.broadcast(row.boxId, 'prompt-resolved', { id: body.id });
        send(res, 204, null);
        return;
      }
      // Block mode: resolve the in-process pending Promise (the parked /rpc
      // call unblocks and runs/denies inline). Find the owning box first so we
      // can target the prompt-resolved broadcast (other wrappers clear their
      // stale footer).
      const targetBox = prompts.boxFor(body.id);
      const tagged = prompts.organizationFor(body.id);
      const tenant = deviceOf(req)?.tenant;
      const sees = tagged
        ? !tenant || tagged === tenant.organizationId
        : !targetBox || (await adminSeesBox(req, targetBox));
      if (!sees) {
        send(res, 404, { error: 'no pending prompt with that id' });
        return;
      }
      const hit = prompts.resolve(
        body.id,
        body.answer,
        body.cancelled,
        body.openedByClient,
        body.openIn,
      );
      if (!hit) {
        // Already answered (idempotent) or never existed.
        send(res, 404, { error: 'no pending prompt with that id' });
        return;
      }
      if (targetBox) {
        subscribers.broadcast(targetBox, 'prompt-resolved', { id: body.id });
      }
      send(res, 204, null);
      return;
    }

    if (route === 'POST /admin/host-initiated/mint') {
      // Host CLI mints a one-time token before invoking `agentbox-ctl` in a
      // box for a credentialed RPC. The token is scoped to
      // (boxId, method, paramsHash) and consumed on first use.
      // See ./host-initiated.ts for rationale.
      //
      // paramsHash is mandatory in practice — without it a box that
      // harvests the token from agentbox-ctl's /proc/<pid>/cmdline could
      // replay it with mutated args. Accept `null` only for callers that
      // intentionally opt out (none today).
      const body = await readJsonBody<{
        boxId?: string;
        method?: string;
        paramsHash?: string | null;
        ttlMs?: number;
      }>(req);
      if (
        !body ||
        typeof body.boxId !== 'string' ||
        body.boxId.length === 0 ||
        typeof body.method !== 'string' ||
        body.method.length === 0
      ) {
        send(res, 400, { error: 'expected {boxId, method, paramsHash, ttlMs?}' });
        return;
      }
      // Allow `paramsHash: null` (explicit opt-out) or a hex string.
      let paramsHash: string | null;
      if (body.paramsHash === null || body.paramsHash === undefined) {
        paramsHash = null;
      } else if (typeof body.paramsHash === 'string' && /^[0-9a-f]{64}$/.test(body.paramsHash)) {
        paramsHash = body.paramsHash;
      } else {
        send(res, 400, { error: 'paramsHash must be a 64-hex sha256 string or null' });
        return;
      }
      const ttlMs =
        typeof body.ttlMs === 'number' && Number.isFinite(body.ttlMs) && body.ttlMs > 0
          ? body.ttlMs
          : undefined;
      const token = hostInitiatedTokens.mint(body.boxId, body.method, paramsHash, ttlMs);
      log(
        `host-initiated-mint box=${body.boxId} method=${body.method} paramsBound=${paramsHash !== null}`,
      );
      send(res, 200, { token });
      return;
    }

    if (route === 'POST /admin/notices/set') {
      const body = await readJsonBody<SetNoticeBody>(req);
      if (
        !body ||
        typeof body.boxId !== 'string' ||
        body.boxId.length === 0 ||
        typeof body.kind !== 'string' ||
        body.kind.length === 0 ||
        typeof body.message !== 'string' ||
        body.message.length === 0
      ) {
        send(res, 400, { error: 'expected {boxId, kind, message}' });
        return;
      }
      const ttlMs =
        typeof body.ttlMs === 'number' && Number.isFinite(body.ttlMs) && body.ttlMs > 0
          ? body.ttlMs
          : undefined;
      const id = notices.set(body.boxId, body.kind, body.message, ttlMs);
      log(`notice-set box=${body.boxId} kind=${body.kind} id=${id}`);
      send(res, 200, { id });
      return;
    }

    if (route === 'POST /admin/queue/enqueue') {
      // The CLI's `submitQueueJob` writes the manifest first, then POSTs here
      // so the relay's scheduler runs immediately instead of waiting for the
      // next periodic tick. Body is informational — the source of truth is
      // the manifest on disk.
      const body = await readJsonBody<{ id?: string }>(req);
      if (!body || typeof body.id !== 'string' || body.id.length === 0) {
        send(res, 400, { error: 'expected {id}' });
        return;
      }
      log(`queue-enqueue id=${body.id}`);
      queuePoke?.();
      send(res, 204, null);
      return;
    }

    if (route === 'POST /admin/notices/clear') {
      const body = await readJsonBody<ClearNoticeBody>(req);
      if (!body || typeof body.id !== 'string' || body.id.length === 0) {
        send(res, 400, { error: 'expected {boxId, id}' });
        return;
      }
      notices.clear(body.id);
      log(`notice-clear id=${body.id}`);
      send(res, 204, null);
      return;
    }

    if (uiHandler) {
      uiHandler(req, res);
      return;
    }
    send(res, 404, { error: 'not found', route });
  }

  /**
   * Run a host action that has already cleared its approval gate (poll mode:
   * the box reached `/rpc/status` after a `y`). No re-gating here. Extended per
   * method as the hosted plane grows.
   */
  async function dispatchApprovedAction(
    reg: BoxRegistration,
    method: string,
    params: unknown,
  ): Promise<GitRpcResult> {
    if (method === 'git.push' || method === 'git.fetch') {
      return handleGitRpc(reg, method, params as GitRpcParams | undefined);
    }
    if (method === 'git.lease-token') {
      const target = resolveGitTarget(reg, params as GitRpcParams | undefined);
      return leaseTokenResult(
        leaser,
        reg,
        await hostOriginUrl(reg, target.ok ? target.worktree : null),
      );
    }
    return {
      exitCode: 64,
      stdout: '',
      stderr: `relay: no approved-action executor for ${method}\n`,
    };
  }

  async function authBox(
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<BoxRegistration | null> {
    const token = bearerToken(req);
    if (token.length === 0) {
      send(res, 401, { error: 'missing bearer token' });
      return null;
    }
    const match = await store.authenticateBox(token, ALL_ORGANIZATIONS);
    if (!match) {
      send(res, 401, { error: 'unknown box token' });
      return null;
    }
    return match;
  }

  return {
    server,
    store,
    registry,
    events,
    statusStore,
    prompts,
    subscribers,
    notices,
    hubNotifier,
    custody,
    hostActions: hostActions ?? undefined,
    hostReach: hostReach ?? undefined,
    ...(pcMcp ? { pcMcp } : {}),
    url: `http://${host}:${String(opts.port)}`,
    setQueuePoke: (fn) => {
      queuePoke = fn;
    },
    pokeQueue: () => {
      queuePoke?.();
    },
    stopCloudPoller: async (boxId) => {
      if (pollers) await pollers.stop(boxId);
    },
    ...(historyRelay ? { history: historyRelay } : {}),
    credentialsFanout,
    close: async () => {
      historyRelay?.stop();
      if (pollers) await pollers.stopAll();
      // Settles every parked copy as unreachable, so an in-flight `cp` fails
      // fast on hub restart instead of hanging until the box's own timeout.
      hostReach?.stop();
      await pcMcp?.close();
      await new Promise<void>((resolve, reject) => {
        server.close((err) => {
          if (err) reject(err);
          else resolve();
        });
      });
    },
  };
}

/**
 * The remote a worktree acts on, as the host knows it: the registered one
 * (`registeredOriginUrl`), else, for a nested repo registered before entries
 * carried an origin, its host repo's own `origin`. With no worktree, the
 * registration's, as before. Never a URL the box sent.
 */
async function hostOriginUrl(
  reg: BoxRegistration,
  w: BoxWorktree | null | undefined,
): Promise<string | undefined> {
  if (!w) return reg.originUrl;
  const registered = registeredOriginUrl(reg, w);
  if (registered || !w.hostMainRepo || !existsSync(w.hostMainRepo)) return registered;
  const r = await runHostCommand([realGit(), '-C', w.hostMainRepo, 'remote', 'get-url', 'origin']);
  const url = r.exitCode === 0 ? r.stdout.trim() : '';
  return url ? stripRepoUrlCredentials(url) : undefined;
}

/**
 * Where an approval names the repo: nothing on a box with one repo (its text
 * stays exactly as it was), ` in <dir>` on a box with several.
 */
function repoSuffix(reg: BoxRegistration, w: BoxWorktree | null | undefined): string {
  return w && isMultiRepo(reg) ? ` in ${worktreeLabel(w)}` : '';
}

/**
 * git.push --host-only: make the box's branch available in the host's *local*
 * repo without pushing to any remote. Docker boxes commit against the
 * bind-mounted `.git/`, so the box's branch ref already lives in the host repo;
 * we just copy it to the requested destination ref via a self-fetch (which
 * enforces fast-forward and works even though the source branch is checked out
 * in the worktree). When the destination equals the source branch this is a
 * no-op success — the branch is already on the host.
 */
async function handleGitSaveToHost(
  reg: BoxRegistration,
  params: GitRpcParams | undefined,
): Promise<GitRpcResult> {
  const target = resolveGitTarget(reg, params);
  if (!target.ok) return { exitCode: 64, stdout: '', stderr: target.error };
  const worktree = target.worktree;
  // Land the branch the box is actually on (its host-sanctioned branch, updated
  // by `agentbox git checkout`), matching what `git.push` publishes — not the
  // stale create-time scratch ref.
  const src = worktree.sanctionedBranch ?? worktree.branch;
  if (!isPlainBranchArg(src)) return notABranch(src);
  const dest = resolveLandDest(src, params?.as);
  if (dest === src) {
    return {
      exitCode: 0,
      stdout: `branch ${dest} already available in ${worktree.hostMainRepo}\n`,
      stderr: '',
    };
  }
  const refspec = landRefspec(src, dest, params?.force);
  const result = await runHostCommand([
    realGit(),
    '-C',
    worktree.hostMainRepo,
    'fetch',
    '.',
    refspec,
  ]);
  if (result.exitCode === 0) {
    return {
      exitCode: 0,
      stdout: `branch ${dest} available in ${worktree.hostMainRepo}\n${result.stdout}`,
      stderr: result.stderr,
    };
  }
  return result;
}

function notABranch(branch: string): GitRpcResult {
  return { exitCode: 64, stdout: '', stderr: `'${branch}' is not a branch name git can push\n` };
}

/**
 * git.push / git.fetch: run `git -C <hostMainRepo> <op> <remote> <branch>
 * [args]` on the host with the user's creds. The in-container worktree's
 * working tree isn't on the host, so we operate on the shared `.git/` from
 * the main repo dir — refs already point at the in-container commits
 * (committed there against the bind-mounted .git).
 *
 * git.pull is intentionally NOT handled here: a pull merges into the
 * working tree, which lives inside the container. The in-box
 * `agentbox-ctl git pull` calls git.fetch via RPC, then runs a local merge.
 */
async function handleGitRpc(
  reg: BoxRegistration,
  method: 'git.push' | 'git.fetch',
  params: GitRpcParams | undefined,
): Promise<GitRpcResult> {
  const target = resolveGitTarget(reg, params);
  if (!target.ok) return { exitCode: 64, stdout: '', stderr: target.error };
  const worktree = target.worktree;
  // A worker-created (hub) box registered its `hostMainRepo` as the create-time
  // seed clone (a temp dir deleted after create), so `git -C <that>` would fail
  // cryptically. Reject fail-closed with a clear message instead.
  const unavailable = hostRepoUnavailableReason(worktree, reg.boxId, method);
  if (unavailable) {
    return { exitCode: 64, stdout: '', stderr: unavailable };
  }
  const op = method === 'git.push' ? 'push' : 'fetch';
  const badRemote = await boxRemoteRefusal(worktree.hostMainRepo, params?.remote);
  if (badRemote) return { exitCode: 64, stdout: '', stderr: `git ${op}: ${badRemote}\n` };
  const remote = resolveRemote(params?.remote);
  const args = sanitizeGitArgs(params?.args);
  // A fetch never asks, so its flags are an allowlist, the one a cloud box has.
  // A push's were judged by `pushDestructiveReason` before it got here.
  if (method === 'git.fetch') {
    const flags = parseFetchFlags(args);
    if ('error' in flags) return { exitCode: 2, stdout: '', stderr: `${flags.error}\n` };
  }
  // Operate on the host-sanctioned branch (updated by `agentbox git checkout`),
  // falling back to the create-time `branch` for records without the field.
  // The relay picks THIS branch, but the appended tail can name further
  // refspecs — which is why the gate above vets the tail's targets before
  // letting a push bypass approval.
  const pushBranch = worktree.sanctionedBranch ?? worktree.branch;
  if (!isPlainBranchArg(pushBranch)) return notABranch(pushBranch);
  const argv = [realGit(), '-C', worktree.hostMainRepo, op, remote, pushBranch, ...args];
  // The GitHub account is the REGISTERED origin's, whatever remote or URL the
  // args name (docs/hub-git-accounts-plan.md).
  let gitEnv: NodeJS.ProcessEnv;
  try {
    gitEnv = await hubGitEnv(process.env, (await hostOriginUrl(reg, worktree)) ?? '');
  } catch (err) {
    if (isGitHubCredentialError(err)) {
      return { exitCode: 1, stdout: '', stderr: `${err.message}\n` };
    }
    throw err;
  }
  const result = await runHostCommand(argv, GIT_RPC_TIMEOUT_MS, undefined, gitEnv);
  // After a successful push, mirror what `git push -u` would have left behind:
  // make the branch track `origin/<branch>` so the in-box `git status` /
  // Claude Code's PR badge see an upstream. Skip per-box scratch branches
  // (`agentbox/<name>`) — they're local-only by design. Docker shares .git/
  // with the box, so update-ref of the remote-tracking ref already happened
  // during the push; only the upstream config is missing.
  if (method === 'git.push' && result.exitCode === 0 && !isScratchBranch(pushBranch)) {
    await runHostCommand([
      realGit(),
      '-C',
      worktree.hostMainRepo,
      'branch',
      `--set-upstream-to=${upstreamRef(remote, pushBranch)}`,
      pushBranch,
    ]);
  }
  return result;
}

/**
 * `gh.exec`: run the host's `gh` with the box's argv.
 *
 * One handler for the whole CLI, replacing the old per-subcommand allowlist
 * (`gh.pr.<op>` / `gh.run.<op>` / `gh.api`) that refused anything it had not
 * been taught — which is what made `gh issue` unreachable (issue #304).
 * Policy now lives in three small lists in `gh.ts`: blocked outright,
 * always-confirmed, and everything else allow-once.
 *
 * Runs with `cwd = worktree.hostMainRepo` so `gh` infers the repo from that
 * repo's `git remote -v`. `pr` keeps two pieces of special handling that are
 * about correctness rather than policy: the box's branch is injected into a
 * headless `pr create`, and `pr checkout` stays opt-in because it moves the
 * HOST's working tree.
 */
async function handleGhExecRpc(
  reg: BoxRegistration,
  params: GhExecRpcParams | undefined,
  prompts: PendingPrompts,
  subscribers: PromptSubscribers,
  hostInitiatedTokens: HostInitiatedTokens,
): Promise<GitRpcResult> {
  const args = Array.isArray(params?.args)
    ? params.args.filter((a): a is string => typeof a === 'string')
    : [];
  if (args.length === 0) {
    return { exitCode: 64, stdout: '', stderr: 'gh: no arguments\n' };
  }

  const blocked = refuseBlockedGhCall(args);
  if (blocked) return blocked;
  // gh acts on the repo the box runs it in: that entry's registered origin.
  const ghOrigin = await hostOriginUrl(
    reg,
    resolveProjectWorktree(reg, params?.path ?? '/workspace'),
  );
  const foreign = refuseForeignGhHost(args, ghOrigin);
  if (foreign) return foreign;

  // Read the verb past any leading global flags, so `gh -R o/r pr checkout`
  // is still recognised as a checkout.
  const verb = ghVerbArgv(args);
  const family = verb[0] ?? '';
  const op = verb[1] ?? '';
  if (family === 'pr') {
    const checkoutOptIn = refuseCheckoutByDefault(op);
    if (checkoutOptIn) return checkoutOptIn;
  }
  if (family === 'api') {
    const inputRefusal = refuseGhApiInput(args);
    if (inputRefusal) return inputRefusal;
  }

  const containerPath = params?.path ?? '/workspace';
  const worktree = resolveProjectWorktree(reg, containerPath);
  if (!worktree) {
    return { exitCode: 64, stdout: '', stderr: noWorktreeMessage(reg.boxId, containerPath) };
  }
  // `tools.gh.enabled: false` revokes the built-in grant. Per call, layered,
  // and before any host probe, so a revoked gh never surfaces as a prompt.
  const ghRevoked = await refuseIfGhDisabled(worktree.hostMainRepo);
  if (ghRevoked) return ghRevoked;

  const ghTarget = await resolveGhTarget(ghOrigin);
  if (ghTarget.error) return ghTarget.error;

  if (family === 'pr' && op === 'checkout') {
    // Refuse a host checkout onto ANY branch a box currently occupies — its
    // create-time scratch ref AND its host-sanctioned branch — either of
    // which the bind-mounted `.git/HEAD` would corrupt.
    const branches = (reg.worktrees ?? []).flatMap((w) =>
      w.sanctionedBranch && w.sanctionedBranch !== w.branch
        ? [w.branch, w.sanctionedBranch]
        : [w.branch],
    );
    const guard = await checkoutGuards(worktree.hostMainRepo, branches);
    if (guard) return guard;
  }

  // Host-initiated calls (from `agentbox git pr <op> <box>`) skip the confirm
  // with a scope-matched, params-hash-bound one-time token. A token that is
  // present but invalid is a hard reject — that is an attack signal, not a
  // retry. Absent token falls through to the normal gate.
  const tokenClaimed = typeof params?.hostInitiated === 'string';
  const hostInitiatedOk =
    tokenClaimed &&
    hostInitiatedTokens.consume(params?.hostInitiated, reg.boxId, 'gh.exec', hashRpcParams(params));
  if (tokenClaimed && !hostInitiatedOk) {
    return {
      exitCode: 10,
      stdout: '',
      stderr: 'host-initiated token rejected: invalid, expired, or bound to different params\n',
    };
  }

  if (!hostInitiatedOk) {
    const destructive = ghDestructiveTarget(args);
    const label = `gh ${args.slice(0, 2).join(' ')}`.trim();
    const ctx = {
      kind: 'confirm' as const,
      message: destructive
        ? `Allow \`gh ${args.join(' ')}\` from box ${reg.name}? This destroys a ${destructive}.`
        : `Allow \`gh ${args.join(' ')}\` from box ${reg.name}?`,
      detail: args.join(' ').slice(0, 200),
      context: { command: label, cwd: containerPath, argv: args },
    };
    // Destructive ops confirm even when the box carries the auto-approve
    // flag: the flag says "don't interrupt me for ordinary work", not
    // "delete things without asking".
    if (destructive || reg.autoApproveSafeHostActions === false) {
      const verdict = await askPrompt(prompts, subscribers, reg.boxId, {
        ...ctx,
        defaultAnswer: 'n',
      });
      if (verdict.answer !== 'y') {
        return { exitCode: 10, stdout: '', stderr: 'denied by user\n' };
      }
    } else {
      prompts.noteAutoApprove(reg.boxId, ctx, `allow-once: ${label}`);
    }
  }

  // A headless `pr create` must never fall back to the host repo's checked-out
  // branch. Injected AFTER token validation, which hashes the incoming params
  // rather than this rewritten argv.
  let finalArgs = args;
  if (family === 'pr') {
    // Rebuild around the ORIGINAL argv so leading global flags (`-R o/r`)
    // survive, and slice the op's tail off the NORMALIZED argv so the verb is
    // not duplicated.
    const head = args.slice(0, args.length - verb.length);
    const rest = injectPrCreateHead(
      op,
      worktree.sanctionedBranch ?? worktree.branch,
      verb.slice(2),
    );
    if (prCreateNeedsHead(op, rest)) return PR_CREATE_NO_HEAD_REFUSAL;
    const noFill = refusePrFillWithoutCheckout(op, rest, worktree.hostMainRepo);
    if (noFill) return noFill;
    finalArgs = [...head, family, op, ...rest];
  }
  const run = ghRunContext(worktree.hostMainRepo, ghOrigin, finalArgs);
  return runHostGh(run.args, run.cwd, {
    host: ghTarget.host,
    accountFor: ghOrigin ?? '',
    ...(reg.ownerUserId ? { ownerUserId: reg.ownerUserId } : {}),
  });
}

/**
 * `tool.list` / `tool.request` / `tool.run`: the generic host-tool proxy.
 *
 * `tool.run`'s gate order is load-bearing, cheapest-and-most-absolute first:
 *   1. worktree resolve      — exit 64, nothing to run in
 *   2. grant lookup          — exit 65, re-read every call so an approval is live
 *   3. built-in deny list    — exit 65, before any prompt or spawn
 *   4. per-tool deny rules   — exit 65, layered on top, never replacing (3)
 *   5. allow rules / gate    — silent when explicitly allowed or when the box
 *                              runs with `box.autoApproveSafeHostActions`
 *                              (default), else a host prompt; deny → exit 10
 *   6. spawn in hostMainRepo — the host's own credentials, buffered, no TTY
 *
 * Every failure returns the same `{exitCode, stdout, stderr}` envelope as the
 * gh handlers, and `host-actions.ts` runs the identical sequence for cloud
 * boxes, per the "fix across all providers" rule.
 */
async function handleToolRpc(
  method: string,
  reg: BoxRegistration,
  params: Record<string, unknown> | undefined,
  prompts: PendingPrompts,
  subscribers: PromptSubscribers,
): Promise<GitRpcResult> {
  const containerPath = typeof params?.['path'] === 'string' ? params['path'] : '/workspace';
  const worktree = resolveProjectWorktree(reg, containerPath);
  if (!worktree) {
    return { exitCode: 64, stdout: '', stderr: noWorktreeMessage(reg.boxId, containerPath) };
  }
  const cwd = worktree.hostMainRepo;

  if (method === 'tool.list') {
    const grants = await loadGrantedTools(cwd);
    const json = params?.['format'] === 'json';
    return {
      exitCode: 0,
      stdout: json ? renderToolListJson(grants.values()) : renderToolList(grants.values()),
      stderr: '',
    };
  }

  const name = typeof params?.['name'] === 'string' ? params['name'].trim() : '';
  if (!name || !isValidToolName(name)) {
    return {
      exitCode: 64,
      stdout: '',
      stderr: `${method}: missing or invalid tool name\n`,
    };
  }

  if (method === 'tool.request') {
    const reason =
      typeof (params as ToolRequestRpcParams | undefined)?.reason === 'string'
        ? String(params?.['reason']).slice(0, 500)
        : '';
    return handleToolRequest(name, reason, reg, cwd, containerPath, prompts, subscribers);
  }

  if (method !== 'tool.run') {
    return { exitCode: 64, stdout: '', stderr: `unknown tool method: ${method}\n` };
  }

  const resolved = await resolveToolGrant(name, cwd);
  if ('refusal' in resolved) return resolved.refusal;
  const grant = resolved.grant;

  const args = Array.isArray(params?.['args'])
    ? (params['args'] as unknown[]).filter((a): a is string => typeof a === 'string')
    : [];

  const credRefusal = refuseCredentialArgv(name, args, grant.bin);
  if (credRefusal) return credRefusal;
  const denyRefusal = refuseDeniedArgv(grant, args);
  if (denyRefusal) return denyRefusal;

  const promptEvent = {
    kind: 'confirm' as const,
    message: `Allow \`${grant.bin} ${args.join(' ')}\` on the host from box ${reg.name}?`,
    detail: `runs with the host's own ${grant.bin} credentials in ${cwd}`,
    context: { command: `tool ${name}`, cwd: containerPath, argv: args },
  };

  if (argvIsExplicitlyAllowed(grant, args)) {
    prompts.noteAutoApprove(reg.boxId, promptEvent, `allow-rule: tool ${name}`);
  } else if (reg.autoApproveSafeHostActions !== false) {
    // The grant itself was the human decision; the per-call prompt is the
    // opt-in stricter mode. Still audited so every host-tool call is visible
    // in the relay event ring buffer.
    prompts.noteAutoApprove(reg.boxId, promptEvent, `safe: tool ${name}`);
  } else {
    const verdict = await askPrompt(prompts, subscribers, reg.boxId, {
      ...promptEvent,
      defaultAnswer: 'n',
    });
    if (verdict.answer !== 'y') {
      return { exitCode: 10, stdout: '', stderr: 'denied by user\n' };
    }
  }

  return runGrantedTool(grant, args, cwd);
}

/**
 * A box asking for a host CLI it doesn't have. The host PATH probe runs
 * BEFORE the prompt on purpose: the user explicitly wants a box that guesses
 * wrong (`tool request terrafrom`) to get a direct "not installed" answer
 * instead of interrupting them with an approval for a binary that could never
 * run. That does let a box learn whether a given binary exists on the host,
 * which is why requests are gated by `tools.request.enabled` and every one is
 * recorded as a relay event.
 */
async function handleToolRequest(
  name: string,
  reason: string,
  reg: BoxRegistration,
  cwd: string,
  containerPath: string,
  prompts: PendingPrompts,
  subscribers: PromptSubscribers,
): Promise<GitRpcResult> {
  if (!(await toolRequestsEnabled(cwd))) {
    return {
      exitCode: 65,
      stdout: '',
      stderr:
        'host-tool requests are disabled for this project ' +
        '(`agentbox config set --project tools.request.enabled true` to allow them)\n',
    };
  }
  const existing = await loadGrantedTools(cwd);
  if (existing.has(name)) {
    return { exitCode: 0, stdout: `${name} is already granted\n`, stderr: '' };
  }
  if (!(await hostToolInstalled(name))) {
    return {
      exitCode: 127,
      stdout: '',
      stderr: `${name} is not installed on the host — nothing to grant\n`,
    };
  }
  const verdict = await askPrompt(prompts, subscribers, reg.boxId, {
    kind: 'confirm',
    message: `Box ${reg.name} requests access to the host CLI \`${name}\`. Grant it?`,
    detail: reason ? `reason: ${reason}` : 'no reason given',
    defaultAnswer: 'n',
    context: { command: `tool request ${name}`, cwd: containerPath, argv: [name] },
  });
  if (verdict.answer !== 'y') {
    return { exitCode: 10, stdout: '', stderr: 'denied by user\n' };
  }
  await writeToolGrant(await resolveProjectToolsFile(cwd), {
    name,
    bin: name,
    source: 'request',
    approvedAt: new Date().toISOString(),
  });
  return {
    exitCode: 0,
    stdout: `${name} granted for this project\n`,
    stderr: '',
  };
}

/**
 * Park an outbound copy for a machine that is offline. Returns null when there
 * is nothing to park (no custody, nothing pulled, over the cap), in which case
 * the caller reports the plain unreachable error.
 */
async function parkOutboundCp(args: {
  params: CpRpcParams | undefined;
  reg: BoxRegistration;
  custody: CustodyStore | null;
  maxBytes: number;
  log: (line: string) => void;
}): Promise<GitRpcResult | null> {
  const { params, reg, custody, maxBytes, log } = args;
  if (!custody) return null;
  let norm: { sources: string[]; dest: string };
  try {
    norm = normalizeCpParams('cp.toHost', params);
  } catch {
    return null;
  }
  return parkCpOutbox(norm.sources, norm.dest, {
    custody,
    cliEntry: process.env.AGENTBOX_CLI_ENTRY,
    boxId: reg.boxId,
    boxName: reg.name,
    prefix: cpOutboxPrefix({
      projectSlug: custodySlugCandidates(reg)[0],
      boxId: reg.boxId,
    }),
    ...(reg.originMachineId ? { forMachineId: reg.originMachineId } : {}),
    maxBytes,
    log,
  });
}

/**
 * Whether this machine still has the box's registered workspace on disk — the
 * test for "are the files here, or on someone else's machine?".
 *
 * A control box is not automatically the wrong place to run a copy. `agentbox
 * hub expose` turns the user's own laptop into the control box, and there the
 * workspace is right where the record says: parking a copy for a remote machine
 * that does not exist would break a flow that works today. On a VPS control box
 * the same check fails for both shapes that matter — a box created there records
 * the create job's temp clone, which the worker deletes, and a box created on a
 * PC records a path that never existed on the VPS — so those park.
 *
 * Existence rather than a flag, because that is literally the question: `cp`
 * spawns the CLI with this directory as its cwd, and a missing cwd is what
 * produced `spawn <node> ENOENT` on a live control box.
 */
async function boxWorkspaceExistsHere(boxId: string): Promise<boolean> {
  try {
    const path = await boxWorkspacePath(boxId);
    return typeof path === 'string' && path.length > 0 && existsSync(path);
  } catch {
    return false;
  }
}

/**
 * What a box is told when its `cp` could not reach the machine that holds the
 * files. Distinguishes the two ways that happens, because the fixes differ: a
 * machine that never connected needs starting, one that vanished mid-copy needs
 * the copy retried.
 *
 * Exit 69 (EX_UNAVAILABLE) rather than a generic 1, so an agent can tell "your
 * side is offline, try later" apart from "that path is wrong".
 */
/**
 * Methods a control box brokers to the machine that owns the box, rather than
 * running itself: the ones whose meaning is "do this where the user's project
 * lives". `cp` needs the files; `tool.*` needs the grants (a per-project file on
 * that machine) and the binaries they name; every `download.*` writes onto that
 * machine (the project, or its `~/.claude`), never onto the control box.
 */
export function isHostReachMethod(method: string): boolean {
  return (
    method === 'cp.toHost' ||
    method === 'cp.fromHost' ||
    method.startsWith('tool.') ||
    method === 'download.workspace' ||
    method === 'download.env' ||
    method === 'download.config' ||
    method === 'download.claude'
  );
}

/**
 * Whether this relay hands a box's request to a PC over host-reach instead of
 * running it itself. Only a control box brokers (a local hub IS the PC), only
 * for a cloud box, only for {@link isHostReachMethod}, and only when the box's
 * workspace is not on this disk (`agentbox hub expose` serves from its own).
 */
export function brokersToHostReach(input: {
  controlPlane: boolean;
  boxKind: string | undefined;
  method: string;
  workspaceHere: boolean;
}): boolean {
  return (
    input.controlPlane &&
    input.boxKind === 'cloud' &&
    isHostReachMethod(input.method) &&
    !input.workspaceHere
  );
}

/** What a box is told when the computer its download is for did not take it. */
export function downloadUnreachableMessage(
  boxName: string,
  reason: HostReachUnreachable,
  originLabel?: string,
  kind: DownloadKind = 'workspace',
): string {
  const who = originLabel
    ? `the computer it was created from (${originLabel})`
    : 'the computer it was created from';
  const lead =
    reason === 'went-away'
      ? `${who} stopped responding`
      : reason === 'declined'
        ? `${who} could not take it (see below)`
        : `${who} is not connected to this hub`;
  const why =
    kind === 'claude'
      ? [
          "A Claude download adds the box's extensions to ~/.claude on the computer it was",
          'created from, so only that computer takes it; nothing is written on this hub.',
        ]
      : [
          'A download writes this box into the project it was created from, so only that',
          'computer takes it: another computer with the same repo would have its own working',
          'tree overwritten, and there is no cached copy to fall back to.',
        ];
  // The PC CLI's own `download env` / `download config` read a docker box only,
  // so for those there is no command to offer: retrying is the way.
  const there =
    kind === 'workspace'
      ? `agentbox download ${boxName}`
      : kind === 'claude'
        ? `agentbox download claude ${boxName}`
        : undefined;
  const start = 'Start AgentBox there (`agentbox relay start`) and retry';
  return [
    `download could not run: ${lead}.`,
    '',
    ...why,
    there ? `${start}, or run it there: ${there}` : `${start}.`,
    '',
  ].join('\n');
}

/**
 * What a box is told when a host tool could not reach the machine that granted
 * it. Deliberately has no fallback to offer, unlike a cached copy: running a
 * same-named binary from somewhere else is not a degraded answer, it is a
 * different program.
 */
function toolUnreachableMessage(boxName: string, reason: HostReachUnreachable): string {
  const lead =
    reason === 'went-away'
      ? 'the machine that granted these tools stopped responding'
      : reason === 'declined'
        ? 'the machine that granted these tools refused to run them (see below)'
        : 'the machine that granted these tools is not connected to this hub';
  return [
    `host tools are unavailable: ${lead}.`,
    '',
    'Grants live with the machine that made them, and so do the binaries they name —',
    'this hub only brokers the call.',
    'Start AgentBox there (`agentbox relay start`) and retry.',
    `Its grants are listed by \`agentbox tools list\` on that machine (box: ${boxName}).`,
    '',
  ].join('\n');
}

/**
 * The machines a routed request was offered to and why none answered, so a
 * box (and its user) sees "laptop declined: no checkout" rather than a bare
 * "offline". Empty for an unrouted request.
 */
export function describeTried(tried: HostReachTried[] | undefined): string {
  if (!tried || tried.length === 0) return '';
  const lines = tried.map((t) => {
    const who = t.label ? `${t.label} (${t.deviceId.slice(0, 8)})` : t.deviceId;
    const why =
      t.reason === 'declined'
        ? `declined${t.detail ? `: ${t.detail}` : ''}`
        : t.reason === 'went-away'
          ? 'stopped responding'
          : 'not connected';
    return `  ${who}: ${why}`;
  });
  return ['Machines tried, in order:', ...lines, ''].join('\n');
}

function cpUnreachableMessage(
  method: CpMethod,
  boxName: string,
  reason: HostReachUnreachable,
  opts: { cacheMiss?: boolean } = {},
): string {
  const direction = method === 'cp.toHost' ? 'to' : 'from';
  const lead =
    reason === 'went-away'
      ? 'the machine holding these files stopped responding part-way through the copy'
      : reason === 'declined'
        ? 'no machine that was asked could serve it: at least one declined (see below for each)'
        : 'the machine holding these files is not connected to this hub';
  return [
    `cp ${direction} the host could not run: ${lead}.`,
    // Naming BOTH facts matters: "offline" alone reads as "wait and retry",
    // when the fix for a cold cache is to pre-load the file instead.
    ...(opts.cacheMiss ? ['This hub has no cached copy of those paths either.'] : []),
    '',
    'This hub brokers the copy; it does not hold your project files.',
    reason === 'declined'
      ? 'Fix what the machines reported below and retry, or run it on one directly:'
      : `Start AgentBox on that machine (\`agentbox relay start\`) and retry, or run it there directly:`,
    // Same direction as the box's own request: fromHost copies host -> box.
    method === 'cp.fromHost'
      ? `  agentbox cp <src> ${boxName}:<dst>`
      : `  agentbox cp ${boxName}:<src> <dst>`,
    ...(opts.cacheMiss
      ? [
          'To make a file readable with that machine offline, upload it there once:',
          '  agentbox cp <file> hub:',
        ]
      : []),
    '',
  ].join('\n');
}

/**
 * Serve a `cp.fromHost` from custody when the owning machine is offline, behind
 * the same approval a live copy gets — parked on this control box, so it can be
 * answered from the web UI or the tray with the laptop shut.
 *
 * Returns null when there is nothing cached (the caller then reports the
 * two-fact error) or when the user declines.
 */
async function serveCachedCp(args: {
  params: CpRpcParams | undefined;
  reg: BoxRegistration;
  custody: CustodyStore | null;
  cachePrefixes: readonly string[];
  prompts: PendingPrompts;
  subscribers: PromptSubscribers;
  log: (line: string) => void;
}): Promise<GitRpcResult | null> {
  const { params, reg, custody, cachePrefixes, prompts, subscribers, log } = args;
  if (!custody) return null;
  let sources: string[];
  try {
    sources = normalizeCpParams('cp.fromHost', params).sources;
  } catch {
    return null;
  }
  // Keyed by the request as the box spelled it — NOT by a path resolved here.
  // This machine's idea of the box's workspace is the create job's temp clone,
  // so resolving would produce a key the owning machine never writes.
  // The first prefix holding every source answers: entries captured before
  // the repo key existed live under the legacy slug.
  let cachePrefix: string | undefined;
  let lookup: Awaited<ReturnType<typeof lookupCpCache>> | undefined;
  for (const prefix of cachePrefixes) {
    const found = await lookupCpCache(sources, { custody, cachePrefix: prefix });
    if (found.missing.length === 0) {
      cachePrefix = prefix;
      lookup = found;
      break;
    }
  }
  if (!cachePrefix || !lookup) return null;

  const verdict = await askPrompt(prompts, subscribers, reg.boxId, {
    kind: 'confirm',
    message: `Allow ${reg.name} to read a CACHED copy of these files?`,
    detail: [
      'The machine holding them is offline; this hub has an older copy:',
      describeCpCacheEntries(lookup),
    ].join('\n'),
    defaultAnswer: 'n',
    // Shows the paths the entries were CAPTURED from, not the box's spelling:
    // the user is approving a copy of files on their own disk.
    context: {
      command: 'cp.fromHost (cached)',
      argv: lookup.entries.map((e) => e.meta.sourcePath),
    },
  });
  if (verdict.answer !== 'y') {
    return { exitCode: 10, stdout: '', stderr: 'denied by user\n' };
  }
  return serveCpFromCache(params, sources, {
    custody,
    cliEntry: process.env.AGENTBOX_CLI_ENTRY,
    boxName: reg.name,
    cachePrefix,
    log,
  });
}

/**
 * cp.toHost / cp.fromHost: copy a file/dir between box and host. Shells
 * out to the installed agentbox CLI's `cp` subcommand — that command
 * already knows how to handle the docker exec tar pipe + chown + auto-
 * unpause; duplicating that here would drift. `AGENTBOX_CLI_ENTRY` is set
 * by `ensureRelay` when it spawns this process.
 *
 * Caller (the /rpc route) already gated this with askPrompt and rejected
 * non-'y' answers; we never reach this code without consent.
 */
async function handleCpRpc(cpArgs: string[], cwd?: string): Promise<GitRpcResult> {
  const entry = process.env.AGENTBOX_CLI_ENTRY;
  if (!entry) {
    return {
      exitCode: 64,
      stdout: '',
      stderr: 'relay: AGENTBOX_CLI_ENTRY not set; cannot run cp host-side',
    };
  }
  // Re-shell the installed `agentbox cp` (it owns the tar pipe, excludes, the
  // size guard, and provider routing). `cpArgs` is the fully-built argv from
  // buildCpArgv (box side prefixed with `<name>:`, host paths absolute); `cwd`
  // (the box workspace) makes the host CLI's project-config lookup box-correct.
  const argv = [process.execPath, entry, ...cpArgs];
  return runHostCommand(argv, CP_RPC_TIMEOUT_MS, cwd);
}

/**
 * download.{workspace,env,config,claude}: ask the installed agentbox CLI
 * to pull box contents to the host. Same decoupling rationale as cp — the
 * CLI owns rsync exclude lists, gitignore handling, claude registry
 * merging. The relay passes `-y` so the host CLI doesn't try to prompt
 * (we already did, via the host wrapper, before reaching this handler).
 */
async function handleDownloadRpc(reg: BoxRegistration, kind: DownloadKind): Promise<GitRpcResult> {
  // params.hostPath is reserved in the wire shape; the v1 relay ignores it
  // and lets the host CLI use its defaults (box.workspacePath or ~/.claude).
  const entry = process.env.AGENTBOX_CLI_ENTRY;
  if (!entry) {
    return {
      exitCode: 64,
      stdout: '',
      stderr: 'relay: AGENTBOX_CLI_ENTRY not set; cannot run download host-side',
    };
  }
  const argv = [process.execPath, entry, 'download'];
  // `workspace` is the default download (no subcommand); the other three
  // are subcommands of `download`.
  if (kind !== 'workspace') argv.push(kind);
  argv.push(reg.name, '-y');
  // Run from the box's host workspace so the host CLI's project-config lookup
  // is box-correct (the destination already defaults to box.workspacePath).
  const cwd = await boxWorkspacePath(reg.boxId);
  return runHostCommand(argv, DOWNLOAD_RPC_TIMEOUT_MS, cwd);
}

/**
 * Capture a checkpoint host-side by shelling out to the installed agentbox
 * CLI (same decoupling philosophy as `handleGitRpc` spawning `git`). The
 * relay only knows the box id; the CLI resolves the BoxRecord (project root,
 * checkpoint config, snapshot storage) from it. `AGENTBOX_CLI_ENTRY` is set
 * by `ensureRelay` when it spawns this process.
 */
async function handleCheckpointRpc(
  reg: BoxRegistration,
  params: CheckpointRpcParams | undefined,
): Promise<GitRpcResult> {
  const entry = process.env.AGENTBOX_CLI_ENTRY;
  if (!entry) {
    return {
      exitCode: 64,
      stdout: '',
      stderr: 'relay: AGENTBOX_CLI_ENTRY not set; cannot run checkpoint host-side',
    };
  }
  const argv = [process.execPath, entry, 'checkpoint', 'create', reg.boxId];
  if (params?.name) argv.push('--name', params.name);
  if (params?.merged === true) argv.push('--merged');
  if (params?.setDefault === true) argv.push('--set-default');
  if (params?.replace === true) argv.push('--replace');
  return runHostCommand(argv, CHECKPOINT_RPC_TIMEOUT_MS);
}

/**
 * Guard for the `browser.open` RPC: only absolute http/https URLs may be
 * handed to the host's `open`. Rejecting every other scheme (`file:`,
 * `javascript:`, bare paths) keeps an in-box agent from opening host files
 * or apps under the guise of "opening a link".
 */
export function isOpenableUrl(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  return url.protocol === 'http:' || url.protocol === 'https:';
}

function runHostCommand(
  argv: string[],
  timeoutMs: number = GIT_RPC_TIMEOUT_MS,
  cwd?: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<GitRpcResult> {
  return new Promise<GitRpcResult>((resolve) => {
    const [cmd, ...rest] = argv;
    if (!cmd) {
      resolve({ exitCode: 64, stdout: '', stderr: 'empty command' });
      return;
    }
    const child = spawn(cmd, rest, {
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      // Default to the relay daemon's CWD when unset (legacy behaviour); callers
      // that know the box pass its workspace so relative host paths + project
      // config resolve against the box, not whatever dir launched the relay.
      ...(cwd ? { cwd } : {}),
    });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (exitCode: number): void => {
      if (settled) return;
      settled = true;
      resolve({ exitCode, stdout, stderr });
    };
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      stderr += `\nrelay: command timed out after ${String(timeoutMs)}ms\n`;
      finish(124);
    }, timeoutMs);
    child.stdout?.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      stderr += String(err.message ?? err);
      finish(127);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      finish(code ?? -1);
    });
  });
}

export async function startRelayServer(opts: RelayServerOptions): Promise<RelayServerHandle> {
  const handle = createRelayServer(opts);
  // Hydrate the in-memory mirror from a durable store before the caller starts
  // the daemon loops, so a control box's registry/statusStore survive a restart
  // (no-op for the MemoryStore laptop path — it has no `hydrate`).
  if (handle.store instanceof WriteThroughStore) await handle.store.hydrate();
  await new Promise<void>((resolve, reject) => {
    handle.server.once('error', reject);
    handle.server.listen(opts.port, opts.host ?? '0.0.0.0', () => {
      handle.server.removeListener('error', reject);
      resolve();
    });
  });
  return handle;
}

export type { BoxRegistration, RelayEvent };

/** A host-reach confirm a serving PC raised on this hub. */
interface ReachPrompt {
  actionId: string;
  boxId: string;
  poller: string;
  resolution?: PromptResolution;
  waiters: Set<() => void>;
}

/**
 * The confirm a PC asks the hub to show. Only the fields a confirm card
 * renders, bounded: it comes from another machine, and it is shown to the user
 * as a question about their own files.
 */
function parseReachPrompt(raw: unknown): Omit<PromptAskEvent, 'id'> | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.message !== 'string' || r.message.length === 0) return null;
  const str = (v: unknown, max: number): string | undefined =>
    typeof v === 'string' && v.length > 0 ? v.slice(0, max) : undefined;
  const ctx =
    r.context && typeof r.context === 'object' ? (r.context as Record<string, unknown>) : undefined;
  const command = str(ctx?.command, 200);
  const cwd = str(ctx?.cwd, 4096);
  const argv = Array.isArray(ctx?.argv)
    ? (ctx.argv as unknown[])
        .filter((a): a is string => typeof a === 'string')
        .slice(0, 64)
        .map((a) => a.slice(0, 4096))
    : undefined;
  const detail = str(r.detail, 8000);
  return {
    kind: 'confirm',
    message: r.message.slice(0, 2000),
    ...(detail ? { detail } : {}),
    // Always "no": a confirm about the user's own files defaults to the safe
    // answer here whatever the PC sent (an Enter must never approve a copy).
    defaultAnswer: 'n',
    ...(command || cwd || argv
      ? {
          context: {
            ...(command ? { command } : {}),
            ...(argv ? { argv } : {}),
            ...(cwd ? { cwd } : {}),
          },
        }
      : {}),
  };
}

/** A registration's `accounts`, kept only when it is `{ agent: account-id }`. */
/** A registration's `skipPermissions` (or `remoteControl`), kept only when it is `{ agent-id: boolean }`. */
function sanitizeSkipPermissions(v: unknown): Record<string, boolean> | undefined {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return undefined;
  const out: Record<string, boolean> = {};
  for (const [k, b] of Object.entries(v as Record<string, unknown>)) {
    if (/^[a-z][a-z0-9-]{0,63}$/.test(k) && typeof b === 'boolean') out[k] = b;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** A registration's `llmProxy`, kept only when it is `{ mode: 'forward', upstream: host:port }`. */
function sanitizeLlmProxy(raw: unknown): LlmProxyRecord | undefined {
  if (raw === null || typeof raw !== 'object') return undefined;
  const r = raw as Record<string, unknown>;
  return r.mode === 'forward' &&
    typeof r.upstream === 'string' &&
    isValidLlmProxyUpstream(r.upstream)
    ? { mode: 'forward', upstream: r.upstream }
    : undefined;
}

function sanitizeAccounts(raw: unknown): Record<string, string> | undefined {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const out: Record<string, string> = {};
  for (const [agent, id] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof id === 'string' && accountIdProblem(id) === null) out[agent] = id;
  }
  return namedAccounts(out);
}

/** A registration's `agents`: non-empty ids, `'none'` dropped; undefined when none. */
function sanitizeAgents(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out = raw.filter(
    (a): a is string => typeof a === 'string' && a.length > 0 && a.length <= 214 && a !== 'none',
  );
  return out.length > 0 ? [...new Set(out)] : undefined;
}

/** The stored list plus any new ids from the body, stored order first. */
function mergeAgents(
  stored: readonly string[] | undefined,
  incoming: readonly string[] | undefined,
): string[] | undefined {
  const out = [...new Set([...(stored ?? []), ...(incoming ?? [])])];
  return out.length > 0 ? out : undefined;
}

/**
 * The custody writer the credential fan-out mirrors into. On a hub with users a
 * default login lands in the first owner's slot: the host backup it was just
 * accepted into is theirs too. A refresh from a box of anyone else is not
 * mirrored at all, so it never lands in another person's slot; filing it under
 * its own owner belongs with subscriptions by owner (multi-user phase 6). Named
 * accounts are shared and mirror as before.
 */
export function fanoutCustody(
  custody: CustodyStore | null,
  slots: RelayServerOptions['custodySlots'],
  ownerOfBox: (boxId: string) => Promise<string | undefined>,
  log: (line: string) => void,
): CredentialCustodyWriter | null {
  if (!custody) return null;
  if (!slots) return custody;
  return {
    put: async (path, data, sourceBoxId) => {
      const firstOwner = await slots.firstOwner();
      const scope = { userId: firstOwner, organizationId: DEFAULT_ORGANIZATION_ID };
      const stored = custodyStoragePath(path, scope);
      if (stored !== path && sourceBoxId) {
        const owner = await ownerOfBox(sourceBoxId);
        if (owner && owner !== firstOwner) {
          log(
            `credentials: not recording box ${sourceBoxId}'s login in custody (its owner is not the hub's first owner)`,
          );
          return null;
        }
      }
      return custody.put(stored, data);
    },
  };
}

/**
 * On a hub with users: whether an account belongs to a box's owner. A box with
 * no owner (older than owners) and a row with no owner are the first owner's.
 */
function accountOwnershipCheck(
  store: Store,
  slots: NonNullable<RelayServerOptions['custodySlots']>,
): (boxId: string, agent: string, account: string) => Promise<'owned' | 'foreign' | 'unknown'> {
  return async (boxId, agent, account) => {
    const firstOwner = await slots.firstOwner();
    if (!firstOwner) return 'owned';
    const owner = (await store.getBox(boxId, ALL_ORGANIZATIONS))?.ownerUserId ?? firstOwner;
    const row = findAccount(await readAccounts(), agent, account);
    if (!row) {
      if (!isDefaultAccount(account)) return 'unknown';
      return owner === firstOwner ? 'owned' : 'foreign';
    }
    return accountOwnedBy(row, owner, firstOwner) ? 'owned' : 'foreign';
  };
}

/** The account each registered box runs `agent` on (`default` when it names none). */
export async function registeredBoxAccounts(
  store: Store,
  agent: string,
): Promise<Record<string, string>> {
  return Object.fromEntries(
    (await store.listBoxes(ALL_ORGANIZATIONS)).map((r) => [
      r.boxId,
      namedAccounts(r.accounts)?.[agent] ?? DEFAULT_ACCOUNT_ID,
    ]),
  );
}

/** The boxes whose registration runs `agent` on `account`. */
export async function registeredBoxesOnAccount(
  store: Store,
  agent: string,
  account: string,
): Promise<string[]> {
  return Object.entries(await registeredBoxAccounts(store, agent))
    .filter(([, a]) => a === account)
    .map(([id]) => id);
}

/**
 * On a hub with users: the propagate flags that limit a login's targets to
 * boxes whose owner owns the account (`--account-owner`, `--first-owner`, and
 * each registration's owner as `--box-owner box=user`). The account's owner is
 * read from its row; `default` and a row with no owner are the first owner's.
 */
export async function propagateOwnerArgs(
  store: Store,
  slots: NonNullable<RelayServerOptions['custodySlots']>,
  account: string,
  agent = 'claude',
): Promise<string[]> {
  const first = await slots.firstOwner();
  if (!first) return [];
  const row = isDefaultAccount(account)
    ? undefined
    : findAccount(await readAccounts(), agent, account);
  const accountOwner = row?.ownerUserId ?? first;
  const boxOwners = (await store.listBoxes(ALL_ORGANIZATIONS)).flatMap((r) =>
    r.ownerUserId ? ['--box-owner', `${r.boxId}=${r.ownerUserId}`] : [],
  );
  return ['--first-owner', first, '--account-owner', accountOwner, ...boxOwners];
}

/**
 * On a hub with users: a named account's custody copy
 * (`agents/<agent>/accounts/<machine>/<id>/...`) is its owner's. An operator
 * (the shared admin token) passes; a device reads and writes only its own
 * person's account copies under this hub's machine id. A copy under another
 * machine id is a PC's account of that name: nothing says whose, so only an
 * operator touches it on this wire (admins use `/api/v1/custody`).
 */
export function namedAccountCustodyProblem(
  slots: NonNullable<RelayServerOptions['custodySlots']>,
): (path: string, slot: CustodySlotScope) => Promise<string | null> {
  return async (path, slot) => {
    if (slot.operator) return null;
    const s = path.split('/');
    if (s[0] !== 'agents' || s[2] !== 'accounts' || !s[1] || !s[3] || !s[4]) return null;
    if (s[3] !== tryGetMachineId()) {
      return `${s[1]} account copies of another machine need the admin token`;
    }
    const first = await slots.firstOwner();
    const row = findAccount(await readAccounts(), s[1], s[4]);
    return row && accountOwnedBy(row, slot.userId, first)
      ? null
      : `${s[1]}/${s[4]} is another person's account`;
  };
}
