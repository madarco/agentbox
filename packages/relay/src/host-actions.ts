/**
 * Host-side executor for actions parked by the in-sandbox `box-mode` relay
 * and drained by the `CloudBoxPoller`. This is where the host actually does
 * the work an in-box `agentbox-ctl git push` needs done — with host SSH
 * creds, in the host repo, without ever sending secrets into the box.
 *
 * v0 implements `git.push` and `git.fetch` via the git-bundle pull-back
 * pattern: the in-sandbox `git bundle create` is fetched into a host tmp
 * file, the host repo `git fetch`es the per-box branch from it (always a
 * fast-forward — the per-box branch only ever moves forward), then runs
 * the real `git push origin` / `git fetch origin`. `cp.*`, `download.*`,
 * `checkpoint.create`, `browser.open` are stubbed with a clear "not yet
 * supported for cloud boxes" error so the in-box command unblocks instead
 * of hanging. Filling each in is localized to this file.
 */

import {
  isMultiRepo,
  primaryWorktree,
  registeredOriginUrl,
  repoNotInBoxMessage,
  resolveProjectWorktree,
  worktreeLabel,
  toBoxWorkspacePath,
} from './worktree.js';
import { execa } from 'execa';
import { toHttpsUrl } from './git-pat.js';
import {
  recordBoxGhResult,
  recordBoxGitPush,
  recordBoxPushed,
  type BoxPushNotice,
  type BoxTimelineContext,
} from './timeline-hooks.js';
import {
  parsePushedTips,
  pushedRef,
  readRefTip,
  type PushedTips,
  type PushStatInput,
} from './workspaces/push-stat.js';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join, posix } from 'node:path';
import { pathToFileURL } from 'node:url';
import { boxFetchFromHost, parseFetchFlags } from './fetch-bundle.js';
import {
  isResolvedBranch,
  isScratchBranch,
  landRefspec,
  parseDownloadKind,
  pushDestructiveReason,
  realpathSafe,
  realGit,
  remoteTrackingRef,
  resolveHostPath,
  resolveLandDest,
  resolveRemote,
  sanitizeGitArgs,
  upstreamRef,
} from '@agentbox/core';
import type { AgentId, CloudBackend, CloudHandle, DownloadKind, Provider } from '@agentbox/core';
import {
  buildAgentDescriptors,
  DEFAULT_ENV_PATTERNS,
  findBox,
  isSupportedApiVersion,
  pluginForProvider,
  readState,
  detectGitRepos,
} from '@agentbox/sandbox-core';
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
import {
  boxBundleCommand,
  fillBundlePrerequisites,
  readBundlePrerequisites,
} from './push-bundle.js';
import {
  decideHostInitiatedPush,
  hashRpcParams,
  type HostInitiatedTokens,
} from './host-initiated.js';
import { buildCpArgv, cpFlags, normalizeCpParams, type CpMethod } from './cp-rpc.js';
import { captureCpCacheEntry, type CpCacheCaptureDeps } from './cp-cache-capture.js';
import {
  askPrompt,
  type PendingPrompts,
  type PromptResolution,
  type PromptSubscribers,
} from './prompts.js';
import { DEFAULT_HOST_ACTION_MAX_AGE_MS } from './host-action-queue.js';
import { usesLane } from './action-lane.js';
import type { BoxWorktree, PromptAskEvent } from './types.js';
import {
  isValidToolName,
  loadGrantedTools,
  resolveProjectToolsFile,
  writeToolGrant,
} from '@agentbox/config';
import {
  argvIsExplicitlyAllowed,
  hostToolInstalled,
  refuseCredentialArgv,
  refuseDeniedArgv,
  refuseIfGhDisabled,
  renderToolList,
  renderToolListJson,
  resolveToolGrant,
  runGrantedTool,
  toolRequestsEnabled,
} from './host-tools.js';
import { canAutoApproveTransfer, downloadApprovalDetail } from './safe-transfer.js';
import { recordAgents } from './registration-to-record.js';
import { offerBrowserOpen, type BoxLinkOps } from './open-link.js';
import type {
  CheckpointRpcParams,
  CpRpcParams,
  DownloadRpcParams,
  GitRpcParams,
  HostAction,
  HostActionResult,
} from './types.js';

/**
 * How the runner of one action (the cloud poller, or the control box's inline
 * `/rpc`) hears about an approval wait: `waiting(true)` while the action is
 * parked on an approval and does nothing else, `waiting(false)` when it resumes.
 * `signal` aborts the wait (the poller stopped: box paused, forgotten, relay
 * closing), which refuses the action without running it.
 */
export interface CloudActionRunHooks {
  signal?: AbortSignal;
  waiting?: (on: boolean) => void;
  /** When this host received the action (host clock; see {@link approvalWaitMs}). */
  receivedAt?: number;
}

export interface CloudActionExecutorDeps {
  /** See `RelayServerOptions.boxLinks` in ./server.ts. */
  boxLinks?: BoxLinkOps;
  /** See {@link CloudActionRunHooks}. */
  run?: CloudActionRunHooks;
  /**
   * Set by {@link executeCloudAction} for the gates: the action's queue time and
   * the hooks that step it out of the box's lane while it waits.
   */
  approvalGate?: ApprovalGate;
  /**
   * Session-history RPCs (`history.*`) for this box, bound to its registration.
   * Absent on a path that cannot ingest (the multi-PC host-reach executor).
   */
  history?: (method: string, params: unknown) => Promise<HostActionResult>;
  /** The hub's MCP server (`mcp.message`) for this box, bound to its registration. */
  mcp?: (method: string, params: unknown) => Promise<HostActionResult>;
  /**
   * The box's share of the skills library (`skills.*`), bound to its
   * registration's selection. Absent on a path with no library: the box then
   * keeps whatever skills it already has.
   */
  skills?: (method: string, params: unknown) => Promise<HostActionResult>;
  /** From BoxRegistration.backend (e.g. 'daytona'). */
  backendName: string;
  /**
   * The host folder relative host paths resolve against, when it is not the
   * box record's `workspacePath`: a host-reach action names THIS machine's own
   * checkout of the box's repo (`HostAction.route.folder`, from the checkouts
   * registry), which is the only correct base on a PC that did not create the
   * box (its record may say `/workspace`, or another machine's path).
   */
  hostFolder?: string;
  /**
   * Run once the copy is approved and before it executes: a PC serving a box it
   * has no record of adopts it here (record + SSH keys), so a denied copy leaves
   * nothing behind. Returns an error message to stop the copy, null to go on.
   */
  prepareBox?: () => Promise<string | null>;
  /** From BoxRegistration.boxId. Used to look up the BoxRecord in ~/.agentbox/state.json. */
  boxId: string;
  /** Friendly box name — used in confirm-prompt messages. Falls back to boxId. */
  boxName?: string;
  /** Host relay's pending-prompts queue, for gating destructive ops like git push. */
  prompts?: PendingPrompts;
  /** Host wrapper SSE subscribers — the prompt UX feeds through them. */
  subscribers?: PromptSubscribers;
  /** Host CLI one-time tokens; presence + scope-match skips the confirm prompt. */
  hostInitiatedTokens?: HostInitiatedTokens;
  /**
   * Mirrors `box.autoApproveSafeHostActions` from the registration (default
   * on). When not `false`, the SAFE subset of host actions auto-resolves; only
   * an explicit `false` restores the always-prompt behavior. Undefined is
   * treated as enabled so callers that don't know the flag stay relaxed.
   */
  autoApproveSafeHostActions?: boolean;
  /**
   * True when this relay is a control box rather than the human's own machine.
   * `browser.open` reads it: a link must never be opened on the VPS, only
   * handed to an attached surface. See ./open-link.ts.
   */
  controlPlane?: boolean;
  /**
   * The agents the box was created for (`BoxRegistration.agent` / the
   * BoxRecord's `agents`). Gates which `surface: 'service'` agents' units
   * `agents.list` hands the box; undefined means none (an agentless box).
   */
  boxAgents?: readonly string[];
  /**
   * The box's REGISTERED origin URL (`BoxRegistration.originUrl`). Two uses:
   * pushing from a scratch repo when this host has no working checkout for the
   * box (the control-box case — the create worker's clone is a temp dir it
   * deletes), and picking which GitHub host the `gh` proxy points at
   * (`resolveGhTarget`, for GitHub Enterprise Server repos).
   *
   * It must come from the registration, never from the box: the box could
   * rewrite its own `origin`, and either pushing to an attacker-chosen URL with
   * the host's credential helper attached or aiming the host's authenticated
   * `gh` at an attacker-chosen instance would hand over the token. Same
   * invariant the lease path states in `lease.ts`.
   */
  originUrl?: string;
  /**
   * The box's CURRENT owner (`BoxRegistration.ownerUserId`, read when the
   * action runs, so a reassign takes effect on the next call). Picks whose
   * GitHub user token `gh` runs with on a hub with a credential resolver.
   */
  ownerUserId?: string;
  /**
   * The box's REGISTERED repos (`BoxRegistration.worktrees`), each with its own
   * origin. When present they alone decide which repo a git or gh RPC acts on
   * and which remote, account and timeline repo it uses. Absent (a box
   * registered before cloud registrations listed every repo, or a host-reach
   * action): the root is `/workspace` and the nested repos are re-read from the
   * host folder, as before.
   */
  worktrees?: readonly BoxWorktree[];
  /** Best-effort logger. */
  log?: (line: string) => void;
}

/**
 * Host-side loader for the built-in cloud backends, injected by whichever
 * bundle owns this relay process.
 *
 * ## Why this is injected rather than imported
 *
 * The relay can't depend on the `@agentbox/sandbox-*` packages: that would
 * close a `sandbox-daytona → sandbox-cloud → sandbox-docker → relay` cycle in
 * the package.json deps. It used to reach them with a computed dynamic import
 * (`'@agentbox/sandbox-' + 'daytona'`) on the theory that esbuild would
 * constant-fold and inline the package. It does not — esbuild never bundles
 * `import(pkg)`, so the specifier stayed a runtime `node_modules` lookup. That
 * works in the pnpm dev tree (workspace symlinks) and fails on every npm
 * install, where the `@agentbox/*` packages are devDependencies bundled into
 * the CLI and therefore absent from `node_modules` entirely.
 *
 * So each bundle that hosts a relay registers a loader built from ITS OWN
 * literal-specifier provider map (the maps are already inlined there):
 *   - the CLI's spawned relay bin — `AGENTBOX_CLOUD_BACKENDS` points at
 *     `apps/cli/dist/cloud-backends.js`, side-loaded lazily in `bin.ts`.
 *   - the hub / control box — `apps/hub/server.ts` registers in-process
 *     before starting the daemon.
 *
 * `resolveBackend` returns `null` for anything it doesn't own (plugins,
 * `docker`), so the plugin registry stays the single gated path for external
 * providers.
 */
export interface CloudBackendLoader {
  /** Stable marker for logs + the build-time wiring check. */
  id?: string;
  /** Resolve a BUILT-IN backend; `null` means "not mine — keep looking". */
  resolveBackend(name: string): Promise<CloudBackend | null>;
  /**
   * Resolve a BUILT-IN provider (docker included — it has no cloud backend but
   * is very much a provider). `null` means "not mine — keep looking".
   *
   * Optional: a loader written before the persistent-box reconcile existed omits
   * it, and the relay falls back to its own bare-specifier import.
   */
  resolveProvider?(name: string): Promise<Provider | null>;
  /** The `@agentbox/sandbox-cloud` cp helpers used by the download executor. */
  loadCloudCp(): Promise<CloudCpModule>;
}

let cloudBackendLoader: CloudBackendLoader | undefined;

/**
 * Register (or clear, with `undefined`) the host's built-in backend loader.
 * Must run before the relay starts serving — `startCloudKeepaliveLoop` caches a
 * failed resolve per backend name for the process lifetime.
 */
export function setCloudBackendLoader(loader: CloudBackendLoader | undefined): void {
  cloudBackendLoader = loader;
  cloudCpModule = undefined;
}

/** The registered loader, for consumers that resolve more than cloud backends. */
export function currentCloudBackendLoader(): CloudBackendLoader | undefined {
  return cloudBackendLoader;
}

/**
 * Lazy backend resolver, in precedence order:
 *   1. the injected loader (built-ins, from the host bundle),
 *   2. the legacy bare-specifier import — only resolves in the pnpm dev tree or
 *      for a standalone embedder that installed the packages itself,
 *   3. the plugin registry (external providers, imported by absolute path),
 *   4. throw.
 *
 * Built-ins are tried before plugins in both 1 and 2 so a plugin can never
 * shadow a shipped provider name.
 */
