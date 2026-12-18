/**
 * `createCloudProvider(backend)` — composes a full `Provider` from a thin
 * `CloudBackend`. Every cloud backend (Daytona, future Vercel, …) reuses this
 * scaffolding instead of re-implementing workspace seeding, ctl launch, state
 * persistence, URL resolution, etc.
 *
 * v0 covers create / lifecycle / probe / exec / resolveUrl on top of the
 * `CloudBackend` primitives. The host-poller comms layer (queued git.push,
 * status event mirroring, prompts) is Phase 4 — until then a cloud box's
 * `agentbox-ctl` runs without a relay, and host-only RPCs surface a clear
 * "no relay configured" error.
 */

import { existsSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { basename, resolve } from 'node:path';
import {
  generateBoxId,
  namedAccounts,
  persistentRefusal,
  primaryAgent,
  primaryGitWorktree,
  registrationFromRecord,
  ownerStampOf,
  resolveSyncTopology,
  RefusalError,
  UserFacingError,
} from '@agentbox/core';
import type {
  LifecycleStep,
  AttachKind,
  AttachSpec,
  BoxRecord,
  BoxResourceStats,
  BoxRuntimeState,
  BuildAttachOptions,
  CloudBackend,
  CloudHandle,
  CreateBoxRequest,
  CreatedBox,
  ExecOptions,
  ExecResult,
  GitWorktreeRecord,
  InboundPolicy,
  InspectedBox,
  LlmProxyRecord,
  Provider,
  ProviderCheckpoint,
  ProviderSync,
  ResolvedCarryEntry,
  ResyncResult,
  SyncTransport,
} from '@agentbox/core';
import {
  allocateProjectIndex,
  DEFAULT_ENV_PATTERNS,
  describeInbound,
  detectGitRepos,
  expandRemoteUrlAtEdge,
  findAgentSpec,
  makeSyncContext,
  parseInboundSpec,
  projectSlugAtEdge,
  readCliStamp,
  readState,
  recordBox,
  recordHostFolder,
  removeBoxRecord,
  CarryCopyError,
  withPerBoxCarry,
  borrowedCredentialCarry,
  agentIds,
  applyOwnerBoxInstructions,
  type RegistrationOrigin,
} from '@agentbox/sandbox-core';
import { makeCloudSync, namedAccountAgents } from './sync/cloud-sync.js';
import { createCloudSyncTransport } from './sync/sync-transport.js';
import {
  buildTmuxConfigShellSnippet,
  ensureRelay,
  forgetBoxFromRelay,
  stopBoxPollerOnRelay,
  generateRelayToken,
  generateVncPassword,
  ensurePortlessForUrl,
  livePortlessMode,
  livePortlessUrl,
  routedPortlessUrl,
  portlessAlias,
  portlessGetUrl,
  portlessUnalias,
  registerBoxWithRelay,
  TERM_FALLBACK_SNIPPET,
} from '@agentbox/sandbox-docker';
import {
  cloudVolumesUsable,
  accountReconcilePlan,
  clearPastedAccountCredentials,
  ensureAgentsInstalledForCloud,
  ensureAgentVolumesForCloud,
  reconcileAgentCredentials,
  buildCloudAgentEnv,
  cloudAccountAuthority,
} from './sync/agent-credentials.js';
import { seedAgentStaticForCreate } from './sync/agent-static.js';
import {
  cloudSnapshotName,
  currentCloudBaseFingerprint,
  checkpointScopeOf,
  listCloudCheckpoints,
  removeCloudCheckpointDir,
  resolveCloudCheckpoint,
  writeCloudCheckpointManifest,
} from './checkpoint.js';
import { loadEffectiveConfig } from '@agentbox/config';
import { isSnapshotGoneError } from './snapshot-error.js';
import { skipWebProxyAlias } from '@agentbox/sandbox-docker';
import { mergePreviewUrls } from './preview-urls.js';
import { readExposedServicePorts } from './expose-ports.js';
import { downloadFromCloudBox, pullCloudDirContents, uploadToCloudBox } from './cloud-cp.js';
import { kickCloudBootstrap } from './bootstrap-launch.js';
import {
  removeCloudAgentEnvFile,
  writeCloudAgentEnvFile,
  type AccountEnvAuthority,
} from './agent-env-file.js';
import { readGitOriginUrl, registerBoxWithPlane } from './plane-register.js';
import { pushBoxSshToCustody } from './custody-ssh.js';
import { adminCustodySink, pushProjectSeedToCustody, SEED_PUSH_MS } from './custody-seed.js';
import { deadlineFetch } from './reachability.js';

/**
 * The env/secret patterns a box's custody seed should capture: exactly what
 * THIS create seeded into the box — the wizard's explicit picks, plus
 * `--with-env`'s defaults when that flag is on. Undefined when the box got no
 * env files, so no env tar is pushed.
 */
function seedEnvPatterns(req: CreateBoxRequest): string[] | undefined {
  const patterns = [...(req.envFilesToImport ?? []), ...(req.withEnv ? DEFAULT_ENV_PATTERNS : [])];
  return patterns.length > 0 ? patterns : undefined;
}
import { bashScript, quoteShellArgv } from './shell.js';
import { seedGitCredentials } from './sync/git-identity.js';
import { seedCloudWorkspace } from './sync/workspace-seed.js';
import type { SeedCloudWorkspaceResult } from './sync/workspace-seed.js';
import { cloudGitWorktrees, cloudRegistrationWorktrees, primaryRepoFirst } from './repo-records.js';
import { removeRepoClones, repoClonesDir, sweepOrphanRepoClones } from './repo-clones.js';

/**
 * The origin a box registers with: alias-expanded, because the hub it lands on
 * pushes (scratch repo), runs `gh` and builds web-UI creates from it, and cannot
 * resolve this machine's `~/.ssh/config`. A no-op on a control box, whose
 * clones already carry the real host. See docs/ssh-alias-remotes-plan.md.
 */
async function registrationOriginUrl(url: string | undefined): Promise<string | undefined> {
  return url ? expandRemoteUrlAtEdge(url) : undefined;
}

/** `{ worktrees }` for a registration, or nothing when there is no list to send. */
function withWorktrees(list: GitWorktreeRecord[] | undefined): { worktrees?: GitWorktreeRecord[] } {
  return list && list.length > 0 ? { worktrees: list } : {};
}

/**
 * The repos of a box whose record predates the per-repo list, re-derived from
 * its host folder (what every resync did before cloud records listed them).
 */
async function detectedCloudWorktrees(box: BoxRecord): Promise<GitWorktreeRecord[]> {
  const branch = box.cloud?.workspaceBranch ?? `agentbox/${box.name}`;
  return (await detectGitRepos(box.workspacePath)).map((r) => {
    const containerPath = r.relPathFromWorkspace
      ? `${CLOUD_WORKSPACE_DIR}/${r.relPathFromWorkspace}`
      : CLOUD_WORKSPACE_DIR;
    return {
      kind: r.kind,
      hostMainRepo: r.hostMainRepo,
      containerPath,
      // Cloud boxes clone in place, so the worktree lives at its mount path.
      gitWorktreePath: containerPath,
      branch,
      relPathFromWorkspace: r.relPathFromWorkspace,
    };
  });
}

/** Workspace mount path inside every cloud sandbox. Matches the Docker model. */
export const CLOUD_WORKSPACE_DIR = '/workspace';
/**
 * In-box port the supervisor's WebProxy binds to. Matches `RESERVED_WEB_PORT`
 * in `@agentbox/ctl` (the only container port AgentBox publishes) — node has
 * `cap_net_bind_service` set in both the Docker and Hetzner base images so the
 * bind to <1024 needs no root. Daytona's base image inherits the same setcap
 * via Dockerfile.box.
 */
export const CLOUD_WEB_PROXY_PORT = 80;
/** In-box port the noVNC viewer (websockify) serves on — fixed by Dockerfile.box. */
export const CLOUD_VNC_PORT = 6080;
/**
 * Default expiry for browser-bound signed preview URLs. 1h matches Daytona's
 * docs recommendation: long enough for one CLI invocation + browser session,
 * short enough that a stale link doesn't outlive the box. Override with the
 * CLI `--ttl` flag when sharing or running long-lived sessions.
 */
export const DEFAULT_SIGNED_URL_TTL_SECONDS = 3600;

/**
 * Provider-neutral image selector. Cloud backends typically resolve it to a
 * snapshot ref (Daytona) or a registry image. Backends may translate it via
 * `provisionImage` (see `CreateCloudProviderOptions`).
 */
export interface CreateCloudProviderOptions {
  /**
   * Translate the request's image to a backend-specific image / snapshot ref.
   * When omitted the backend is handed `req.image` verbatim (or the v0 default
   * `agentbox/box:dev`, which most cloud backends won't be able to resolve —
   * Daytona uses its snapshot helper here).
   */
  provisionImage?(req: CreateBoxRequest): Promise<string>;
  /**
   * Per-create cloud resource ceiling. Default: 2 cpu / 4 GiB / 8 GiB disk.
   */
  defaultResources?: { cpu?: number; memory?: number; disk?: number };
  /**
   * Whether to launch the in-box `dockerd` daemon on create/start. Default
   * true (Daytona/Hetzner support nested containers). Vercel Sandbox blocks the
   * namespace syscalls a container runtime needs, so its provider sets this
   * false — otherwise every create/start logs a spurious dockerd failure.
   */
  launchDockerd?: boolean;
}

const FALLBACK_IMAGE = 'agentbox/box:dev';

/**
 * Cap on the workspace-basename part of an auto-derived box name. With the 9-char
 * box id that keeps a derived name at 40 chars — comfortably inside Hetzner's
 * 63-char resource/label ceiling once a provider prefixes and stamps it.
 */
const DERIVED_NAME_MAX = 30;

/** Default Portless no-TLS proxy port — matches the host wizard's choice. */
const DEFAULT_PORTLESS_PROXY_PORT = 1355;

/**
 * Parse a host portless preview URL like `http://my-box.localhost:1355` /
 * `https://my-box.localhost` into the proxy mode the in-VPS mirror should
 * match. Returns `undefined` when the URL isn't a `*.localhost` portless URL
 * (e.g. portless isn't installed and we fell back to a loopback URL).
 */
function parsePortlessUrl(url: string): { proxyPort: number; tls: boolean } | undefined {
  try {
    const u = new URL(url);
    if (!u.hostname.endsWith('.localhost')) return undefined;
    const tls = u.protocol === 'https:';
    const proxyPort = u.port ? Number.parseInt(u.port, 10) : tls ? 443 : 80;
    if (!Number.isFinite(proxyPort)) return undefined;
    return { proxyPort, tls };
  } catch {
    return undefined;
  }
}

/**
 * Parse a loopback `http://127.0.0.1:<N>` URL into its port. Returns
 * `undefined` for any non-loopback URL (Daytona-style public URLs naturally
 * skip the Portless alias path).
 */
function parseLoopbackPort(url: string): number | undefined {
  try {
    const u = new URL(url);
    if (u.hostname !== '127.0.0.1' && u.hostname !== 'localhost') return undefined;
    const port = Number.parseInt(u.port, 10);
    return Number.isFinite(port) ? port : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The bare host (no scheme) that `AGENTBOX_BOX_HOST` should advertise inside the
 * box. Portless backends return a loopback `http://127.0.0.1:<port>` web preview
 * (the host-side `ssh -L` forward) — meaningless inside the box, where the
 * portless mirror serves `<box-name>.localhost`, so we use that. Public-URL
 * backends (Vercel/Daytona/E2B) return a real preview whose host (e.g.
 * `<sub>.vercel.run`) is the reachable host. Returns `undefined` when no preview
 * resolved, letting the in-box engine derive `<box-name>.localhost` itself.
 */
export function deriveCloudBoxHost(
  boxName: string,
  webPreviewUrl: string | undefined,
): string | undefined {
  if (!webPreviewUrl) return undefined;
  if (parseLoopbackPort(webPreviewUrl) !== undefined) return `${boxName}.localhost`;
  try {
    return new URL(webPreviewUrl).host;
  } catch {
    return undefined;
  }
}

/**
 * Register a single host Portless alias `<alias>.localhost -> <previewUrl>`
 * when `previewUrl` resolves to a loopback `http://127.0.0.1:<port>` (Hetzner's
 * `ssh -L` forward). For backends that return a public URL (Daytona's signed
 * preview) the alias is naturally skipped. Best-effort: every Portless call
 * already swallows; we never throw from here. Returns the resolved URL on
 * success.
 */
async function registerHostPortlessAlias(args: {
  alias: string;
  previewUrl: string;
  label: string;
  onLog: (line: string) => void;
}): Promise<string | undefined> {
  const localPort = parseLoopbackPort(args.previewUrl);
  if (localPort === undefined) return undefined;
  const ok = await portlessAlias(args.alias, localPort);
  if (!ok) {
    args.onLog(
      `portless: ${args.label} alias not registered (portless CLI missing or not running) — host URL stays http://127.0.0.1:${String(localPort)}`,
    );
    return undefined;
  }
  const url = await portlessGetUrl(args.alias);
  args.onLog(`portless alias ${url} -> 127.0.0.1:${String(localPort)}`);
  return url;
}

/**
 * Register the host Portless alias for `<boxName>.localhost -> <webPreviewUrl>`
 * and bring up the in-VPS mirror proxy so the same URL works from inside the
 * box. Best-effort: every step is gated on a previous step's success, and any
 * failure logs but doesn't throw. Returns `{ alias, url }` when the host alias
 * landed (so the caller can persist it on the BoxRecord), `undefined` otherwise.
 */
async function bootstrapPortlessForCloudBox(
  backend: CloudBackend,
  handle: CloudHandle,
  args: { boxName: string; webPreviewUrl: string; webPort: number; onLog: (line: string) => void },
): Promise<{ alias: string; url: string } | undefined> {
  const url = await registerHostPortlessAlias({
    alias: args.boxName,
    previewUrl: args.webPreviewUrl,
    label: 'web',
    onLog: args.onLog,
  });
  if (!url) return undefined;
  if (backend.startInBoxPortless) {
    const mode = parsePortlessUrl(url) ?? { proxyPort: DEFAULT_PORTLESS_PROXY_PORT, tls: false };
    try {
      await backend.startInBoxPortless(handle, {
        boxName: args.boxName,
        proxyPort: mode.proxyPort,
        tls: mode.tls,
        webPort: args.webPort,
      });
      args.onLog(
        `portless: in-box mirror up on 127.0.0.1:${String(mode.proxyPort)} (${mode.tls ? 'https' : 'http'})`,
      );
    } catch (err) {
      args.onLog(
        `portless: in-box mirror failed (continuing): ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  return { alias: args.boxName, url };
}

/**
 * Write a waking box's agent env file: one retry, then a warning, or (when the
 * file holds a pasted account's token, `required`) an error that fails the
 * wake. The message names the step and the exec's exit, never the values.
 */
export async function writeWakeAgentEnv(
  boxName: string,
  write: () => Promise<void>,
  required: boolean,
): Promise<void> {
  let last: unknown;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await write();
      return;
    } catch (err) {
      last = err;
    }
  }
  const why = last instanceof Error ? last.message : String(last);
  if (required) {
    throw new Error(
      `${boxName}: could not write the agent env holding the box's account token (${why}); start it again`,
    );
  }
  process.stderr.write(
    `agentbox: WARN: ${boxName}: agent env not rewritten on wake (${why}); ` +
      'forwarded API keys may be missing on a VPS box\n',
  );
}

/**
 * The create request a backend actually acts on. A relative `-w ../repo` is made
 * absolute (mirroring the docker provider): the git-clone seed reads `file://../repo`
 * as host `/repo`, and the record's workspacePath must not depend on the caller's
 * cwd. A host-local backend (a VM on this machine) drops `controlPlaneUrl`, so it
 * never registers on a control box that cannot reach it.
 */
export function normalizeCreateRequest(
  backend: Pick<CloudBackend, 'hostLocal'>,
  req: CreateBoxRequest,
): CreateBoxRequest {
  return {
    ...req,
    ...(req.workspacePath ? { workspacePath: resolve(req.workspacePath) } : {}),
    ...(backend.hostLocal ? { controlPlaneUrl: undefined } : {}),
  };
}

export function createCloudProvider(
  backend: CloudBackend,
  opts: CreateCloudProviderOptions = {},
): Provider {
  const providerName = backend.name;

  function handleFor(box: BoxRecord): CloudHandle {
    const sandboxId = box.cloud?.sandboxId;
    if (!sandboxId) {
      throw new Error(`cloud box ${box.name} has no sandboxId — record is malformed`);
    }
    // Carry the persisted inbound policy so firewall ops (repairReachability
    // drift re-sync, setInbound) can merge the whitelist with the current host
    // egress instead of clobbering it. Same for the Daytona sandbox class,
    // which pause/resume branch on and which no SDK call can read back.
    return {
      sandboxId,
      inbound: box.cloud?.inbound,
      sandboxClass: box.cloud?.sandboxClass,
      // A VPS backend reaches the box at it with no provider call when this
      // host has no token for the provider (a teammate's PC on a hub box).
      ...(box.cloud?.publicHost ? { publicHost: box.cloud.publicHost } : {}),
    };
  }

  /** Resolve a fresh per-cloud-box id + name + branch. */
  function mintBox(req: CreateBoxRequest): {
    id: string;
    name: string;
    branch: string;
  } {
    const id = generateBoxId();
    // A control box builds from a per-job clone dir (`agentbox-hub-worker-<uuid>`)
    // that it deletes on the way out, so its basename is both meaningless and
    // long — `nameBasis` (the repo name) is what it passes instead. The derived
    // name flows into branch names, per-box directories and provider resource
    // names — where Hetzner, for one, hard-caps at 63 chars — so bound it either
    // way. An explicit `--name` is the caller's business and passes through
    // untouched.
    const basis = req.nameBasis ?? basename(req.workspacePath);
    const derived = `${basis.slice(0, DERIVED_NAME_MAX)}-${id}`;
    const name = req.name ?? derived;
    return {
      id,
      name,
      // --use-branch reuses the named branch directly; otherwise fork a fresh
      // per-box branch. The CLI validated `useBranch` exists host-side.
      branch: req.useBranch ?? `agentbox/${name}`,
    };
  }

  async function probe(box: BoxRecord): Promise<BoxRuntimeState> {
    try {
      const h = handleFor(box);
      const state = await backend.state(h);
      // CloudState aligns with BoxRuntimeState by construction.
      return state;
    } catch {
      return 'missing';
    }
  }

  /**
   * Persist the last host-driven lifecycle state so `agentbox list`/`top`/the
   * dashboard can show it without a live SDK probe. `pause`/`stop` persist
   * `paused` (matches vercel/hetzner's stopped→paused; daytona's authoritative
   * `stopped` only shows under `--live`). Best-effort — a state-write failure
   * must not fail the lifecycle op itself.
   */
  async function persistLastState(box: BoxRecord, lastState: BoxRuntimeState): Promise<void> {
    if (!box.cloud) return;
    try {
      await recordBox({ ...box, cloud: { ...box.cloud, lastState } });
    } catch {
      // listBoxes falls back to the previous value; not worth failing stop/pause.
    }
  }

  // Re-ensure a freshly-woken cloud box. A resumed/restarted sandbox boots
  // fresh: its in-box processes are gone and (on some backends) preview URLs
  // rotate. Refresh the web/service/relay preview URLs, re-register host
  // portless aliases, persist the record, relaunch the in-box daemons
  // (ctl daemon -> in-box bridge + the agentbox.yaml tasks/services, dockerd,
  // VNC), and re-register with the host relay. Shared by `start()` (after
  // `backend.start`), `resume()` (after `backend.resume`), and `reconnect()`
  // (no power-cycle) so EVERY wake/recover path brings the box fully back, not
  // just attach. Idempotent — the in-box `agentbox-ctl bootstrap` (ctl/dockerd/
  // VNC) skips the spawn when a healthy instance is already serving (so a
  // host-only `reconnect` on a
  // live box doesn't pile up duplicate daemons).
  /**
   * Re-register a still-running box so the relay starts a fresh poller for it.
   * Uses the persisted preview URL/token rather than re-minting: the box never
   * went down, so the recorded values are still current.
   */
  async function reRegisterCloudBoxWithRelay(box: BoxRecord): Promise<void> {
    const previewUrl = box.cloud?.relayPreviewUrl;
    const bridgeToken = box.cloud?.bridgeToken;
    if (!previewUrl || !bridgeToken || !box.relayToken) return;
    await registerBoxWithRelay({
      boxId: box.id,
      token: box.relayToken,
      name: box.name,
      kind: 'cloud',
      backend: backend.name,
      previewUrl,
      previewToken: box.cloud?.relayPreviewToken,
      bridgeToken,
      createdAt: box.createdAt,
      projectIndex: box.projectIndex,
      autoApproveHostActions: box.autoApproveHostActions,
      autoApproveSafeHostActions: box.autoApproveSafeHostActions,
      ...registrationFromRecord(box),
      ...withWorktrees(cloudRegistrationWorktrees(box)),
    });
  }

  /**
   * Put a box to sleep so that it STAYS asleep.
   *
   * The poller is stopped BEFORE the pause, not after: a paused box has no
   * in-box relay to talk to, and on a backend whose paused sandboxes auto-resume
   * on inbound traffic (e2b) a long-poll landing after the pause revives the box
   * we just paused. Stopping first also means `CloudBoxPoller.stop()` aborts the
   * in-flight request while the box is still up, so nothing is left racing.
   *
   * If the pause then fails the box is still running but no longer polled — it
   * would silently stop servicing host actions — so we re-register it, which
   * starts a fresh poller, before rethrowing.
   */
  async function pauseWithPollerStopped(
    box: BoxRecord,
    doPause: () => Promise<void>,
    after: () => Promise<BoxRuntimeState> = () => Promise.resolve('paused'),
  ): Promise<void> {
    await stopBoxPollerOnRelay(box.id);
    try {
      await doPause();
    } catch (err) {
      try {
        await reRegisterCloudBoxWithRelay(box);
      } catch {
        // Best-effort: the pause failure is the error worth surfacing.
      }
      throw err;
    }
    await persistLastState(box, await after());
  }

  async function reEnsureCloudBox(box: BoxRecord, h: CloudHandle): Promise<BoxRecord> {
    // Preview URLs (and their tokens) can rotate across stop/start — refresh
    // the web + relay preview URLs and persist so `agentbox url` and the
    // host poller see the live values.
    // BACKEND-first here, unlike every read-only resolver (which trusts the
    // record). A restart re-launches ctl, re-mints the preview URL and
    // re-registers the portless alias, so it is the one moment all three can
    // move together — and the value is written back below. That is what lets a
    // box created before hetzner/digitalocean moved off :80 heal itself instead
    // of staying pinned to a port its own portless proxy owns.
    const webPort = backend.webProxyPort ?? box.cloud?.webPort ?? CLOUD_WEB_PROXY_PORT;
    let webPreview: { url: string; token?: string } | undefined;
    try {
      webPreview = await backend.previewUrl(h, webPort);
    } catch {
      const cached = box.cloud?.previewUrls?.[webPort];
      webPreview = cached ? { url: cached } : undefined;
    }
    // Re-mint per-service preview URLs from `agentbox.yaml`. Daytona's
    // preview URLs rotate when a sandbox restarts, so any cached ports
    // need to be re-resolved against the live handle.
    const servicePreviews: Record<number, string> = {};
    try {
      const ports = await readExposedServicePorts(box.workspacePath);
      for (const port of ports) {
        if (port === webPort) continue;
        try {
          const p = await backend.previewUrl(h, port);
          servicePreviews[port] = p.url;
        } catch {
          // skip — falls back to cached value below if any
        }
      }
    } catch {
      // workspace path missing / yaml unreadable: keep cached previewUrls
    }
    let relayPreview: { url: string; token?: string } | undefined;
    try {
      relayPreview = await backend.previewUrl(h, 8788);
    } catch {
      relayPreview = box.cloud?.relayPreviewUrl
        ? { url: box.cloud.relayPreviewUrl, token: box.cloud.relayPreviewToken }
        : undefined;
    }
    const mergedPreviews = mergePreviewUrls({
      cached: box.cloud?.previewUrls,
      fresh: servicePreviews,
      previousWebPort: box.cloud?.webPort,
      webPort,
      webUrl: webPreview?.url,
    });

    // Portless: the `ssh -L` local port is fresh after `agentbox start`
    // (pickFreePort picks again), and the in-VPS portless proxy died with
    // the VPS. Re-register the host alias against the new local port and
    // bring the in-box mirror back up. Skipped when no host portless alias
    // was set originally (user opted out at create) or when the URL is
    // non-loopback (Daytona).
    let portlessAliasName: string | undefined = box.portlessAlias;
    let portlessUrlResolved: string | undefined = box.portlessUrl;
    if (box.portlessAlias && webPreview) {
      const r = await bootstrapPortlessForCloudBox(backend, h, {
        boxName: box.name,
        webPreviewUrl: webPreview.url,
        webPort,
        onLog: () => {},
      });
      if (r) {
        portlessAliasName = r.alias;
        portlessUrlResolved = r.url;
      }
    }
    // Same story for the VNC alias — the ssh -L port for 6080 is fresh.
    // Best-effort, silent (startBox has no onLog). Skipped when no VNC
    // alias was set at create.
    let portlessVncAliasName: string | undefined = box.portlessVncAlias;
    let portlessVncUrlResolved: string | undefined = box.portlessVncUrl;
    if (box.portlessVncAlias && box.vncEnabled) {
      try {
        const vncPreview = await backend.previewUrl(h, CLOUD_VNC_PORT);
        const url = await registerHostPortlessAlias({
          alias: box.portlessVncAlias,
          previewUrl: vncPreview.url,
          label: 'vnc',
          onLog: () => {},
        });
        if (url) {
          portlessVncAliasName = box.portlessVncAlias;
          portlessVncUrlResolved = url;
        }
      } catch {
        /* best-effort */
      }
    }

    // Re-apply the box's configured session window. A resumed sandbox does NOT
    // come back with the timeout it was created with: E2B's `Sandbox.connect`
    // always posts a deadline and defaults it to 5 minutes, so without this the
    // box would die minutes after waking. Best-effort — a backend without
    // `renewTimeout` (hetzner/digitalocean VPS) has no session to renew, and a
    // failed renew must not fail the wake.
    //
    // `current` must be our best estimate of the box's REAL remaining deadline,
    // not `now`: vercel's `extendTimeout` is additive, so claiming zero time
    // left would stack a full window on top of whatever the box already has,
    // every time this runs (`reconnect` hits a live box). A recorded deadline
    // still in the future is that estimate; past/absent means we know nothing
    // and the full window is the honest ask. Skip entirely when the box already
    // has at least the window we'd be asking for.
    const sessionTimeoutMs = box.cloud?.sessionTimeoutMs;
    let sessionDeadlineEpochMs = box.cloud?.sessionDeadlineEpochMs;
    if (backend.renewTimeout && sessionTimeoutMs != null && sessionTimeoutMs > 0) {
      const now = Date.now();
      const target = now + sessionTimeoutMs;
      const recorded = box.cloud?.sessionDeadlineEpochMs;
      const current = recorded != null && recorded > now ? recorded : now;
      if (current < target) {
        try {
          await backend.renewTimeout(h, target, current);
          sessionDeadlineEpochMs = target;
        } catch {
          // Plan-cap rejection or a transient SDK error. Leave the recorded
          // deadline alone rather than claiming a window we didn't get.
        }
      }
    }

    const next: BoxRecord = {
      ...box,
      portlessAlias: portlessAliasName,
      portlessUrl: portlessUrlResolved,
      portlessVncAlias: portlessVncAliasName,
      portlessVncUrl: portlessVncUrlResolved,
      cloud: {
        ...(box.cloud ?? { backend: providerName, sandboxId: h.sandboxId }),
        webPort,
        sessionDeadlineEpochMs,
        previewUrls: Object.keys(mergedPreviews).length > 0 ? mergedPreviews : undefined,
        relayPreviewUrl: relayPreview?.url ?? box.cloud?.relayPreviewUrl,
        relayPreviewToken: relayPreview?.token ?? box.cloud?.relayPreviewToken,
        // A VPS IP can change across stop/start — take the live handle's value
        // when the backend reports one, so the record + the plane stay accurate.
        publicHost: h.publicHost ?? box.cloud?.publicHost,
        // reEnsureCloudBox only runs on a freshly-woken box (start/resume), so
        // the box is now running — persist it for the fast `agentbox list` path.
        lastState: 'running',
      },
    };
    await recordBox(next);
    // Re-run the single in-box bootstrap — daemons die with the sandbox on
    // stop/start. It's idempotent: it relaunches only what's dead (so Vercel's
    // persistent snapshots, which keep daemons alive across resume, don't get
    // duplicates). dockerd is started before the supervisor inside the bootstrap
    // so a docker-based service doesn't race a not-yet-ready socket. No clone on
    // resume — /workspace already exists. dockerd/VNC are best-effort inside the
    // bootstrap; a dead ctl daemon throws and fails start (matching the previous
    // behavior, where the ctl relaunch was the one un-caught step).
    // Read from config, the same rule the credential reconcile below follows.
    const credentialSync = await loadEffectiveConfig(box.workspacePath)
      .then((c) => c.effective.box.credentialSync)
      .catch(() => true);
    await kickCloudBootstrap({
      backend,
      handle: h,
      boxId: box.id,
      boxName: box.name,
      relayUrl: `http://127.0.0.1:${String(8788)}`,
      relayToken: box.relayToken ?? '',
      bridgeToken: box.cloud?.bridgeToken,
      // The SAME port resolved above, minted a preview URL for and written to
      // the record a few lines up. `box` is the record as it was BEFORE that
      // refresh, so reading the port off it here is what would let ctl bind one
      // port while the host forwards another.
      webProxyPort: webPort,
      launchDockerd: opts.launchDockerd !== false,
      vncPassword: box.vncEnabled ? box.vncPassword : undefined,
      controlPlaneUrl: box.cloud?.controlPlaneUrl,
      gitPushMode: box.cloud?.gitPushMode,
      hubGitAuth: box.cloud?.hubGitAuth,
      boxHost: deriveCloudBoxHost(box.name, webPreview?.url),
      credentialSync,
    });
    // Re-register on resume. A control-plane box registers on the plane (with
    // its origin URL, needed for lease minting); a classic-cloud box registers
    // on the host relay so its CloudBoxPoller picks up the fresh preview
    // URL/token. Both best-effort.
    const fromRecord = registrationFromRecord(box);
    // None for a box adopted without a checkout (or hydrated by a control box):
    // its `/workspace` must not be read for an origin, nor stamped as the folder
    // the box came from.
    const hostFolder = recordHostFolder(box) ? box.workspacePath : undefined;
    const boxOrigin = async (): Promise<string | undefined> =>
      registrationOriginUrl(
        box.originUrl ??
          (hostFolder ? await readGitOriginUrl(hostFolder).catch(() => undefined) : undefined),
      );
    if (box.cloud?.controlPlaneUrl && box.relayToken) {
      const adminToken = process.env.AGENTBOX_RELAY_ADMIN_TOKEN;
      const originUrl = await boxOrigin();
      if (adminToken && originUrl) {
        try {
          await registerBoxWithPlane({
            controlPlaneUrl: box.cloud.controlPlaneUrl,
            adminToken,
            boxId: box.id,
            token: box.relayToken,
            name: box.name,
            originUrl,
            ...(box.repoKey ? { repoKey: box.repoKey } : {}),
            ...(hostFolder ? { workspacePath: hostFolder } : {}),
            backend: backend.name,
            sandboxId: box.cloud.sandboxId,
            worktrees: cloudRegistrationWorktrees(box) ?? [
              {
                containerPath: '/workspace',
                hostMainRepo: box.workspacePath,
                branch: box.cloud.workspaceBranch ?? `agentbox/${box.name}`,
                sanctionedBranch: box.cloud.workspaceBranch ?? `agentbox/${box.name}`,
              },
            ],
            bridgeToken: box.cloud.bridgeToken,
            previewUrl: relayPreview?.url,
            previewToken: relayPreview?.token,
            createdAt: box.createdAt,
            projectIndex: box.projectIndex,
            autoApproveHostActions: box.autoApproveHostActions,
            autoApproveSafeHostActions: box.autoApproveSafeHostActions,
            ...(box.skills ? { skills: box.skills } : {}),
            ...(box.mcp ? { mcp: box.mcp } : {}),
            ...(box.tenant ? { tenant: box.tenant } : {}),
            ...ownerStampOf(box),
            // Keep the adoption material fresh across resumes. The VM's public
            // IP can change on a stop/start, so prefer the live handle's value
            // over the persisted one.
            publicHost: h.publicHost ?? box.cloud.publicHost,
            image: box.cloud.image,
            webPort: box.cloud.webPort,
            agent: primaryAgent(box),
            ...(fromRecord.agents ? { agents: fromRecord.agents } : {}),
            ...(box.accounts ? { accounts: box.accounts } : {}),
            ...(box.llmProxy ? { llmProxy: box.llmProxy } : {}),
            ...(box.projectId ? { projectId: box.projectId } : {}),
            projectSlug: (await projectSlugAtEdge(originUrl)) ?? undefined,
          });
        } catch {
          // best-effort
        }
      }
    } else if (relayPreview && box.relayToken && box.cloud?.bridgeToken) {
      try {
        await registerBoxWithRelay({
          boxId: box.id,
          token: box.relayToken,
          name: box.name,
          kind: 'cloud',
          backend: backend.name,
          previewUrl: relayPreview.url,
          previewToken: relayPreview.token,
          bridgeToken: box.cloud.bridgeToken,
          createdAt: box.createdAt,
          projectIndex: box.projectIndex,
          autoApproveHostActions: box.autoApproveHostActions,
          autoApproveSafeHostActions: box.autoApproveSafeHostActions,
          // Repo identity so a thin client can map this box to a local project
          // by origin (Step 4 adoption), from the record; a box created before
          // the record carried it falls back to the host folder's origin.
          ...fromRecord,
          originUrl: await boxOrigin(),
          ...withWorktrees(cloudRegistrationWorktrees(box)),
        });
      } catch {
        // best-effort
      }
    }
    // A woken box carries pause-time credentials; if another box rotated the
    // claude refresh token meanwhile, this copy is dead. Reconcile with the
    // host backups (newest-wins both directions; codex/opencode host-wins).
    // Best-effort — resume/start/reconnect never fail on this. Gated by the
    // same box.credentialSync switch as the ctl watcher (the create stamped it
    // into the sandbox env; re-read the config here since the host flag is
    // what the user controls).
    try {
      if (credentialSync) {
        // Per account: a named login reconciles against its own secret; a
        // pasted-kind account (a token, no login file) is left out.
        const plan = await accountReconcilePlan(box.accounts);
        const agents = (box.agents ?? agentIds()).filter((a) => !plan.skip.includes(a));
        await reconcileAgentCredentials(backend, h, {
          onLog: () => {},
          backups: plan.backups,
          accountBackups: true,
          // Absent on pre-selection boxes, which correctly means "all".
          ...(box.agents || plan.skip.length > 0 ? { agents } : {}),
        });
      }
    } catch {
      // best-effort
    }
    // `/run` is tmpfs and a VPS stop is a power-off: the agent env file is gone
    // on every wake. Built from the waking process's env, but each line only
    // fills a key the sandbox env lacks, so an SDK box keeps its create-time
    // forwarded keys. Best-effort for those: a box that comes up without them
    // still runs. NOT for a pasted account's token, which lives only in this
    // file (never the sandbox env): one retry, then the wake fails, rather than
    // a box whose agent has no auth at all. Last, so the record, the relay
    // registration and the reconcile above are done whatever happens here.
    let envWrite: {
      agentEnv: Record<string, string>;
      authority: AccountEnvAuthority;
      pasted: boolean;
    };
    try {
      const agentEnv = await buildCloudAgentEnv(box.agents, box.accounts ?? {});
      const authority = await cloudAccountAuthority(box.agents, box.accounts ?? {}, {
        switched: (box.accountSwitches ?? []).map((x) => x.agent),
        forwarded: agentEnv,
      });
      // Only a named account's own token makes the file required; the host
      // keys a switched agent forwards are best-effort like the rest.
      const pasted = await cloudAccountAuthority(box.agents, box.accounts ?? {});
      envWrite = { agentEnv, authority, pasted: Object.keys(pasted.set).length > 0 };
    } catch (err) {
      process.stderr.write(
        `agentbox: WARN: ${box.name}: agent env not rebuilt on wake (${err instanceof Error ? err.message : String(err)})\n`,
      );
      return next;
    }
    await writeWakeAgentEnv(
      box.name,
      () => writeCloudAgentEnvFile(backend, h, envWrite.agentEnv, envWrite.authority),
      envWrite.pasted,
    );
    return next;
  }

  return {
    name: providerName,

    async create(reqRaw: CreateBoxRequest): Promise<CreatedBox> {
      const req = normalizeCreateRequest(backend, reqRaw);
      const cancelled = (): UserFacingError => new UserFacingError('create cancelled');
      // A cancel is noticed at the next step; one that lands mid-step is handled
      // by destroying the sandbox under it (below), which fails that step.
      const step = (s: LifecycleStep): void => {
        if (req.signal?.aborted) throw cancelled();
        req.onStep?.(s);
      };
      step('preflight');
      // Refuse a workspace that isn't there BEFORE provisioning. Every downstream
      // check treats a missing directory as "not a git repo" (detectGitRepos
      // swallows ENOENT), so the create would boot a real sandbox and only then
      // die in `tar -C <missing dir>` — billing a box to say "no such file".
      // A control box hit this whenever a project pointed at a deleted worker clone.
      if (req.workspacePath && !existsSync(req.workspacePath)) {
        throw new UserFacingError(
          `workspace ${req.workspacePath} does not exist — the project it belongs to points at a path that is gone. Re-add the project (or re-run from the repo) and try again.`,
        );
      }
      const log = req.onLog ?? (() => {});
      const { id, name, branch } = mintBox(req);
      step('image');
      const image = opts.provisionImage
        ? await opts.provisionImage(req)
        : (req.image ?? FALLBACK_IMAGE);
      // Per-create overrides threaded through providerOptions (see the CLI's
      // `cloudSizingProviderOptions`). Fall back to the provider's static
      // defaults.
      // Relay, checkpoint lookup and credential volumes are the provision's own
      // setup (volumes attach in the same SDK call), so they time with it.
      step('provision');
      const resources = opts.defaultResources ?? { cpu: 2, memory: 4, disk: 8 };
      const timeoutOverride = req.providerOptions?.['timeoutMs'];
      // `>= 0`, not `> 0`: daytona treats 0 as "disable auto-stop entirely", and
      // dropping it would silently hand the box Daytona's own 15-min default —
      // the opposite of what the user asked for. The other providers' schemas
      // enforce `minimum: 1`, so they can't reach 0 anyway.
      const timeoutMs =
        typeof timeoutOverride === 'number' && timeoutOverride >= 0 ? timeoutOverride : undefined;
      const networkPolicyOpt = req.providerOptions?.['networkPolicy'];
      const networkPolicy = withLlmProxyHost(
        typeof networkPolicyOpt === 'string' && networkPolicyOpt.trim() !== ''
          ? networkPolicyOpt.trim()
          : undefined,
        req.llmProxy,
      );
      // Generic VM-size string, resolved per-provider by the call site
      // (`resolveBoxSize` + `--size` flag). Each backend interprets it natively
      // (hetzner: server type; daytona: cpu-mem-disk GB; vercel: vCPUs);
      // empty/undefined ⇒ backend uses its built-in default.
      const sizeOpt = req.providerOptions?.['size'];
      const size =
        typeof sizeOpt === 'string' && sizeOpt.trim() !== '' ? sizeOpt.trim() : undefined;
      // Datacenter / region (hetzner's `--location` / `box.hetznerLocation`).
      const locationOpt = req.providerOptions?.['location'];
      const location =
        typeof locationOpt === 'string' && locationOpt.trim() !== ''
          ? locationOpt.trim()
          : undefined;
      // Set only when `--location` was typed for this create (see cloud-sizing).
      const locationPinned =
        location !== undefined && req.providerOptions?.['locationPinned'] === true;
      // Inbound-access policy for VPS firewalls (`--inbound` / `box.inbound`).
      const inboundOpt = req.providerOptions?.['inbound'];
      const inbound =
        typeof inboundOpt === 'string' && inboundOpt.trim() !== '' ? inboundOpt.trim() : undefined;
      // Extra firewall source CIDRs for a control-plane-topology box: the control
      // box locks a box it creates to its OWN egress IP, so the admin's PC egress
      // CIDR is added here to keep direct PC→box SSH working (phase 4). Only
      // honored when a control plane is configured (control-plane topology).
      const extraCidrsOpt = req.providerOptions?.['extraInboundCidrs'];
      const extraInboundCidrs =
        req.controlPlaneUrl && Array.isArray(extraCidrsOpt)
          ? extraCidrsOpt.filter((c): c is string => typeof c === 'string' && c.trim() !== '')
          : undefined;
      // Cloud resource grouping (DigitalOcean's `--do-project` / `box.digitaloceanProject`).
      const projectOpt = req.providerOptions?.['project'];
      const project =
        typeof projectOpt === 'string' && projectOpt.trim() !== '' ? projectOpt.trim() : undefined;
      // Swap (`box.swap`; hetzner, digitalocean, e2b, vercel); the backend parses
      // and validates it.
      const swapOpt = req.providerOptions?.['swap'];
      const swap =
        typeof swapOpt === 'string' && swapOpt.trim() !== '' ? swapOpt.trim() : undefined;
      // SSH destination whose docker engine runs the box (remote-docker's
      // `docker:<host>` / `--remote-host` / `box.remoteDockerHost`).
      const hostOpt = req.providerOptions?.['remoteHost'];
      const host =
        typeof hostOpt === 'string' && hostOpt.trim() !== '' ? hostOpt.trim() : undefined;
      // Backend-interpreted sandbox class (no built-in backend reads it now).
      const classOpt = req.providerOptions?.['sandboxClass'];
      const sandboxClass =
        typeof classOpt === 'string' && classOpt.trim() !== '' ? classOpt.trim() : undefined;

      // Per-box tokens: `relayToken` authenticates the in-box agent to its
      // in-sandbox relay (`/events`, `/rpc` bearer); `bridgeToken` separately
      // authenticates the HOST poller to the in-sandbox relay's `/bridge/*`
      // routes. Distinct so a compromised agent can't impersonate the host.
      const relayToken = generateRelayToken();
      const bridgeToken = generateRelayToken();

      // Bring the host relay up before we provision — registering the box
      // (and starting its CloudBoxPoller) happens at the bottom of this
      // function, and the loop wants the host relay reachable.
      try {
        await ensureRelay({ onLog: log });
      } catch (err) {
        log(
          `relay ensure failed (continuing): ${err instanceof Error ? err.message : String(err)}`,
        );
      }

      // Resolve any cloud checkpoint the caller requested. When found, we
      // boot from the snapshot (which already carries /workspace + any
      // installed deps) instead of from the base image, and skip the
      // workspace-seeding step below. A `checkpointRef` set for a checkpoint
      // that doesn't exist for THIS backend is logged and silently dropped —
      // matches the wizard's provider-aware behavior (the user may have a
      // Docker checkpoint with the same name; that's not our store).
      //
      // `checkpointScope` (a hub worker's repo key) replaces the project root as
      // the store key; `checkpointRequired` (an explicit --snapshot) turns the
      // silent drop into a refusal, still before anything is provisioned.
      let snapshotName: string | undefined;
      let resolvedCheckpointRef: string | undefined;
      const checkpointScope = req.checkpointScope ?? req.projectRoot;
      if (req.checkpointRef && checkpointScope) {
        const found = await resolveCloudCheckpoint(
          checkpointScope,
          backend.name,
          req.checkpointRef,
        );
        if (found) {
          snapshotName = found.manifest.snapshotName;
          resolvedCheckpointRef = found.name;
          log(`provisioning from cloud checkpoint '${found.name}' (snapshot ${snapshotName})`);
        } else if (req.checkpointRequired) {
          throw new RefusalError(
            `cloud checkpoint '${req.checkpointRef}' not found for ${backend.name} (see \`agentbox checkpoint ls\`)`,
          );
        } else {
          log(
            `cloud checkpoint '${req.checkpointRef}' not found for ${backend.name}; provisioning from base image`,
          );
        }
      }

      // Reserve per-agent credential volumes (Claude / Codex / OpenCode)
      // before provision so we can pass them as mounts in the same SDK call —
      // Daytona only attaches volumes at create time, not after. Backends
      // without a volume primitive return an empty list and we degrade to
      // "user logs in inside the box" the way cloud worked before.
      const agentVolumes = await ensureAgentVolumesForCloud(backend, {
        onLog: log,
        // Authoritative when the caller named its agents: this is the single
        // narrowing point, and its result feeds seedAgentVolumesIfFresh and
        // makeCloudSync below.
        ...(req.agents ? { agents: req.agents } : {}),
        // Daytona's linux-vm class accepts volume mounts and never honors them
        // (see ensureAgentVolumesForCloud) — take the per-create upload path.
        volumesUsable: cloudVolumesUsable(sandboxClass),
        ...(req.accounts ? { accounts: req.accounts } : {}),
      });

      // Read the `expose:` service ports up front so port-capped backends
      // (vercel) can declare them at create time — a preview URL only routes to
      // a port that was exposed when the sandbox was created. Reused below for
      // the per-service preview-URL map. Best-effort: [] when there's no yaml.
      const exposeServicePorts = await readExposedServicePorts(req.workspacePath);

      // Caller-resolved value wins (it sees CLI overrides like
      // --no-credential-sync that this local config load can't).
      const credentialSyncOff =
        (req.credentialSync ??
          (await loadEffectiveConfig(req.projectRoot ?? req.workspacePath)).effective.box
            .credentialSync) === false;
      const provisionEnv = {
        AGENTBOX_BOX_ID: id,
        AGENTBOX_BOX_NAME: name,
        AGENTBOX_BOX_KIND: 'cloud',
        // Absent = enabled; the ctl credential watcher only checks for '0'.
        ...(credentialSyncOff ? { AGENTBOX_CREDENTIAL_SYNC: '0' } : {}),
        // In-sandbox relay is on the box's loopback at the in-box port.
        // 8788 is distinct from the host relay's 8787 so a nested agentbox
        // run inside the box can claim :8787 without colliding.
        AGENTBOX_RELAY_URL: `http://127.0.0.1:${String(8788)}`,
        AGENTBOX_RELAY_TOKEN: relayToken,
        AGENTBOX_BRIDGE_TOKEN: bridgeToken,
        ...agentVolumes.env,
      };
      const provisionFrom = async (snapshot: string | undefined): Promise<CloudHandle> => {
        log(
          snapshot
            ? `provisioning ${providerName} sandbox from snapshot`
            : `provisioning ${providerName} sandbox`,
        );
        return backend.provision({
          name,
          image,
          snapshot,
          // Lets a backend that bakes per-agent snapshots pick the matching
          // variant. Only meaningful when no explicit `snapshot` is requested —
          // a checkpoint already carries whatever agents it was captured with.
          ...(req.agents ? { agents: req.agents } : {}),
          resources,
          size,
          location,
          ...(locationPinned ? { locationPinned } : {}),
          project,
          swap,
          host,
          inbound,
          ...(extraInboundCidrs && extraInboundCidrs.length > 0 ? { extraInboundCidrs } : {}),
          sandboxClass,
          timeoutMs,
          exposePorts: exposeServicePorts,
          networkPolicy,
          ...(req.allowPull === false ? { allowPull: false } : {}),
          ...(req.imageRegistry !== undefined ? { imageRegistry: req.imageRegistry } : {}),
          env: provisionEnv,
          volumes: agentVolumes.mounts,
          onLog: log,
        });
      };

      let handle: CloudHandle;
      try {
        handle = await provisionFrom(snapshotName);
      } catch (err) {
        // The checkpoint snapshot we tried to boot from is gone (expired or
        // deleted out-of-band). Rather than crash, prune the dangling local
        // manifest and fall back to a from-scratch box on the base image —
        // the workspace seed below then runs as if no checkpoint existed.
        // (No fallback for a base-image boot: there's nothing left to retry.)
        if (snapshotName && isSnapshotGoneError(err)) {
          log(
            `checkpoint snapshot '${resolvedCheckpointRef ?? snapshotName}' has expired or been deleted` +
              (req.checkpointRequired ? '' : '; starting a fresh box from the base image instead'),
          );
          if (checkpointScope && resolvedCheckpointRef) {
            try {
              await removeCloudCheckpointDir(checkpointScope, backend.name, resolvedCheckpointRef);
            } catch {
              // best-effort: a stale manifest left behind only re-triggers this
              // same fallback next time, which is still safe.
            }
          }
          // An explicit --snapshot is refused rather than quietly replaced,
          // whatever made it unusable (its manifest is pruned above either way).
          if (req.checkpointRequired) {
            throw new RefusalError(
              `checkpoint '${resolvedCheckpointRef ?? snapshotName}' has expired or been deleted on ${backend.name}; create without --snapshot to start from the base image`,
            );
          }
          snapshotName = undefined;
          resolvedCheckpointRef = undefined;
          handle = await provisionFrom(undefined);
        } else {
          throw err;
        }
      }

      // The window the box actually got: a backend that picks its own default
      // (daytona: 25 min unless the key is set) reports it on the handle.
      const appliedTimeoutMs = handle.sessionTimeoutMs ?? timeoutMs;

      // From here a sandbox exists: a cancel destroys it at once, which also ends
      // an exec blocked on it, and the rollback below waits for that teardown.
      let aborting: Promise<void> | undefined;
      const provisioned = handle;
      const onAbort = (): void => {
        aborting ??= backend.destroy(provisioned).catch(() => {});
      };
      req.signal?.addEventListener('abort', onAbort, { once: true });
      if (req.signal?.aborted) {
        onAbort();
        await aborting;
        throw cancelled();
      }

      // Surface the real provisioned resources when the backend reports them
      // (Hetzner reads them from the create response). Best-effort log only.
      if (handle.resources) {
        const r = handle.resources;
        const parts: string[] = [];
        if (typeof r.cpu === 'number') parts.push(`${String(r.cpu)} vCPU`);
        if (typeof r.memory === 'number') parts.push(`${String(r.memory)} GB RAM`);
        if (typeof r.disk === 'number') parts.push(`${String(r.disk)} GB disk`);
        if (parts.length > 0) log(`provisioned ${parts.join(' / ')}`);
      }

      step('seed-workspace');
      if (req.repos?.some((r) => !r.folder)) {
        // Clone folders a killed create left behind, before adding another.
        const known = new Set((await readState()).boxes.map((b) => b.id));
        for (const dir of await sweepOrphanRepoClones(known).catch(() => [] as string[])) {
          log(`removed ${dir}: left by a create that did not finish`);
        }
      }
      // Optional in-box clone: when the caller passes a leased, token-bearing
      // URL (the plane / cloud-IDE path), the box clones /workspace itself at
      // bootstrap instead of the host seeding it. The laptop path omits this and
      // host-seeds below (carrying local uncommitted state).
      const inBoxClone = req.inBoxClone
        ? {
            authedUrl: req.inBoxClone.authedUrl,
            originUrl: req.inBoxClone.originUrl,
            branch: req.inBoxClone.branch,
            depth: req.bundleDepth,
          }
        : undefined;

      // The repos the host seed cloned; undefined for an in-box clone.
      let seededWorktrees: GitWorktreeRecord[] | undefined;
      try {
        // Checkpoint-restore conflicts (overlay): surface to the CLI so it
        // injects the same "conflicting host changes SKIPPED … agentbox-ctl
        // reload" prompt into the agent that docker does. Undefined on a fresh
        // create (no overlay), an in-box clone, or when nothing conflicted.
        let resync: SeedCloudWorkspaceResult['resync'];
        if (inBoxClone) {
          // The box clones itself at bootstrap; no host-side seed.
          log('skipping host workspace seed — box will clone in-box at bootstrap');
        } else {
          // The snapshot carries /workspace from the SOURCE box — including its
          // (now stale) per-box branch and none of this box's uncommitted work.
          // Booting from it verbatim would leave every checkpoint-derived box on
          // the same frozen branch with the wrong files. So we re-seed in OVERLAY
          // mode: keep the snapshot's gitignored warm artifacts (node_modules,
          // build caches — the checkpoint's value), but swap `.git` for a fresh
          // host clone, move onto this box's fresh `agentbox/<box>` branch at the
          // host base ref, and apply the host's uncommitted/untracked carry-over.
          // Mirrors docker's `regenerateRestoredWorktrees` + `resyncWorkspaceFromHost`.
          const seedResult = await seedCloudWorkspace({
            backend,
            handle,
            workspacePath: req.workspacePath,
            branch,
            workspaceDir: CLOUD_WORKSPACE_DIR,
            bundleDepth: req.bundleDepth,
            fromBranch: req.fromBranch,
            useBranch: req.useBranch,
            overlay: Boolean(snapshotName),
            // `--no-resync` (resyncOnStart === false): re-branch the box to the
            // host tip but skip replaying the host's uncommitted/untracked state
            // onto the warm checkpoint tree — matches docker's gated resync.
            skipCarryOver: Boolean(snapshotName) && req.resyncOnStart === false,
            ...(req.repos ? { repos: req.repos, cloneDir: repoClonesDir(id) } : {}),
            onLog: log,
          });
          resync =
            seedResult.resync && seedResult.resync.hadConflicts ? seedResult.resync : undefined;
          // Every repo the seed put in the box, each with its own origin, so
          // push, lease, gh and resync act on the repo they run in.
          // A folder of clones built for a project names its primary; else the
          // first by name is.
          seededWorktrees = primaryRepoFirst(
            await cloudGitWorktrees(seedResult.repos, branch),
            req.primaryRepo,
          );
        }

        // Walk the cloud ProviderSync facade (see sync/cloud-sync.ts for the full
        // per-op picture). Order preserved from the pre-facade sequence:
        //   seedCredentials  = refresh host backups (best-effort, expiry-gated) +
        //                      seed the per-agent credentials for the agents that
        //                      have a volume/dir (`agentVolumes.agents`).
        //   seedAgentConfig  = normalize agent home-dir ownership → codex
        //                      AGENTS.override box-facts → OpenCode model →
        //                      _claude.json overlay → dynamic workflows/memory.
        //   seedGitIdentity  = git committer identity (cloud has no ~/.gitconfig).
        // Workspace *seed* (above, via seedCloudWorkspace) + static config (baked
        // at prepare, or seeded below for `seedsAgentStaticAtCreate` backends)
        // stay outside the facade.
        const syncCtx = makeSyncContext({
          boxName: name,
          boxId: id,
          provider: 'cloud',
          hostWorkspace: req.workspacePath,
          projectRoot: req.projectRoot,
          boxWorkspace: CLOUD_WORKSPACE_DIR,
          onLog: log,
          ...(req.gitIdentity ? { gitIdentity: req.gitIdentity } : {}),
        });
        // Before any credential seeding: a cloud base is agentless, and only
        // agent sets with a baked derived snapshot arrive with their binary. A
        // missing binary is otherwise silent — tmux launches it, the session
        // dies, and attach reports "no server running".
        step('install-agents');
        await ensureAgentsInstalledForCloud(backend, handle, {
          agents: agentVolumes.agents,
          onLog: log,
          ...(req.accounts ? { accounts: req.accounts } : {}),
        });

        // A backend whose `prepare` did not bake the host's static agent config
        // (remote-docker: one shared agentless image per engine) gets it here,
        // narrowed to this box's agents. After the install so the agent's own
        // dirs exist; before the credential seed, which does not touch them.
        await seedAgentStaticForCreate(backend, handle, {
          hostWorkspace: req.workspacePath,
          agents: agentVolumes.agents,
          onLog: log,
        });

        step('push-credentials');
        const sync = makeCloudSync(backend, handle, {
          agents: agentVolumes.agents,
          ...(req.accounts ? { accounts: req.accounts } : {}),
        });
        await sync.seedCredentials(syncCtx);
        // A pasted-kind account authenticates by env only, and a named login
        // with no stored login of its own has none to seed: drop any login file
        // a checkpoint or install carried in (llm-accounts Phase 3).
        for (const agent of await clearPastedAccountCredentials(backend, handle, req.accounts)) {
          log(`${agent}: cleared login file (not the account's own login)`);
        }
        await sync.seedAgentConfig(syncCtx);
        await sync.seedGitIdentity(syncCtx);
        // The owner's own box instructions, after the provider's CLAUDE.md is in
        // place (remote-docker uploads it just above) and before the bootstrap
        // starts the supervisor. Every create: an empty text strips a block a
        // snapshot carried in.
        await applyOwnerBoxInstructions({
          exec: (argv) => backend.exec(handle, quoteShellArgv(argv)),
          ownerUserId: req.ownerUserId ?? null,
          log,
        });

        step('carry');
        // Copy the env/config files the setup wizard collected (`.env`,
        // `secrets.toml`, `agentbox.yaml`, …) into `/workspace`.
        if (req.envFilesToImport && req.envFilesToImport.length > 0) {
          const { copied } = await sync.seedEnvFiles(syncCtx, req.envFilesToImport);
          if (copied > 0) log(`copied ${String(copied)} env/config file(s) into /workspace`);
        }

        // carry: from agentbox.yaml — runs after the env-file copies and before
        // the supervisor launches. The host CLI already resolved + approved req.carry.
        let carrySummary:
          | { count: number; entries: Array<{ src: string; dest: string; bytes: number }> }
          | undefined;
        // Plus the agent's own per-box files, resolved against the final box
        // name so two bots from one workspace never share a channel token.
        const carryEntries = await withPerBoxCarry(
          req.carry,
          [req.agent ? findAgentSpec(req.agent) : undefined],
          { boxName: syncCtx.boxName },
          log,
        );
        // A borrowed model login lands the same way, 0600 at the lending
        // agent's own path, before the in-box bootstrap starts the supervisor.
        carryEntries.push(
          ...(await borrowedCredentialCarry(
            req.borrowCredentials ?? [],
            log,
            undefined,
            req.accounts,
          )),
        );
        if (carryEntries.length > 0) {
          log(`carry: copying ${String(carryEntries.length)} host path(s) into the box`);
          const result = await sync.applyCarry(syncCtx, carryEntries);
          log(
            `carry: copied ${String(result.copied)}/${String(carryEntries.length)} entry/entries`,
          );
          for (const err of result.errors) log(`carry: ${err}`);
          if (result.applied.length > 0) {
            carrySummary = { count: result.applied.length, entries: result.applied };
          }
          // Same rule as docker: an approved entry that failed to land fails the
          // create. A missing OPTIONAL source never reaches here, so what does is
          // a real permission/write failure, and a box that silently lacks the
          // file is worse than a create that says so.
          if (result.errors.length > 0) throw new CarryCopyError(result.errors);
        }

        // git.pushMode=direct: the credential files were just carried in; wire
        // the git config (credential.helper, ssh host-key policy, SSH signing)
        // that makes the box push/pull/sign with them, with the host off.
        if (req.gitPushMode === 'direct') {
          await seedGitCredentials(backend, handle, {
            hostRepo: req.workspacePath,
            onLog: log,
          });
        }

        step('bootstrap');
        // Per-box VNC password (default-on, matching Docker). Threaded into the
        // bootstrap below; reused later for the record + preview URLs.
        const vncEnabled = req.vnc?.enabled !== false;
        const vncPassword = vncEnabled ? generateVncPassword() : undefined;

        // The box's "web" port: the in-box WebProxy port the provider exposes.
        // Defaults to 80; Vercel uses 8080 (it can't expose privileged ports).
        const wp = backend.webProxyPort ?? CLOUD_WEB_PROXY_PORT;

        // Resolve the web preview URL BEFORE the bootstrap so the box's reachable
        // host (AGENTBOX_BOX_HOST) is wired into the supervisor's env — a
        // first-boot `agentbox-ctl render` task must see the real host, not the
        // `<name>.localhost` fallback. Best-effort: most boxes won't have a
        // service on the WebProxy port yet, but the provider resolves the routing
        // URL regardless of whether anything listens. Reused below for portless
        // bootstrap and previewUrls persistence. `agentbox url` re-resolves.
        let webPreview: { url: string; token?: string } | undefined;
        try {
          webPreview = await backend.previewUrl(handle, wp);
        } catch {
          webPreview = undefined;
        }

        // Hand off to the single in-box bootstrap: it (optionally) clones the
        // workspace, then launches dockerd → the ctl supervisor → VNC, each only
        // if not already live. One exec replaces the three previous host-driven
        // launches; the same kick serves resume (idempotent). dockerd is started
        // before the supervisor (inside the bootstrap) so a docker-based
        // agentbox.yaml service doesn't race a not-yet-ready socket. dockerd/VNC
        // are best-effort there; only a failed ctl daemon throws. Vercel sets
        // launchDockerd:false (no nested containers).
        log('running in-box bootstrap (clone? + dockerd + ctl + vnc)');
        await kickCloudBootstrap({
          backend,
          handle,
          boxId: id,
          boxName: name,
          relayUrl: `http://127.0.0.1:${String(8788)}`,
          relayToken,
          bridgeToken,
          webProxyPort: backend.webProxyPort,
          launchDockerd: opts.launchDockerd !== false,
          vncPassword,
          clone: inBoxClone,
          controlPlaneUrl: req.controlPlaneUrl,
          gitPushMode: req.gitPushMode,
          hubGitAuth: req.hubGitAuth,
          boxHost: deriveCloudBoxHost(name, webPreview?.url),
          credentialSync: !credentialSyncOff,
          onLog: log,
        });
        // The agents' env (forwarded keys, a named account's token, run-env) in
        // a 0600 file the launcher sources: a VPS has no sandbox-wide env to
        // carry it, and the SDK providers get the same values either way, so a
        // failure is logged rather than failing a create that is otherwise up.
        const authority = await cloudAccountAuthority(undefined, req.accounts ?? {});
        try {
          await writeCloudAgentEnvFile(backend, handle, agentVolumes.env, authority);
        } catch (err) {
          // A pasted account's token travels ONLY in this file (never the
          // sandbox env), so without it the box has no auth at all: fail the
          // create rather than hand over a box that asks to log in.
          if (Object.keys(authority.set).length > 0) {
            throw new Error(
              `could not write the agent env holding the account's token: ${err instanceof Error ? err.message : String(err)}`,
            );
          }
          log(
            `WARN: agent env not written (${err instanceof Error ? err.message : String(err)}); ` +
              'forwarded API keys and a named account token may be missing on a VPS box',
          );
          // A stale copy from a checkpoint must not be sourced in its place.
          await removeCloudAgentEnvFile(backend, handle);
        }

        step('register');
        // Portless host alias + in-VPS mirror. Default-on for backends whose
        // `previewUrl()` returns a loopback URL (Hetzner); naturally skipped
        // for public-URL backends (Daytona) because the URL doesn't parse as
        // 127.0.0.1. Caller can opt out via `providerOptions.portless: false`.
        // Best-effort: every step logs + continues on failure.
        const portlessOpt = (req.providerOptions?.['portless'] as boolean | undefined) ?? true;
        let portlessAliasName: string | undefined;
        let portlessUrlResolved: string | undefined;
        if (portlessOpt && webPreview && !skipWebProxyAlias(req.agents, log)) {
          const r = await bootstrapPortlessForCloudBox(backend, handle, {
            boxName: name,
            webPreviewUrl: webPreview.url,
            webPort: wp,
            onLog: log,
          });
          if (r) {
            portlessAliasName = r.alias;
            portlessUrlResolved = r.url;
          }
        }
        // Parallel `vnc-<box-name>.localhost` alias against the in-box noVNC
        // port. Host-only — no in-box mirror; an agent inside the box opening
        // its own VNC view is a degenerate self-loop. Same loopback-URL gate
        // as the web path, so Daytona naturally skips and Hetzner registers.
        let vncPreview: { url: string; token?: string } | undefined;
        if (portlessOpt && vncEnabled) {
          try {
            vncPreview = await backend.previewUrl(handle, CLOUD_VNC_PORT);
          } catch {
            vncPreview = undefined;
          }
        }
        let portlessVncAliasName: string | undefined;
        let portlessVncUrlResolved: string | undefined;
        if (portlessOpt && vncPreview) {
          const vncAlias = `vnc-${name}`;
          const url = await registerHostPortlessAlias({
            alias: vncAlias,
            previewUrl: vncPreview.url,
            label: 'vnc',
            onLog: log,
          });
          if (url) {
            portlessVncAliasName = vncAlias;
            portlessVncUrlResolved = url;
          }
        }
        // Per-service preview URLs. Each `services.*.expose.port` from
        // `agentbox.yaml` gets a direct preview URL alongside the main
        // WebProxy URL — lets users hit services without going through the
        // WebProxy. Best-effort: a failed `previewUrl` for a given port
        // just omits it from the map.
        const servicePorts = exposeServicePorts;
        const servicePreviews: Record<number, string> = {};
        for (const port of servicePorts) {
          if (port === wp) continue;
          try {
            const p = await backend.previewUrl(handle, port);
            servicePreviews[port] = p.url;
          } catch {
            // skip this port; the user can still hit the service via the
            // WebProxy if the YAML wires `expose.as: 80`.
          }
        }

        // The bridge preview URL is critical: it's how the host CloudBoxPoller
        // reaches the in-sandbox relay. The ctl daemon binds 0.0.0.0:8788 in
        // box mode (cloud), so the Daytona preview proxy can route to it.
        let relayPreview: { url: string; token?: string } | undefined;
        try {
          relayPreview = await backend.previewUrl(handle, 8788);
        } catch {
          relayPreview = undefined;
        }

        // Allocate the per-project index BEFORE registering with the relay: the
        // relay keys the status.json path on the projectIndex it's registered
        // with (`<id>-<N>-<mnemonic>`), and the host reader (list / footer /
        // readBoxStatus) derives the same path from the box record. Registering
        // first (projectIndex undefined) made the relay write to the legacy
        // no-index path while the record had `projectIndex: N` — so the reader
        // looked at the `-N-` path, found nothing, and `agentbox list` showed
        // no AGENT status for cloud boxes.
        const state = await readState();
        const projectIndex = req.projectRoot
          ? allocateProjectIndex(state, req.projectRoot)
          : undefined;

        // Per-box host-action auto-approve policy (workspace > project > global).
        const effectiveForCreate = (await loadEffectiveConfig(req.projectRoot ?? req.workspacePath))
          .effective;
        const effectiveBoxForApprove = effectiveForCreate.box;
        const autoApproveHostActions = effectiveBoxForApprove.autoApproveHostActions;
        const autoApproveSafeHostActions = effectiveBoxForApprove.autoApproveSafeHostActions;
        // Persistent (always-on) box: an explicit request wins over the config
        // layers. Refused up front on a backend whose platform session cap the
        // host can only extend, never remove.
        const persistent = req.persistent ?? effectiveBoxForApprove.persistent;
        if (persistent) {
          const refusal = persistentRefusal(backend.name);
          if (refusal) throw new Error(refusal);
        }

        // Register the box so its RPCs (status, git.lease-token) are recognized.
        // Control-plane box → register on the PLANE with its origin URL (the
        // plane mints push tokens from the registered origin); it forwards /rpc
        // to the plane and needs no host poller. Classic-cloud box → register on
        // the host relay so it spawns a CloudBoxPoller for /bridge. Both
        // best-effort: a failed register doesn't break create.
        let registeredOriginUrl: string | undefined;
        let registered: RegistrationOrigin = {};
        // The workspace's own origin; a folder of clones has none, so its
        // primary repo's stands for the box (docs/plans/multi-repo-plan.md §3.1).
        const seededOriginUrl = async (): Promise<string | undefined> =>
          (await readGitOriginUrl(req.workspacePath).catch(() => undefined)) ??
          (seededWorktrees ? primaryGitWorktree(seededWorktrees)?.originUrl : undefined);
        if (req.controlPlaneUrl) {
          const adminToken = process.env.AGENTBOX_RELAY_ADMIN_TOKEN;
          const originUrl = await registrationOriginUrl(
            req.inBoxClone ? req.inBoxClone.originUrl : await seededOriginUrl(),
          );
          registeredOriginUrl = originUrl;
          if (req.repoKey) registered = { repoKey: req.repoKey };
          if (!adminToken) {
            log(
              'control-plane URL configured but AGENTBOX_RELAY_ADMIN_TOKEN is unset; ' +
                'box git push (lease) will fail until the box is registered on the plane',
            );
          } else if (!originUrl) {
            log(
              'control-plane box: could not resolve the workspace origin URL; ' +
                'lease-push will fail until the box is registered on the plane with an origin',
            );
          } else {
            try {
              await registerBoxWithPlane({
                controlPlaneUrl: req.controlPlaneUrl,
                adminToken,
                boxId: id,
                token: relayToken,
                name,
                originUrl,
                ...(req.inBoxClone ? {} : { workspacePath: req.workspacePath }),
                ...(req.repoKey ? { repoKey: req.repoKey } : {}),
                ...(req.requester ? { requester: req.requester } : {}),
                ...(req.projectId ? { projectId: req.projectId } : {}),
                backend: backend.name,
                sandboxId: handle.sandboxId,
                // hostMainRepo is the create-time seed checkout; on a hub
                // worker it is a temp clone that gets deleted after create, so
                // host-side git RPCs won't work against it — but the lease
                // gate's sanctioned-branch auto-allow reads `branch` from this
                // registration, which is what a control-plane box pushes with.
                worktrees:
                  seededWorktrees && seededWorktrees.length > 0
                    ? seededWorktrees
                    : [
                        {
                          containerPath: '/workspace',
                          hostMainRepo: req.workspacePath,
                          branch,
                          sanctionedBranch: branch,
                        },
                      ],
                bridgeToken,
                previewUrl: relayPreview?.url,
                previewToken: relayPreview?.token,
                createdAt: new Date().toISOString(),
                projectIndex,
                autoApproveHostActions,
                autoApproveSafeHostActions,
                ...(req.skills ? { skills: req.skills } : {}),
                ...(req.mcp ? { mcp: req.mcp } : {}),
                ...(req.tenant ? { tenant: req.tenant } : {}),
                ...ownerStampOf(req),
                // Adoption material: everything a PC needs to rebuild this
                // box's BoxRecord from the registration alone (`hub adopt`).
                publicHost: handle.publicHost,
                ...(handle.sandboxClass ? { sandboxClass: handle.sandboxClass } : {}),
                image,
                webPort: wp,
                // The same agent the host-relay branch below registers: a
                // queued create passes `agents` and no `agent`, and without it
                // the box's first boot got no service units (no gateway).
                agent: primaryAgent({ agents: req.agents, lastAgent: req.agent }),
                ...(namedAccounts(req.accounts) ? { accounts: namedAccounts(req.accounts) } : {}),
                ...(req.llmProxy ? { llmProxy: req.llmProxy } : {}),
                projectSlug: (await projectSlugAtEdge(originUrl)) ?? undefined,
              });
              // Reverse custody: a PC-created box that just registered on the
              // control box pushes its per-box SSH key up too, so the hub /
              // mobile can also reach it (no-op for e2b/vercel — no keypair).
              await pushBoxSshToCustody({
                controlPlaneUrl: req.controlPlaneUrl,
                adminToken,
                provider: backend.name,
                sandboxId: handle.sandboxId,
                log,
              }).catch(() => 0);
              // Store this project's seed material (untracked files + env
              // /secrets) so a LATER box created from the control box's web UI
              // gets them too — its worker clones the repo with a leased token,
              // which by definition can't carry the user's local state. Skipped
              // for an in-box clone (no host working tree to capture) and
              // hash-skipped, so an unchanged tree re-uploads nothing.
              if (!req.inBoxClone) {
                const slug = await projectSlugAtEdge(originUrl);
                if (slug) {
                  const seed = await pushProjectSeedToCustody({
                    // The create/registration flow keeps the internal /admin wire
                    // (it holds the admin token); the CLI `hub project push` command
                    // uses a /api/v1 sink. Same store, same seed blobs.
                    sink: adminCustodySink({
                      controlPlaneUrl: req.controlPlaneUrl,
                      adminToken,
                      fetchImpl: deadlineFetch(AbortSignal.timeout(SEED_PUSH_MS)),
                    }),
                    probeUrl: req.controlPlaneUrl,
                    slug,
                    projectRoot: req.workspacePath,
                    // Capture exactly the env set THIS box received — the
                    // wizard's picks plus `--with-env`'s defaults — so a
                    // hub-created box gets what a PC-created one got. Not
                    // DEFAULT_ENV_PATTERNS unconditionally: that would ship
                    // secrets the user deliberately declined to import.
                    envPatterns: seedEnvPatterns(req),
                    // Honour the configured cap, so raising it actually admits a
                    // bigger seed instead of silently dropping the tar.
                    maxBodyBytes: effectiveForCreate.relay.custodyMaxBodyBytes,
                    log,
                  }).catch((err: unknown) => {
                    log(
                      `seed push to custody failed (continuing): ${err instanceof Error ? err.message : String(err)}`,
                    );
                    return null;
                  });
                  // `unreachable` resolves rather than throwing, so the catch
                  // above never sees it — without this the box comes up fine and
                  // the user has no idea their project was never registered, until
                  // a later web-UI create silently lacks their untracked files.
                  if (seed?.unreachable) {
                    log(
                      "WARN: control box unreachable — this project's seed material (untracked files + env) was NOT stored. " +
                        'Boxes created from the hub will miss them until you run `agentbox hub project push`.',
                    );
                  }
                }
              }
            } catch (err) {
              log(
                `register with control plane failed (continuing): ${err instanceof Error ? err.message : String(err)}`,
              );
            }
          }
        } else if (relayPreview) {
          try {
            registeredOriginUrl = await registrationOriginUrl(
              req.inBoxClone ? req.inBoxClone.originUrl : await seededOriginUrl(),
            );
            registered = await registerBoxWithRelay({
              boxId: id,
              token: relayToken,
              name,
              projectIndex,
              kind: 'cloud',
              backend: backend.name,
              previewUrl: relayPreview.url,
              previewToken: relayPreview.token,
              bridgeToken,
              createdAt: new Date().toISOString(),
              autoApproveHostActions,
              autoApproveSafeHostActions,
              ...(req.skills ? { skills: req.skills } : {}),
              ...(req.mcp ? { mcp: req.mcp } : {}),
              ...(req.tenant ? { tenant: req.tenant } : {}),
              ...ownerStampOf(req),
              // Repo identity so a thin client can map this box to a local
              // project by origin (Step 4 adoption); best-effort.
              originUrl: registeredOriginUrl,
              // An in-box clone has no host folder: nothing here to ask for files.
              ...(req.inBoxClone ? {} : { workspacePath: req.workspacePath }),
              ...(req.repoKey ? { repoKey: req.repoKey } : {}),
              ...(req.requester ? { requester: req.requester } : {}),
              ...(req.projectId ? { projectId: req.projectId } : {}),
              ...withWorktrees(seededWorktrees),
              agent: primaryAgent({ agents: req.agents, lastAgent: req.agent }),
              ...(req.agents && req.agents.length > 1 ? { agents: [...req.agents] } : {}),
              ...(namedAccounts(req.accounts) ? { accounts: namedAccounts(req.accounts) } : {}),
              ...(req.llmProxy ? { llmProxy: req.llmProxy } : {}),
            });
          } catch (err) {
            log(
              `register with host relay failed (continuing): ${err instanceof Error ? err.message : String(err)}`,
            );
          }
        }

        const record: BoxRecord = {
          id,
          name,
          provider: providerName,
          // `container` carries the sandbox id with a `cloud:` prefix —
          // unique within state, never collides with a real docker
          // container, and grepping for `agentbox-cloud-*` (the old
          // synthetic value) finds nothing now. `image` mirrors the
          // resolved cloud image so `BoxRecord.image: string` stays
          // required without docker-internal readers seeing `undefined`.
          container: `cloud:${handle.sandboxId}`,
          image,
          workspacePath: req.workspacePath,
          projectRoot: req.projectRoot,
          ...(req.checkpointScope ? { checkpointScope: req.checkpointScope } : {}),
          projectIndex,
          // Persist the selection: resume re-reconciles credentials on every
          // start and needs to know which agents this box is for, or it would
          // re-acquire the others and undo the isolation.
          ...(req.agents ? { agents: req.agents } : {}),
          ...(req.borrowCredentials && req.borrowCredentials.length > 0
            ? { borrowedCredentials: [...req.borrowCredentials] }
            : {}),
          ...(namedAccountAgents(req.accounts).length > 0
            ? {
                accounts: Object.fromEntries(
                  namedAccountAgents(req.accounts).map((a) => [a, req.accounts![a]!]),
                ),
              }
            : {}),
          ...(req.llmProxy ? { llmProxy: req.llmProxy } : {}),
          // What the host-relay registration above was keyed by, so every
          // re-registration (start, resume, rehydrate) sends the same repo.
          ...(registeredOriginUrl ? { originUrl: registeredOriginUrl } : {}),
          ...registered,
          ...(req.projectId ? { projectId: req.projectId } : {}),
          ...(seededWorktrees && seededWorktrees.length > 0
            ? { gitWorktrees: seededWorktrees }
            : {}),
          relayToken,
          withPlaywright: req.withPlaywright,
          withEnv: req.withEnv,
          autoApproveHostActions: autoApproveHostActions ? true : undefined,
          autoApproveSafeHostActions: autoApproveSafeHostActions === false ? false : undefined,
          ...(req.skills ? { skills: req.skills } : {}),
          ...(req.mcp ? { mcp: req.mcp } : {}),
          ...(req.tenant ? { tenant: req.tenant } : {}),
          ...ownerStampOf(req),
          persistent: persistent ? true : undefined,
          carry: carrySummary,
          portlessAlias: portlessAliasName,
          portlessUrl: portlessUrlResolved,
          portlessVncAlias: portlessVncAliasName,
          portlessVncUrl: portlessVncUrlResolved,
          vncEnabled,
          vncPassword,
          vncContainerPort: vncEnabled ? CLOUD_VNC_PORT : undefined,
          resourceLimits: req.limits
            ? {
                memoryBytes: req.limits.memoryBytes ?? undefined,
                cpus: req.limits.cpus ?? undefined,
                pidsLimit: req.limits.pidsLimit ?? undefined,
                disk: req.limits.disk ?? undefined,
              }
            : undefined,
          cloud: {
            backend: backend.name,
            sandboxId: handle.sandboxId,
            image,
            webPort: wp,
            previewUrls: ((): Record<number, string> | undefined => {
              const m: Record<number, string> = { ...servicePreviews };
              if (webPreview) m[wp] = webPreview.url;
              return Object.keys(m).length > 0 ? m : undefined;
            })(),
            relayPreviewUrl: relayPreview?.url,
            relayPreviewToken: relayPreview?.token,
            bridgeToken,
            snapshotRef: resolvedCheckpointRef,
            lastState: 'running',
            sessionTimeoutMs: appliedTimeoutMs,
            sessionDeadlineEpochMs:
              appliedTimeoutMs != null && appliedTimeoutMs > 0
                ? Date.now() + appliedTimeoutMs
                : undefined,
            // The host stands in for an inactivity-model provider's idle timer
            // (see cloud-keepalive), so it needs the window this box was given.
            // Unknown window: leave it out, so the keepalive falls back to its own
            // default rather than reading 0 as "never idle-pause".
            ...(backend.timeoutModel === 'inactivity' && appliedTimeoutMs != null
              ? { idleStopMs: appliedTimeoutMs }
              : {}),
            // Real resources the backend reported (Hetzner: the plan's actual
            // cores/memory/disk). Absent → readers fall back to defaultResources.
            resources: handle.resources,
            // Public VM IP (direct-SSH backends), so the resume re-registration
            // and a PC's `hub adopt` can rebuild the SSH target without an API call.
            publicHost: handle.publicHost,
            // Inbound-access policy the backend applied to the per-box firewall
            // (VPS providers). Persisted so drift re-syncs preserve the whitelist.
            inbound: handle.inbound,
            // Daytona sandbox class, read back from the class of the snapshot the
            // box actually booted from (not from config, which can disagree).
            // pause() branches on it: a VM pauses, a container archives.
            sandboxClass: handle.sandboxClass,
            // The size this box was ASKED for and the location it LANDED in
            // (a capacity failover can move it), so a clone gets the same box
            // rather than the provider default.
            ...(size ? { size } : {}),
            ...((handle.location ?? location) ? { location: handle.location ?? location } : {}),
            ...(handle.landedLocation ? { landedLocation: handle.landedLocation } : {}),
            ...(handle.landedSize ? { landedSize: handle.landedSize } : {}),
            // Only host-seeded boxes share a fork base with the host, so only
            // they can be resynced back to the host tip on session start (7.5).
            // inBoxClone / plane boxes clone from a leased URL — left unset.
            hostSeeded: inBoxClone ? undefined : true,
            workspaceBranch: branch,
            topology: resolveSyncTopology(backend.name, req.controlPlaneUrl),
            controlPlaneUrl: req.controlPlaneUrl,
            gitPushMode: req.gitPushMode,
            hubGitAuth: req.hubGitAuth,
          },
          createdAt: new Date().toISOString(),
        };
        // Past this point the box is registered: a later cancel destroys it as
        // a box (the cancel route does), not as a half-built sandbox.
        req.signal?.removeEventListener('abort', onAbort);
        if (req.signal?.aborted) throw cancelled();
        await recordBox(record);
        return { record, imageBuilt: false, resync };
      } catch (err) {
        req.signal?.removeEventListener('abort', onAbort);
        // Best-effort teardown of the half-provisioned sandbox so a failed
        // create doesn't leave the user paying for an inert box.
        if (aborting) {
          await aborting;
        } else {
          try {
            await backend.destroy(handle);
          } catch {
            // The user is going to see the original error; suppressing this
            // secondary failure keeps the message clean.
          }
        }
        await rm(repoClonesDir(id), { recursive: true, force: true }).catch(() => {});
        // A step that failed because the cancel destroyed its sandbox reports the cancel.
        if (req.signal?.aborted) throw cancelled();
        throw err;
      }
    },

    async start(box: BoxRecord): Promise<BoxRecord> {
      const h = handleFor(box);
      await backend.start(h);
      return reEnsureCloudBox(box, h);
    },

    async reconnect(box: BoxRecord): Promise<BoxRecord> {
      // Re-establish host connectivity WITHOUT a power-cycle when the sandbox is
      // already up: `reEnsureCloudBox` re-resolves preview URLs, re-opens the
      // Hetzner tunnel (lazily, on its first `previewUrl`), re-registers
      // portless + the relay poller, and relaunches the in-box daemons. If the
      // box is actually paused/stopped, fall back to the power-cycling paths.
      const h = handleFor(box);
      const state = await probe(box);
      if (state === 'running') return reEnsureCloudBox(box, h);
      if (state === 'paused') {
        await backend.resume(h);
        return reEnsureCloudBox(box, h);
      }
      if (state === 'stopped') {
        await backend.start(h);
        return reEnsureCloudBox(box, h);
      }
      throw new Error(
        `cannot recover ${box.name}: sandbox ${box.cloud?.sandboxId ?? box.id} is ${state}`,
      );
    },

    async repairReachability(box: BoxRecord): Promise<{ changed: boolean; detail?: string }> {
      // Delegate to the backend (only Hetzner self-heals its firewall); other
      // backends have no host transport to repair.
      return (await backend.repairReachability?.(handleFor(box))) ?? { changed: false };
    },

    async setInbound(
      box: BoxRecord,
      spec: string,
      onLog?: (line: string) => void,
    ): Promise<InboundPolicy> {
      if (!backend.setInbound) {
        throw new UserFacingError(
          `inbound access control isn't supported for provider '${providerName}' — it has no per-box firewall (only hetzner / digitalocean do).`,
        );
      }
      const policy = parseInboundSpec(spec);
      const { sources } = await backend.setInbound(handleFor(box), policy);
      onLog?.(`${describeInbound(policy)} -> ${sources.join(', ')}`);
      // Persist so a later drift re-sync merges the whitelist, and `--show` /
      // `connect` report the box's current exposure. `handleFor` already
      // asserted a sandboxId, so `box.cloud` is present here.
      const cloud = box.cloud;
      if (cloud) await recordBox({ ...box, cloud: { ...cloud, inbound: policy } });
      return policy;
    },

    async enableDirectGit(
      box: BoxRecord,
      entries: ResolvedCarryEntry[],
      opts?: { hostRepo?: string; onLog?: (line: string) => void },
    ): Promise<void> {
      const onLog = opts?.onLog;
      const handle = handleFor(box);
      const ctx = makeSyncContext({
        boxName: box.name,
        boxId: box.id,
        provider: 'cloud',
        hostWorkspace: box.workspacePath,
        boxWorkspace: CLOUD_WORKSPACE_DIR,
        onLog,
      });
      // 1. Upload the host-resolved credential files + the git-direct-mode marker.
      await makeCloudSync(backend, handle).applyCarry(ctx, entries);
      // 2. Wire the box's git config (credential.helper / url.insteadOf for
      // token; core.sshCommand + guarded signing for ssh) — same as create.
      await seedGitCredentials(backend, handle, { hostRepo: opts?.hostRepo, onLog });
      // 3. Flip the runtime flag in /etc/agentbox/box.env so future login shells
      // (and the next agent session) push direct. Idempotent — the box env file
      // is 0644 and AGENTBOX_GIT_DIRECT is a non-secret routing flag.
      const flip =
        'if ! sudo -n grep -q "^AGENTBOX_GIT_DIRECT=" /etc/agentbox/box.env 2>/dev/null; then ' +
        'echo AGENTBOX_GIT_DIRECT=1 | sudo -n tee -a /etc/agentbox/box.env >/dev/null; fi';
      const r = await backend.exec(handle, bashScript(flip));
      if (r.exitCode !== 0) {
        throw new Error(
          `enableDirectGit: failed to set AGENTBOX_GIT_DIRECT in box env: ${r.stderr || r.stdout || `exit ${String(r.exitCode)}`}`,
        );
      }
      // 4. Persist so a resume re-kick re-threads AGENTBOX_GIT_DIRECT (else the
      // next resume rewrites box.env from the stale mode and drops it).
      const cloud = box.cloud;
      if (cloud) await recordBox({ ...box, cloud: { ...cloud, gitPushMode: 'direct' } });
    },

    async pause(box: BoxRecord): Promise<void> {
      await pauseWithPollerStopped(box, () => backend.pause(handleFor(box)));
    },

    async resume(box: BoxRecord): Promise<void> {
      const h = handleFor(box);
      await backend.resume(h);
      // A resumed sandbox boots fresh — ctl/bridge (-> the agentbox.yaml
      // tasks/services), VNC and dockerd are gone. Re-ensure everything
      // `start()` does so non-attach resume paths (`agentbox unpause`/`url`/
      // `checkpoint`/dashboard) don't strand a box with dead daemons. The
      // returned record is persisted inside `reEnsureCloudBox` (recordBox).
      await reEnsureCloudBox(box, h);
    },

    async stop(box: BoxRecord): Promise<void> {
      const h = handleFor(box);
      // On e2b, stop IS pause, so it needs the same poller handling. What it
      // records is what the backend reads after it, as `agentbox ls --live`
      // shows: `stopped`, or `paused` where a stop is a pause (e2b; hetzner,
      // which reports a powered-off server as paused).
      await pauseWithPollerStopped(
        box,
        () => backend.stop(h),
        async () =>
          (await backend.state(h).catch(() => 'stopped')) === 'paused' ? 'paused' : 'stopped',
      );
    },

    async destroy(box: BoxRecord): Promise<void> {
      try {
        await backend.destroy(handleFor(box));
      } catch (err) {
        // Surface but don't block state cleanup — a "missing" sandbox should
        // still let `agentbox destroy` drop the local record.
        const msg = err instanceof Error ? err.message : String(err);
        if (!/not.?found|missing/i.test(msg)) throw err;
      }
      // Best-effort: drop the host Portless aliases (web + vnc) so neither
      // `<box>.localhost` nor `vnc-<box>.localhost` keeps pointing at a dead
      // ssh -L. The in-VPS portless dies with the VPS.
      if (box.portlessAlias) {
        try {
          await portlessUnalias(box.portlessAlias);
        } catch {
          // portlessUnalias swallows already; paranoid catch in case.
        }
      }
      if (box.portlessVncAlias) {
        try {
          await portlessUnalias(box.portlessVncAlias);
        } catch {
          // best-effort
        }
      }
      // Best-effort: stop the host poller and drop the registration.
      try {
        await forgetBoxFromRelay(box.id);
      } catch {
        // forgetBoxFromRelay already swallows; this catch is paranoid.
      }
      // The host clones of repos this machine had no checkout of, unless one
      // holds commits that exist nowhere else (a `--host-only` push lands there).
      const kept = await removeRepoClones(box.id).catch(() => null);
      if (kept) process.stderr.write(`agentbox: ${kept}\n`);
      await removeBoxRecord(box.id);
    },

    async probeState(box: BoxRecord): Promise<BoxRuntimeState> {
      return probe(box);
    },

    async inspect(box: BoxRecord): Promise<InspectedBox> {
      const state = await probe(box);
      const webPort = box.cloud?.webPort ?? backend.webProxyPort ?? CLOUD_WEB_PROXY_PORT;
      // Prefer the stable Portless URL for the `web` endpoint when one was
      // registered — matches Docker's endpoint shape (sandbox-docker/src/
      // endpoints.ts:108-117) so `<name>.localhost` shows up uniformly in
      // `agentbox list` / `inspect`. Falls back to the ephemeral preview URL
      // when Portless wasn't enabled or didn't take.
      const cachedWebUrl = box.cloud?.previewUrls?.[webPort];
      const webUrl =
        livePortlessUrl(
          box.portlessAlias,
          box.portlessAlias !== undefined ? await livePortlessMode() : null,
        ) ?? cachedWebUrl;
      // Surface each per-service preview URL alongside the main WebProxy.
      // Naming is `service-<port>` because we don't track the YAML name
      // -> port map on the record (avoids extra wire shape just for
      // display).
      const endpoints: Array<{
        kind: 'web';
        name: string;
        containerPort: number;
        url: string;
        reachable: boolean;
      }> = [];
      if (webUrl) {
        endpoints.push({
          kind: 'web',
          name: 'web',
          containerPort: webPort,
          url: webUrl,
          reachable: true,
        });
      }
      for (const [portStr, url] of Object.entries(box.cloud?.previewUrls ?? {})) {
        const port = Number.parseInt(portStr, 10);
        if (!Number.isFinite(port) || port === webPort) continue;
        endpoints.push({
          kind: 'web',
          name: `service-${String(port)}`,
          containerPort: port,
          url,
          reachable: true,
        });
      }
      return {
        record: box,
        state,
        endpoints: {
          domain: webUrl ? new URL(webUrl).host : '',
          domainIsOrb: false,
          endpoints,
        },
        raw: undefined,
      };
    },

    async exec(box: BoxRecord, argv: string[], opts?: ExecOptions): Promise<ExecResult> {
      const r = await backend.exec(handleFor(box), quoteShellArgv(argv), {
        cwd: opts?.cwd,
        env: opts?.env,
        user: opts?.user,
      });
      return { exitCode: r.exitCode, stdout: r.stdout, stderr: r.stderr };
    },

    async buildAttach(
      box: BoxRecord,
      kind: AttachKind,
      opts?: BuildAttachOptions,
    ): Promise<AttachSpec> {
      if (!backend.attachArgv) {
        throw new Error(
          `cloud backend '${backend.name}' does not implement attachArgv — interactive attach not supported`,
        );
      }
      const handle = handleFor(box);
      const baseArgv = await backend.attachArgv(handle);
      const inner = wrapAttachAsUser(renderInnerCommand(kind, opts), backend.attachRunAs?.(handle));
      // -t forces TTY allocation on the remote side (the SSH default of
      // skipping TTY when a command is provided would break tmux + readline).
      // A `detached` build only creates the session (no `exec tmux attach`), so
      // it runs as a plain non-interactive exec — no TTY needed.
      // Backends whose transport withholds a TTY from an exec session (daytona's
      // SSH gateway) can't take the command as an argument at all: without a
      // terminal `tmux attach` exits on the spot, the wrapper reads that as the
      // box dropping, and it reconnects straight back into the same failure.
      // Connect to a bare login shell — which DOES get a terminal — and hand the
      // command over on stdin. Detached builds and `logs` genuinely want a
      // non-interactive exec, so they keep passing the command.
      const viaStdin = backend.attachExecLacksTty === true && !opts?.detached && kind !== 'logs';
      // The command is far too big and too quote-heavy to type at an interactive
      // prompt — the shell's line editor mangles it and lands on a `>`
      // continuation. So stage it as a script first (a plain exec, which needs no
      // TTY and is not affected by any of this) and type one short line to run it.
      const scriptPath = viaStdin ? attachScriptPath(opts?.sessionName ?? kind) : '';
      if (viaStdin) {
        const b64 = Buffer.from(inner, 'utf8').toString('base64');
        await backend.exec(
          handle,
          `printf %s '${b64}' | base64 -d > ${scriptPath} && chmod 700 ${scriptPath}`,
        );
      }
      const argv = opts?.detached
        ? [...baseArgv.slice(1), inner]
        : viaStdin
          ? [...baseArgv.slice(1)]
          : [...baseArgv.slice(1), '-t', inner];
      // Keep argv[0] = the program name (ssh) so callers can split.
      const fullArgv = [baseArgv[0]!, ...argv];
      const cleanup = backend.revokeAttachToken
        ? async (): Promise<void> => {
            await backend.revokeAttachToken!(handle, baseArgv);
          }
        : undefined;
      return {
        argv: fullArgv,
        // `exec` so the script replaces the login shell: the user never lands
        // back on a prompt when they detach from tmux.
        ...(viaStdin ? { initialInput: `exec bash ${scriptPath}\n` } : {}),
        cleanup,
      };
    },

    async uploadPath(
      box: BoxRecord,
      hostSrcs: string[],
      boxDst: string,
      exclude?: string[],
    ): Promise<{ finalPath: string }> {
      return uploadToCloudBox(backend, handleFor(box), hostSrcs, boxDst, exclude);
    },

    async downloadPath(
      box: BoxRecord,
      boxSrcs: string[],
      hostDst: string,
      exclude?: string[],
    ): Promise<{ finalPath: string }> {
      return downloadFromCloudBox(backend, handleFor(box), boxSrcs, hostDst, exclude);
    },

    async downloadDirContents(
      box: BoxRecord,
      boxSrc: string,
      hostDst: string,
    ): Promise<{ finalPath: string }> {
      return pullCloudDirContents(backend, handleFor(box), boxSrc, hostDst);
    },

    async resolveUrl(
      box: BoxRecord,
      opts?: { loopback?: boolean; kind?: 'web' | 'vnc'; ttl?: number },
    ): Promise<string> {
      const h = handleFor(box);
      const kind = opts?.kind ?? 'web';
      // Prefer the stable Portless URL when one was registered (Hetzner gets
      // both; Daytona naturally skips since previewUrl is non-loopback). The
      // `--loopback` flag forces the raw signed/loopback path instead.
      // Only while a host proxy serves the alias — it outlives the proxy, and
      // the loopback forward / preview URL below works without one.
      const alias = kind === 'web' ? box.portlessAlias : box.portlessVncAlias;
      // VNC port is fixed by Dockerfile.box (websockify serves noVNC on :6080).
      const port =
        kind === 'vnc'
          ? CLOUD_VNC_PORT
          : (box.cloud?.webPort ?? backend.webProxyPort ?? CLOUD_WEB_PROXY_PORT);
      // Asked of the live proxy rather than read off the record, whose URL names
      // the proxy mode at the time it was written.
      if (!opts?.loopback && alias !== undefined) {
        // Re-alias onto the current forward: an SSH `-L` port is fresh per start.
        const url = await routedPortlessUrl(alias, await ensurePortlessForUrl(), {
          port: async () => parseLoopbackPort((await backend.previewUrl(h, port)).url),
        });
        if (url !== undefined) return url;
      }
      // Always re-resolve through the SDK — cached URLs on the record may be
      // from a previous start whose token has rotated. Prefer signed URLs
      // because the user is about to hand the URL to a browser (no way to
      // attach an `x-daytona-preview-token` header from a click).
      if (backend.signedPreviewUrl) {
        const ttl = opts?.ttl ?? DEFAULT_SIGNED_URL_TTL_SECONDS;
        try {
          const signed = await backend.signedPreviewUrl(h, port, ttl);
          return signed.url;
        } catch (err) {
          // Web fallback: some backends (Vercel) can't expose the privileged
          // WebProxy port (<1024), so resolving :80 throws "no route". Fall back
          // to the first exposed `expose:` service port so `agentbox url` still
          // reaches the app the user actually published. Daytona/Hetzner expose
          // :80 directly, so this branch never runs for them.
          if (kind === 'web') {
            const fallbackPort = await firstExposedServicePort(box);
            if (fallbackPort !== undefined && fallbackPort !== port) {
              const signed = await backend.signedPreviewUrl(h, fallbackPort, ttl);
              return signed.url;
            }
          }
          throw err;
        }
      }
      // No signed-URL primitive: fall back to the header-token URL, but fail
      // loudly so the caller sees this isn't usable in a browser as-is.
      const p = await backend.previewUrl(h, port);
      throw new Error(
        `cloud backend '${backend.name}' does not support signed preview URLs; ` +
          `the standard URL (${p.url}) requires a header token (e.g. x-daytona-preview-token: ${p.token ?? '<unset>'}) ` +
          `that browsers can't attach from a click. Use a programmatic client or wait for backend support.`,
      );
    },

    // Cloud checkpoint capability. Backends without `createSnapshot` get a
    // capability stub whose methods throw — the CLI's `agentbox checkpoint
    // create` then surfaces a clean "not supported" error rather than a
    // silent no-op.
    checkpoint: makeCloudCheckpoint(backend),

    sync(box: BoxRecord): ProviderSync {
      return makeCloudSync(backend, handleFor(box));
    },

    syncTransport(box: BoxRecord): SyncTransport {
      return createCloudSyncTransport({ backend, handle: handleFor(box) });
    },

    // Session-start live-box resync (Phase 7.5): merge the host's current state
    // back into the box, box-wins on conflict. Gated on `hostSeeded` so
    // inBoxClone / plane boxes (no host fork base) are left untouched. The
    // repos are the box's recorded ones: a clone added to the host folder later
    // is not part of the box. A record from before cloud boxes listed their
    // repos re-derives the layout host-side, as it always did.
    async resyncWorkspace(box: BoxRecord, onLog?: (line: string) => void): Promise<ResyncResult> {
      if (box.cloud?.hostSeeded !== true) return { repos: [], hadConflicts: false };
      // A recorded clone removed from the host since has nothing to resync from.
      const worktrees =
        box.gitWorktrees && box.gitWorktrees.length > 0
          ? box.gitWorktrees.filter((w) => w.hostMainRepo && existsSync(w.hostMainRepo))
          : await detectedCloudWorktrees(box);
      if (worktrees.length === 0) return { repos: [], hadConflicts: false };
      const ctx = makeSyncContext({
        boxName: box.name,
        boxId: box.id,
        provider: 'cloud',
        hostWorkspace: box.workspacePath,
        boxWorkspace: CLOUD_WORKSPACE_DIR,
        onLog,
      });
      return makeCloudSync(backend, handleFor(box)).resyncWorkspace(ctx, worktrees);
    },

    // Extract the box's agent login(s) back to the host (~/.agentbox) so the
    // next box inherits the login. Lives on the base cloud provider (not inside
    // `checkpoint.create`) so it works even for providers that override the
    // whole `checkpoint` capability (vercel). The CLI calls this on
    // `checkpoint create --set-default`, while the box is guaranteed running.
    async extractAgentCredentials(box: BoxRecord): Promise<string[]> {
      if (!box.cloud?.sandboxId) return [];
      // Delegate to the co-located facade — the same op as a peer method.
      // `extractCredentials` ignores the ctx (box→host capture uses backend +
      // handle), but the ProviderSync signature takes one.
      const ctx = makeSyncContext({
        boxName: box.name,
        boxId: box.id,
        provider: 'cloud',
        hostWorkspace: box.workspacePath,
      });
      // A box's named-account agents are skipped: their login is not the default's.
      return makeCloudSync(backend, handleFor(box), {
        ...(box.accounts ? { accounts: box.accounts } : {}),
      }).extractCredentials(ctx);
    },

    // stats is provider-optional; cloud backends without a metrics API just
    // omit it. Backends that have one can decorate the returned provider.
  };
}

/** Reserved cloud ports that are never a user-facing web service. */
const RESERVED_CLOUD_PORTS = new Set<number>([CLOUD_WEB_PROXY_PORT, CLOUD_VNC_PORT, 8788]);

/**
 * The lowest exposed `expose:` service port for a box, used as the web URL
 * fallback when the WebProxy port itself can't be exposed (Vercel). Prefers the
 * box record's `previewUrls` map (only ports that actually got a preview URL
 * land there), then falls back to re-reading `agentbox.yaml`. Returns undefined
 * when the box exposes no non-reserved service port.
 */
async function firstExposedServicePort(box: BoxRecord): Promise<number | undefined> {
  // The box's own WebProxy port (e.g. Vercel's 8080) is reserved too — it's the
  // web aggregator, not a user service port.
  const reserved = (p: number): boolean => RESERVED_CLOUD_PORTS.has(p) || p === box.cloud?.webPort;
  const fromRecord = Object.keys(box.cloud?.previewUrls ?? {})
    .map(Number)
    .filter((p) => Number.isInteger(p) && !reserved(p));
  if (fromRecord.length > 0) return Math.min(...fromRecord);
  try {
    const fromYaml = (await readExposedServicePorts(box.workspacePath)).filter((p) => !reserved(p));
    if (fromYaml.length > 0) return Math.min(...fromYaml);
  } catch {
    // workspace path missing / yaml unreadable — no fallback available
  }
  return undefined;
}

/**
 * Build the `Provider.checkpoint` capability for a cloud backend.
 *
 * - `create(box, name)` captures the live sandbox via `backend.createSnapshot`
 *   and persists a thin manifest on the host (`~/.agentbox/cloud-checkpoints/…`).
 * - `list(projectRoot)` reads the on-disk manifest store.
 * - `remove(projectRoot, ref)` deletes the Daytona snapshot best-effort and
 *   removes the local manifest unconditionally so a remote-only failure
 *   doesn't leave the user with a dead pointer.
 */
function makeCloudCheckpoint(backend: CloudBackend): ProviderCheckpoint {
  return {
    async create(box: BoxRecord, name: string) {
      if (!backend.createSnapshot) {
        throw new RefusalError(
          `cloud backend '${backend.name}' doesn't support snapshots — \`agentbox checkpoint\` unavailable`,
        );
      }
      const scope = checkpointScopeOf(box);
      if (!scope) {
        throw new RefusalError(
          `cloud checkpoint requires the box to have a project root (run \`agentbox checkpoint\` from inside the project)`,
        );
      }
      if (!box.cloud?.sandboxId) {
        throw new Error(`cloud box ${box.name} has no sandboxId — record is malformed`);
      }
      const snapshotName = cloudSnapshotName(scope, name);
      await backend.createSnapshot({ sandboxId: box.cloud.sandboxId }, snapshotName);
      const info = await writeCloudCheckpointManifest(scope, backend.name, name, {
        snapshotName,
        sourceBoxId: box.id,
        sourceBoxName: box.name,
        baseProvider: backend.name,
        baseFingerprint: currentCloudBaseFingerprint(backend.name),
        cliVersion: readCliStamp().cliVersion,
        // Advisory: lets a restore into a box built for a different agent say
        // so. Absent on boxes created before per-agent selection.
        ...(box.agents ? { agents: box.agents } : {}),
      });
      return { ref: info.name };
    },
    async list(projectRoot: string) {
      const entries = await listCloudCheckpoints(projectRoot, backend.name);
      return entries.map((e) => ({ ref: e.name, createdAt: e.manifest.createdAt }));
    },
    async remove(projectRoot: string, ref: string) {
      const entry = await resolveCloudCheckpoint(projectRoot, backend.name, ref);
      if (!entry) return;
      if (backend.deleteSnapshot) {
        try {
          await backend.deleteSnapshot(entry.manifest.snapshotName);
        } catch {
          // Best-effort: even if the remote delete fails (network, perms,
          // or already-gone), drop the local manifest so the user isn't
          // stuck with a pointer to nothing. They can clean up the orphan
          // snapshot from the Daytona dashboard.
        }
      }
      await removeCloudCheckpointDir(projectRoot, backend.name, ref);
    },
  };
}

/**
 * Build the inner shell command tmux runs inside the cloud sandbox for an
 * attach. The string is later embedded in `ssh ... -t '<cmd>'`, so it must
 * be a single shell-safe phrase (the SSH client passes it to the remote
 * `sshd` which feeds it to the user's login shell).
 *
 * Three-stage: ensure the session exists (idempotent), apply the same
 * tmux configuration the docker provider uses (prefix remap, extended-keys,
 * `status off` to hide the inner status bar so it doesn't double up with
 * the wrapped-pty footer — see {@link buildTmuxConfigShellSnippet}), then
 * `exec tmux attach`. We can't use `tmux new-session -A` here because it
 * would attach before the `set` commands run; `has-session || new-session -d`
 * keeps the session detached long enough to configure it. `-c /workspace`
 * starts the session in the box's workspace dir so claude/codex/opencode
 * see /workspace as their cwd (otherwise tmux inherits the SSH login
 * shell's $HOME and the agents prompt for workspace-trust).
 *
 * The command is prefixed with the shared {@link TERM_FALLBACK_SNIPPET} (same
 * guard the docker provider applies): hetzner/daytona forward the host TERM
 * over `ssh -t`, and vercel/e2b forward it via their attach builders, so a
 * host TERM the box's terminfo doesn't carry (e.g. xterm-ghostty on Ubuntu)
 * would otherwise make `tmux attach` exit immediately ("missing or unsuitable
 * terminal"). The guard downgrades the unknown case to xterm-256color before
 * tmux runs, and is a no-op (`infocmp` missing → also downgrades) when the box
 * lacks `infocmp`, so it never regresses the providers that hardcoded TERM.
 */
/**
 * The host TERM to forward into a cloud box, sanitized to a safe terminfo
 * name. A terminal name is `[A-Za-z0-9][A-Za-z0-9._+-]*`; anything else (a
 * space, a shell metacharacter) is rejected to `xterm-256color` because the
 * vercel provider interpolates this into a `bash -lc` prelude — an unquoted,
 * attacker-shaped TERM could otherwise split the export or inject a command.
 * The box's terminfo is the real filter anyway: renderInnerCommand's guard
 * downgrades any forwarded TERM the box doesn't actually carry.
 */
export function hostTermForCloud(): string {
  const t = process.env['TERM'];
  return t && /^[A-Za-z0-9][A-Za-z0-9._+-]*$/.test(t) ? t : 'xterm-256color';
}

/**
 * Where the attach command is staged in the box for `attachExecLacksTty`
 * backends. Per session name, so concurrent attaches to different agents don't
 * overwrite each other; re-attaching the same session just rewrites the file.
 */
export function attachScriptPath(sessionName: string): string {
  const safe = sessionName.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 40) || 'attach';
  return `/tmp/agentbox-attach-${safe}.sh`;
}

/**
 * Drop an attach's inner command to the box user, for backends whose session
 * lands as root (see `CloudBackend.attachRunAs`). Wrapping the WHOLE inner
 * command — not just the agent — is deliberate: it puts the tmux *server* on
 * the box user's socket, so the session, its panes and the in-box ctl client
 * all share one identity. Wrapping only the launch command would leave a root
 * tmux server owning a vscode agent, which is how the ctl socket (0660, in a
 * user-owned dir) becomes unreachable.
 *
 * `-n` fails loudly rather than hanging on a password prompt; `-H` sets HOME,
 * which is the entire point — the credentials live in the box user's home.
 */
export function wrapAttachAsUser(inner: string, user: string | undefined): string {
  if (!user) return inner;
  // Guarded: a session that already IS the user must not sudo to itself. A
  // record that lost its class (a box adopted from the hub) reads as one that
  // lands as root, and a container's sudoers refuses "vscode as vscode". The
  // inner command rides as `$0` so it is quoted exactly once.
  const u = shellSingle(user);
  const guard =
    `if [ "$(id -un)" = ${u} ]; then exec bash -lc "$0"; ` +
    `else exec sudo -n -u ${u} -H bash -lc "$0"; fi`;
  return `exec sh -c ${shellSingle(guard)} ${shellSingle(inner)}`;
}

export function renderInnerCommand(kind: AttachKind, opts?: BuildAttachOptions): string {
  const sessionName = opts?.sessionName ?? defaultSessionName(kind);
  const fallback = opts?.command ?? defaultCommand(kind, opts);
  if (kind === 'logs') {
    // logs always tails; tmux makes no sense here.
    return fallback;
  }
  if (opts?.noTmux) {
    return fallback;
  }
  const sessionQ = shellSingle(sessionName);
  const cwdQ = shellSingle(CLOUD_WORKSPACE_DIR);
  const fallbackQ = shellSingle(fallback);
  const configSnippet = buildTmuxConfigShellSnippet(sessionName);
  const lines = [
    `command -v tmux >/dev/null || { echo "tmux not installed in sandbox"; exit 127; }`,
    `tmux has-session -t ${sessionQ} 2>/dev/null || tmux new-session -d -c ${cwdQ} -s ${sessionQ} ${fallbackQ}`,
    configSnippet,
  ];
  // `detached`: create + configure the session but don't attach. Used to
  // pre-start a session with its full launch command before a new-tab attach
  // re-invokes `agentbox <agent> attach` (which carries no launch args).
  if (opts?.detached) return TERM_FALLBACK_SNIPPET + lines.join('; ');
  return TERM_FALLBACK_SNIPPET + [...lines, `exec tmux attach -t ${sessionQ}`].join('; ');
}

function defaultSessionName(kind: AttachKind): string {
  switch (kind) {
    case 'shell':
      return 'shell';
    case 'agent':
      return 'agent';
    case 'logs':
      return 'logs';
  }
}

function defaultCommand(kind: AttachKind, opts?: BuildAttachOptions): string {
  switch (kind) {
    case 'shell':
      return 'bash -l';
    case 'agent':
      // Caller didn't tell us which agent — fall back to a login shell;
      // claude/codex/opencode wrappers pass an explicit `command`.
      return 'bash -l';
    case 'logs': {
      if (!opts?.service) {
        return 'echo "no service specified — set BuildAttachOptions.service"';
      }
      // Prefer `agentbox-ctl logs` so the cloud follow stream matches the
      // docker format (timestamps + stream marker, ring-buffered tail). The
      // ctl daemon binds the unix socket regardless of how we exec in.
      const tail = opts.tail !== undefined ? String(opts.tail) : '200';
      const args = [`--tail ${shellSingle(tail)}`];
      if (opts.follow !== false) args.push('--follow');
      return `/usr/local/bin/agentbox-ctl logs ${shellSingle(opts.service)} ${args.join(' ')}`;
    }
  }
}

/** Wrap an arbitrary string in single quotes for embedding in a shell command. */
function shellSingle(s: string): string {
  return "'" + s.replace(/'/g, "'\\''") + "'";
}

/** Helper: returns a BoxResourceStats stub so callers needn't unwrap optional. */
export function emptyCloudStats(provider: string): BoxResourceStats {
  return {
    source: provider,
    live: false,
    cpuPercent: null,
    memUsedBytes: null,
    memLimitBytes: null,
    memPercent: null,
    pids: null,
    diskUsedBytes: null,
    snapshotDiskBytes: null,
    checkpointVolumeBytes: null,
    netRxBytes: null,
    netTxBytes: null,
    blockReadBytes: null,
    blockWriteBytes: null,
    limits: { memoryBytes: null, cpus: null, pidsLimit: null, disk: null },
    warnings: [],
  };
}

/**
 * A sandbox network allowlist (vercel's `networkPolicy`) must let the box reach
 * the hub's LLM proxy, or a `forward` box could reach nothing that matters.
 * Unset / `allow-all` already does; `deny-all` is left as asked (the box was
 * meant to be offline). Exported for tests.
 */
export function withLlmProxyHost(
  policy: string | undefined,
  llmProxy: LlmProxyRecord | undefined,
): string | undefined {
  if (!policy || !llmProxy || policy === 'allow-all' || policy === 'deny-all') return policy;
  const host = llmProxy.upstream.slice(0, llmProxy.upstream.lastIndexOf(':'));
  const entries = policy.split(',').map((s) => s.trim());
  return entries.includes(host) ? policy : [...entries, host].join(',');
}