export async function resolveCloudBackend(name: string): Promise<CloudBackend> {
  if (cloudBackendLoader) {
    const injected = await cloudBackendLoader.resolveBackend(name);
    if (injected) return injected;
  }
  // Legacy fallback. The `'@agentbox/sandbox-' + '<name>'` specifiers stay
  // computed so esbuild leaves them alone instead of trying (and failing) to
  // inline a package the relay doesn't depend on. Reached only when no loader
  // was injected — i.e. the dev tree or a standalone embedder.
  if (name === 'daytona') {
    const pkg = '@agentbox/sandbox-' + 'daytona';
    return loadCloudBackend(
      pkg,
      async () => ((await import(pkg)) as { daytonaBackend: CloudBackend }).daytonaBackend,
    );
  }
  if (name === 'hetzner') {
    const pkg = '@agentbox/sandbox-' + 'hetzner';
    return loadCloudBackend(
      pkg,
      async () => ((await import(pkg)) as { hetznerBackend: CloudBackend }).hetznerBackend,
    );
  }
  if (name === 'vercel') {
    const pkg = '@agentbox/sandbox-' + 'vercel';
    return loadCloudBackend(
      pkg,
      async () => ((await import(pkg)) as { vercelBackend: CloudBackend }).vercelBackend,
    );
  }
  if (name === 'e2b') {
    const pkg = '@agentbox/sandbox-' + 'e2b';
    return loadCloudBackend(
      pkg,
      async () => ((await import(pkg)) as { e2bBackend: CloudBackend }).e2bBackend,
    );
  }
  if (name === 'digitalocean') {
    const pkg = '@agentbox/sandbox-' + 'digitalocean';
    return loadCloudBackend(
      pkg,
      async () =>
        ((await import(pkg)) as { digitaloceanBackend: CloudBackend }).digitaloceanBackend,
    );
  }
  if (name === 'remote-docker') {
    const pkg = '@agentbox/sandbox-' + 'remote-docker';
    return loadCloudBackend(
      pkg,
      async () =>
        ((await import(pkg)) as { remoteDockerBackend: CloudBackend }).remoteDockerBackend,
    );
  }
  if (name === 'vz') {
    const pkg = '@agentbox/sandbox-' + 'vz';
    return loadCloudBackend(
      pkg,
      async () => ((await import(pkg)) as { vzBackend: CloudBackend }).vzBackend,
    );
  }
  if (name === 'vz-macos') {
    // macOS guests ship in the vz package.
    const pkg = '@agentbox/sandbox-' + 'vz';
    return loadCloudBackend(
      pkg,
      async () => ((await import(pkg)) as { vzMacosBackend: CloudBackend }).vzMacosBackend,
    );
  }
  if (name === 'vz-omarchy') {
    const pkg = '@agentbox/sandbox-' + 'vz';
    return loadCloudBackend(
      pkg,
      async () => ((await import(pkg)) as { vzOmarchyBackend: CloudBackend }).vzOmarchyBackend,
    );
  }
  // External provider plugins: not bundle-inlined, so resolve from the same
  // `~/.agentbox/plugins.json` registry the CLI writes and `import()` the
  // recorded entry with a TRUE variable specifier. The relay runs on the host
  // (same ~/.agentbox), so the registry + the installed package are reachable.
  const plugin = pluginForProvider(name);
  if (plugin) {
    if (!isSupportedApiVersion(plugin.apiVersion)) {
      throw new Error(
        `relay: plugin '${plugin.packageName}' targets provider SDK v${String(plugin.apiVersion)}, which this AgentBox does not support`,
      );
    }
    return loadCloudBackend(plugin.packageName, async () => {
      const mod = (await import(pathToFileURL(plugin.resolvedEntry).href)) as {
        providerModule?: { provider?: { name?: string }; backend?: CloudBackend };
        providerModules?: { provider?: { name?: string }; backend?: CloudBackend }[];
      };
      const all = mod.providerModules ?? (mod.providerModule ? [mod.providerModule] : []);
      // Strict name match — never fall back to all[0] (wrong-backend hazard).
      const pm = all.find((m) => m.provider?.name === name);
      if (!pm?.backend) {
        throw new Error(`plugin '${plugin.packageName}' exposes no cloud backend for '${name}'`);
      }
      return pm.backend;
    });
  }
  throw new Error(`no host executor for cloud backend '${name}'`);
}

/**
 * True for "the module isn't installed" failures. The `code` check is the
 * durable one: Node's ESM resolver says `Cannot find package 'x' imported from
 * y` (ERR_MODULE_NOT_FOUND) while CJS says `Cannot find module` — matching only
 * the CJS wording let the raw ESM error through untranslated.
 */
export function isModuleNotFound(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  if (code === 'ERR_MODULE_NOT_FOUND' || code === 'MODULE_NOT_FOUND') return true;
  const msg = err instanceof Error ? err.message : String(err);
  return /cannot find (module|package)|MODULE_NOT_FOUND/i.test(msg);
}

/**
 * Run a provider's dynamic import, turning a missing-module failure into the
 * actionable "no loader was injected" error (other errors propagate unchanged).
 * Shared by every branch of `resolveCloudBackend`'s legacy fallback.
 */
async function loadCloudBackend(
  pkg: string,
  load: () => Promise<CloudBackend>,
): Promise<CloudBackend> {
  try {
    return await load();
  } catch (err) {
    if (isModuleNotFound(err)) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(
        `relay: cannot load '${pkg}' at runtime — no cloud-backend loader was injected and the package is not installed next to @agentbox/relay (the @madarco/agentbox CLI injects one via AGENTBOX_CLOUD_BACKENDS; the hub registers one in-process). Original: ${msg}`,
      );
    }
    throw err;
  }
}

/**
 * Re-mint the preview URL for a cloud box's `port` after a transport-level
 * failure (the host CloudBoxPoller saw ECONNREFUSED on the local port).
 * Hetzner reopens its SSH ControlMaster + `-L` forward; Daytona keeps its URL
 * and re-mints the preview token, which expires an hour after minting.
 *
 * Takes the agentbox `boxId` (the one the relay knows), resolves it to the
 * backend's sandboxId via `~/.agentbox/state.json` the same way
 * `executeCloudAction` does, then asks the backend to refresh.
 *
 * Best-effort: any error during resolve/refresh returns null and the
 * poller stays on the (broken) URL — the next poll will trip the same
 * recovery hook on the next ECONNREFUSED. Throwing here would crash the
 * poller; we'd rather keep retrying.
 */
export async function refreshCloudPreviewUrl(
  backendName: string,
  boxId: string,
  port: number,
  /**
   * The registration's own id and class, for a box this host knows only from
   * its registration (a PC-created box registered on a control box is in the
   * store, not in `~/.agentbox/state.json`).
   */
  registered?: { sandboxId?: string; sandboxClass?: string },
): Promise<{ url: string; token?: string } | null> {
  try {
    const backend = await resolveCloudBackend(backendName);
    if (!backend.refreshPreviewUrl) return null;
    let handle: CloudHandle;
    try {
      handle = cloudHandleOf(await lookupCloudBox(boxId));
    } catch (err) {
      if (!registered?.sandboxId) throw err;
      handle = {
        sandboxId: registered.sandboxId,
        ...(registered.sandboxClass ? { sandboxClass: registered.sandboxClass } : {}),
      };
    }
    const fresh = await backend.refreshPreviewUrl(handle, port);
    // The token too: Daytona's preview token expires and changes on resume.
    return fresh.token ? { url: fresh.url, token: fresh.token } : { url: fresh.url };
  } catch {
    return null;
  }
}

/**
 * How long a cloud box's approval waits for an answer at most before it is
 * refused. The in-box bridge expires a call {@link DEFAULT_HOST_ACTION_MAX_AGE_MS}
 * after the box queued it, so the wait also ends {@link APPROVAL_WORK_MARGIN_MS}
 * before that: an answer can never land after the box stopped waiting, and an
 * approved action has room to run (gh and host tools cap at 2 minutes).
 */
export const CLOUD_APPROVAL_WAIT_MS = 10 * 60 * 1000;
const APPROVAL_WORK_MARGIN_MS = 5 * 60 * 1000;
/** Floor for the wait, so a request is always asked for a while. */
const APPROVAL_MIN_WAIT_MS = 60 * 1000;
/** Approvals one box may have waiting at once; more are refused at once. */
const MAX_WAITING_APPROVALS_PER_BOX = 8;

/**
 * The wait left for an action the box queued at `createdAt` (box clock).
 *
 * The bridge never delivers an action older than its expiry, so an age outside
 * [0, expiry) can only be clock skew between box and host: the wait then counts
 * from `receivedAt` (host clock) instead. Skew smaller than that goes unseen.
 */
export function approvalWaitMs(
  createdAt: string | undefined,
  now = Date.now(),
  receivedAt?: number,
): number {
  const queued = createdAt ? Date.parse(createdAt) : Number.NaN;
  const plausible =
    !Number.isNaN(queued) &&
    now - queued >= 0 &&
    now - queued < DEFAULT_HOST_ACTION_MAX_AGE_MS + (now - (receivedAt ?? now));
  const base = plausible ? queued : (receivedAt ?? now);
  const left = base + DEFAULT_HOST_ACTION_MAX_AGE_MS - APPROVAL_WORK_MARGIN_MS - now;
  return Math.min(CLOUD_APPROVAL_WAIT_MS, Math.max(APPROVAL_MIN_WAIT_MS, left));
}

/** Per-box FIFO lock; resolves with its release. */
const lanes = new Map<string, Promise<void>>();
async function acquireLane(boxId: string): Promise<() => void> {
  const prev = lanes.get(boxId) ?? Promise.resolve();
  let release: () => void = () => {};
  const mine = new Promise<void>((r) => (release = r));
  const tail = prev.then(() => mine);
  lanes.set(boxId, tail);
  await prev;
  return () => {
    release();
    if (lanes.get(boxId) === tail) lanes.delete(boxId);
  };
}

/** Methods a box may retry while the first call still waits for its approval. */
const DEDUPED_METHODS = new Set(['git.push', 'gh.exec', 'tool.request', 'tool.run']);

interface InFlightGated {
  result?: Promise<HostActionResult>;
  /** queued: waiting for the lane; waiting: on an approval; working: running. */
  phase: 'queued' | 'waiting' | 'working';
  /** Joiners to tell when the approval wait ends (their runner's hooks). */
  joiners: CloudActionRunHooks[];
}
/** In-flight gated actions, by box + method + params. */
const inFlightGated = new Map<string, InFlightGated>();
/** Approvals currently waiting, per box. */
const waitingPerBox = new Map<string, number>();

/** What a gate needs from the action it guards. See {@link CloudActionExecutorDeps.approvalGate}. */
export interface ApprovalGate {
  createdAt?: string;
  /** A prompt was raised: the action stops holding the box's lane and waits. */
  beginWait(): void;
  /** The wait is over; `resume` takes the lane again before the action runs. */
  endWait(resume: boolean): Promise<void>;
}

/**
 * Run one host action of a cloud (or remote-docker) box.
 *
 * Work runs one action at a time per box; an action waiting for an approval
 * steps out of that line so it holds nothing up. A box often retries a call
 * whose approval is still pending: an identical call (same method and params)
 * that arrives before the first one has started its work joins it, so the user
 * sees one approval and the action runs once. Identical calls that arrive while
 * the first is already running run on their own, as on docker.
 */
export async function executeCloudAction(
  action: HostAction,
  deps: CloudActionExecutorDeps,
): Promise<HostActionResult> {
  if (!usesLane(action.method)) return executeCloudActionOnce(action, deps);
  const key = DEDUPED_METHODS.has(action.method)
    ? `${deps.boxId}\0${action.method}\0${JSON.stringify(action.params ?? null)}`
    : null;
  const existing = key ? inFlightGated.get(key) : undefined;
  if (existing && existing.phase !== 'working' && existing.result) {
    deps.log?.(`${action.method} for box ${deps.boxId}: joining an identical pending request`);
    if (deps.run) existing.joiners.push(deps.run);
    if (existing.phase === 'waiting') deps.run?.waiting?.(true);
    return existing.result;
  }
  const entry: InFlightGated | undefined =
    key && !existing ? { phase: 'queued', joiners: [] } : undefined;
  if (key && entry) inFlightGated.set(key, entry);
  const setPhase = (phase: InFlightGated['phase']): void => {
    if (!entry) return;
    entry.phase = phase;
    for (const j of entry.joiners) j.waiting?.(phase === 'waiting');
  };

  let release: () => void = () => {};
  const gate: ApprovalGate = {
    createdAt: action.createdAt,
    beginWait: () => {
      release();
      setPhase('waiting');
      deps.run?.waiting?.(true);
    },
    endWait: async (resume) => {
      setPhase('working');
      deps.run?.waiting?.(false);
      if (resume) release = await acquireLane(deps.boxId);
    },
  };
  const result = (async () => {
    release = await acquireLane(deps.boxId);
    setPhase('working');
    return executeCloudActionOnce(action, { ...deps, approvalGate: gate });
  })().finally(() => {
    release();
    if (key && entry && inFlightGated.get(key) === entry) inFlightGated.delete(key);
  });
  if (entry) entry.result = result;
  return result;
}

/** An approval's outcome, plus why it ended without an answer. */
export interface ApprovalVerdict extends PromptResolution {
  /** Nobody answered in time. */
  timedOut?: boolean;
  /** The box went away (paused, stopped, forgotten) while it waited. */
  stopped?: boolean;
  /** Too many approvals of this box were already waiting. */
  overflow?: boolean;
}

/**
 * Ask for an approval of a cloud box's host action. Like docker's gates, the
 * prompt waits in the hub's approvals (web, tray, `agentbox agent approve`) and
 * on any attached terminal; unlike docker's, it gives up in time for the box
 * (see {@link approvalWaitMs}), and the action holds no lane while it waits.
 * An auto-approved request (`AGENTBOX_PROMPT=off`, `autoApproveHostActions`)
 * raises no prompt and keeps its place.
 */
async function askCloudApproval(
  deps: CloudActionExecutorDeps & { prompts: PendingPrompts; subscribers: PromptSubscribers },
  params: Omit<PromptAskEvent, 'id'>,
): Promise<ApprovalVerdict> {
  const { prompts, subscribers, boxId } = deps;
  const signal = deps.run?.signal;
  if (signal?.aborted) return { answer: 'n', cancelled: true, stopped: true };
  const waitMs = approvalWaitMs(deps.approvalGate?.createdAt, Date.now(), deps.run?.receivedAt);
  const deadline = Date.now() + waitMs;
  let id: string | undefined;
  let why: 'stopped' | 'overflow' | undefined;
  let counted = false;
  const withdraw = (reason: 'stopped' | 'overflow'): void => {
    if (id && prompts.resolve(id, params.defaultAnswer ?? 'n', true)) {
      why = reason;
      subscribers.broadcast(boxId, 'prompt-resolved', { id });
    }
  };
  const onAbort = (): void => withdraw('stopped');
  signal?.addEventListener('abort', onAbort);
  try {
    const verdict = await askPrompt(prompts, subscribers, boxId, params, {
      ttlMs: waitMs,
      onAsk: (askedId) => {
        id = askedId;
        const n = waitingPerBox.get(boxId) ?? 0;
        if (n >= MAX_WAITING_APPROVALS_PER_BOX) {
          withdraw('overflow');
          return;
        }
        waitingPerBox.set(boxId, n + 1);
        counted = true;
        deps.approvalGate?.beginWait();
        if (signal?.aborted) onAbort();
      },
    });
    if (why) return { ...verdict, [why]: true };
    if (verdict.cancelled && Date.now() >= deadline - 50) return { ...verdict, timedOut: true };
    return verdict;
  } finally {
    signal?.removeEventListener('abort', onAbort);
    if (counted) {
      const n = (waitingPerBox.get(boxId) ?? 1) - 1;
      if (n > 0) waitingPerBox.set(boxId, n);
      else waitingPerBox.delete(boxId);
      // A refused action does no work, so it does not queue for the lane again
      // (a stopped runner must not wait behind a long transfer to refuse).
      await deps.approvalGate?.endWait(why === undefined);
    }
  }
}

const undeliverable = new WeakSet<HostActionResult>();

/**
 * A refusal produced because the runner stopped (box paused, forgotten, relay
 * closing). Not worth sending: posting to a paused box's bridge would wake an
 * auto-resuming backend, and the box's own expiry answers the call.
 */
export function isUndeliverable(result: HostActionResult): boolean {
  return undeliverable.has(result);
}

/** The refusal a box sees when its approval was not granted. */
export function approvalRefusal(what: string, verdict: ApprovalVerdict): HostActionResult {
  const refuse = (stderr: string): HostActionResult => ({ exitCode: 10, stdout: '', stderr });
  if (verdict.timedOut) {
    return refuse(
      `${what}: nobody answered the approval in time, so it did not run. Answer it in the hub ` +
        '(Approvals), with `agentbox agent approve`, or from an attached terminal, then retry.\n',
    );
  }
  if (verdict.stopped) {
    const r = refuse(`${what}: the box stopped before the approval was answered; not run.\n`);
    undeliverable.add(r);
    return r;
  }
  if (verdict.overflow) {
    return refuse(
      `${what}: ${String(MAX_WAITING_APPROVALS_PER_BOX)} requests of this box are already ` +
        'waiting for an approval; answer those first.\n',
    );
  }
  return refuse('denied by user\n');
}

/**
 * What a gate does when no terminal is attached to the box, from an env knob
 * set explicitly: `deny`, `allow`, or `prompt` (wait). Unset means wait, the
 * same as docker: the approval reaches the hub's list either way.
 */
function noSubscriberPolicy(envName: string): 'deny' | 'allow' | 'wait' {
  const v = (process.env[envName] ?? '').toLowerCase();
  if (v === 'deny') return 'deny';
  if (v === 'allow') return 'allow';
  return 'wait';
}

function noSubscriberDenial(envName: string): HostActionResult {
  return {
    exitCode: 10,
    stdout: '',
    stderr:
      `denied automatically: ${envName}=deny is set on the host and no terminal is attached to ` +
      `this box. Unset it to have the request wait for an approval in the hub.\n`,
  };
}

async function executeCloudActionOnce(
  action: HostAction,
  deps: CloudActionExecutorDeps,
): Promise<HostActionResult> {
  const log = deps.log ?? (() => {});
  log(`executing ${action.method} for box ${deps.boxId}`);

  // Cloud twin of the host-relay `agents.list` handler. A cloud box's RPCs are
  // parked on the HostActionQueue and drained here, so a method handled only in
  // server.ts works on docker and silently fails on every cloud provider.
  // Read-only and unprompted, like tool.list — and NOT worktree-scoped, since
  // the agent registry is machine-global.
  if (action.method === 'agents.list') {
    return {
      exitCode: 0,
      stdout: JSON.stringify(buildAgentDescriptors({ boxAgents: deps.boxAgents })),
      stderr: '',
    };
  }
  if (action.method.startsWith('history.')) {
    if (deps.history) return deps.history(action.method, action.params);
    return {
      exitCode: 0,
      stdout: JSON.stringify(
        action.method === 'history.config'
          ? { enabled: false, reason: 'not ingested on this path', agents: [], credentialFiles: [] }
          : { ok: false, code: 'disabled', message: 'not ingested on this path' },
      ),
      stderr: '',
    };
  }
  if (action.method.startsWith('mcp.')) {
    if (deps.mcp) return deps.mcp(action.method, action.params);
    return { exitCode: 64, stdout: '', stderr: 'AgentBox MCP is not served on this path\n' };
  }
  if (action.method.startsWith('skills.')) {
    if (deps.skills) return deps.skills(action.method, action.params);
    return { exitCode: 0, stdout: JSON.stringify({ library: false, skills: [] }), stderr: '' };
  }
  if (action.method === 'git.push' || action.method === 'git.fetch') {
    const push: GitPushTrace = { hostInitiated: false };
    return runGitRpc(action, deps, push).then((result) => {
      if (action.method === 'git.push' && result.exitCode === 0) {
        const hostOnly = Boolean((action.params as GitRpcParams | undefined)?.hostOnly);
        // A landing that moved nothing landed nothing; one that did is on its
        // destination branch, as on docker.
        void cloudTimelineContext(deps, push.repo).then((ctx) =>
          ctx && !(hostOnly && push.unmoved)
            ? recordBoxGitPush(
                hostOnly && push.stat ? { ...ctx, branch: push.stat.branch } : ctx,
                { hostInitiated: push.hostInitiated, hostOnly },
                result,
                push.stat,
                {
                  ...(push.tips?.before ? { boxBefore: push.tips.before } : {}),
                  ...(push.unmoved ? { unmoved: true } : {}),
                },
              )
            : undefined,
        );
      }
      return result;
    });
  }
  if (action.method === 'git.pushed') {
    // A push the box made with its own credentials, reported so the timeline
    // gets its row. It executes nothing here (see `recordBoxPushed`), so it is
    // ungated and always answers 0.
    const notice = action.params as (GitRpcParams & BoxPushNotice) | undefined;
    const repo = await cloudRepoOfPath(deps, notice?.path, notice?.toplevel);
    const ctx = (await cloudTimelineContext(deps, repo)) ?? {
      boxId: deps.boxId,
      ...(deps.boxName ? { boxName: deps.boxName } : {}),
      hostPath: '',
      ...((repo ? repo.originUrl : deps.originUrl)
        ? { originUrl: repo ? repo.originUrl : deps.originUrl }
        : {}),
    };
    await recordBoxPushed(ctx, notice ?? {});
    return { exitCode: 0, stdout: '', stderr: '' };
  }
  if (action.method === 'cp.toHost' || action.method === 'cp.fromHost') {
    return runCpRpc(action, deps);
  }
  if (
    action.method === 'download.workspace' ||
    action.method === 'download.env' ||
    action.method === 'download.config' ||
    action.method === 'download.claude'
  ) {
    return runDownloadRpc(action, deps);
  }
  if (action.method === 'checkpoint.create') {
    return runCheckpointRpc(action, deps);
  }
  if (action.method === 'browser.open.mirror') {
    return runBrowserOpenMirror(action, deps);
  }
  if (action.method === 'gh.exec') {
    return runGhExecRpc(action, deps).then((result) => {
      if (result.exitCode === 0) {
        const raw = (action.params as GhExecRpcParams | undefined)?.args;
        const args = Array.isArray(raw)
          ? raw.filter((a): a is string => typeof a === 'string')
          : [];
        const path = (action.params as GhExecRpcParams | undefined)?.path;
        void cloudRepoOfPath(deps, path)
          .then((repo) => cloudTimelineContext(deps, repo))
          .then((ctx) => (ctx ? recordBoxGhResult(ctx, args, result) : undefined));
      }
      return result;
    });
  }
  if (action.method.startsWith('tool.')) {
    return runToolRpc(action, deps);
  }
  if (action.method === 'git.clone' || action.method === 'gh.repo.clone') {
    return {
      exitCode: 64,
      stdout: '',
      stderr: `${action.method}: not yet implemented for this box. Run \`gh\` / \`git\` on the host directly for now.\n`,
    };
  }
  return {
    exitCode: 1,
    stdout: '',
    stderr: `host executor for '${action.method}' is not yet supported for cloud boxes\n`,
  };
}

/**
 * Cloud-side confirm gate for a write op (gh, host tools). Waits for an answer
 * like docker does (see {@link askCloudApproval}). `AGENTBOX_GH_NO_SUB=deny|allow`,
 * when set, still decides for a box with no terminal attached, as it always
 * has for every cloud write confirm. Returns a ready-to-send denial
 * `HostActionResult` to abort, or `null` to proceed.
 */
export async function cloudWriteConfirm(
  deps: CloudActionExecutorDeps,
  command: string,
  cwd: string | undefined,
  args: string[],
): Promise<HostActionResult | null> {
  if (!deps.prompts || !deps.subscribers) return null;
  const hasSubscriber = deps.subscribers.count(deps.boxId) > 0;
  if (!hasSubscriber && process.env['AGENTBOX_PROMPT'] !== 'off') {
    const policy = noSubscriberPolicy('AGENTBOX_GH_NO_SUB');
    if (policy === 'deny') return noSubscriberDenial('AGENTBOX_GH_NO_SUB');
    if (policy === 'allow') {
      deps.log?.(`${command} auto-approved (no subscribers, AGENTBOX_GH_NO_SUB=allow)`);
      return null;
    }
  }
  const verdict = await askCloudApproval(
    { ...deps, prompts: deps.prompts, subscribers: deps.subscribers },
    {
      kind: 'confirm',
      message: `Allow ${command} from cloud box ${deps.boxName ?? deps.boxId}?`,
      detail: args.join(' ').slice(0, 200),
      defaultAnswer: 'n',
      context: { command, cwd, argv: args },
    },
  );
  return verdict.answer === 'y' ? null : approvalRefusal(command, verdict);
}

/**
 * Cloud `gh.exec`. Mirrors `handleGhExecRpc` in server.ts step for step —
 * same blocklist, same destructive-confirm set, same allow-once default — so
 * `gh` behaves identically whichever provider the box runs on. The only
 * difference is the confirm helper: cloud goes through `cloudWriteConfirm`,
 * which carries the no-subscriber fallback every gated cloud action shares.
 */
async function runGhExecRpc(
  action: HostAction,
  deps: CloudActionExecutorDeps,
): Promise<HostActionResult> {
  const params = (action.params ?? {}) as GhExecRpcParams;
  const args = Array.isArray(params.args)
    ? params.args.filter((a): a is string => typeof a === 'string')
    : [];
  if (args.length === 0) {
    return { exitCode: 64, stdout: '', stderr: 'gh: no arguments\n' };
  }

  const blocked = refuseBlockedGhCall(args);
  if (blocked) return blocked;
  // The repo `gh` acts on is the one the box runs it in (bug 5): its origin
  // picks the host and account, its folder is the cwd, its branch the head.
  const repo = await cloudRepoOfPath(deps, params.path);
  // An extra repo with no recorded remote has nothing to point gh (and its
  // account) at: refuse, as a push of it does, rather than run on the default.
  if (repo && repo.branch !== undefined && !repo.originUrl) {
    return {
      exitCode: 64,
      stdout: '',
      stderr: `gh: no remote is recorded for the repo at ${params.path ?? '/workspace'} in this box, so the host will not run gh for it\n`,
    };
  }
  const ghOrigin = repo ? repo.originUrl : deps.originUrl;
  const foreign = refuseForeignGhHost(args, ghOrigin);
  if (foreign) return foreign;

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

  const ghTarget = await resolveGhTarget(ghOrigin);
  if (ghTarget.error) return ghTarget.error;
  const lookup = await lookupCloudBox(deps.boxId);
  const repoDir = repo?.hostPath || lookup.workspacePath;
  const headBranch = repo?.branch ?? lookup.sanctionedBranch;

  const ghRevoked = await refuseIfGhDisabled(lookup.workspacePath);
  if (ghRevoked) return ghRevoked;

  if (family === 'pr' && op === 'checkout') {
    // Same guard the docker path applies: never check the host repo out onto
    // a branch a box occupies, and never over a dirty tree.
    const branches = headBranch ? [headBranch] : [];
    const guard = await checkoutGuards(repoDir, branches);
    if (guard) return guard;
  }

  // Host-initiated calls carry a scope- and params-hash-bound one-time token.
  // A present-but-invalid token is a hard reject — an attack signal, not a
  // retry — and this must hold on cloud too, not just docker.
  const tokenClaimed = typeof params.hostInitiated === 'string';
  const hostInitiatedOk =
    tokenClaimed &&
    (deps.hostInitiatedTokens?.consume(
      params.hostInitiated,
      deps.boxId,
      'gh.exec',
      hashRpcParams(params),
    ) ??
      false);
  if (tokenClaimed && !hostInitiatedOk) {
    return {
      exitCode: 10,
      stdout: '',
      stderr: 'host-initiated token rejected: invalid, expired, or bound to different params\n',
    };
  }

  const destructive = ghDestructiveTarget(args);
  if (!hostInitiatedOk && (destructive || deps.autoApproveSafeHostActions === false)) {
    const label = destructive
      ? `gh ${args.slice(0, 2).join(' ')} (destroys a ${destructive})`
      : `gh ${args.slice(0, 2).join(' ')}`;
    const denied = await cloudWriteConfirm(deps, label.trim(), params.path, [...args]);
    if (denied) return denied;
  }

  let finalArgs = args;
  if (family === 'pr') {
    const head = args.slice(0, args.length - verb.length);
    const rest = injectPrCreateHead(op, headBranch, verb.slice(2));
    if (prCreateNeedsHead(op, rest)) return PR_CREATE_NO_HEAD_REFUSAL;
    const noFill = refusePrFillWithoutCheckout(op, rest, repoDir);
    if (noFill) return noFill;
    finalArgs = [...head, family, op, ...rest];
  }
  const run = ghRunContext(repoDir, ghOrigin, finalArgs);
  return runHostGh(run.args, run.cwd, {
    host: ghTarget.host,
    accountFor: ghOrigin ?? '',
    ...(deps.ownerUserId ? { ownerUserId: deps.ownerUserId } : {}),
  });
}

/**
 * Cloud `tool.*` executor. Mirrors `handleToolRpc` in server.ts step for
 * step — same grant lookup, same built-in credential deny list, same
 * per-tool rules, same gate — so a host tool behaves identically whichever
 * provider the box runs on. The only difference is the confirm helper:
 * cloud goes through `cloudWriteConfirm`, which carries the no-subscriber
 * fallback every gated cloud action shares.
 */
async function runToolRpc(
  action: HostAction,
  deps: CloudActionExecutorDeps,
): Promise<HostActionResult> {
  const params = (action.params ?? {}) as Record<string, unknown>;
  const containerPath = typeof params['path'] === 'string' ? params['path'] : '/workspace';
  const lookup = await lookupCloudBox(deps.boxId);
  const cwd = deps.hostFolder ?? lookup.workspacePath;

  if (action.method === 'tool.list') {
    const grants = await loadGrantedTools(cwd);
    const json = params['format'] === 'json';
    return {
      exitCode: 0,
      stdout: json ? renderToolListJson(grants.values()) : renderToolList(grants.values()),
      stderr: '',
    };
  }

  const name = typeof params['name'] === 'string' ? params['name'].trim() : '';
  if (!name || !isValidToolName(name)) {
    return { exitCode: 64, stdout: '', stderr: `${action.method}: missing or invalid tool name\n` };
  }

  if (action.method === 'tool.request') {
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
    const reason = typeof params['reason'] === 'string' ? params['reason'].slice(0, 500) : '';
    const denied = await cloudWriteConfirm(
      deps,
      `tool request ${name}`,
      containerPath,
      reason ? [name, `reason: ${reason}`] : [name],
    );
    if (denied) return denied;
    await writeToolGrant(await resolveProjectToolsFile(cwd), {
      name,
      bin: name,
      source: 'request',
      approvedAt: new Date().toISOString(),
    });
    return { exitCode: 0, stdout: `${name} granted for this project\n`, stderr: '' };
  }

  if (action.method !== 'tool.run') {
    return { exitCode: 64, stdout: '', stderr: `unknown tool method: ${action.method}\n` };
  }

  const resolved = await resolveToolGrant(name, cwd);
  if ('refusal' in resolved) return resolved.refusal;
  const grant = resolved.grant;

  const args = Array.isArray(params['args'])
    ? (params['args'] as unknown[]).filter((a): a is string => typeof a === 'string')
    : [];

  const credRefusal = refuseCredentialArgv(name, args, grant.bin);
  if (credRefusal) return credRefusal;
  const denyRefusal = refuseDeniedArgv(grant, args);
  if (denyRefusal) return denyRefusal;

  const silent = argvIsExplicitlyAllowed(grant, args) || deps.autoApproveSafeHostActions !== false;
  if (!silent) {
    const denied = await cloudWriteConfirm(deps, `tool ${name}`, containerPath, [...args]);
    if (denied) return denied;
  }

  return runGrantedTool(grant, args, cwd);
}

/**
 * Mirror an in-box `browser.open` notification on the human's machine. Part of
 * the safe host-action subset (`box.autoApproveSafeHostActions`), so no human
 * approves it; `offerBrowserOpen` decides whether it opens here or is handed to
 * an attached surface (footer / dashboard / tray / hub web), and the budget is
 * what keeps a looping agent from spraying tabs.
 *
 * The action runs detached from the box's `/rpc` (the in-box handler responded
 * 200 long before queuing this), so waiting for a surface to claim it ties up
 * no agent. Always resolves exit 0 because the box doesn't observe the result.
 */
async function runBrowserOpenMirror(
  action: HostAction,
  deps: CloudActionExecutorDeps,
): Promise<HostActionResult> {
  const params = (action.params ?? {}) as { url?: string };
  const url = typeof params.url === 'string' ? params.url.trim() : '';
  if (!url || !/^https?:\/\//i.test(url)) {
    return { exitCode: 0, stdout: '', stderr: '' };
  }
  if (!deps.prompts || !deps.subscribers) return { exitCode: 0, stdout: '', stderr: '' };
  if (process.env['AGENTBOX_PROMPT'] === 'off') {
    return { exitCode: 0, stdout: '', stderr: '' };
  }
  try {
    await offerBrowserOpen(
      {
        prompts: deps.prompts,
        subscribers: deps.subscribers,
        boxId: deps.boxId,
        boxName: deps.boxName,
        autoApproveSafe: deps.autoApproveSafeHostActions !== false,
        controlPlane: deps.controlPlane === true,
        ...(deps.boxLinks ? { links: deps.boxLinks } : {}),
        log: deps.log,
      },
      url,
    );
  } catch (err) {
    deps.log?.(`browser.open.mirror failed: ${err instanceof Error ? err.message : String(err)}`);
  }
  return { exitCode: 0, stdout: '', stderr: '' };
}

interface BoxLookup {
  workspacePath: string;
  cloudSandboxId: string;
  /**
   * Provider-specific sandbox class, when the record carries one. Daytona's
   * exec wrap keys on it: a handle without it is treated as a `linux-vm` and
   * every command gets `sudo -u vscode`, which a `container` sandbox — already
   * running as vscode — refuses ("user vscode is not allowed to execute … as
   * vscode"), so `agentbox-ctl git push` failed to even resolve the branch.
   */
  sandboxClass?: string;
  /**
   * Branch the host has sanctioned for this box's pushes (defaults to the
   * create-time `workspaceBranch`). The push gate auto-approves a push only to
   * a scratch branch or this value.
   */
  sanctionedBranch?: string;
}

/** The backend handle for a looked-up box — id plus the class the exec wrap needs. */
export function cloudHandleOf(
  lookup: Pick<BoxLookup, 'cloudSandboxId' | 'sandboxClass'>,
): CloudHandle {
  return {
    sandboxId: lookup.cloudSandboxId,
    ...(lookup.sandboxClass ? { sandboxClass: lookup.sandboxClass } : {}),
  };
}

/** What the timeline hooks need about a cloud box; null when its record is unreadable. */
async function cloudTimelineContext(
  deps: CloudActionExecutorDeps,
  repo?: CloudRepo,
): Promise<BoxTimelineContext | null> {
  try {
    const lookup = await lookupCloudBox(deps.boxId);
    const branch = repo?.branch ?? lookup.sanctionedBranch;
    const originUrl = repo ? repo.originUrl : deps.originUrl;
    return {
      boxId: deps.boxId,
      ...(deps.boxName ? { boxName: deps.boxName } : {}),
      hostPath: repo?.hostPath ?? lookup.workspacePath,
      ...(branch ? { branch } : {}),
      ...(originUrl ? { originUrl } : {}),
    };
  } catch {
    return null;
  }
}

/**
 * Whether a cloud registration lists the box's repos: every entry carries the
 * `listed` mark new records set. Anything else (the single `/workspace` entry
 * every older registration sends) keeps the old rule, nested repos re-read
 * from the host folder, or a box registered then could not push its nested
 * repos. Explicit rather than inferred: a new root repo with no `origin` looks
 * exactly like the old shape.
 */
export function listsEveryRepo(
  trees: readonly BoxWorktree[] | undefined,
): trees is readonly BoxWorktree[] {
  return !!trees && trees.length > 0 && trees.every((w) => w.listed === true);
}

/** One of a cloud box's repos as the timeline and gh see it; see `GitPushTrace.repo`. */
interface CloudRepo {
  hostPath: string;
  originUrl?: string;
  /** Set for a repo other than the primary, whose branch is the box's. */
  branch?: string;
}

/**
 * The registered repo a gh call or a push report from `path` belongs to: the
 * entry `toplevel` names when it is registered, else the one `path` is in,
 * else the primary. `undefined` when the registration lists no repos (the box
 * then means its root, as before). gh is project-scoped like on docker, so a
 * path in no repo is the primary, never a refusal.
 */
async function cloudRepoOfPath(
  deps: CloudActionExecutorDeps,
  path: string | undefined,
  toplevel?: string,
): Promise<CloudRepo | undefined> {
  const trees = deps.worktrees;
  if (!listsEveryRepo(trees)) return undefined;
  const reg = { worktrees: [...trees], originUrl: deps.originUrl };
  const byTop = toplevel ? trees.find((w) => w.containerPath === toplevel) : undefined;
  const w = byTop ?? resolveProjectWorktree(reg, path ?? '/workspace');
  if (!w) return undefined;
  let workspacePath = '';
  try {
    workspacePath = (await lookupCloudBox(deps.boxId)).workspacePath;
  } catch {
    /* the entry's own host path is used */
  }
  const primary = primaryWorktree(reg);
  const originUrl = registeredOriginUrl(reg, w);
  return {
    hostPath:
      w.containerPath === '/workspace'
        ? workspacePath
        : w.hostMainRepo || join(workspacePath, w.containerPath.slice('/workspace/'.length)),
    ...(originUrl ? { originUrl } : {}),
    ...(w !== primary ? { branch: w.sanctionedBranch ?? w.branch } : {}),
  };
}

async function lookupCloudBox(boxId: string): Promise<BoxLookup> {
  const state = await readState();
  const hit = findBox(boxId, state);
  if (hit.kind !== 'ok') {
    throw new Error(`box ${boxId} not in ~/.agentbox/state.json`);
  }
  const sid = hit.box.cloud?.sandboxId;
  if (!sid) {
    throw new Error(`box ${boxId} has no cloud.sandboxId — record is malformed`);
  }
  return {
    workspacePath: hit.box.workspacePath,
    cloudSandboxId: sid,
    ...(hit.box.cloud?.sandboxClass ? { sandboxClass: hit.box.cloud.sandboxClass } : {}),
    sanctionedBranch: hit.box.cloud?.sanctionedBranch ?? hit.box.cloud?.workspaceBranch,
  };
}

/**
 * Cache every host source a just-completed `cp.fromHost` read, under `prefix`.
 *
 * Lives here because resolving "what did that copy actually read?" is this
 * module's job: the box sends paths relative to its own project, and only the
 * machine holding that project can turn them into absolute ones — the same
 * resolution `runCpRpc` just did. Re-deriving it (rather than having the copy
 * report its sources back) keeps one definition of the source set.
 */
export async function cacheCpSources(
  action: HostAction,
  prefix: string,
  deps: CpCacheCaptureDeps,
  hostFolder?: string,
): Promise<void> {
  try {
    const { sources } = normalizeCpParams('cp.fromHost', action.params as CpRpcParams | undefined);
    const workspacePath = hostFolder ?? (await boxWorkspacePath(action.boxId));
    for (const src of sources) {
      // Tar the resolved file; key it by what the box asked for, which is the
      // only spelling the control box can reproduce when it later looks it up.
      await captureCpCacheEntry(resolveHostPath(workspacePath, src), prefix, deps, src);
    }
  } catch (err) {
    deps.logger?.(
      `cp cache: nothing stored for ${action.boxId}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/**
 * What this machine knows about a box it owns a record for. Deliberately not
 * `originUrl`: that lives on the *registration* (never the record) precisely so
 * a box can't nominate its own push target, and no cp path needs it.
 */
export interface CloudBoxOwner {
  name: string;
  /** `cloud.backend` — which provider's executor the action needs. */
  backendName: string;
  autoApproveSafeHostActions?: boolean;
  /** The agents the box runs, for the `agents.list` unit gate. */
  agents?: readonly string[];
}

/**
 * Resolve a box from THIS machine's `~/.agentbox/state.json`, for the host-reach
 * poller: a control box hands over an action by box id, and only the machine
 * that actually has the box's record (and therefore its project checkout) can
 * carry it out.
 *
 * Null rather than throwing when the box is unknown — an un-adopted box is an
 * ordinary state the caller answers with instructions, not a failure.
 */
export async function lookupCloudBoxOwner(boxId: string): Promise<CloudBoxOwner | null> {
  try {
    const state = await readState();
    const hit = findBox(boxId, state);
    if (hit.kind !== 'ok') return null;
    const backendName = hit.box.cloud?.backend ?? hit.box.provider;
    if (!backendName) return null;
    return {
      name: hit.box.name,
      backendName,
      autoApproveSafeHostActions: hit.box.autoApproveSafeHostActions,
      agents: recordAgents(hit.box),
    };
  } catch {
    return null;
  }
}

/**
 * The box's registered host workspace (the host dir that mirrors `/workspace`),
 * used as the base for resolving relative host paths in `cp`/`download` RPCs.
 * Returns `undefined` when the box isn't in state. Shared by the docker
 * (server.ts) and cloud handlers so a relative host path never silently
 * resolves against the long-lived relay daemon's CWD (which is arbitrary — one
 * relay serves many boxes/projects).
 */
export async function boxWorkspacePath(boxId: string): Promise<string | undefined> {
  const state = await readState();
  const hit = findBox(boxId, state);
  return hit.kind === 'ok' ? hit.box.workspacePath : undefined;
}

/**
 * The realpath'd host source paths this box already approved via its `carry:`
 * block, so the cp auto-approve gate can exempt a secret file that the user
 * already consented to copy in at create time. Best-effort: empty set on any
 * read failure (→ secret files fall back to prompting). Shared by the docker
 * and cloud cp handlers.
 */
export async function boxCarriedHostPaths(boxId: string): Promise<Set<string>> {
  const out = new Set<string>();
  try {
    const state = await readState();
    const hit = findBox(boxId, state);
    const entries = hit.kind === 'ok' ? hit.box.carry?.entries : undefined;
    for (const e of entries ?? []) out.add(await realpathSafe(e.src));
  } catch {
    /* best-effort */
  }
  return out;
}

// resolveHostPath's pure decision moved to `@agentbox/core`'s sync/files.ts.
// Re-exported here so `server.ts` (and the cp/download call sites below) keep
// importing it from `./host-actions.js` unchanged.
export { resolveHostPath };

/**
 * The `@agentbox/sandbox-cloud` cp helpers the download executor needs. Kept
 * out of the relay bundle for the same dependency-cycle reason as the provider
 * backends — the injected `CloudBackendLoader` supplies them; the computed
 * specifier below is the same dev-tree-only fallback.
 */
export interface CloudCpModule {
  pullCloudDirContents(
    backend: CloudBackend,
    handle: CloudHandle,
    boxSrc: string,
    hostDst: string,
  ): Promise<{ finalPath: string }>;
  /** `download env` / `download config`: files by basename, gitignore or not. */
  pullCloudFilesByName(
    backend: CloudBackend,
    handle: CloudHandle,
    boxSrc: string,
    hostDst: string,
    patterns: readonly string[],
  ): Promise<{ finalPath: string; files: string[] }>;
  /**
   * `download claude`: the agent's registered pull, run in the loader's module
   * graph (this bundle's own agent registry is empty in the standalone relay).
   */
  pullAgentConfigFromCloudBox(
    backend: CloudBackend,
    handle: CloudHandle,
    agent: AgentId,
  ): Promise<{ newItems: string[] }>;
}

let cloudCpModule: CloudCpModule | undefined;
async function loadCloudCp(): Promise<CloudCpModule> {
  if (cloudCpModule) return cloudCpModule;
  if (cloudBackendLoader) {
    cloudCpModule = await cloudBackendLoader.loadCloudCp();
    return cloudCpModule;
  }
  // Legacy fallback — see resolveCloudBackend.
  const pkg = '@agentbox/sandbox-' + 'cloud';
  try {
    const mod = (await import(pkg)) as CloudCpModule;
    cloudCpModule = mod;
    return mod;
  } catch (err) {
    if (isModuleNotFound(err)) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(
        `relay: cannot load '${pkg}' at runtime — no cloud-backend loader was injected and the package is not installed next to @agentbox/relay (the @madarco/agentbox CLI injects one via AGENTBOX_CLOUD_BACKENDS; the hub registers one in-process). Original: ${msg}`,
      );
    }
    throw err;
  }
}

/**
 * The host folder a cp/download resolves against, and the box record if this
 * machine has one. No record is fine when the caller names the folder (a PC
 * serving a box it has not adopted yet; it adopts only once approved);
 * otherwise the record is the only base there is.
 */
async function hostReachBase(
  deps: CloudActionExecutorDeps,
): Promise<{ record: BoxLookup | null; base: string }> {
  const record = deps.hostFolder
    ? await lookupCloudBox(deps.boxId).catch(() => null)
    : await lookupCloudBox(deps.boxId);
  return { record, base: deps.hostFolder ?? record?.workspacePath ?? '' };
}

async function runCpRpc(
  action: HostAction,
  deps: CloudActionExecutorDeps,
): Promise<HostActionResult> {
  const method = action.method as CpMethod;
  const params = (action.params ?? {}) as CpRpcParams;
  let norm: { sources: string[]; dest: string };
  try {
    norm = normalizeCpParams(method, params);
  } catch (err) {
    return {
      exitCode: 64,
      stdout: '',
      stderr: `${err instanceof Error ? err.message : String(err)}\n`,
    };
  }
  const entry = process.env['AGENTBOX_CLI_ENTRY'];
  if (!entry) {
    return {
      exitCode: 64,
      stdout: '',
      stderr: 'relay: AGENTBOX_CLI_ENTRY not set; cannot run cp host-side\n',
    };
  }
  const direction = method === 'cp.toHost' ? 'box -> host' : 'host -> box';
  // Resolve host paths against THIS box's workspace so a relative path doesn't
  // land under the relay daemon's CWD (which belongs to whichever project
  // started the relay), and so the consent prompt shows the real destination.
  const { base } = await hostReachBase(deps);
  const lookup = { workspacePath: base };
  const hostSide = method === 'cp.toHost' ? [norm.dest] : norm.sources;
  const needsFolder = hostSide.some((p) => !p.startsWith('/') && !p.startsWith('~'));
  const folderHere = lookup.workspacePath.length > 0 && existsSync(lookup.workspacePath);
  if (needsFolder && !folderHere) {
    // A relative host path needs the project folder, and spawning with a cwd
    // that does not exist fails as a bare ENOENT, which the box saw as an empty
    // exit 1. Say what is missing instead. (Absolute paths need no folder.)
    return {
      exitCode: 69,
      stdout: '',
      stderr:
        `cp could not run on this machine: the project folder ${lookup.workspacePath || '(none)'} ` +
        `does not exist here. Clone the repo on this machine (and run \`agentbox workspace add\` ` +
        `so the hub knows where it is), or copy from the machine that has it.\n`,
    };
  }
  const boxName = deps.boxName ?? deps.boxId;
  const {
    argv: cpArgs,
    detail,
    contextArgv,
  } = buildCpArgv({
    method,
    boxName,
    sources: norm.sources,
    dest: norm.dest,
    resolveHost: (p) => resolveHostPath(lookup.workspacePath, p),
    flags: cpFlags(params),
  });
  // Same askPrompt UX as docker's /rpc handler — keeps the in-box agent from
  // pulling host files / scattering box files without explicit consent. A
  // transfer contained in the box project folder (non-secret for host->box)
  // auto-approves under the safe flag, mirroring the docker handler.
  const cpHostPaths =
    method === 'cp.toHost'
      ? [resolveHostPath(lookup.workspacePath, norm.dest)]
      : norm.sources.map((s) => resolveHostPath(lookup.workspacePath, s));
  const cpAuto = await canAutoApproveTransfer({
    enabled: deps.autoApproveSafeHostActions !== false,
    workspacePath: lookup.workspacePath,
    hostPaths: cpHostPaths,
    checkSecret: method === 'cp.fromHost',
    carried: method === 'cp.fromHost' ? await boxCarriedHostPaths(deps.boxId) : undefined,
  });
  if (cpAuto) {
    deps.prompts?.noteAutoApprove(
      deps.boxId,
      {
        kind: 'confirm',
        message: `cp (${direction}) on ${boxName}`,
        detail,
        context: { command: method, argv: contextArgv },
      },
      method === 'cp.toHost' ? 'safe: contained copy to host' : 'safe: contained copy from host',
    );
  } else if (deps.prompts && deps.subscribers) {
    const verdict = await askCloudApproval(
      { ...deps, prompts: deps.prompts, subscribers: deps.subscribers },
      {
        kind: 'confirm',
        message: `Allow cp (${direction}) on ${boxName}?`,
        detail,
        defaultAnswer: 'n',
        context: { command: method, argv: contextArgv },
      },
    );
    if (verdict.answer !== 'y') {
      return approvalRefusal(`cp (${direction})`, verdict);
    }
  }
  // Converge on the docker path: re-shell the installed `agentbox cp`. Its
  // `isCloud` branch routes to the cloud provider's uploadPath/downloadPath, so
  // excludes, the size guard, and provider routing are honored identically to a
  // host-typed `agentbox cp` (the old direct-primitive path silently dropped
  // them). cwd = the box workspace makes project-config lookup box-correct.
  if (deps.prepareBox) {
    const stop = await deps.prepareBox();
    if (stop) return { exitCode: 69, stdout: '', stderr: `${stop}\n` };
  }
  const argv = [process.execPath, entry, ...cpArgs];
  const result = await execa(argv[0]!, argv.slice(1), {
    reject: false,
    cwd: folderHere ? lookup.workspacePath : homedir(),
  });
  const stderr = result.stderr ?? '';
  return {
    exitCode: result.exitCode ?? 1,
    stdout: result.stdout ?? '',
    // A failure with nothing on stderr (a spawn error, a signal) still owes the
    // box a reason.
    stderr:
      result.failed && stderr.trim().length === 0
        ? `cp failed on this machine: ${result.shortMessage ?? result.message ?? 'unknown error'}\n`
        : stderr,
  };
}

/**
 * Capture a checkpoint by shelling out to the installed `agentbox` CLI
 * (same decoupling as the docker handler — the CLI owns checkpoint name
 * allocation, the `--set-default` config write, snapshot store layout, and
 * the cloud-snapshot creation via `provider.checkpoint.create`). The CLI's
 * `checkpoint create` is already provider-aware, so this path works for
 * both backends; we just hand it the box id.
 */
async function runCheckpointRpc(
  action: HostAction,
  deps: CloudActionExecutorDeps,
): Promise<HostActionResult> {
  const params = (action.params ?? {}) as Partial<CheckpointRpcParams>;
  const entry = process.env['AGENTBOX_CLI_ENTRY'];
  if (!entry) {
    return {
      exitCode: 64,
      stdout: '',
      stderr: 'relay: AGENTBOX_CLI_ENTRY not set; cannot run checkpoint host-side\n',
    };
  }
  // Vercel checkpoints stop + reboot the box: `sb.snapshot()` powers off the
  // microVM (resume is lazy on the next SDK call). When an interactive wrapper
  // is attached, warn + require confirmation before we yank the box out from
  // under it. Other backends snapshot without stopping (docker `docker commit`,
  // hetzner no-pause, daytona), so they stay prompt-free. No attached wrapper →
  // proceed (a headless caller already knows the box will reboot).
  if (
    deps.backendName === 'vercel' &&
    deps.autoApproveSafeHostActions === false &&
    deps.prompts &&
    deps.subscribers &&
    deps.subscribers.count(deps.boxId) > 0
  ) {
    const verdict = await askCloudApproval(
      { ...deps, prompts: deps.prompts, subscribers: deps.subscribers },
      {
        kind: 'confirm',
        message: `Create checkpoint on ${deps.boxName ?? deps.boxId}? The vercel box will stop and reboot.`,
        detail: params.name ? `checkpoint: ${params.name}` : '(auto-named)',
        defaultAnswer: 'n',
        context: { command: 'checkpoint create', argv: params.name ? [params.name] : [] },
      },
    );
    if (verdict.answer !== 'y') {
      return approvalRefusal('checkpoint create', verdict);
    }
  } else if (
    deps.backendName === 'vercel' &&
    deps.subscribers &&
    deps.subscribers.count(deps.boxId) > 0
  ) {
    // Checkpoint is a safe subset op (the box's own snapshot); audit the
    // reboot-causing auto-approval so it's still visible in the event feed.
    deps.prompts?.noteAutoApprove(
      deps.boxId,
      {
        kind: 'confirm',
        message: `checkpoint create on ${deps.boxName ?? deps.boxId} (vercel box will stop and reboot)`,
        detail: params.name ? `checkpoint: ${params.name}` : '(auto-named)',
        context: { command: 'checkpoint create', argv: params.name ? [params.name] : [] },
      },
      'safe: checkpoint create',
    );
  }

  const argv = [process.execPath, entry, 'checkpoint', 'create', deps.boxId];
  if (params.name) argv.push('--name', params.name);
  // --merged is docker-image-layer specific (flatten). For cloud snapshots
  // it's a no-op; pass it through anyway so the CLI's docker branch sees it
  // and the cloud branch ignores it cleanly.
  if (params.merged === true) argv.push('--merged');
  if (params.setDefault === true) argv.push('--set-default');
  if (params.replace === true) argv.push('--replace');
  const result = await execa(argv[0]!, argv.slice(1), { reject: false });
  return {
    exitCode: result.exitCode ?? 1,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
  };
}

/** The env/config file sets, as `agentbox download env` / `download config` pick them. */
function downloadPatterns(kind: DownloadKind): readonly string[] | undefined {
  if (kind === 'env') return DEFAULT_ENV_PATTERNS;
  if (kind === 'config') return ['agentbox.yaml'];
  return undefined;
}

async function runDownloadRpc(
  action: HostAction,
  deps: CloudActionExecutorDeps,
): Promise<HostActionResult> {
  const params = (action.params ?? {}) as Partial<DownloadRpcParams>;
  const kind = parseDownloadKind(action.method);
  // `claude` lands in this computer's ~/.claude, not in the project, so it
  // needs no checkout here; the other three write into the project folder.
  const intoProject = kind !== 'claude';
  // A host-reach download names THIS machine's checkout (`hostFolder`); a box
  // it has not adopted yet has no record, and is adopted only once approved.
  // Only that path insists the folder exists: a plain download recreates a
  // moved project folder, as it always has.
  const { record, base } = await hostReachBase(deps);
  if (intoProject && deps.hostFolder !== undefined && !existsSync(base)) {
    return {
      exitCode: 69,
      stdout: '',
      stderr:
        `download could not run on this machine: the project folder ${base || '(none)'} does not ` +
        `exist here (a download lands in the project the box was created from).\n`,
    };
  }
  const lookup = { workspacePath: base };
  // params.hostPath is reserved in the wire shape; v1 lands /workspace under
  // box.workspacePath (the host project root), matching docker's default. A
  // relative override resolves against the box workspace, not the relay's CWD.
  const hostDst =
    typeof params.hostPath === 'string' && params.hostPath.length > 0
      ? resolveHostPath(lookup.workspacePath, params.hostPath)
      : lookup.workspacePath;
  // Always asked, even under `box.autoApproveSafeHostActions`: the landing is
  // the user's own project (or ~/.claude), and the box decides what is written.
  // Being "contained in the project folder" is exactly what makes it destructive.
  if (deps.prompts && deps.subscribers) {
    const verdict = await askCloudApproval(
      { ...deps, prompts: deps.prompts, subscribers: deps.subscribers },
      {
        kind: 'confirm',
        message: `Allow download (${kind}) from ${deps.boxName ?? deps.boxId}?`,
        detail: downloadApprovalDetail(kind, hostDst),
        defaultAnswer: 'n',
        context: {
          command: action.method,
          argv: params.hostPath ? [params.hostPath] : [],
        },
      },
    );
    if (verdict.answer !== 'y') {
      return approvalRefusal(`download (${kind})`, verdict);
    }
  } else {
    return {
      exitCode: 10,
      stdout: '',
      stderr: 'download needs an approval and this relay has no one to ask\n',
    };
  }
  if (deps.prepareBox) {
    const stop = await deps.prepareBox();
    if (stop) return { exitCode: 69, stdout: '', stderr: `${stop}\n` };
  }
  let resolved = record;
  if (!resolved) {
    try {
      resolved = await lookupCloudBox(deps.boxId);
    } catch (err) {
      return {
        exitCode: 69,
        stdout: '',
        stderr: `download could not run on this machine: ${err instanceof Error ? err.message : String(err)}\n`,
      };
    }
  }
  const backend = await resolveCloudBackend(deps.backendName);
  const handle: CloudHandle = cloudHandleOf(resolved);
  const cp = await loadCloudCp();
  try {
    if (kind === 'claude') {
      const pulled = await cp.pullAgentConfigFromCloudBox(backend, handle, 'claude');
      return {
        exitCode: 0,
        stdout:
          pulled.newItems.length === 0
            ? 'no new Claude extensions to download into ~/.claude\n'
            : `downloaded ${String(pulled.newItems.length)} extension(s) into ~/.claude\n`,
        stderr: '',
      };
    }
    const patterns = downloadPatterns(kind);
    if (patterns) {
      const result = await cp.pullCloudFilesByName(
        backend,
        handle,
        '/workspace',
        hostDst,
        patterns,
      );
      const noun = kind === 'env' ? 'env/config' : 'config';
      return {
        exitCode: 0,
        stdout:
          result.files.length === 0
            ? `no ${noun} files to download into ${result.finalPath}\n`
            : `downloaded ${String(result.files.length)} ${noun} file(s) into ${result.finalPath}\n` +
              result.files.map((f) => `  ${f}\n`).join(''),
        stderr: '',
      };
    }
    const result = await cp.pullCloudDirContents(backend, handle, '/workspace', hostDst);
    return { exitCode: 0, stdout: `${result.finalPath}\n`, stderr: '' };
  } catch (err) {
    return {
      exitCode: 1,
      stdout: '',
      stderr: `download failed: ${err instanceof Error ? err.message : String(err)}\n`,
    };
  }
}

/**
 * Git RPC executor for cloud boxes. The push direction:
 *
 *   1. In the sandbox, write a bundle of the per-box branch.
 *   2. Download the bundle to the host.
 *   3. Fetch the bundle ref into the host repo (always a fast-forward).
 *   4. Run the real git push from the host repo.
 *
 * Fetch direction is the mirror: host fetches origin, bundles, uploads,
 * sandbox fetches from the bundle, in-box `agentbox-ctl git pull` then
 * does its local merge as today.
 */
/**
 * Where the host runs its half of a git RPC, and what it pushes to.
 *
 * On a laptop this is the user's real checkout: `dir` is the working copy and
 * `remote` is whatever `origin` resolves to there. On a **control box** there is
 * no checkout at all — the create worker clones into a temp dir and deletes it
 * in a `finally` — so `dir` is a throwaway repo we initialize per call and
 * `remote` is the registered origin URL.
 *
 * A scratch repo is enough because the push bundle declares the commits it
 * builds on, and the host fetches those from `remote` at depth 1 before taking
 * the bundle (`push-bundle.ts`; the box clone is shallow, so its bundle cannot
 * carry the full history). Nothing needs to persist between pushes, which is why
 * the hub keeps no per-project clones.
 */
export interface HostGitRepo {
  dir: string;
  /** Explicit push target — a URL for scratch repos, else the caller's remote name. */
  remote: string;
  scratch: boolean;
  cleanup: () => Promise<void>;
}

/**
 * The push URL a scratch (checkout-less) host repo should use. SSH/scp remotes
 * are rewritten to plain HTTPS; anything already HTTPS — or any URL shape
 * `toHttpsUrl` can't parse — is passed through untouched, so an unusual remote
 * fails at git with its own message instead of here.
 */
function httpsOriginForScratchPush(origin: string): string {
  if (/^https?:\/\//i.test(origin)) return origin;
  try {
    return toHttpsUrl(origin);
  } catch {
    return origin;
  }
}

export async function resolveHostGitRepo(
  workspacePath: string,
  deps: CloudActionExecutorDeps,
  remoteName: string,
): Promise<HostGitRepo> {
  if (workspacePath.length > 0 && existsSync(workspacePath)) {
    return {
      dir: workspacePath,
      remote: remoteName,
      scratch: false,
      cleanup: () => Promise.resolve(),
    };
  }
  // No host checkout. Only the REGISTERED origin can be trusted as a push
  // target — see the `originUrl` doc on CloudActionExecutorDeps.
  const rawOrigin = deps.originUrl?.trim() ?? '';
  if (rawOrigin.length === 0) {
    throw new Error(
      `host-side git is unavailable for box ${deps.boxId}: its host repo (${workspacePath || '<unset>'}) does not exist ` +
        `and the box has no registered origin URL to push to. Adopt the box on a host with a checkout, or re-register it.`,
    );
  }
  // A checkout-less host is a control box, which authenticates git through a
  // credential helper (`hub.gitAuth=gh`) or an App token — never an SSH key. An
  // scp-form `git@github.com:owner/repo` origin therefore dies at host-key
  // verification before auth is ever consulted, so rewrite it to the HTTPS URL
  // the helper covers. Mirrors the create worker's clone (`hub-worker.ts`),
  // which has always done this — without it the clone side works and the push
  // side fails for every SSH-origin project.
  const origin = httpsOriginForScratchPush(rawOrigin);
  const dir = await mkdtemp(join(tmpdir(), 'agentbox-git-scratch-'));
  const init = await execa(realGit(), ['-C', dir, 'init', '--quiet'], { reject: false });
  if ((init.exitCode ?? 1) !== 0) {
    await rm(dir, { recursive: true, force: true });
    throw new Error(`could not initialize a scratch git repo: ${init.stderr ?? ''}`);
  }
  return {
    dir,
    remote: origin,
    scratch: true,
    cleanup: () => rm(dir, { recursive: true, force: true }),
  };
}

/** What a push learned on its way, for the timeline hook that runs after it. */
interface GitPushTrace {
  /** Set once the push's host-initiated token is checked. */
  hostInitiated: boolean;
  /** Where the push's +/- lines can be read; set only for a real host checkout. */
  stat?: PushStatInput;
  /** What git printed it moved; the box measures from `before` when there is no `stat`. */
  tips?: PushedTips;
  /** Git printed no ref update, so the push moved nothing. */
  unmoved?: boolean;
  /**
   * The repo the push acted on, for its timeline row: host folder, origin and,
   * for a repo other than the primary, its branch (the box-level sanctioned
   * branch is the primary's).
   */
  repo?: { hostPath: string; originUrl?: string; branch?: string };
}

/**
 * Which repo a cloud box's git RPC acts on: the in-box checkout to bundle from
 * and the host folder to fetch into / push from.
 *
 * `probe` is the box's own `git rev-parse --show-toplevel` for the path it sent
 * (null when it sent `/workspace`), so nothing in it is trusted on its own: a
 * nested repo is accepted only when it is ONE level under `/workspace` and the
 * host has it as a seeded repo (`hostNested`, from `detectGitRepos` of the box's
 * host folder: a real `.git` directory). Otherwise a box could `git init
 * /workspace/vendor/x` and have the host push, with host credentials, to
 * whatever that folder's origin is.
 *
 * A path that is not a repo at all (`$HOME`) falls back to `/workspace`, as it
 * always has; a repo OUTSIDE `/workspace` is refused rather than quietly pushing
 * the root branch in its place.
 */
export type CloudGitTarget =
  | {
      ok: true;
      containerPath: string;
      hostRepoDir: string;
      /** The registered entry, when the registration lists the box's repos. */
      worktree?: BoxWorktree;
    }
  | { ok: false; error: string };

export function resolveCloudGitTarget(args: {
  probe: { exitCode: number; top: string } | null;
  workspacePath: string;
  hostNested: readonly string[];
  /** For the refusal text, which reads the same as the docker relay's. */
  boxName: string;
  /**
   * The box's registered repos. When set they replace `hostNested` and the
   * `/workspace` root: a repo is the box's only when it is registered, and a
   * path in no repo means the primary (the first clone in a folder of clones).
   */
  registered?: readonly BoxWorktree[];
}): CloudGitTarget {
  const top =
    args.probe && args.probe.exitCode === 0
      ? toBoxWorkspacePath(posix.normalize(args.probe.top).replace(/(.)\/+$/, '$1'))
      : null;
  if (args.registered && args.registered.length > 0) {
    const trees = args.registered;
    const hostDirOf = (w: BoxWorktree): string => {
      if (w.containerPath === '/workspace') return args.workspacePath;
      const rel = w.containerPath.slice('/workspace/'.length);
      return w.hostMainRepo || join(args.workspacePath, rel);
    };
    const pick = (w: BoxWorktree): CloudGitTarget => ({
      ok: true,
      containerPath: w.containerPath,
      hostRepoDir: hostDirOf(w),
      worktree: w,
    });
    if (top === null) return pick(primaryWorktree({ worktrees: [...trees] }) ?? trees[0]!);
    const match = trees.find((w) => w.containerPath === top);
    if (match) return pick(match);
    return {
      ok: false,
      error:
        repoNotInBoxMessage(
          top || 'this path',
          args.boxName,
          trees.map((w) => w.containerPath),
        ) + ` Push it from inside the box with its own credentials.`,
    };
  }
  const root = { ok: true as const, containerPath: '/workspace', hostRepoDir: args.workspacePath };
  if (top === null || top === '/workspace') return root;
  if (!top.startsWith('/workspace/')) {
    return {
      ok: false,
      error: `git runs on the box's repos under /workspace; ${top || 'this path'} is outside it`,
    };
  }
  const rel = top.slice('/workspace/'.length);
  if (rel.includes('/') || !args.hostNested.includes(rel)) {
    return {
      ok: false,
      error:
        repoNotInBoxMessage(top, args.boxName, [
          '/workspace',
          ...args.hostNested.map((n) => `/workspace/${n}`),
        ]) +
        (args.workspacePath ? '' : ' This host has no checkout of the project.') +
        ` Push it from inside the box with its own credentials, or run it from the machine that created the box.`,
    };
  }
  return { ok: true, containerPath: top, hostRepoDir: join(args.workspacePath, rel) };
}

async function runGitRpc(
  action: HostAction,
  deps: CloudActionExecutorDeps,
  trace: GitPushTrace = { hostInitiated: false },
): Promise<HostActionResult> {
  const params = (action.params ?? {}) as GitRpcParams;
  const lookup = await lookupCloudBox(deps.boxId);
  const backend = await resolveCloudBackend(deps.backendName);
  const handle: CloudHandle = cloudHandleOf(lookup);

  // The in-box ctl sends `params.path = process.cwd()`. When the user runs
  // `agentbox-ctl git push` from anywhere outside /workspace (e.g. $HOME),
  // that path won't be a git repo and `git rev-parse` would fail. Fall back
  // to /workspace whenever the supplied path can't resolve a git dir — the
  // per-box branch only ever lives at /workspace anyway.
  //
  // Resolve to the repo's TOPLEVEL: a nested repo (`/workspace/web` with its
  // own `.git`) must fetch into and push from its own host folder, not the root
  // one, or its branch lands in the wrong repository (box-sources A10). The
  // path and the toplevel are the BOX's answers, so a nested repo is accepted
  // only when the host has it as a seeded repo (see resolveCloudGitTarget).
  const requestedPath = toBoxWorkspacePath(params.path ?? '/workspace');
  const registered = listsEveryRepo(deps.worktrees) ? deps.worktrees : undefined;
  let probe: { exitCode: number; top: string } | null = null;
  // `/workspace` is the root repo, unless the box has none there (a folder of
  // clones), where the box's own answer decides.
  const rootRegistered = !registered || registered.some((w) => w.containerPath === '/workspace');
  if (requestedPath !== '/workspace' || !rootRegistered) {
    const r = await backend.exec(
      handle,
      `git -C ${shellQuote(requestedPath)} rev-parse --show-toplevel`,
    );
    probe = { exitCode: r.exitCode, top: (r.stdout ?? '').trim() };
  }
  const hostNested =
    !registered && probe && lookup.workspacePath.length > 0 && existsSync(lookup.workspacePath)
      ? (await detectGitRepos(lookup.workspacePath))
          .filter((r) => r.kind === 'nested')
          .map((r) => r.relPathFromWorkspace)
      : [];
  const target = resolveCloudGitTarget({
    probe,
    workspacePath: lookup.workspacePath,
    hostNested,
    boxName: deps.boxName ?? deps.boxId,
    ...(registered ? { registered } : {}),
  });
  if (!target.ok) return { exitCode: 64, stdout: '', stderr: `${target.error}\n` };
  const { containerPath, hostRepoDir } = target;
  // The remote, account and timeline repo of THIS repo: its registered origin,
  // the box's for the primary. An extra with none recorded gets none, so a
  // checkout-less push of it fails closed instead of pushing the primary's.
  const repoOrigin = target.worktree
    ? registeredOriginUrl(
        { worktrees: registered ? [...registered] : undefined, originUrl: deps.originUrl },
        target.worktree,
      )
    : deps.originUrl;
  const repoDeps: CloudActionExecutorDeps = { ...deps, originUrl: repoOrigin };
  trace.repo = {
    hostPath: hostRepoDir,
    ...(repoOrigin ? { originUrl: repoOrigin } : {}),
    ...(target.worktree &&
    target.worktree !== primaryWorktree({ worktrees: registered ? [...registered] : undefined })
      ? { branch: target.worktree.sanctionedBranch ?? target.worktree.branch }
      : {}),
  };
  // Approvals name the repo only on a box with several.
  const repoSuffix =
    target.worktree && registered && isMultiRepo({ worktrees: [...registered] })
      ? ` in ${worktreeLabel(target.worktree)}`
      : '';

  // 1. Resolve the box's current branch (the per-box `agentbox/<name>`).
  const branchProbe = await backend.exec(
    handle,
    `git -C ${shellQuote(containerPath)} rev-parse --abbrev-ref HEAD`,
  );
  const branch = (branchProbe.stdout ?? '').trim();
  if (branchProbe.exitCode !== 0 || !isResolvedBranch(branch)) {
    return {
      exitCode: branchProbe.exitCode || 1,
      stdout: '',
      stderr: `failed to resolve branch in sandbox ${containerPath}: ${branchProbe.stderr || branch}`,
    };
  }
  // The box's own answer, and it goes into the host's git argv below.
  if (!isPlainBranchArg(branch)) {
    return { exitCode: 64, stdout: '', stderr: `'${branch}' is not a branch name git can push\n` };
  }

  // Host-only landing: copy the box's branch into the host's *local* repo
  // (no remote push, nothing published). This is the push flow's bundle
  // pull-back steps without the final `git push` — so it skips the confirm
  // gate below entirely. Destination defaults to the box's branch name.
  if (params.hostOnly) {
    // Unlike push/fetch, this one has nowhere to go without a real checkout —
    // its whole purpose is to leave the branch in the host's repo. A scratch
    // repo we delete would be a no-op dressed up as a success.
    if (hostRepoDir.length === 0 || !existsSync(hostRepoDir)) {
      return {
        exitCode: 64,
        stdout: '',
        stderr:
          `--host-only is unavailable for box ${deps.boxId}: this host has no working copy of the project ` +
          `(${hostRepoDir || '<unset>'} does not exist). Boxes created by a control box have no host ` +
          `checkout — push to the remote instead, or adopt the box on a machine that has one.\n`,
      };
    }
    const dest = resolveLandDest(branch, params.as);
    // Ungated, so a token never rejects here; it only tells the ledger the hub's
    // route drove this landing and records it.
    trace.hostInitiated = decideHostInitiatedPush({
      bypassPushGate: true,
      tokenClaimed: typeof params.hostInitiated === 'string',
      consume: () =>
        deps.hostInitiatedTokens?.consume(
          params.hostInitiated,
          deps.boxId,
          'git.push',
          hashRpcParams(params),
        ) ?? false,
    }).hostInitiated;
    const stageSave = await mkdtemp(join(tmpdir(), 'agentbox-git-save-'));
    const hostBundleSave = join(stageSave, 'op.bundle');
    const remoteBundleSave = '/tmp/agentbox-rpc-save.bundle';
    try {
      const make = await backend.exec(
        handle,
        `git -C ${shellQuote(containerPath)} bundle create ${shellQuote(remoteBundleSave)} ${shellQuote(branch)}`,
      );
      if (make.exitCode !== 0) {
        return {
          exitCode: make.exitCode,
          stdout: '',
          stderr: `bundle create failed: ${make.stderr || make.stdout}`,
        };
      }
      await backend.downloadFile(handle, remoteBundleSave, hostBundleSave);
      const refspec = landRefspec(branch, dest, params.force);
      const landed = await execa(realGit(), ['-C', hostRepoDir, 'fetch', hostBundleSave, refspec], {
        reject: false,
      });
      if ((landed.exitCode ?? 1) !== 0) {
        return {
          exitCode: landed.exitCode ?? 1,
          stdout: landed.stdout ?? '',
          stderr: `host git fetch from bundle failed: ${landed.stderr ?? ''}`,
        };
      }
      const tips = parsePushedTips(landed.stderr ?? '', dest);
      if (tips) {
        trace.tips = tips;
        trace.stat = {
          repo: hostRepoDir,
          ref: `refs/heads/${dest}`,
          branch: dest,
          ...(tips.before ? { before: tips.before } : {}),
        };
      } else {
        trace.unmoved = true;
      }
      return {
        exitCode: 0,
        stdout: `branch ${dest} available in ${hostRepoDir}\n${landed.stdout ?? ''}`,
        stderr: landed.stderr ?? '',
      };
    } finally {
      await rm(stageSave, { recursive: true, force: true });
      await backend.exec(handle, `rm -f ${shellQuote(remoteBundleSave)}`).catch(() => {
        /* best-effort */
      });
    }
  }

  const badRemote = await boxRemoteRefusal(hostRepoDir, params.remote);
  if (badRemote) {
    const op = action.method === 'git.push' ? 'push' : 'fetch';
    return { exitCode: 64, stdout: '', stderr: `git ${op}: ${badRemote}\n` };
  }

  // Gate `git.push` (and only `git.push`) behind the same host-side confirm
  // prompt the Docker provider already uses. The wrapper's SSE subscriber on
  // /admin/prompts/stream surfaces it as a footer y/N; `askPrompt` returns
  // auto-`y` when AGENTBOX_PROMPT=off (matches Docker behavior).
  //
  // Same verdict as the docker path in `server.ts`, from the same helper:
  // adding commits is ordinary, revertable agent work and runs silently to ANY
  // branch, so the branch no longer decides and
  // `box.autoApproveSafeHostActions` does not apply. Only the irreversible
  // asks. The push this relay assembles is `push <remote> <branch>` plus the
  // box's argv tail (step 4 below), and git reads that tail as further
  // refspecs — `pushDestructiveReason` judges branch and tail together.
  const destructiveWhy = pushDestructiveReason(sanitizeGitArgs(params.args), branch);
  const bypassPushGate = destructiveWhy === null;
  if (action.method === 'git.push' && bypassPushGate) {
    deps.prompts?.noteAutoApprove(
      deps.boxId,
      {
        kind: 'confirm',
        message: `git push to ${branch}${repoSuffix} on ${deps.boxName ?? deps.boxId}`,
        context: { command: 'git push', cwd: containerPath, argv: params.args },
      },
      'safe: ordinary push',
    );
  }
  // Host-initiated pushes (driven by `agentbox git push <box>`) skip the
  // confirm prompt — but only with a valid scope-matched, params-hash-bound
  // one-time token. If a token is *present* but invalid (mutated args,
  // replayed, expired), reject hard: that's an attack signal. Only fall
  // through to the prompt when no token was claimed.
  //
  // The token is validated on the BYPASS path too (see
  // `decideHostInitiatedPush`): it is also the only way this relay knows the
  // host drove the push, which decides who owns its timeline row. The hard
  // rejection stays gate-only, so a scratch-branch push that works today cannot
  // start failing.
  const incomingHashGit = hashRpcParams(params);
  const pushDecision =
    action.method === 'git.push'
      ? decideHostInitiatedPush({
          bypassPushGate,
          tokenClaimed: typeof params.hostInitiated === 'string',
          consume: () =>
            deps.hostInitiatedTokens?.consume(
              params.hostInitiated,
              deps.boxId,
              'git.push',
              incomingHashGit,
            ) ?? false,
        })
      : { hostInitiated: false, reject: false };
  const hostInitiatedOk = pushDecision.hostInitiated;
  trace.hostInitiated = hostInitiatedOk;
  if (pushDecision.reject) {
    return {
      exitCode: 10,
      stdout: '',
      stderr: 'host-initiated token rejected: invalid, expired, or bound to different params\n',
    };
  }
  if (
    action.method === 'git.push' &&
    !bypassPushGate &&
    !hostInitiatedOk &&
    deps.prompts &&
    deps.subscribers
  ) {
    // Waits for an answer like docker (see askCloudApproval).
    // `AGENTBOX_GIT_PUSH_NO_SUB=deny|allow`, when set, still decides for a box
    // with no terminal attached.
    const hasSubscriber = deps.subscribers.count(deps.boxId) > 0;
    let approved = false;
    if (!hasSubscriber && process.env['AGENTBOX_PROMPT'] !== 'off') {
      const policy = noSubscriberPolicy('AGENTBOX_GIT_PUSH_NO_SUB');
      if (policy === 'deny') return noSubscriberDenial('AGENTBOX_GIT_PUSH_NO_SUB');
      if (policy === 'allow') {
        deps.log?.('git.push auto-approved (no subscribers, AGENTBOX_GIT_PUSH_NO_SUB=allow)');
        approved = true;
      }
    }
    if (!approved) {
      const verdict = await askCloudApproval(
        { ...deps, prompts: deps.prompts, subscribers: deps.subscribers },
        {
          kind: 'confirm',
          message: `Allow git push${repoSuffix} from cloud box ${deps.boxName ?? deps.boxId}? It ${destructiveWhy ?? 'needs confirmation'}.`,
          detail:
            `${resolveRemote(params.remote)} ${branch} ${(params.args ?? []).join(' ')}`.trim(),
          defaultAnswer: 'n',
          context: { command: 'git push', cwd: containerPath, argv: params.args },
        },
      );
      if (verdict.answer !== 'y') return approvalRefusal('git push', verdict);
    }
  }

  const remoteName = resolveRemote(params.remote);
  let repo: HostGitRepo;
  try {
    repo = await resolveHostGitRepo(hostRepoDir, repoDeps, remoteName);
  } catch (err) {
    return {
      exitCode: 64,
      stdout: '',
      stderr: `${err instanceof Error ? err.message : String(err)}\n`,
    };
  }
  if (repo.scratch) {
    deps.log?.(
      `git.${action.method === 'git.push' ? 'push' : 'fetch'}: no host checkout for box ${deps.boxId}; using a scratch repo against ${repo.remote}`,
    );
  }

  // The credential for this repo: its App installation, an account, or (on a
  // hub without users) the default. Resolved before anything is staged.
  let gitEnv: NodeJS.ProcessEnv;
  try {
    gitEnv = await hubGitEnv(process.env, repoOrigin ?? '');
  } catch (err) {
    await repo.cleanup();
    if (isGitHubCredentialError(err)) {
      return { exitCode: 1, stdout: '', stderr: `${err.message}\n` };
    }
    throw err;
  }
  const stage = await mkdtemp(join(tmpdir(), 'agentbox-git-rpc-'));
  const hostBundle = join(stage, 'op.bundle');
  const remoteBundle = '/tmp/agentbox-rpc.bundle';
  try {
    if (action.method === 'git.push') {
      // A scratch repo is deleted after the push, so there is nothing to read
      // the diff from later. The old tip must be read before step 4 moves it.
      if (!repo.scratch && !trace.hostInitiated) {
        const ref = pushedRef(branch, { remote: remoteName });
        const before = await readRefTip(repo.dir, ref);
        trace.stat = { repo: repo.dir, ref, branch, ...(before ? { before } : {}) };
      }
      // 2. Bundle the per-box branch inside the sandbox, download it, and give
      //    the host repo the commits it builds on (see push-bundle.ts). A thin
      //    bundle's base is the box's view of the remote; when the remote no
      //    longer has it, the shallow boundary (which came from the remote's
      //    clone) is the base instead.
      let based: Awaited<ReturnType<typeof fillBundlePrerequisites>> = { ok: true };
      for (const thin of [true, false]) {
        const make = await backend.exec(
          handle,
          boxBundleCommand({
            containerPath,
            bundlePath: remoteBundle,
            branch,
            remoteName,
            thin,
          }),
        );
        if (make.exitCode !== 0) {
          return {
            exitCode: make.exitCode,
            stdout: '',
            stderr: `bundle create failed: ${make.stderr || make.stdout}`,
          };
        }
        await backend.downloadFile(handle, remoteBundle, hostBundle);
        based = await fillBundlePrerequisites({
          repoDir: repo.dir,
          remote: repo.remote,
          prerequisites: await readBundlePrerequisites(hostBundle),
          scratch: repo.scratch,
          env: gitEnv,
        });
        if (based.ok || !based.retryable) break;
        deps.log?.(`git.push: ${based.error}${thin ? '; retrying from the shallow boundary' : ''}`);
      }
      if (!based.ok) {
        return { exitCode: 1, stdout: '', stderr: `${based.error}\n` };
      }
      // 3. Fast-forward the host repo's per-box branch ref to the sandbox tip.
      //    In a scratch repo this is what materializes the branch at all.
      const fetch = await execa(
        realGit(),
        ['-C', repo.dir, 'fetch', hostBundle, `${branch}:${branch}`],
        { reject: false },
      );
      if (fetch.exitCode !== 0) {
        return {
          exitCode: fetch.exitCode ?? 1,
          stdout: fetch.stdout ?? '',
          stderr: `host git fetch from bundle failed: ${fetch.stderr ?? ''}`,
        };
      }
      // 4. Real push. Args are user-controlled (`agentbox-ctl git push --
      // <args>`); pass them through to git on the host — they got past the
      // gate above, which either vetted every ref they would write or made the
      // push ask. `repo.remote` is the caller's remote name against a real
      // checkout, or the registered origin URL when we're pushing out of a
      // scratch repo (which has no remotes).
      const remote = repo.remote;
      const argv = ['-C', repo.dir, 'push', remote, branch];
      argv.push(...sanitizeGitArgs(params.args));
      // The GitHub account is the REGISTERED origin's, never one the args name
      // (docs/hub-git-accounts-plan.md).
      const push = await execa(realGit(), argv, {
        reject: false,
        env: gitEnv,
      });
      let pushStderr = push.stderr ?? '';
      // A scratch repo has no old tip to read, but git says what it moved; the
      // box measures from that instead of from its default branch.
      if ((push.exitCode ?? 1) === 0) {
        trace.tips = parsePushedTips(pushStderr, branch);
        if (!trace.tips) trace.unmoved = true;
      }
      // After a successful push, sync the box's view of origin to match what
      // a normal local `git push -u` would have left behind: write the pushed
      // tip into the box's `refs/remotes/origin/<branch>` and set the branch
      // upstream to track it. Without this, Claude Code's PR badge sees no
      // upstream on the branch and doesn't fetch / display the PR. Per-box
      // scratch branches (`agentbox/<name>`) skip the sync — they're
      // local-only by design.
      if ((push.exitCode ?? 1) === 0 && !isScratchBranch(branch)) {
        try {
          const sha = await execa(realGit(), ['-C', repo.dir, 'rev-parse', branch], {
            reject: false,
          });
          const shaText = (sha.stdout ?? '').trim();
          if (sha.exitCode === 0 && shaText.length > 0) {
            // These are refs INSIDE the box, so they must use the remote NAME —
            // `repo.remote` may be a bare URL when we pushed from a scratch repo.
            const updateRef = await backend.exec(
              handle,
              `git -C ${shellQuote(containerPath)} update-ref ${remoteTrackingRef(remoteName, branch)} ${shellQuote(shaText)}`,
            );
            if (updateRef.exitCode !== 0) {
              pushStderr += `\nrelay: post-push in-box update-ref ${remoteTrackingRef(remoteName, branch)} failed: ${updateRef.stderr || updateRef.stdout}`;
            }
            const setUpstream = await backend.exec(
              handle,
              `git -C ${shellQuote(containerPath)} branch --set-upstream-to=${upstreamRef(remoteName, branch)} ${shellQuote(branch)}`,
            );
            if (setUpstream.exitCode !== 0) {
              pushStderr += `\nrelay: post-push in-box --set-upstream-to=${upstreamRef(remoteName, branch)} failed: ${setUpstream.stderr || setUpstream.stdout}`;
            }
          } else {
            pushStderr += `\nrelay: post-push rev-parse ${branch} failed on host; skipping in-box origin/upstream sync`;
          }
        } catch (err) {
          pushStderr += `\nrelay: post-push in-box origin/upstream sync threw: ${err instanceof Error ? err.message : String(err)}`;
        }
      }
      return {
        exitCode: push.exitCode ?? 1,
        stdout: push.stdout ?? '',
        stderr: pushStderr,
      };
    }
    // git.fetch: the host fetches the remote, then the box's
    // `refs/remotes/<remote>/*` are made to mirror the host's (fetch-bundle.ts).
    // Both host shapes leave the remote's view in the same namespace: a
    // checkout through its own remote, a scratch repo (no remotes) by mapping
    // the registered URL's branches there. The box's argv never reaches the
    // host's git: each supported flag is mapped here, anything else refused.
    const flags = parseFetchFlags(params.args ?? []);
    if ('error' in flags) return { exitCode: 2, stdout: '', stderr: `${flags.error}\n` };
    const fetchArgs = repo.scratch
      ? [
          '-C',
          repo.dir,
          'fetch',
          ...(flags.dryRun ? ['--dry-run'] : []),
          repo.remote,
          `+refs/heads/*:refs/remotes/${remoteName}/*`,
          '--tags',
        ]
      : [
          '-C',
          repo.dir,
          'fetch',
          ...(flags.prune ? ['--prune'] : []),
          ...(flags.tags === 'all' ? ['--tags'] : []),
          ...(flags.dryRun ? ['--dry-run'] : []),
          repo.remote,
        ];
    const hostFetch = await execa(realGit(), fetchArgs, {
      reject: false,
      env: gitEnv,
    });
    if (hostFetch.exitCode !== 0) {
      return {
        exitCode: hostFetch.exitCode ?? 1,
        stdout: hostFetch.stdout ?? '',
        stderr: `host git fetch failed: ${hostFetch.stderr ?? ''}`,
      };
    }
    if (flags.dryRun) {
      // What the host would fetch; the box is not touched.
      return {
        exitCode: 0,
        stdout: hostFetch.stdout ?? '',
        stderr: `${hostFetch.stderr ?? ''}${hostFetch.stderr ? '\n' : ''}(dry run: nothing changed in the box)\n`,
      };
    }
    return await boxFetchFromHost({
      backend,
      handle,
      repoDir: repo.dir,
      containerPath,
      remoteName,
      scratch: repo.scratch,
      flags,
      stage,
      log: deps.log,
    });
  } finally {
    await rm(stage, { recursive: true, force: true });
    await repo.cleanup().catch(() => {
      /* best-effort */
    });
    // Only a push used this path; a fetch cleans up its own per-RPC files.
    if (action.method === 'git.push') {
      await backend.exec(handle, `rm -f ${shellQuote(remoteBundle)}`).catch(() => {
        /* best-effort */
      });
    }
  }
}

/** Local helper — sandbox-cloud's `quoteShellArg` would be a cross-package import. */
function shellQuote(arg: string): string {
  if (arg.length === 0) return "''";
  if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(arg)) return arg;
  return "'" + arg.replace(/'/g, "'\\''") + "'";
}
