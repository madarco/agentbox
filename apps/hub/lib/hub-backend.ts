import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { chmod, mkdir, readdir, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  CLOUD_PROVIDER_NAMES,
  defaultCheckpointConfigKey,
  findProjectRoot,
  hashProjectPath,
  isHubRoutableProvider,
  isProviderKind,
  listProjectsConfigured,
  loadEffectiveConfig,
  resolveBoxSize,
  pruneOrphanProjectConfigs,
  recordProjectLastUsed,
  registerProject,
  removeCarryGrant,
  writeCarryGrant,
  resolveDefaultCheckpoint,
  setConfigValue,
  unregisterProject,
  parseProviderSpec,
  sanitizeMnemonic,
  unsetConfigValue,
  type ProviderKind,
} from '@agentbox/config';
import {
  IDENTITY_RULE_SET,
  LEGACY_AGENT_STATUS_KEYS,
  normalizeAgentStatus,
  normalizeLastAgent,
  isRefusalError,
  persistentRefusal,
  resolveCreatePersistent,
  type BoxRecord,
  type CloudSandboxSummary,
  type ExecResult,
  type LlmProxyRecord,
  type PromptAnswer,
  type Provider,
  registrationFromRecord,
  providerWarning,
  findAccount,
} from '@agentbox/core';
import type { BoxStatus as CtlBoxStatus, StatusReply } from '@agentbox/ctl';
import { createBoxFactSeams } from './backend/box-facts';
import { createBoxPrLookup } from './backend/box-prs';
import { createJobTiming, queueJobTiming } from './backend/job-timing';
import { createLiveStatus } from './backend/live-status';
import { createGithubPrSync } from '../app/(workspaces)/lib/github-prs';
import { createManagerBackend } from '../app/(workspaces)/lib/managers';
import { createTimelineBackend, withBoxTimeline } from '../app/(workspaces)/lib/timeline';
import { installActivityBoxContext, withBoxActivity } from './backend/activity';
import { createWorkspaceBackend } from '../app/(workspaces)/lib/workspaces';
import { lifecycleHistoryFlush } from './backend/history-flush';
import { refreshUsageAfterFlush } from './backend/usage-stats';
import { createCheckoutBackend } from './backend/checkouts';
import { createRepoCheckpoints } from './backend/checkpoints';
import { createHostSessionsBackend } from './backend/history-host';
import { addBoxAgent } from './backend/box-agents';
import { isSwitchingAccount, switchBoxAccount, withRecordAccounts } from './backend/account-switch';
import { captureBoxLogin, writeBoxLogin } from './backend/box-login';
import { restartBoxAgent } from './backend/agent-restart';
import { createSkillsBackend } from './backend/skills-backend';
import { createPcSkillsBackend } from './backend/skills-pc';
import { pcSkillsDeps } from './backend/skills-pc-wiring';
import type { BackendDeps } from './backend/deps';
import {
  configureBoxPushStat,
  deleteJob,
  enqueuePrepareJob,
  enqueueQueueJob,
  FsCustodyStore,
  hashRpcParams,
  isValidBoxStatus,
  listWorkspaces as listWorkspaceRecords,
  loadQueue,
  queueLogPath,
  readCurrentBranch,
  readJob,
  registrationAgents,
  registrationToBoxRecord,
  writeQueueLoginCode,
  type BoxRegistration,
  type CustodyStore,
  type PendingApproval,
  type QueueAgentKind,
  type QueueJob,
  type QueueJobCreateOpts,
  type RelayServerHandle,
} from '@agentbox/relay';
import { collectAsker, answerMapAsker } from './prompts/askers.js';
import { runCreateGates } from './prompts/create-gates.js';
import { mergeRemoteProviders, withoutLocalDocker } from './boxes/provider-origin.js';
import { hydratePreparedFromCustody } from './prepared-hydrate.js';
import { fetchRemoteProviders, resolveRemoteHub } from './remote-hub.js';
import { isRuntimeProviderName, loadProviderModuleByName } from './provider-importers.js';
import type { BoxGitDeps } from '@agentbox/sandbox-core';
import {
  BOTS_DIR_REL,
  BOX_WORKSPACE,
  autoWriteSshConfig,
  boxGitCheckout,
  boxGitCurrentBranch,
  boxGitNewBranch,
  boxGitPull,
  boxGitPush,
  boxGitPushHost,
  boxLogsArgv,
  boxRestartService,
  boxRestartServices,
  boxServicesStatusRaw,
  boxSshDirForProvider,
  botWorkspaceRoot,
  clonePerBoxCarryRefusal,
  backupAgentState,
  detectGitRepos,
  ensureBackupGitignored,
  exportBoxWorkspace,
  findAgentSpec,
  existingBoxRefusal,
  linkLatest,
  listBots,
  prepareBackupDir,
  pruneBackups,
  resolveBackupTarget,
  resolveBotBundle,
  restoreScope,
  restoreWorkspaceDir,
  sourceBoxRunningRefusal,
  stageRestoreWorkspace,
  writeBackupManifest,
  readServiceUrlFields,
  serviceAgentForBox,
  resolvePerBoxCarry,
  serviceSignInUrl,
  mutateState,
  recordAgentAdded,
  readPreparedStateRaw,
  readState,
  recordBox,
  scratchBranchName,
  secretsEnvPath,
  setBoxDisplayName,
  syncAgentboxSshConfig,
  toFileRow,
  uploadWorkspaceToBox,
  diffFileManifests,
  listProviderDescriptors,
  resolveProviderDescriptor,
  readAccounts,
  readAccountSecret,
  resolveLlmProxyRecord,
  accountEnvPolicy,
  findBox as findBoxRecord,
  recordAccountSwitch,
  revertAccountSwitch,
  resolveAgentSpec,
  controlPlaneDeployPath,
  expandRemoteUrlAtEdge,
  type FileManifest,
} from '@agentbox/sandbox-core';
import { renderCloneIdentity } from './boxes/clone-render.js';
import { cloneCarryOpts } from './boxes/clone-carry';
import {
  baseFreshnessFromFingerprints,
  withSkillsFreshness,
  currentCloudBaseFingerprint,
  listAllCloudCheckpoints,
  listCloudBackendDirs,
  listCloudCheckpoints,
  openWebAppOnVncScreen,
  resolveCloudCheckpoint,
  type BaseStatus,
  type CloudCheckpointInfo,
  rewriteCloudAgentEnv,
} from '@agentbox/sandbox-cloud';
import {
  clearRelayNotice,
  createCheckpoint,
  ensureBoxBrowserShowingApp,
  generateRelayToken,
  listAllCheckpoints,
  listBoxes,
  listCheckpoints,
  mintHostInitiatedToken,
  pruneBoxes,
  readBoxStatus,
  registerBoxWithRelay,
  removeCheckpoint as removeDockerCheckpoint,
  resolveVncViewerUrl,
  setRelayNotice,
  type CheckpointInfo,
  type ListedBox,
} from '@agentbox/sandbox-docker';
import type {
  ActionResult,
  AgentStateResult,
  BoxLogAttachSpec,
  BoxOpResult,
  BranchList,
  BrowseDirResult,
  CheckpointCreateResult,
  CheckpointDefaultResult,
  CheckpointItemView,
  CheckpointListing,
  CheckpointProjectView,
  CheckpointRemoveResult,
  CloudOrphanView,
  CreateBoxInput,
  CreateBoxResult,
  CreatePreflightResult,
  CreateProjectInput,
  DirEntry,
  GitInfo,
  HubBackend,
  JobListItem,
  OpenInApp,
  OpenTargets,
  OpenTargetsReport,
  BoxWebUrlResult,
  PrepareCloneResult,
  BackupBoxResult,
  BotsResult,
  PrepareRestoreResult,
  ProjectResult,
  PruneView,
  RemoteDockerHostView,
  ServicesResult,
  UploadBoxResult,
  VncUrlResult,
} from './boxes/backend-types';
import { vncUnavailableReason } from './boxes/vnc-link';
import { hubProfile } from './auth-config';
import {
  accountsInfoOf,
  subscriptionsOf,
  cliPropagate,
  createAccountBackend,
  resolveCreateAccounts,
  setDefaultCheckpointRefusal,
} from './backend/accounts';
import { createLimitsSource } from './backend/account-limits';
import { createAccountLoginBackend } from './backend/account-login';
import { custodyIdentityFromRegistration } from './boxes/seed-slug';
import { createProjectCustodySlugs } from './backend/project-custody';
import { controlPlaneCreateRequest } from './boxes/control-plane-create';
import { createGitAccessBackend } from './backend/git-access';
import { createGitAccountLoginBackend } from './backend/git-account-login';
import { createGitAccountsBackend } from './backend/git-accounts';
import { createGitIdentity, createGitIdentityBackend } from './backend/git-identity';
import { createProjectDir } from './boxes/create-project';
import { isHubWorkerClone, registrationProjectKey } from './boxes/project-key';

/**
 * Canonical form of an agent set for dedupe comparison: sorted, deduped,
 * comma-joined. Absent and empty both collapse to `''` (the agentless base) so
 * a request that omits the field matches one that sends `[]`.
 */
function normalizeAgents(agents: readonly string[] | undefined): string {
  return [...new Set((agents ?? []).map((a) => a.trim()).filter((a) => a.length > 0))]
    .sort()
    .join(',');
}
import type {
  AgentStatusWire,
  BakeDiff,
  Approval,
  Box,
  BoxStatus,
  BoxTaskSummary,
  HubState,
  Project,
  ProviderOption,
  ProviderSizeCheck,
  User,
} from './boxes/types';

/*
 * Node-only host backend. This module imports the sandbox/relay toolchain and is
 * loaded ONLY by the custom server (server.ts, run via tsx). Next never imports
 * it — it reaches these methods through globalThis.__AGENTBOX_HUB_BACKEND — so
 * the docker/ssh/cloud-SDK graph never enters Next's bundle.
 */

const execFileAsync = promisify(execFile);

// Cosmetic rename-label cap — mirrors the CLI's --set-name cap and parseRenameBox.
const DISPLAY_NAME_MAX = 60;

// Provider resolution lives in ./provider-importers (shared with hub-worker and
// the relay's injected cloud-backend loader).

// Per-provider serialization of prepare-enqueue: `prepareProvider` reads the
// queue then enqueues, which isn't atomic across two concurrent POSTs (both could
// miss an existing job and queue duplicates). Chaining per provider makes the
// check+enqueue effectively atomic within this single-process backend — the
// second call waits, then finds the first's job and returns the same jobId.
const prepareEnqueueChain = new Map<string, Promise<unknown>>();

async function providerForBox(box: BoxRecord): Promise<Provider> {
  const name = box.provider ?? 'docker';
  const mod = await loadProviderModuleByName(name);
  if (mod.ensureCredentials) await mod.ensureCredentials();
  return mod.provider;
}

/** Per-box probe budget. A hung cloud SDK call must not stall the whole listing. */
const LIVE_PROBE_TIMEOUT_MS = 4000;

/** Resolve to the promise's value, or null if it doesn't settle within `ms`. */
function withProbeTimeout<T>(p: Promise<T>, ms: number): Promise<T | null> {
  return new Promise<T | null>((resolve) => {
    const t = setTimeout(() => resolve(null), ms);
    if (typeof t.unref === 'function') t.unref();
    p.then(
      (v) => {
        clearTimeout(t);
        resolve(v);
      },
      () => {
        clearTimeout(t);
        resolve(null);
      },
    );
  });
}

/**
 * Overwrite the optimistic `state` that `listBoxes()` hardcodes to `running` for
 * cloud boxes (it skips the SDK round-trip) with a real `provider.probeState()`.
 * The hub-side half of the CLI's old client `applyLiveCloudStates`: now that the
 * hub holds the provider credentials, `agentbox ls --live` asks the hub to probe
 * rather than doing it from the laptop. Docker boxes already carry a live
 * `docker inspect` state and are skipped. Mutates `listed` in place; a probe that
 * throws or times out leaves the persisted state as-is so the listing stays
 * responsive (expired creds, a wedged SDK call).
 */
async function applyLiveCloudStates(listed: ListedBox[]): Promise<void> {
  await Promise.all(
    listed.map(async (b) => {
      if (!b.provider || b.provider === 'docker') return;
      try {
        const provider = await providerForBox(b);
        const state = await withProbeTimeout(provider.probeState(b), LIVE_PROBE_TIMEOUT_MS);
        if (state !== null) b.state = state;
      } catch {
        // Leave b.state at the listBoxes literal — best-effort freshness.
      }
    }),
  );
}

// ── ListedBox → UI view model ──
// Project id = the config registry's canonical key (SHA-1/16 of the path), so
// registry-derived and box-derived projects share one id and `create` can
// resolve a projectId back to its registered path.
function projectRootOf(b: ListedBox): string {
  return b.projectRoot ?? b.workspacePath ?? b.id;
}

/**
 * Trim the internal status map down to what the API promises: state + session
 * title per agent.
 *
 * `updatedAt` / `sessionRunning` are deliberately not published — no client has
 * ever had them, and `plan` / `question` carry agent output that belongs to
 * `GET /boxes/{id}/agent`, not to a list row every UI polls.
 */
/**
 * The session title to label a box by: the first agent that set one, built-ins
 * in their historical claude > codex > opencode order and anything else after.
 *
 * Iterating rather than naming the three is what lets a fourth agent's title
 * become the box's label — the old chain would have fallen through to the raw
 * box name for it.
 */
function firstSessionTitle(b: ListedBox): string | undefined {
  const rank = (id: string): number => {
    const i = LEGACY_AGENT_STATUS_KEYS.indexOf(id);
    return i === -1 ? LEGACY_AGENT_STATUS_KEYS.length : i;
  };
  return Object.entries(b.agentStatus)
    .sort(([x], [y]) => rank(x) - rank(y) || x.localeCompare(y))
    .find(([, e]) => e.sessionTitle)?.[1].sessionTitle;
}

function wireAgentStatus(agents: ListedBox['agentStatus']): Record<string, AgentStatusWire> {
  const out: Record<string, AgentStatusWire> = {};
  for (const [id, entry] of Object.entries(agents)) {
    // Read loosely: a ctl that predates `sessionId` sends none.
    const sessionId = (entry as { sessionId?: unknown }).sessionId;
    out[id] = {
      state: entry.state,
      ...(entry.updatedAt ? { updatedAt: entry.updatedAt } : {}),
      ...(entry.sessionTitle ? { sessionTitle: entry.sessionTitle } : {}),
      ...(typeof sessionId === 'string' && sessionId ? { sessionId } : {}),
    };
  }
  return out;
}

function mapStatus(b: ListedBox): BoxStatus {
  // ANY reporting agent's error raises the box's status. Naming claude and codex
  // one at a time meant an OpenCode box that errored still read as `running`.
  const errored = Object.values(b.agentStatus).some((a) => a.state === 'error');
  switch (b.state) {
    case 'running':
      return errored ? 'error' : 'running';
    case 'paused':
      return 'paused';
    default:
      return 'stopped'; // stopped | missing | destroyed
  }
}

function hostLabel(b: ListedBox): string {
  const provider = b.provider ?? 'docker';
  if (provider === 'docker') return 'local · docker';
  // Every built-in cloud records its own name as the backend; only a backend
  // that differs from the provider says anything.
  const backend = b.cloud?.backend;
  return backend && backend !== provider ? `${provider} · ${backend}` : provider;
}

/**
 * Where a box whose project FOLDER no longer exists should render instead: under
 * its repo, taken from the box's own control-plane registration. A control box
 * builds every box from a per-job clone it then deletes, so this is the normal
 * case there, not an edge case.
 */
interface ProjectRegrouping {
  projectId: string;
  repo: string;
  reg: BoxRegistration;
}

/**
 * A box whose record never learned its agents (a hub-built box from before
 * the hub worker passed them) still reports the registration's agent, so `hub
 * adopt` on another PC keeps it and a service agent's gateway survives.
 */
function withRegisteredAgent(
  box: Box,
  reg: { agent?: string; agents?: string[] } | undefined,
): Box {
  if (box.agents && box.agents.length > 0) return box;
  const agents = reg ? registrationAgents(reg) : undefined;
  return agents ? { ...box, agents: [...agents] } : box;
}

/** The origin-machine fields of the Box payload, from a registration. */
function originOfRegistration(
  reg: { originMachineId?: string; originMachineLabel?: string } | undefined,
): Pick<Box, 'originMachineId' | 'originMachineLabel'> {
  return {
    ...(reg?.originMachineId ? { originMachineId: reg.originMachineId } : {}),
    ...(reg?.originMachineLabel ? { originMachineLabel: reg.originMachineLabel } : {}),
  };
}

function mapBox(
  b: ListedBox,
  regroup?: ProjectRegrouping,
  originUrl?: string,
  hasGit?: boolean,
): Box {
  const root = projectRootOf(b);
  const createdAt = Date.parse(b.createdAt) || Date.now();
  const status = mapStatus(b);
  const eps = b.endpoints?.endpoints ?? [];
  return {
    id: b.id,
    projectId: regroup?.projectId ?? hashProjectPath(root),
    repo: regroup?.repo ?? path.basename(root),
    branch: b.gitWorktrees?.[0]?.branch ?? b.cloud?.workspaceBranch ?? '',
    // A user-set display label (via rename) wins over the live agent session
    // title as the box's primary label; else fall back to the session title, then name.
    task: b.displayName?.trim() || firstSessionTitle(b) || b.name,
    displayName: b.displayName?.trim() || null,
    // Registry FIRST, `normalizeLastAgent` only as the fallback. That helper
    // validates against `BUILTIN_AGENT_KINDS` — the four agents compiled into
    // the dependency-free `@agentbox/core`, which cannot read the registry — so
    // it answers `undefined` for openclaw and every `agentbox agent add` agent,
    // and the `?? 'claude'` below then reported an OpenClaw box as a Claude one.
    // `findAgentSpec` resolves ids AND wire aliases ('claude-code') registry-wide.
    agent:
      (b.lastAgent ? findAgentSpec(b.lastAgent)?.id : undefined) ??
      normalizeLastAgent(b.lastAgent) ??
      'claude',
    status,
    createdAt,
    lastActivity: createdAt,
    host: hostLabel(b),
    provider: b.provider ?? 'docker',
    ...((b.cloud?.size ?? b.cloud?.landedSize)
      ? { size: b.cloud?.size ?? b.cloud?.landedSize }
      : {}),
    ...((b.cloud?.landedLocation ?? b.cloud?.location)
      ? { location: b.cloud?.landedLocation ?? b.cloud?.location }
      : {}),
    ...(b.readyAt && Date.parse(b.readyAt) ? { readyAt: Date.parse(b.readyAt) } : {}),
    commits: null,
    filesTouched: null,
    error: status === 'error' ? (firstSessionTitle(b) ?? 'Agent reported an error') : null,
    // A RECORDED value, not the live URL: where the URL is an SSH forward
    // (hetzner/DO), the port belongs to the forward that existed when this was
    // written, and re-establishing the session mints a different one — measured
    // drifting across hub restarts while the list kept the old port. Good enough
    // to render a link and to gate "has a web service"; anything that OPENS it
    // should ask `GET /boxes/:id/web`, which resolves live — the same rule that
    // makes `vncUrl` null for signed-URL clouds.
    webUrl: eps.find((e) => e.kind === 'web')?.url ?? null,
    vncUrl: eps.find((e) => e.kind === 'vnc')?.url ?? null,
    // Raw host-side fields for native clients (tray) — see Box for semantics.
    state: b.state,
    name: b.name,
    projectRoot: root,
    projectIndex: b.projectIndex,
    vncEnabled: b.vncEnabled ?? false,
    persistent: b.persistent === true,
    gitWorktrees: b.gitWorktrees?.map((w) => ({ kind: w.kind, branch: w.branch })),
    // Resolved by the caller, which memoizes the `.git` probe per project root —
    // a cloud box records no worktrees at all (it carries `cloud.workspaceBranch`,
    // which is minted whether or not a repo exists), so the recorded list alone
    // would report every cloud box as repo-less.
    hasGit,
    // `findAgentSpec`, not `resolveAgentSpec`: the latter THROWS on an id the
    // registry no longer knows, which a removed plugin agent is, and a box whose
    // agent went away must still list.
    supportsBackup:
      findAgentSpec(b.lastAgent ?? b.agents?.[0] ?? '')?.stateBackup !== undefined
        ? true
        : undefined,
    // The keyed map is the source; the five named fields below are its derived
    // projection, kept because the macOS tray decodes the three title keys BY
    // NAME (as optional strings, so dropping one would silently blank its box
    // labels rather than fail) and because a client older than this build reads
    // nothing else. A fourth agent is reachable only through `agentStatus`.
    agentStatus: wireAgentStatus(b.agentStatus),
    claudeSessionTitle: b.claudeSessionTitle,
    codexSessionTitle: b.codexSessionTitle,
    opencodeSessionTitle: b.opencodeSessionTitle,
    claudeActivity: b.claudeActivity,
    codexActivity: b.codexActivity,
    opencodeActivity: b.opencodeActivity,
    shellCount: b.shellSessions.length,
    // Adoption / reconstruction fields (see Box) — cloud fields are cloud only
    // (a docker box has no cloud block, so they stay undefined). `originUrl` is
    // the box's repo identity, threaded from its Store registration: a thin
    // client talking to a REMOTE hub sees this box's `projectRoot` as the control
    // box's path, meaningless locally, so repo identity is the only stable key it
    // can scope `ls <project>` by. Undefined when the box has no registration.
    sandboxId: b.cloud?.sandboxId,
    originUrl,
    publicHost: b.cloud?.publicHost,
    ...(b.cloud?.sandboxClass ? { sandboxClass: b.cloud.sandboxClass } : {}),
    image: b.cloud?.image ?? (b.provider && b.provider !== 'docker' ? b.image : undefined),
    webPort: b.cloud?.webPort,
    previewUrls: b.cloud?.previewUrls,
    lastAgent: b.lastAgent,
    ...(b.agents && b.agents.length > 0 ? { agents: [...b.agents] } : {}),
    borrowedCredentials: b.borrowedCredentials,
    ...(b.accounts ? { accounts: { ...b.accounts } } : {}),
    ...(b.accountSwitches?.length
      ? { accountSwitches: b.accountSwitches.map((x) => ({ ...x })) }
      : {}),
    ...(b.llmProxy ? { llmProxy: { ...b.llmProxy } } : {}),
    topology: b.cloud?.topology,
  };
}

/**
 * A box the control box knows only from its Store registry — created from a PC
 * (or another host) that registered it here but whose `state.json` this VPS
 * doesn't have. Without this the hub's own web UI + `/api/v1/boxes` (and so the
 * tray) list only boxes the control box created locally, hiding every
 * PC-registered box the Store plainly holds. Surface it, from the registration
 * alone.
 *
 * A live status the box pushed (via the plane's status store) is used when
 * present; otherwise it shows `running`, since a registration means the box
 * exists. Lifecycle actions on these rows are a follow-up — the control box has
 * no local record to drive them yet.
 */
/**
 * The synthetic project a registered box groups under. The box row and this
 * project MUST share the id, or the dashboard counts the box but renders it
 * under no project card (it groups strictly by `projectId`).
 *
 * Keyed by the box's HOST FOLDER (`worktrees[].hostMainRepo`, the PC path the
 * box was created from) — the same key `agentbox ls` uses locally
 * (`hashProjectPath(projectRoot)`). So a PC box groups by its folder, not its
 * repo: two folders that share a git origin stay separate (matching the local
 * model), and the id matches the box's own local project, so adopting it on the
 * PC lands it in the same card rather than a duplicate.
 *
 * Falls back to the repo identity only when there's no host folder (e.g. a
 * hub-worker box whose temp clone was deleted — those normally render from
 * local state, not here).
 */

/**
 * "Does this box have a git repo at all?", resolved per project root and cached
 * for the life of one `getData()`.
 *
 * The recorded worktree list is the fast path but not a sufficient one: only the
 * docker provider writes `gitWorktrees`, so every cloud box would read as
 * repo-less. Falling through to the same `detectGitRepos` probe the create paths
 * use is what keeps the answer honest across providers — and, being a read-time
 * probe rather than a persisted bit, it needs no migration for boxes that
 * already exist and follows a project that gains a repo later.
 */
function boxHasGitResolver(): (b: ListedBox) => Promise<boolean | undefined> {
  return async (b) => {
    if ((b.gitWorktrees?.length ?? 0) > 0) return true;
    const root = b.projectRoot ?? b.workspacePath;
    if (!root) return undefined;
    return hasGitAt(root);
  };
}

/**
 * `detectGitRepos(root).length > 0`, cached briefly across calls.
 *
 * `getData()` backs the hottest endpoint in the hub — every `/api/v1/boxes` read
 * and every SSE-driven refetch — and the probe is a `readdir` of the project root
 * plus a `stat` per top-level entry. On a monorepo root, or a root on a slow or
 * absent mount, doing that per read is real latency for an answer that changes
 * about never. The TTL is short enough that `git init` in a project shows up
 * within seconds.
 */
const HAS_GIT_TTL_MS = 30_000;
const hasGitCache = new Map<string, { at: number; value: Promise<boolean> }>();

function hasGitAt(root: string): Promise<boolean> {
  const hit = hasGitCache.get(root);
  if (hit && Date.now() - hit.at < HAS_GIT_TTL_MS) return hit.value;
  const value = detectGitRepos(root)
    .then((repos) => repos.length > 0)
    .catch(() => false);
  hasGitCache.set(root, { at: Date.now(), value });
  // Unbounded growth would be a leak in a long-lived daemon; projects are few,
  // but a control box churns per-job clone paths.
  if (hasGitCache.size > 256) {
    for (const [k, v] of hasGitCache) {
      if (Date.now() - v.at >= HAS_GIT_TTL_MS) hasGitCache.delete(k);
    }
  }
  return value;
}

function mapRegistrationToBox(reg: BoxRegistration): Box {
  const createdAt = Date.parse(reg.createdAt ?? reg.registeredAt) || Date.now();
  const { id: projectId, repo: repoKey } = registrationProjectKey(reg);
  return {
    id: reg.boxId,
    projectId,
    repo: repoKey,
    branch: reg.worktrees?.[0]?.branch ?? '',
    // TRUE or UNDEFINED, never false. A registration records worktrees only when
    // the registering host had a local clone — on a control box `projectRoot` is
    // undefined, so a cloud box whose workspace IS a real git clone registers
    // with none (`registrationToBoxRecord`). Answering `false` there stripped the
    // Git card off every reverse-adopted box, whose pull/push/checkout all work
    // through the relay. Silence is the honest answer, and clients read it as
    // "show" by contract.
    hasGit: (reg.worktrees?.length ?? 0) > 0 ? true : undefined,
    supportsBackup: findAgentSpec(reg.agent ?? '')?.stateBackup !== undefined ? true : undefined,
    task: reg.name,
    displayName: null,
    agent: normalizeLastAgent(reg.agent as BoxRecord['lastAgent']) ?? 'claude',
    status: 'running',
    createdAt,
    lastActivity: createdAt,
    host: `${reg.backend ?? 'cloud'} · registered`,
    provider: reg.backend ?? 'cloud',
    commits: null,
    filesTouched: null,
    error: null,
    webUrl: null,
    vncUrl: null,
    state: 'running',
    name: reg.name,
    projectIndex: reg.projectIndex,
    // Adoption / reconstruction fields — everything a PC needs to rebuild a
    // drivable record for this box from the API alone (Step 4), minus secrets.
    sandboxId: reg.sandboxId,
    originUrl: reg.originUrl,
    ...(reg.originMachineId ? { originMachineId: reg.originMachineId } : {}),
    ...(reg.originMachineLabel ? { originMachineLabel: reg.originMachineLabel } : {}),
    publicHost: reg.publicHost,
    ...(reg.sandboxClass ? { sandboxClass: reg.sandboxClass } : {}),
    image: reg.image,
    webPort: reg.webPort,
    lastAgent: normalizeLastAgent(reg.agent as BoxRecord['lastAgent']),
    // Every agent, service agents included (this normalised `lastAgent` keeps only TUI ones),
    // so a PC adopting the box keeps it: without it an adopted openclaw box
    // looked agentless and its gateway was never started.
    ...(reg.agent && reg.agent !== 'none' ? { agents: [reg.agent] } : {}),
    ...(reg.accounts ? { accounts: { ...reg.accounts } } : {}),
    ...(reg.llmProxy ? { llmProxy: { ...reg.llmProxy } } : {}),
    // A control box only knows a registered box through the plane, so it is by
    // definition a control-plane-topology box.
    topology: 'control-plane',
  };
}

/** A short repo label from an origin URL: `owner/repo`, else the last path segment. */

/**
 * A host repo's current branch (`git rev-parse --abbrev-ref HEAD`). Returns null when
 * HEAD is detached (git prints the literal `HEAD`), the path isn't a repo, or git fails.
 * Uses node's built-in execFile to avoid pulling execa into the Next-adjacent module.
 */
async function hostBranchOf(repo: string): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync('git', [
      '-C',
      repo,
      'rev-parse',
      '--abbrev-ref',
      'HEAD',
    ]);
    const branch = stdout.trim();
    return !branch || branch === 'HEAD' ? null : branch;
  } catch {
    return null;
  }
}

/**
 * The repo's `origin` remote URL, or null. Lets a locally-registered project
 * resolve its custody slug (`seedSlugsFor`) the same way a remote registration
 * does — so the seed/custody panel works uniformly regardless of source.
 *
 * Alias-expanded, like the CLI's workspace scan it is joined against. A hub on
 * the PC owns that ssh config; on a control box the expansion is a no-op
 * (it never runs `ssh -G`), so a hub-local aliased folder keeps its alias.
 */
async function hostOriginOf(repo: string): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync('git', ['-C', repo, 'remote', 'get-url', 'origin']);
    const origin = stdout.trim();
    return origin ? await expandRemoteUrlAtEdge(origin) : null;
  } catch {
    return null;
  }
}

/**
 * Whether a new box in this project would want the setup wizard: the host repo
 * has no `agentbox.yaml` AND no default snapshot (per-provider or global). A
 * snapshot carries the yaml, so a project with one doesn't need setup even
 * without a host file. Best-effort — any error means "don't offer setup". One
 * `loadEffectiveConfig` per project (few of them), so cheap enough for getData().
 */
async function computeNeedsSetup(root: string, provider: string): Promise<boolean> {
  try {
    const cfg = await loadEffectiveConfig(root);
    if (cfg.hasAgentboxYaml) return false;
    return resolveDefaultCheckpoint(cfg.effective, provider).length === 0;
  } catch {
    return false;
  }
}

/**
 * The control box this hub operates through (`relay.controlPlaneUrl`), or null.
 * Present on the PC's localhost hub; the control box's own hub leaves the key
 * unset, so it correctly reports no control box (it IS one). Best-effort.
 */
async function readControlPlane(): Promise<{ url: string } | null> {
  try {
    const cfg = await loadEffectiveConfig(os.homedir());
    const url = (cfg.effective.relay.controlPlaneUrl ?? '').replace(/\/$/, '');
    return url ? { url } : null;
  } catch {
    return null;
  }
}

/**
 * The project list unions the on-disk registry (`~/.agentbox/projects`, which
 * includes folders that have *zero* boxes) with the roots of live boxes. It also
 * self-heals: any box root not yet registered is registered here, so projects
 * created before the registry existed (or via a create path that skips
 * registration) still appear and become resolvable by `create`.
 */
async function listProjects(boxes: ListedBox[]): Promise<Project[]> {
  // Per-root metadata from live boxes: provider + earliest createdAt.
  const boxByRoot = new Map<string, { root: string; provider: string; createdAt: number }>();
  // Newest box per root, for the create-picker defaults of a project registered
  // before the registry started recording them.
  const newestByRoot = new Map<
    string,
    { provider: string; agent: string | undefined; createdAt: number }
  >();
  for (const b of boxes) {
    const root = projectRootOf(b);
    // A box whose recorded root is gone has no project FOLDER — a control box
    // builds every box from a per-job clone it deletes on the way out. Adopting
    // that path would mint a project card named after the clone dir, pointing at
    // nothing: no origin, no agentbox.yaml, no seed, and a create that resolves
    // to a dead path. Such boxes group by repo identity instead (see getData).
    // A per-job worker clone is never a project folder, even during the minute
    // it still exists mid-create — see `isHubWorkerClone`.
    if (isHubWorkerClone(root) || !existsSync(root)) continue;
    const createdAt = Date.parse(b.createdAt) || Date.now();
    const existing = boxByRoot.get(root);
    if (!existing) boxByRoot.set(root, { root, provider: b.provider ?? 'docker', createdAt });
    else if (createdAt < existing.createdAt) existing.createdAt = createdAt;
    // Tracked separately from `boxByRoot` (which keeps the FIRST-seen provider
    // and the EARLIEST createdAt — the project's age): the create-picker default
    // wants the most recent box, not the oldest.
    const newest = newestByRoot.get(root);
    if (!newest || createdAt > newest.createdAt) {
      newestByRoot.set(root, { provider: b.provider ?? 'docker', agent: b.lastAgent, createdAt });
    }
  }
  // Self-heal: register any box root missing from the registry (best-effort).
  await Promise.all([...boxByRoot.keys()].map((r) => registerProject(r).catch(() => {})));

  const byId = new Map<string, Project>();
  // The host path per project id, so we can read each repo's current branch below.
  const pathById = new Map<string, string>();
  // What the registry already has recorded, so the origin is only rewritten when
  // it actually changed.
  const recordedOrigin = new Map<string, string>();
  // Registry entries (incl. zero-box projects). A registered path that has since
  // vanished is skipped for the same reason — including the ghosts an older build
  // wrote before the check above existed.
  for (const e of (await listProjectsConfigured()).filter(
    (e) => !isHubWorkerClone(e.originalPath) && existsSync(e.originalPath),
  )) {
    const box = boxByRoot.get(e.originalPath);
    // The create defaults come from the registry (they outlive every box). A
    // project registered before this existed has none, so fall back to the
    // NEWEST box on that root — `provider` below stays the first-seen one, which
    // is what `computeNeedsSetup` reads.
    const newest = newestByRoot.get(e.originalPath);
    const lastProvider = e.lastProvider ?? newest?.provider;
    const lastAgent = e.lastAgent ?? newest?.agent;
    const lastUsedAt = e.lastUsedAt
      ? Date.parse(e.lastUsedAt) || null
      : (newest?.createdAt ?? null);
    byId.set(e.hash, {
      id: e.hash,
      name: path.basename(e.originalPath),
      repo: path.basename(e.originalPath),
      defaultBranch: 'main',
      provider: box?.provider ?? 'docker',
      createdAt:
        box?.createdAt ?? (e.createdAt ? Date.parse(e.createdAt) || Date.now() : Date.now()),
      ...(lastProvider ? { lastProvider } : {}),
      ...(lastAgent ? { lastAgent } : {}),
      ...(lastUsedAt ? { lastUsedAt } : {}),
    });
    pathById.set(e.hash, e.originalPath);
    if (e.originUrl) recordedOrigin.set(e.hash, e.originUrl);
  }
  // Belt-and-suspenders: any box root that failed to register still shows up.
  for (const p of boxByRoot.values()) {
    const id = hashProjectPath(p.root);
    if (!byId.has(id)) {
      byId.set(id, {
        id,
        name: path.basename(p.root),
        repo: path.basename(p.root),
        defaultBranch: 'main',
        provider: p.provider,
        createdAt: p.createdAt,
      });
      pathById.set(id, p.root);
    }
  }
  // Read each host repo's current branch (the base a new box forks from). Runs on every
  // state read, so keep it a single cheap `rev-parse` per project, in parallel.
  await Promise.all(
    [...byId.entries()].map(async ([id, proj]) => {
      const repo = pathById.get(id);
      if (!repo) return;
      let origin: string | null;
      [proj.currentBranch, proj.needsSetup, origin] = await Promise.all([
        hostBranchOf(repo),
        computeNeedsSetup(repo, proj.provider),
        hostOriginOf(repo),
      ]);
      if (origin) proj.originUrl = origin;
      // Persist the origin the first time we can read it. It is the only thing
      // that still identifies the project once its folder goes away, and a hub
      // create needs it to clone. Written only on change — this runs per poll.
      if (origin && origin !== recordedOrigin.get(id)) {
        await registerProject(repo, { originUrl: origin }).catch(() => {});
      }
    }),
  );
  return [...byId.values()].sort((a, b) => b.createdAt - a.createdAt);
}

/**
 * Resolve a client-supplied projectId to its absolute host path. Mirrors what
 * `listProjects` shows: the on-disk registry first, then live box roots (a
 * project can surface from a box root even if its registry registration failed).
 * Registering the healed root keeps it resolvable next time. Returns null only
 * when no project the UI could display matches — so `create` never rejects a
 * project the user can actually see on the dashboard.
 */
async function resolveProjectPath(projectId: string): Promise<string | null> {
  const entry = (await listProjectsConfigured()).find((e) => e.hash === projectId);
  if (entry) return entry.originalPath;
  for (const b of await listBoxes()) {
    const root = projectRootOf(b);
    if (hashProjectPath(root) !== projectId) continue;
    // Only heal a root that is actually there: registering a deleted per-job
    // clone is what minted the ghost project cards in the first place.
    if (isHubWorkerClone(root) || !existsSync(root)) return root;
    await registerProject(root).catch(() => {});
    return root;
  }
  return null;
}

// Map QueueAgentKind ('claude-code') to the UI agent label ('claude').
const AGENT_LABEL: Record<QueueAgentKind, string> = {
  'claude-code': 'claude',
  codex: 'codex',
  opencode: 'opencode',
};

/**
 * Render an in-flight (or just-failed) create job as a synthetic Box, so a box
 * being built appears in the dashboard as `creating` and flips to `running` once
 * the real box lands in `listBoxes()`. `id` is prefixed `job:` until the worker
 * writes back the real `boxId`, so it never collides with a live box.
 */
function mapJobToBox(job: QueueJob, status: BoxStatus): Box {
  const root = job.createOpts.workspace;
  const createdAt = Date.parse(job.createdAt) || Date.now();
  return {
    id: job.boxId ?? `job:${job.id}`,
    projectId: hashProjectPath(root),
    repo: path.basename(root),
    branch: '',
    task: job.prompt || job.boxName || 'new box',
    // A no-agent box ("just create") has no agent — show the shell glyph.
    agent: job.noAgent ? 'shell' : (AGENT_LABEL[job.agent] ?? 'claude'),
    status,
    createdAt,
    lastActivity: createdAt,
    host: job.providerName === 'docker' ? 'local · docker' : job.providerName,
    provider: job.providerName ?? 'docker',
    commits: null,
    filesTouched: null,
    error: status === 'error' ? (job.reason ?? 'create failed') : null,
    // Raw host-side fields so native clients can group/label the synthetic row.
    // `state` is deliberately absent — that's the synthetic-box marker.
    name: job.boxName,
    projectRoot: root,
  };
}

/**
 * Which providers a box can be created on right now. docker is always available
 * (its base self-heals); a cloud provider is usable only once its base is baked —
 * `~/.agentbox/<provider>-prepared.json` with a `base`. That marker read is sync +
 * offline (no cloud SDK), so it's cheap to compute on every getData(). A prepared
 * marker implies a prior `<provider> login`, so it's a sufficient readiness proxy.
 */
// remote-docker keeps no single base image — it's a set of SSH host aliases in
// `~/.agentbox/remote-docker-hosts.json`, each baked (or lazily built) on its own.
// A direct sync read (mirrors readPreparedStateRaw/readSecretsKeys) keeps the hot
// `listProviders` path off the remote-docker package's dynamic import.
function remoteDockerHostCount(): number {
  try {
    const raw = JSON.parse(
      readFileSync(path.join(os.homedir(), '.agentbox', 'remote-docker-hosts.json'), 'utf8'),
    ) as { hosts?: Record<string, unknown> };
    return raw.hosts && typeof raw.hosts === 'object' ? Object.keys(raw.hosts).length : 0;
  } catch {
    return 0;
  }
}

function isProviderConfigured(id: string): boolean {
  // remote-docker is usable as soon as one host alias is registered (the image
  // builds lazily on first create); it never writes a top-level `base` marker.
  if (id === 'remote-docker') return remoteDockerHostCount() > 0;
  // A provider whose base self-heals on create (docker) — or a plugin that owns
  // its own setup story and declares no bake — is ready as soon as it exists.
  // Demanding a `base` marker of those would report every one of them as broken.
  if (!resolveProviderDescriptor(id)?.bake.required) return true;
  const raw = readPreparedStateRaw(id);
  return !!(raw && typeof raw === 'object' && (raw as { base?: unknown }).base);
}

/** Set of KEY names present in `~/.agentbox/secrets.env` (values ignored). */
function readSecretsKeys(): Set<string> {
  const out = new Set<string>();
  let body = '';
  try {
    body = readFileSync(secretsEnvPath(), 'utf8');
  } catch {
    return out;
  }
  for (const line of body.split(/\r?\n/)) {
    const stripped = line.startsWith('export ') ? line.slice('export '.length) : line;
    const eq = stripped.indexOf('=');
    if (eq > 0) out.add(stripped.slice(0, eq).trim());
  }
  return out;
}

/**
 * Whether a provider has credentials configured (secrets.env or the shell env).
 *
 * The key NAMES come from the provider's descriptor; the values are never read,
 * so this stays cheap and SDK-free. A provider that declares no keys needs no
 * credentials (docker, remote-docker) and is therefore always satisfied — which
 * is also the right answer for a plugin that hasn't declared any, since a `false`
 * there would disable its bake button for a credential it never wanted.
 */
function hasProviderCredentials(id: string, keys: Set<string>): boolean {
  const envKeys = resolveProviderDescriptor(id)?.credentials.envKeys ?? [];
  if (envKeys.length === 0) return true;
  return envKeys.some((k) => keys.has(k) || !!process.env[k]);
}

/** Cheap `docker info` reachability probe (short timeout) for the bake precheck. */
async function dockerDaemonReachable(): Promise<boolean> {
  try {
    await execFileAsync('docker', ['info'], { timeout: 8000 });
    return true;
  } catch {
    return false;
  }
}

/** Whether an executable is on PATH (used to precheck hetzner's ssh/scp). */
async function binOnPath(name: string): Promise<boolean> {
  try {
    await execFileAsync(process.platform === 'win32' ? 'where' : 'which', [name], {
      timeout: 4000,
    });
    return true;
  } catch {
    return false;
  }
}

/**
 * Host-side prechecks before enqueuing a bake, so an unmet prerequisite fails
 * fast with a clear message instead of a confusing mid-bake error. Returns an
 * error string when unmet, else null.
 */
async function preparePrecheck(id: string): Promise<string | null> {
  if (id === 'docker') {
    return (await dockerDaemonReachable())
      ? null
      : 'Docker daemon is not reachable on this host — start Docker and try again.';
  }
  // Cloud providers need credentials first.
  if (!hasProviderCredentials(id, readSecretsKeys())) {
    return `No credentials for ${id} — add them before baking.`;
  }
  if (id === 'hetzner') {
    const [ssh, scp] = await Promise.all([binOnPath('ssh'), binOnPath('scp')]);
    if (!ssh || !scp) {
      return 'Hetzner baking needs the OpenSSH client (`ssh`/`scp`) on the host — install it and retry.';
    }
  }
  return null;
}

/**
 * Every provider a box can be created on — built-ins AND registered plugins.
 *
 * Iterating descriptors rather than `PROVIDER_NAMES` is what makes a community
 * provider visible: the create path has always accepted plugin names, but a
 * provider absent from this list never reaches a picker in the web UI or tray.
 */
function listProviders(jobs: QueueJob[]): ProviderOption[] {
  const keys = readSecretsKeys();
  return listProviderDescriptors().map((d) => {
    const id = d.name;
    // Keep "Docker (local)" but drop the "(cloud …)" qualifier from cloud labels
    // — the picker just wants the provider name.
    const label = id === 'docker' ? d.label : d.label.replace(/\s*\(.*\)$/, '');
    const configured = isProviderConfigured(id);
    const hasCredentials = hasProviderCredentials(id, keys);
    // An in-flight bake for this provider (queued or running) — lets the UI show
    // a live progress stream and disable a second bake.
    const bake = jobs.find(
      (j) =>
        j.kind === 'prepare' &&
        j.providerName === id &&
        (j.status === 'queued' || j.status === 'running'),
    );
    let reason: string | undefined;
    if (!configured) {
      reason =
        id === 'remote-docker'
          ? 'Add a host in Settings to run boxes on your own machine over SSH.'
          : hasCredentials
            ? 'Credentials set — bake the base image to finish setup.'
            : 'Not set up — add credentials, then bake the base image.';
    }
    return {
      id,
      label,
      configured,
      hasCredentials,
      jobId: bake?.id,
      reason,
      // The declarative half of the descriptor, straight through to the client.
      // It comes from a sync snapshot (the config table, or plugins.json for a
      // plugin), so serving it costs nothing and needs no opt-in flag — clients
      // use it to render credential forms, pace progress bars, and gate
      // capability-specific UI without hardcoding provider names.
      kind: d.kind,
      credentials: d.credentials,
      bake: d.bake,
      capabilities: d.capabilities,
      ...(d.sizes ? { sizes: d.sizes } : {}),
      ...(d.sizeHint ? { sizeHint: d.sizeHint } : {}),
      ...(d.sizeAppliesAt ? { sizeAppliesAt: d.sizeAppliesAt } : {}),
      ...(d.regions ? { regions: d.regions } : {}),
      ...(d.regionHint ? { regionHint: d.regionHint } : {}),
    };
  });
}

/**
 * Swap in the CONTROL BOX's cloud rows when one is configured. The rule itself
 * is pure and lives in `boxes/provider-origin`; this is the IO half.
 */
async function withRemoteProviders(local: ProviderOption[]): Promise<ProviderOption[]> {
  const arranged = (await localDockerHidden()) ? withoutLocalDocker(local) : local;
  const remote = await fetchRemoteProviders();
  if (remote === undefined) return arranged; // no control box — everything is local
  const target = await resolveRemoteHub();
  return mergeRemoteProviders({ local: arranged, remote, hubUrl: target?.url });
}

/**
 * Whether plain docker is off on this hub — the same rule the CLI applies to
 * `create` and its provider lists (`dockerProvidersHidden`), plus the case the
 * CLI never sees: a hub with no docker engine at all, which is every deployed
 * control box (the hub runs in a container; its engine is the `hub` host).
 * A control box that is THIS machine (`hub expose`) keeps docker: its engine is
 * this engine.
 */
async function localDockerHidden(): Promise<boolean> {
  if (!(await binOnPath('docker'))) return true;
  try {
    const { effective } = await loadEffectiveConfig(os.homedir());
    if (effective.hub.mode === 'local') return false;
    if (effective.hub.mode === 'thin') return true;
    if (!effective.relay.controlPlaneUrl) return false;
    return !(await controlBoxIsThisMachine());
  } catch {
    return false;
  }
}

async function controlBoxIsThisMachine(): Promise<boolean> {
  try {
    const raw = readFileSync(controlPlaneDeployPath(), 'utf8');
    return (JSON.parse(raw) as { provider?: string }).provider === 'local';
  } catch {
    return false;
  }
}

// ── base-image freshness (opt-in; kept OFF the getData() hot path) ──
// Computing a provider's live fingerprint loads its module and hashes the
// runtime build context (~15 small files) — cheap but not free, and pointless
// on every poll. We memoize the LIVE fingerprint per provider with a short TTL,
// so the frequently-read `GET /api/v1/providers` stays fast and only the explicit
// `?freshness=1` request pays the cost. The cache is keyed by the STORED
// fingerprint (a cheap single-file read done every call): a completed bake
// rewrites `<provider>-prepared.json` → the stored fingerprint changes → the
// entry misses and recomputes, so a fresh bake is reflected immediately (no
// stale window from a TTL that outlives the bake — Bugbot #151).
const FRESHNESS_TTL_MS = 60_000;
const freshnessCache = new Map<string, { at: number; stored: string; live: string | undefined }>();

/**
 * Live base-image/snapshot freshness for one provider, over the hub's own
 * provider loader — the one place this now runs (the CLI reads it back from
 * `GET /api/v1/providers?freshness=1`). Docker gets a real check too (unlike the
 * CLI, which lets `ensureImage` self-heal silently): the tray/web create
 * flows use `unprepared`/`stale` to announce the upcoming bake instead of
 * hiding a multi-minute build inside the create job. Any failure to compute
 * the live fingerprint degrades to 'unknown' (never a false 'stale').
 */
async function providerBaseFreshness(id: string): Promise<BaseStatus> {
  if (id === 'docker') {
    // Bypasses the cloud-fingerprint freshnessCache: the check is one
    // `docker image inspect` plus hashing the staged context files, and
    // freshness is only computed on the opt-in `?freshness=1` path.
    try {
      const { evaluateDockerBaseFreshness } = await import('@agentbox/sandbox-docker');
      return await evaluateDockerBaseFreshness();
    } catch {
      return { state: 'unknown' };
    }
  }
  // On a control box the bake record lives in custody, not local prepared-state
  // (which is empty until a create hydrates it). Adopt it here too — same
  // fingerprint-match-wins policy as the create path — so `/settings` reflects
  // shared bakes instead of showing every provider as "needs baking". No-op on a
  // local hub (local prepared-state already set) or when custody has no match.
  try {
    const mod = await loadProviderModuleByName(id);
    await hydratePreparedFromCustody(new FsCustodyStore(), id, mod.provider, () => {});
  } catch {
    // best-effort: fall through to whatever local prepared-state holds
  }
  const stored = currentCloudBaseFingerprint(id);
  const cached = freshnessCache.get(id);
  // Reuse the memoized LIVE fingerprint only while both the stored fingerprint
  // and the TTL still hold — a re-bake changes `stored` and invalidates it.
  let live: string | undefined;
  if (cached && cached.stored === (stored ?? '') && Date.now() - cached.at < FRESHNESS_TTL_MS) {
    live = cached.live;
  } else {
    try {
      const mod = await loadProviderModuleByName(id);
      live = await mod.currentBaseFingerprintLive?.();
    } catch {
      live = undefined;
    }
    freshnessCache.set(id, { at: Date.now(), stored: stored ?? '', live });
  }
  return withSkillsFreshness(id, baseFreshnessFromFingerprints(stored, live));
}

/**
 * Enrich the provider list with base-image freshness (`baseStatus`/
 * `baseStaleReason`). No config read: the AGENTLESS base folds no agent
 * setting, so its freshness is the same question on every machine.
 */
async function listProvidersWithFreshness(base: ProviderOption[]): Promise<ProviderOption[]> {
  return Promise.all(
    base.map(async (p) => {
      // Plugins are probed too, not just built-ins: a plugin that implements
      // `currentBaseFingerprintLive` gets the same staleness nagging, and one
      // that doesn't degrades to 'unknown' inside providerBaseFreshness rather
      // than being skipped here. (docker is probed despite needing no bake — the
      // create flows use `unprepared`/`stale` to ANNOUNCE the upcoming build
      // instead of hiding it inside the create job.)
      //
      // A control-box row already carries THAT machine's freshness, computed
      // against ITS build context. Recomputing it here would answer a question
      // about the wrong host — the "adopted-then-nagged" bug, one level up.
      if (p.origin === 'hub') return p;
      const fresh = await providerBaseFreshness(p.id);
      return {
        ...p,
        hasCredentials: await refineCredStatus(p),
        baseStatus: fresh.state,
        baseStaleReason: fresh.state === 'stale' ? fresh.reason : undefined,
        // Only stale rows pay for the diff: it re-hashes the whole build context,
        // and for every other state there is nothing to explain.
        bakeDiff: fresh.state === 'stale' ? await providerBakeDiff(p.id) : undefined,
      };
    }),
  );
}

/**
 * Ask the provider itself whether it has credentials, for providers whose
 * descriptor names no `secrets.env` keys.
 *
 * The sync `listProviders` path can only check key NAMES, and answers "yes" when
 * a provider declares none — the non-blocking default. But a plugin may hold its
 * credentials somewhere we can't see (a CLI keychain, an OAuth cache) and still
 * know whether it is authenticated; `readCredStatus()` is how it says so. Only
 * this async path can ask, since it means loading the module.
 *
 * Best-effort: any failure keeps the row's existing answer rather than reporting
 * a provider as unconfigured because its probe threw.
 */
async function refineCredStatus(p: ProviderOption): Promise<boolean | undefined> {
  if ((p.credentials?.envKeys.length ?? 0) > 0) return p.hasCredentials;
  try {
    const mod = await loadProviderModuleByName(p.id);
    if (!mod.readCredStatus) return p.hasCredentials;
    return (await mod.readCredStatus()).configured;
  } catch {
    return p.hasCredentials;
  }
}

/**
 * Why a provider's base is stale, file by file.
 *
 * Compares the per-file manifest recorded at bake time against the current one.
 * A base baked before manifests existed has no stored manifest, and the honest
 * answer is to say so — inventing a diff from mtimes or from the aggregate hash
 * would be a guess dressed as a fact.
 */
async function providerBakeDiff(id: string): Promise<BakeDiff | undefined> {
  try {
    const raw = readPreparedStateRaw(id) as { base?: { files?: FileManifest } } | null;
    const stored = raw?.base?.files;
    if (!stored || Object.keys(stored).length === 0) return { hasManifest: false };
    const mod = await loadProviderModuleByName(id);
    const current = await mod.currentBaseFileHashes?.();
    // A manifest IS recorded here — the live side just couldn't be hashed (a dev
    // tree with no staged runtime). Reporting `hasManifest: false` would tell the
    // user to re-bake to enable a diff they already have, when the real problem
    // is resolving the current assets.
    if (!current) return { hasManifest: true, liveUnavailable: true };
    return { hasManifest: true, ...diffFileManifests(stored, current) };
  } catch {
    // Best-effort: the row still renders its stale verdict without the detail.
    return undefined;
  }
}

/** The registered remote-docker host aliases as create/settings-facing views. */
async function loadRemoteDockerHostViews(): Promise<RemoteDockerHostView[]> {
  const rd = await import('@agentbox/sandbox-remote-docker');
  const prepared = rd.readPreparedState();
  const cfg = await loadEffectiveConfig(os.homedir());
  const dflt = (cfg.effective.box.remoteDockerHost || '').trim();
  return rd.listHostAliases().map(({ alias, entry }) => {
    const baked = prepared?.hosts[alias];
    return {
      alias,
      // Report the connection when there is one: the ssh string can be an alias
      // from the machine that shared the host, which reads as nonsense here.
      ssh: entry.connection ? describeHostConnection(entry.connection) : entry.ssh,
      baked: Boolean(baked),
      ...(baked ? { bakedImageRef: baked.imageRef } : {}),
      default: alias === dflt,
      ...(entry.connection?.identityFile ? { managedKey: true } : {}),
    };
  });
}

/** How the hub dials a shared host: the `ssh -G` expansion plus our own key. */
interface HostDialConnection {
  host: string;
  user?: string;
  port?: number;
  identityFile?: string;
}

/** `[user@]host[:port]` for a resolved connection. IPv6 keeps its brackets. */
function describeHostConnection(conn: HostDialConnection): string {
  const host = conn.host.includes(':') ? `[${conn.host}]` : conn.host;
  return `${conn.user ? `${conn.user}@` : ''}${host}${conn.port !== undefined ? `:${String(conn.port)}` : ''}`;
}

/**
 * For the create pickers only: replace the single `remote-docker` provider entry
 * with one `docker:<alias>` option per registered host, so a user can create a box
 * on a specific machine. Keeps the single entry (guiding to Settings) when there
 * are no hosts. Settings never asks for this — it renders one Remote Docker row and
 * nests the hosts itself.
 */
async function expandRemoteDockerHosts(base: ProviderOption[]): Promise<ProviderOption[]> {
  const idx = base.findIndex((p) => p.id === 'remote-docker');
  if (idx < 0) return base;
  const hosts = await loadRemoteDockerHostViews();
  if (hosts.length === 0) return base;
  const perHost: ProviderOption[] = hosts.map((h) => ({
    // id stays the `docker:<alias>` create spec; the label reads like "Docker (local)".
    id: `docker:${h.alias}`,
    label: `Docker (${h.alias})`,
    configured: true,
    hasCredentials: true,
    reason: h.baked
      ? undefined
      : 'Image builds on first create — bake it in Settings for a faster start.',
  }));
  return [...base.slice(0, idx), ...perHost, ...base.slice(idx + 1)];
}

function currentUser(): User {
  let login = 'user';
  try {
    login = os.userInfo().username || 'user';
  } catch {
    // os.userInfo can throw on some images; fall back.
  }
  return { login, name: login };
}

function mapApproval(p: PendingApproval): Approval {
  return {
    id: p.id,
    boxId: p.boxId,
    kind: p.ev.kind,
    message: p.ev.message,
    detail: p.ev.detail,
    command: p.ev.context?.command,
    cwd: p.ev.context?.cwd,
    argv: p.ev.context?.argv,
    defaultAnswer: p.ev.defaultAnswer ?? 'n',
    createdAt: Date.parse(p.createdAt) || Date.now(),
    ...(p.ev.url !== undefined ? { url: p.ev.url } : {}),
    ...(p.ev.autoOpen === true ? { autoOpen: true } : {}),
  };
}

// A folder "looks like a project" if it already carries a git repo or an
// agentbox.yaml — the same signals `findProjectRoot` walks up to.
async function looksLikeProject(dir: string): Promise<boolean> {
  const [git, yaml] = await Promise.all([
    stat(path.join(dir, '.git'))
      .then(() => true)
      .catch(() => false),
    stat(path.join(dir, 'agentbox.yaml'))
      .then(() => true)
      .catch(() => false),
  ]);
  return git || yaml;
}

// List the immediate subdirectories of `dir` (defaulting to the user's home) for
// the folder picker. Hidden dirs (dotfiles) are skipped to keep the list to real
// project candidates; symlinks are followed only when they resolve to a directory.
async function browseDirHost(dir?: string): Promise<BrowseDirResult> {
  try {
    const target = dir && dir.trim() ? dir.trim() : os.homedir();
    if (!path.isAbsolute(target)) return { ok: false, error: 'an absolute path is required' };
    const st = await stat(target).catch(() => null);
    if (!st || !st.isDirectory()) return { ok: false, error: `not a directory: ${target}` };

    const dirents = await readdir(target, { withFileTypes: true });
    const entries: DirEntry[] = [];
    for (const d of dirents) {
      if (d.name.startsWith('.')) continue;
      if (!d.isDirectory() && !d.isSymbolicLink()) continue;
      const full = path.join(target, d.name);
      if (d.isSymbolicLink()) {
        const ls = await stat(full).catch(() => null);
        if (!ls || !ls.isDirectory()) continue;
      }
      entries.push({ name: d.name, path: full, isProject: await looksLikeProject(full) });
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    const parent = path.dirname(target);
    return { ok: true, path: target, parent: parent === target ? null : parent, entries };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

const SHA_RE = /^[0-9a-f]{7,40}$/i;
/** Cap on-demand git network calls so a private-remote credential prompt can't hang the request. */
const GIT_NET_TIMEOUT_MS = 15_000;

/**
 * List a host repo's branches (local heads + remote-tracking) plus the current
 * HEAD, for the create-box base-branch picker. Best-effort `fetch --all` first
 * so remote tips are current; `origin/HEAD` (a symref) is dropped. All via node
 * execFile (no execa in this Next-adjacent module), mirroring `hostBranchOf`.
 */
async function branchListHost(repo: string): Promise<BranchList> {
  try {
    await execFileAsync('git', ['-C', repo, 'fetch', '--quiet', '--all'], {
      timeout: GIT_NET_TIMEOUT_MS,
    }).catch(() => {});
    const { stdout } = await execFileAsync('git', [
      '-C',
      repo,
      'for-each-ref',
      '--format=%(refname:short)',
      'refs/heads',
      'refs/remotes',
    ]);
    const seen = new Set<string>();
    const branches: string[] = [];
    for (const raw of stdout.split('\n')) {
      const b = raw.trim();
      if (!b || b.endsWith('/HEAD')) continue;
      if (seen.has(b)) continue;
      seen.add(b);
      branches.push(b);
    }
    return { ok: true, current: await hostBranchOf(repo), branches };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Validate a `--from-branch` ref against the host repo before enqueuing a create
 * job — a typo shouldn't leave a half-built box. Mirrors `resolveFromBranch`
 * (apps/cli): fetch branch/tag names first (SHAs skip the fetch), then
 * `rev-parse --verify <ref>^{commit}`. Node execFile, not execa.
 */
async function verifyFromBranch(
  repo: string,
  ref: string,
): Promise<{ ok: true } | { ok: false; error: string }> {
  if (!SHA_RE.test(ref)) {
    await execFileAsync('git', ['-C', repo, 'fetch', '--quiet', 'origin', ref], {
      timeout: GIT_NET_TIMEOUT_MS,
    }).catch(() => {});
  }
  const ok = await execFileAsync('git', ['-C', repo, 'rev-parse', '--verify', `${ref}^{commit}`])
    .then(() => true)
    .catch(() => false);
  return ok
    ? { ok: true }
    : { ok: false, error: `unknown base ref "${ref}" (not found in the project repo)` };
}

/** Reverse-adoption seam: reconstruct + persist a local record from a Store registration. */
type HydrateFn = (id: string) => Promise<BoxRecord | null>;

/**
 * Materialize a box's per-box SSH key from the control box's local custody into
 * the on-disk ssh dir the provider exec/git path reads. Best-effort: SDK
 * providers (e2b/vercel/daytona) mint no keypair (`boxSshDirForProvider` → null),
 * and a PC-created VPS box whose PC never pushed its key simply has none in
 * custody — lifecycle + destroy still work (cloud API), only git/exec over SSH
 * needs it.
 */
async function materializeBoxSshFromCustody(
  custody: CustodyStore | null | undefined,
  provider: string,
  sandboxId: string,
): Promise<void> {
  if (!custody) return;
  const dir = boxSshDirForProvider(provider, sandboxId);
  if (!dir) return;
  const entries = await custody.list(`boxes/${sandboxId}/ssh`).catch(() => []);
  if (entries.length === 0) return;
  await mkdir(dir, { recursive: true, mode: 0o700 });
  for (const e of entries) {
    const found = await custody.get(e.path).catch(() => null);
    if (!found) continue;
    const out = path.join(dir, path.basename(e.path));
    await writeFile(out, found.data, { mode: 0o600 });
    await chmod(out, 0o600);
  }
}

/**
 * Reverse-adopt a box the control box holds only as a Store registration (created
 * on a PC / another host, never locally): rebuild a drivable `BoxRecord` via the
 * shared `registrationToBoxRecord` (the same core the CLI's `hub adopt` calls),
 * pull its SSH key from local custody, and persist it to `state.json`. Returns
 * null when
 * there is no registration or the provider can't be resolved (unknown kind /
 * missing creds), so the caller reports "not found" or falls back to a state-only
 * reap exactly as before. Idempotent: once recorded, a second call finds it in
 * local state and never reaches here.
 */
async function hydrateRegisteredBox(
  handle: RelayServerHandle,
  id: string,
): Promise<BoxRecord | null> {
  const reg = await handle.store.getBox(id).catch(() => undefined);
  if (!reg) return null;
  const record = registrationToBoxRecord(reg, {
    // The control box IS the control plane; persist its own public URL so the
    // record's topology matches a worker-created box's.
    controlPlaneUrl: process.env.AGENTBOX_HUB_PUBLIC_URL ?? '',
    freshToken: generateRelayToken,
  });
  // Only adopt a box we can actually drive: resolving the provider loads its
  // module + credentials, so a missing-cred / unknown-provider box returns null
  // rather than leaving behind a local record we can't act on.
  try {
    await providerForBox(record);
  } catch {
    return null;
  }
  await materializeBoxSshFromCustody(
    handle.custody,
    record.provider ?? 'docker',
    reg.sandboxId ?? id,
  ).catch(() => {});
  await recordBox(record);
  return record;
}

/**
 * Reap a box's control-box Store state — registration, status snapshot, and
 * SSH-key custody subtree. Idempotent; returns whether a registration existed.
 * Used both after a real destroy (clear the now-dead registration) and as the
 * fallback when the cloud resource can't be driven (state cleanup only).
 */
async function reapStoreState(handle: RelayServerHandle, id: string): Promise<boolean> {
  const reg = await handle.store.getBox(id).catch(() => undefined);
  const existed = await handle.store.forgetBox(id).catch(() => false);
  await handle.store.deleteStatus(id).catch(() => {});
  if (handle.custody) {
    const key = reg?.sandboxId ?? id;
    const entries = await handle.custody.list(`boxes/${key}`).catch(() => []);
    for (const e of entries) await handle.custody.delete(e.path).catch(() => false);
  }
  return existed || reg !== undefined;
}

/**
 * Resolve a box id to its local `BoxRecord`, falling back to reverse-adoption:
 * a box the control box knows only from its Store registration (created on a PC
 * / another host) has no local `state.json` record, so `readState()` misses it.
 * `hydrate` reconstructs + persists that record on demand (see
 * `hydrateRegisteredBox`), after which every provider-driven path (lifecycle,
 * git, real destroy) finds it in state and Just Works.
 */
async function findOrHydrateBox(id: string, hydrate?: HydrateFn): Promise<BoxRecord | null> {
  const { boxes } = await readState();
  const local = boxes.find((b) => b.id === id);
  if (local) return local;
  return hydrate ? await hydrate(id) : null;
}

const SWITCHING_REFUSAL = 'the box is switching accounts; try again when the switch is done';

async function runLifecycle(
  id: string,
  op: (box: BoxRecord, provider: Provider) => Promise<void>,
  hydrate?: HydrateFn,
): Promise<ActionResult> {
  try {
    const box = await findOrHydrateBox(id, hydrate);
    if (!box) return { ok: false, error: `box ${id} not found`, refused: true };
    if (isSwitchingAccount(box.id)) {
      return { ok: false, error: SWITCHING_REFUSAL, refused: true };
    }
    const provider = await providerForBox(box);
    await op(box, provider);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

const errMsg = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/**
 * Keep `~/.agentbox/ssh/config` in sync after a hub-initiated resume, so boxes
 * created/resumed through the hub get the same `ssh <box>` alias the CLI writes
 * (a Hetzner box's public IP can change across pause/resume). Best-effort and
 * gated by `ssh.autoConfig`; the hub runs on the host, so it can write the file.
 */
async function hubWriteSshConfig(box: BoxRecord, provider: Provider): Promise<void> {
  try {
    const cfg = await loadEffectiveConfig(box.workspacePath);
    await autoWriteSshConfig(box, provider, cfg.effective.ssh.autoConfig, (m) =>
      console.warn(`[hub] ${m}`),
    );
  } catch (err) {
    console.warn(`[hub] ssh-config write for ${box.name} failed: ${errMsg(err)}`);
  }
}

/** Resolve a box id to its record + provider, or null when the box is gone. */
async function resolveBoxProvider(
  id: string,
  hydrate?: HydrateFn,
): Promise<{ box: BoxRecord; provider: Provider } | null> {
  const box = await findOrHydrateBox(id, hydrate);
  if (!box) return null;
  return { box, provider: await providerForBox(box) };
}

/** Generous TTL matching the host CLI: a slow push over a flaky uplink can take ~60s. */
const GIT_TOKEN_TTL_MS = 120_000;

/**
 * BoxGitDeps for the shared helpers: mint a one-time host-initiated token bound
 * to the RPC's (method, params) hash so the relay skips its confirm prompt. The
 * mint endpoint is loopback-only and the hub server *is* the relay process, so
 * this reaches it in-process. Null (relay unreachable) falls back to the prompt
 * path; `agentbox/*` scratch pushes auto-allow regardless.
 */
function hubGitDeps(boxId: string): BoxGitDeps {
  return {
    hostInitiatedArgs: async (method, params) => {
      const token = await mintHostInitiatedToken(
        boxId,
        method,
        hashRpcParams(params),
        GIT_TOKEN_TTL_MS,
      );
      return token ? ['--host-initiated-token', token] : [];
    },
  };
}

/** Run a box-git helper and map its exec result to a BoxOpResult. */
async function gitOp(
  id: string,
  fn: (box: BoxRecord, provider: Provider) => Promise<ExecResult>,
  hydrate?: HydrateFn,
): Promise<BoxOpResult> {
  try {
    const rp = await resolveBoxProvider(id, hydrate);
    if (!rp) return { ok: false, error: `box ${id} not found`, refused: true };
    const r = await fn(rp.box, rp.provider);
    if (r.exitCode !== 0) {
      // Carry the box command's own exit code so a client can surface a faithful
      // exit — e.g. 64 from `git push --host-only` when the box's host has no
      // working copy — instead of the /api/v1 code→exit table's coarse mapping.
      return {
        ok: false,
        error: (r.stderr || r.stdout || `command exited ${String(r.exitCode)}`).trim(),
        exitCode: r.exitCode,
      };
    }
    return { ok: true, stdout: r.stdout, stderr: r.stderr };
  } catch (err) {
    return { ok: false, error: errMsg(err) };
  }
}

/**
 * Record `branch` as the box's host-sanctioned branch after a host-driven
 * checkout/branch. The relay auto-approves an in-box push only to a scratch
 * branch or this value, so a host branch switch must update it — otherwise the
 * agent would be prompted to push the branch the host just put it on. Persists
 * to state.json (docker root worktree + cloud field) and re-registers docker
 * boxes so the running relay's in-memory registry picks up the new value. This
 * hub server IS the relay process, so `registerBoxWithRelay`'s loopback
 * admin-post reaches it in-process (same path as `mintHostInitiatedToken`).
 *
 * Best-effort: a failure here only means the next push to that branch prompts —
 * it never blocks the branch switch. Moved here from the CLI's `git.ts` so both
 * frontends sanction identically, in both local and remote-hub modes.
 */
async function sanctionBranch(box: BoxRecord, branch: string): Promise<void> {
  try {
    await mutateState((state) => {
      const b = state.boxes.find((x) => x.id === box.id);
      if (!b) return state;
      if (b.gitWorktrees) {
        for (const w of b.gitWorktrees) {
          if (w.kind === 'root') w.sanctionedBranch = branch;
        }
      }
      if (b.cloud) b.cloud.sanctionedBranch = branch;
      return state;
    });
  } catch {
    return; // couldn't persist → leave the gate as-is
  }
  // Docker's push gate reads the in-memory registry, so re-register to refresh
  // the root worktree's sanctionedBranch. Cloud's gate reads state.json per RPC,
  // so the persist above is enough — no cloud re-register needed.
  const isDocker = box.provider === 'docker' || box.provider === undefined;
  if (isDocker && box.relayToken) {
    const worktrees = (box.gitWorktrees ?? []).map((w) =>
      w.kind === 'root' ? { ...w, sanctionedBranch: branch } : w,
    );
    try {
      await registerBoxWithRelay({
        boxId: box.id,
        token: box.relayToken,
        name: box.name,
        containerName: box.container,
        createdAt: box.createdAt,
        projectIndex: box.projectIndex,
        worktrees,
        autoApproveHostActions: box.autoApproveHostActions,
        autoApproveSafeHostActions: box.autoApproveSafeHostActions,
        // A register REPLACES the registration: every field the record holds
        // (agents, repo, skills -- a `--no-skills` box must not widen to the
        // whole library -- accounts) goes with it.
        ...registrationFromRecord(box),
      });
    } catch (err) {
      // Persisted to state.json, but the running relay still holds the old
      // sanctioned branch until it re-registers (next restart/rehydrate reads
      // state.json). Best-effort — the branch switch itself already succeeded —
      // but log it: silent staleness would leave the push gate following the
      // wrong branch with no signal (the CLI used to warn on stderr here).
      console.warn(
        `[hub] sanction ${branch} for ${box.name}: persisted, but the relay did not pick it up ` +
          `(${errMsg(err)}); pushes to ${branch} stay gated until \`agentbox relay restart\`.`,
      );
    }
  }
}

/** Pull the live `agentbox-ctl status --json` snapshot, or null when unreachable. */
async function liveServices(provider: Provider, box: BoxRecord): Promise<StatusReply | null> {
  const r = await boxServicesStatusRaw(provider, box).catch(() => null);
  if (!r || r.exitCode !== 0) return null;
  try {
    return JSON.parse(r.stdout) as StatusReply;
  } catch {
    return null;
  }
}

function mapLiveServices(live: StatusReply): ServicesResult {
  return {
    source: 'live',
    services: live.services.map((s) => ({
      name: s.name,
      state: s.state,
      pid: s.pid,
      restarts: s.restarts,
      lastExitCode: s.lastExitCode,
      blockedOn: s.blockedOn,
      command: s.command,
      probed: s.probed,
    })),
    tasks: live.tasks.map((t) => ({ name: t.name, state: t.state })),
    ports: live.ports.map((p) => ({ port: p.port, service: p.service })),
  };
}

// The persisted snapshot lacks pid/restarts/lastExitCode/command (the compact
// BoxStatusServiceEntry shape); fill with nulls/defaults.
function mapPersistedServices(s: CtlBoxStatus): ServicesResult {
  return {
    source: 'persisted',
    services: s.services.map((sv) => ({
      name: sv.name,
      state: sv.state,
      pid: null,
      restarts: 0,
      lastExitCode: null,
      blockedOn: [],
      command: '',
      probed: sv.probed,
    })),
    tasks: s.tasks.map((t) => ({ name: t.name, state: t.state })),
    ports: s.ports.map((p) => ({ port: p.port, service: p.service })),
  };
}

// ── fleet ops: checkpoint / prune / logs (Step 9) ──
// These moved server-side from the CLI so they run on whichever hub owns the box
// (its checkpoint store + provider credentials + running box live there).

/** The in-box ctl daemon log (mirrors the CLI's logs.ts DAEMON_LOG_PATH). */
const DAEMON_LOG_PATH = '/var/log/agentbox/ctl-daemon.log';

/** Footer warning shown in attached sessions while a checkpoint runs. */
const CHECKPOINT_NOTICE = 'Checkpoint in progress — the box will be unresponsive for a moment';
/** Longer than the relay's checkpoint RPC timeout so a stale notice self-clears. */
const CHECKPOINT_NOTICE_TTL_MS = 660_000;

/**
 * Ensure a box is running before a checkpoint capture (docker commit / cloud
 * snapshot both need the box up). Uses the provider interface uniformly so docker
 * and cloud share one path — the same probe/resume/start the CLI did inline.
 */
async function ensureBoxRunning(provider: Provider, box: BoxRecord): Promise<void> {
  const state = await provider.probeState(box);
  if (state === 'paused') await provider.resume(box);
  else if (state === 'stopped') await provider.start(box);
  else if (state === 'missing')
    throw new Error(`box ${box.name} sandbox is missing; was it destroyed?`);
}

/** Built-in cloud backends unioned with any on-disk checkpoint-store dir. */
async function allCloudBackends(): Promise<string[]> {
  return [...new Set<string>([...CLOUD_PROVIDER_NAMES, ...(await listCloudBackendDirs())])];
}

/** A built-in cloud provider by backend name (plugin backends aren't bundled here). */
async function cloudProviderForBackend(backend: string): Promise<Provider | null> {
  if (!isRuntimeProviderName(backend)) return null;
  return (await loadProviderModuleByName(backend)).provider;
}

// Repo-keyed cloud checkpoints of worker-built boxes (docs/hub-checkpoints-plan.md).
const repoCheckpoints = createRepoCheckpoints({
  listBoxes: async () => (await readState()).boxes,
  backends: allCloudBackends,
  checkpointRemover: async (backend) => {
    const cp = await cloudProviderForBackend(backend);
    return cp?.checkpoint ? (scope, ref) => cp.checkpoint!.remove(scope, ref) : null;
  },
  deleteSnapshot: async (backend, snapshotName) => {
    if (!isRuntimeProviderName(backend)) return;
    await (await loadProviderModuleByName(backend)).backend?.deleteSnapshot?.(snapshotName);
  },
  projectHashes: async () => (await listProjectsConfigured()).map((p) => p.hash),
  warn: (line) => console.warn(`[hub] ${line}`),
});

function dockerItemView(c: CheckpointInfo, def: string): CheckpointItemView {
  return {
    name: c.name,
    provider: 'docker',
    kind: c.manifest.type,
    sourceBoxName: c.manifest.sourceBoxName,
    createdAt: c.manifest.createdAt,
    isDefault: c.name === def,
  };
}

function cloudItemView(c: CloudCheckpointInfo, backend: string, def: string): CheckpointItemView {
  return {
    name: c.name,
    provider: backend,
    kind: 'snapshot',
    sourceBoxName: c.manifest.sourceBoxName,
    createdAt: c.manifest.createdAt,
    isDefault: c.name === def,
  };
}

/** One project's checkpoint rows (docker + every cloud backend), defaults marked. */
async function listSingleProjectCheckpointItems(
  projectRoot: string,
): Promise<CheckpointItemView[]> {
  const cfg = await loadEffectiveConfig(projectRoot).catch(() => null);
  const items: CheckpointItemView[] = [];
  const defDocker = cfg ? resolveDefaultCheckpoint(cfg.effective, 'docker') : '';
  for (const c of await listCheckpoints(projectRoot)) items.push(dockerItemView(c, defDocker));
  for (const backend of await allCloudBackends()) {
    const def = cfg ? resolveDefaultCheckpoint(cfg.effective, backend as ProviderKind) : '';
    for (const c of await listCloudCheckpoints(projectRoot, backend)) {
      items.push(cloudItemView(c, backend, def));
    }
  }
  return items;
}

/**
 * Every project's checkpoints (docker + cloud), grouped by store segment. The
 * checkpoint dirs are the source of truth (a checkpoint can outlive its project's
 * config); `listProjectsConfigured` only supplies the human root for labeling +
 * per-project default resolution.
 */
async function buildGlobalCheckpointListing(): Promise<CheckpointProjectView[]> {
  const projects = await listProjectsConfigured();
  const rootByHash = new Map(projects.map((p) => [p.hash, p.originalPath]));

  const dockerGroups = await listAllCheckpoints();
  const cloudGroups = await Promise.all(
    (await allCloudBackends()).map(async (backend) => ({
      backend,
      groups: await listAllCloudCheckpoints(backend),
    })),
  );

  interface Merged {
    projectRoot?: string;
    docker: CheckpointInfo[];
    cloud: { backend: string; items: CloudCheckpointInfo[] }[];
  }
  const bySegment = new Map<string, Merged>();
  const ensure = (segment: string): Merged => {
    let m = bySegment.get(segment);
    if (!m) {
      m = { projectRoot: rootByHash.get(segment.slice(0, 16)), docker: [], cloud: [] };
      bySegment.set(segment, m);
    }
    return m;
  };
  for (const g of dockerGroups) ensure(g.segment).docker = g.items;
  for (const { backend, groups } of cloudGroups) {
    for (const g of groups) ensure(g.segment).cloud.push({ backend, items: g.items });
  }

  const repoGroupOf = await repoCheckpoints.repoGroups();
  const out: CheckpointProjectView[] = [];
  for (const [segment, m] of bySegment) {
    let defDocker = '';
    const defCloud = new Map<string, string>();
    const repoGroup = repoGroupOf(segment, m.cloud);
    if (repoGroup) {
      out.push(repoGroup);
      continue;
    }
    if (m.projectRoot) {
      const cfg = await loadEffectiveConfig(m.projectRoot).catch(() => null);
      if (cfg) {
        defDocker = resolveDefaultCheckpoint(cfg.effective, 'docker');
        for (const { backend } of m.cloud) {
          defCloud.set(backend, resolveDefaultCheckpoint(cfg.effective, backend as ProviderKind));
        }
      }
    }
    const items: CheckpointItemView[] = [];
    for (const c of m.docker) items.push(dockerItemView(c, defDocker));
    for (const { backend, items: cItems } of m.cloud) {
      for (const c of cItems) items.push(cloudItemView(c, backend, defCloud.get(backend) ?? ''));
    }
    out.push({
      segment,
      projectRoot: m.projectRoot,
      label: m.projectRoot ? path.basename(m.projectRoot) : segment,
      // No project config and no repo: removable only by segment.
      ...(m.projectRoot ? {} : { unmatched: true }),
      items,
    });
  }
  out.sort((a, b) => a.label.localeCompare(b.label) || a.segment.localeCompare(b.segment));
  return out;
}

/**
 * Clear a now-deleted checkpoint's dangling default-checkpoint config pointers.
 * Sweeps the global + per-provider keys; clears whichever the PROJECT layer set to
 * `ref`, and warns for one set in a layer we can't auto-edit (global / yaml). The
 * exact sweep the CLI's `rmSub` did — moved server-side with the delete.
 */
async function sweepDanglingDefaults(
  projectRoot: string,
  ref: string,
): Promise<{ clearedKeys: string[]; warnedKeys: string[] }> {
  const clearedKeys: string[] = [];
  const warnedKeys: string[] = [];
  const cfg = await loadEffectiveConfig(projectRoot).catch(() => null);
  if (!cfg) return { clearedKeys, warnedKeys };
  const projectBox = cfg.layers.project.values.box;
  const eff = cfg.effective.box;
  const defKeys = [
    ['box.defaultCheckpoint', projectBox?.defaultCheckpoint, eff.defaultCheckpoint],
    [
      'box.defaultCheckpointDocker',
      projectBox?.defaultCheckpointDocker,
      eff.defaultCheckpointDocker,
    ],
    [
      'box.defaultCheckpointDaytona',
      projectBox?.defaultCheckpointDaytona,
      eff.defaultCheckpointDaytona,
    ],
    [
      'box.defaultCheckpointHetzner',
      projectBox?.defaultCheckpointHetzner,
      eff.defaultCheckpointHetzner,
    ],
    [
      'box.defaultCheckpointVercel',
      projectBox?.defaultCheckpointVercel,
      eff.defaultCheckpointVercel,
    ],
    ['box.defaultCheckpointE2b', projectBox?.defaultCheckpointE2b, eff.defaultCheckpointE2b],
  ] as const;
  for (const [key, projectValue, effectiveValue] of defKeys) {
    if (projectValue === ref) {
      await unsetConfigValue('project', key, projectRoot).catch(() => {});
      clearedKeys.push(key);
    } else if (effectiveValue === ref) {
      warnedKeys.push(key);
    }
  }
  return { clearedKeys, warnedKeys };
}

/**
 * Delete a checkpoint from every store that has it (or just `provider`'s), then
 * clear any dangling default-checkpoint pointer. Docker is always a candidate
 * (removeDockerCheckpoint no-ops when absent); cloud backends are pre-resolved so
 * we only act on the ones that actually have `ref`. No confirm here — the CLI owns
 * the TTY confirm before calling.
 */
async function removeCheckpointEverywhere(
  projectRoot: string,
  ref: string,
  provider?: string,
): Promise<CheckpointRemoveResult> {
  const wantDocker = !provider || provider === 'docker';
  const cloudHits: string[] = [];
  for (const backend of await allCloudBackends()) {
    if (provider && provider !== backend) continue;
    if (await resolveCloudCheckpoint(projectRoot, backend, ref)) cloudHits.push(backend);
  }

  const removed: string[] = [];
  const failedBackends: string[] = [];
  if (wantDocker && (await removeDockerCheckpoint(projectRoot, ref))) removed.push('docker');
  for (const backend of cloudHits) {
    try {
      const cp = await cloudProviderForBackend(backend);
      // `cloudHits` means the checkpoint IS on disk for this backend, so a missing
      // provider / checkpoint hook (e.g. a plugin backend not bundled in the hub)
      // is a genuine can't-remove — record it as failed, NOT removed. Reporting a
      // delete that didn't happen would leave the snapshot on disk while the CLI
      // says it's gone.
      if (!cp?.checkpoint) {
        failedBackends.push(backend);
        continue;
      }
      await cp.checkpoint.remove(projectRoot, ref);
      removed.push(backend);
    } catch {
      failedBackends.push(backend);
    }
  }

  if (removed.length === 0) {
    if (failedBackends.length > 0) {
      return {
        ok: false,
        error: `failed to remove checkpoint ${ref} from: ${failedBackends.join(', ')}`,
      };
    }
    return { ok: false, error: `checkpoint not found: ${ref}` };
  }
  const { clearedKeys, warnedKeys } = await sweepDanglingDefaults(projectRoot, ref);
  return { ok: true, removed, clearedKeys, warnedKeys };
}

/** Live project roots whose per-project config must survive `prune --all`. */
async function liveProjectRootsForPrune(): Promise<string[]> {
  try {
    return (await listBoxes())
      .map((b) => b.projectRoot)
      .filter((p): p is string => typeof p === 'string');
  } catch {
    return [];
  }
}

/** General (docker + orphan-config) prune. Dry-run changes nothing. */
async function pruneGeneral(all: boolean, dryRun: boolean): Promise<PruneView> {
  const protectedPaths = all ? await liveProjectRootsForPrune() : [];
  const result = await pruneBoxes({ all, dryRun });
  const projectConfigs = all
    ? (await pruneOrphanProjectConfigs({ dryRun, protectedPaths })).removed.map(
        (r) => r.originalPath,
      )
    : [];
  return { kind: 'general', result, projectConfigs };
}

/**
 * Enumerate a cloud provider's untracked sandboxes (created by us — a friendly
 * name — but not in this fleet's state). Returns the backend so the caller can
 * delete + reap. The filter keeps only sandboxes whose name carries our
 * friendly-name marker, so a co-tenant's sandboxes are never touched.
 */
async function enumerateCloudOrphans(provider: string): Promise<
  | {
      ok: true;
      backend: Pick<import('@agentbox/core').CloudBackend, 'destroy'>;
      orphans: CloudSandboxSummary[];
    }
  | { ok: false; error: string }
> {
  if (!isRuntimeProviderName(provider)) return { ok: false, error: `unknown provider ${provider}` };
  const [listed, state] = await Promise.all([listProviderSandboxes(provider), readState()]);
  if (!listed) {
    return { ok: false, error: `${provider} backend can't enumerate sandboxes for prune` };
  }
  const knownIds = new Set<string>();
  for (const b of state.boxes) {
    if ((b.provider ?? 'docker') === provider && b.cloud?.sandboxId)
      knownIds.add(b.cloud.sandboxId);
  }
  const orphans = listed.list.filter(
    (sb) => !knownIds.has(sb.sandboxId) && (sb.name ?? '').length > 0,
  );
  return { ok: true, backend: listed.backend, orphans };
}

/**
 * Every sandbox the provider's backend lists, tracked or not, with a destroy:
 * prune filters it to orphans, the lab benchmark sweep matches it by box name
 * (docs/bench-lab-plan.md). Null when the provider cannot enumerate.
 */
export async function listProviderSandboxes(provider: string): Promise<{
  list: CloudSandboxSummary[];
  destroy(sandboxId: string): Promise<void>;
  backend: Pick<import('@agentbox/core').CloudBackend, 'destroy'>;
} | null> {
  if (!isRuntimeProviderName(provider)) return null;
  const mod = await loadProviderModuleByName(provider);
  if (mod.ensureCredentials) await mod.ensureCredentials();
  const backend = mod.backend;
  if (!backend?.list) return null;
  return {
    list: await backend.list(),
    destroy: (sandboxId) => backend.destroy({ sandboxId }),
    backend,
  };
}

function orphanView(sb: CloudSandboxSummary): CloudOrphanView {
  return { sandboxId: sb.sandboxId, name: sb.name, state: sb.state, createdAt: sb.createdAt };
}

/** Parse `git status --porcelain=v2 --branch` into a live git summary. */
function parseGitStatus(out: string): GitInfo {
  let branch: string | undefined;
  let ahead = 0;
  let behind = 0;
  let dirty = false;
  for (const line of out.split('\n')) {
    if (line.startsWith('# branch.head ')) {
      branch = line.slice('# branch.head '.length).trim();
    } else if (line.startsWith('# branch.ab ')) {
      const m = line.match(/\+(\d+)\s+-(\d+)/);
      if (m) {
        ahead = Number(m[1]);
        behind = Number(m[2]);
      }
    } else if (line.length > 0 && !line.startsWith('#')) {
      dirty = true;
    }
  }
  // git reports '(detached)' for a detached HEAD — surface it as no branch.
  return { ok: true, branch: branch === '(detached)' ? undefined : branch, dirty, ahead, behind };
}

// ── host "open in" launchers ──
// These re-shell the installed CLI (`agentbox open ...`), which owns the SSH
// alias / codex:// deep link / terminal-spawn / IDE-launch logic — the same
// pattern the relay uses for cp/checkpoint host actions (host-actions.ts). They
// launch host GUI apps, so they only work on a localhost hub on macOS.

/** Whether this hub can launch host GUI apps: the user's own Mac, not a remote profile. */
function canOpenInHostApps(): boolean {
  return hubProfile() === 'localhost' && process.platform === 'darwin';
}

/**
 * Turn an execFile rejection from a re-shelled `agentbox` command into a
 * human-readable error. The CLI reports failures through clack `log.error`,
 * which lands on stdout wrapped in gutter glyphs and ANSI codes, so prefer
 * stdout over stderr, strip the decoration, and drop empty lines.
 */
function cleanCliError(e: { stderr?: string; stdout?: string; message?: string }): string {
  const raw = e.stdout?.trim() || e.stderr?.trim() || e.message || 'command failed';
  const cleaned = raw
    .replace(/[\u0000-\u001f]+/g, '\n') // ANSI/control bytes (incl. ESC) -> line breaks
    .replace(/\[[0-9;]*m/g, '') // leftover ANSI colour codes
    .split('\n')
    .map((line) => line.replace(/^[^\p{L}\p{N}'"(]+/u, '').trim()) // drop leading gutter glyphs/punct
    .filter((line) => line.length > 0)
    .join(' ');
  return cleaned || 'command failed';
}

// Cache the target probe: it spawns a `node` process (`open --targets`), and app
// installs change rarely, so a page load shouldn't re-spawn it every time.
const OPEN_TARGETS_TTL_MS = 60_000;
let openTargetsCache: { at: number; value: OpenTargetsReport } | null = null;

/** Probe installed host apps via the CLI's `open --targets --json` (cached). */
async function probeOpenTargets(): Promise<OpenTargetsReport | null> {
  const now = Date.now();
  if (openTargetsCache && now - openTargetsCache.at < OPEN_TARGETS_TTL_MS) {
    return openTargetsCache.value;
  }
  const entry = process.env['AGENTBOX_CLI_ENTRY'];
  if (!entry) return null;
  try {
    const { stdout } = await execFileAsync(
      process.execPath,
      [entry, 'open', '--targets', '--json'],
      {
        timeout: 10_000,
      },
    );
    const value = JSON.parse(stdout) as OpenTargetsReport;
    openTargetsCache = { at: now, value };
    return value;
  } catch {
    return null;
  }
}

export function createHubBackend(handle: RelayServerHandle): HubBackend {
  // Ship a box's last turns before it stops, pauses or goes away (usage
  // dashboard Phase 4a), then bring the usage stats up to date with them.
  const flushHistoryBefore = lifecycleHistoryFlush({
    ...(handle.history ? { relayHistory: handle.history } : {}),
    afterFlush: refreshUsageAfterFlush,
    log: (line) => console.warn(`[hub] ${line}`),
  });
  // Reverse-adoption: drive a box the control box knows only from its Store
  // registration (PC-created / independent) by reconstructing its local record on
  // demand. Threaded into every provider-driven path below.
  const hydrate: HydrateFn = (bid) => hydrateRegisteredBox(handle, bid);

  // Domain slices (see lib/backend/). Each gets only the seams it needs, so it
  // is testable without a relay handle and reviewable without this file.
  // Title, working-on line and tokens per agent, from the shipped history.
  const liveStatus = createLiveStatus({
    history: () => globalThis.__AGENTBOX_HUB_HISTORY,
    notify: () => handle.hubNotifier.notify(),
  });
  liveStatus.start();

  const backendDeps: BackendDeps = {
    notify: () => handle.hubNotifier.notify(),
    async liveBoxIds() {
      // Local records UNION Store registrations: on a control box a PC's cloud
      // box has a registration and no local record, and treating it as gone
      // would unassign its tasks on every dashboard poll.
      const [local, registered] = await Promise.all([
        listBoxes().catch(() => []),
        handle.store.listBoxes().catch(() => []),
      ]);
      return new Set([...local.map((b) => b.id), ...registered.map((r) => r.boxId)]);
    },
    jobs: () => loadQueue().catch(() => []),
    ...createBoxFactSeams({
      listBoxes: () => listBoxes(),
      readBoxRecord: async (id) => (await readState()).boxes.find((b) => b.id === id),
      providerForBox,
      // The repo behind a box, for the workspace join. A host checkout answers
      // from `git remote`; a box this hub only drives through its registration
      // (no clone here) answers from what the registration recorded.
      async originUrlOf(box) {
        const root = box.projectRoot;
        if (root && !isHubWorkerClone(root) && existsSync(root)) {
          const origin = await hostOriginOf(root);
          if (origin) return origin;
        }
        const reg = await handle.store.getBox(box.id).catch(() => undefined);
        return reg?.originUrl ?? undefined;
      },
    }),
    pendingApprovalBoxIds: () => handle.prompts.all().map((p) => p.boxId),
    async projectBranch(projectId) {
      const root = await resolveProjectPath(projectId);
      return root ? readCurrentBranch(root) : undefined;
    },
    projectRoot: async (projectId) => (await resolveProjectPath(projectId)) ?? undefined,
  };
  // The relay records a push a box made with its own credentials (a leased or
  // `direct` push), and has no provider modules to measure it with — it never
  // creates or drives a box. It runs in THIS process, so hand it the reader.
  configureBoxPushStat(backendDeps.boxPushStat ?? null);
  installActivityBoxContext(backendDeps, handle.store);
  const checkouts = createCheckoutBackend(backendDeps);
  const skills = createSkillsBackend({
    store: () => globalThis.__AGENTBOX_HUB_CUSTODY ?? null,
    maxTarballBytes: () => globalThis.__AGENTBOX_HUB_CUSTODY_MAX_BLOB_BYTES,
    boxIds: async () => [...(await backendDeps.liveBoxIds())],
    async probeState(id) {
      const rp = await resolveBoxProvider(id, hydrate);
      return rp ? rp.provider.probeState(rp.box) : 'missing';
    },
    async exec(id, argv) {
      const rp = await resolveBoxProvider(id, hydrate);
      if (!rp) throw new Error(`box ${id} not found`);
      return rp.provider.exec(rp.box, argv, { user: 'vscode' });
    },
    log: (m) => console.warn(`[hub] ${m}`),
  });
  const pcSkills = createPcSkillsBackend(
    pcSkillsDeps(handle, {
      store: () => globalThis.__AGENTBOX_HUB_CUSTODY ?? null,
      maxTarballBytes: () => globalThis.__AGENTBOX_HUB_CUSTODY_MAX_BLOB_BYTES,
      skillsChanged: (names) => skills.skillsChanged(names),
      skillsRepaired: (names) => skills.skillsRepaired(names),
    }),
  );
  // One per hub: it caches each account's last usage-endpoint read.
  const accountLimits = createLimitsSource({
    readSecret: (agent, id) => readAccountSecret(agent, id),
    transcriptLimits: async (subscription) =>
      (await globalThis.__AGENTBOX_HUB_HISTORY?.repo.accountLimits(subscription)) ?? null,
    log: (line) => process.stdout.write(`agentbox-hub: ${line}\n`),
  });
  // A box records its account in state.json AND in its relay registration;
  // a Store-only box has only the latter, and must still block `credentials rm`.
  const accounts = createAccountBackend({
    limits: accountLimits,
    // On the relay's per-(agent, account) chain: a renew never pushes at the
    // same time as a box's refresh fan-out of that account.
    runPropagate: (agent, id) =>
      handle.credentialsFanout
        ? handle.credentialsFanout.runExclusive(agent, id, () => cliPropagate(agent, id))
        : cliPropagate(agent, id),
    // Imports mirror a login into the hub's custody; `rm` drops its copies.
    custody: () => handle.custody ?? null,
    authEvidence: async (subscription) =>
      (await globalThis.__AGENTBOX_HUB_HISTORY?.repo.accountAuth(subscription)) ?? null,
    // A local box is in both: its state.json record (the richer one) wins.
    boxes: async () => {
      const local = (await readState()).boxes;
      const seen = new Set(local.map((b) => b.id));
      return [
        ...local,
        ...(await handle.store.listBoxes().catch(() => []))
          .filter((r) => !seen.has(r.boxId))
          .map((r) => ({ name: r.name, ...(r.accounts ? { accounts: r.accounts } : {}) })),
      ];
    },
  });
  const accountLogin = createAccountLoginBackend({
    renew: (agent, id) => accounts.renewAccount(agent, id),
  });
  const gitAccounts = createGitAccountsBackend({
    // The repos an access check may probe: what boxes registered and what
    // workspaces name, never anything a client sends.
    knownRepoUrls: async () => {
      const regs = await handle.store.listBoxes().catch(() => []);
      const ws = await listWorkspaceRecords().catch(() => []);
      return [
        ...regs.map((r) => r.originUrl ?? ''),
        ...ws.flatMap((w) => w.projects.map((p) => p.repoUrl ?? '')),
      ].filter((u) => u.length > 0);
    },
  });
  const gitAccountLogin = createGitAccountLoginBackend({
    save: (input, opts) => gitAccounts.saveGitAccount(input, opts),
    inactiveReason: async () => (await gitAccounts.listGitAccounts()).reason ?? 'unavailable',
  });
  const workspaces = createWorkspaceBackend(backendDeps);
  const custodySlugs = createProjectCustodySlugs();
  const prSync = createGithubPrSync(backendDeps);
  const timeline = createTimelineBackend(backendDeps, { sync: prSync });
  const boxPrs = createBoxPrLookup({ sync: prSync });
  const managers = createManagerBackend(backendDeps, {
    workspaceView: (id) => workspaces.getWorkspace(id),
  });

  /**
   * The repo a project's boxes are cloned from. A control box's projects ARE
   * repos — it holds no working copy — so the origin comes from a box
   * registration rather than from `git remote` in a folder that isn't there.
   */
  async function projectRepoUrl(projectId: string): Promise<string | null> {
    const path = await resolveProjectPath(projectId);
    if (path && existsSync(path)) {
      const origin = await hostOriginOf(path);
      if (origin) return origin;
    }
    // The folder is gone (or has no origin): fall back to what the registry
    // recorded while it was there, then to a box registration's git identity.
    const entry = (await listProjectsConfigured()).find((e) => e.hash === projectId);
    if (entry?.originUrl) return entry.originUrl;
    const regs = await handle.store.listBoxes().catch(() => []);
    for (const reg of regs) {
      if (!reg.originUrl) continue;
      if (registrationProjectKey(reg).id === projectId) return reg.originUrl;
    }
    return null;
  }

  /**
   * Enqueue a create on the control-plane queue — the path that leases a push
   * token, clones the repo and overlays the custody seed. Used when there is no
   * host checkout to build from, which on a control box is always.
   *
   * Returns the create-job id; `getJob` resolves it from the Store and the worker
   * writes `~/.agentbox/logs/queue-<id>.log`, so the UI follows it exactly like a
   * local queue job.
   */
  async function createViaControlPlane(input: CreateBoxInput): Promise<CreateBoxResult> {
    if (process.env.AGENTBOX_HUB_WORKER !== 'on' || !handle.store.enqueueCreateJob) {
      const what = input.repoUrl ?? `project ${input.projectId ?? '(none)'}`;
      return {
        ok: false,
        error: `${what} has no folder on this machine, and this hub has no create worker to clone it with`,
      };
    }
    // The CLI sends `repoUrl` directly (it holds the origin); the web UI sends a
    // projectId whose repo the hub resolves. Prefer the explicit repoUrl.
    const repoUrl =
      input.repoUrl ?? (input.projectId ? await projectRepoUrl(input.projectId) : null);
    if (!repoUrl) {
      return {
        ok: false,
        error: `project ${input.projectId ?? '(none)'} has no repo URL — a hub create clones from the origin, so the project must have one`,
      };
    }
    const mapped = controlPlaneCreateRequest(input, repoUrl);
    if (!mapped.ok) return { ok: false, error: mapped.error };
    // The hub egress proxy: the client sends a mode, the upstream is THIS
    // hub's address (llm-accounts Phase 7). No project config here: the mode
    // falls back to this hub's own global `llm.proxy`.
    try {
      const llmProxy = resolveLlmProxyRecord(
        mapped.request.provider ?? 'docker',
        (await loadEffectiveConfig(os.homedir())).effective.llm,
        input.opts?.llmProxy,
      );
      if (llmProxy) mapped.request.opts = { ...mapped.request.opts, llmProxy };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
    if (mapped.dropped.length > 0) {
      // Says so out loud rather than building a box that quietly is not what was
      // asked for. Reaches a CLI as a job-log warning; a client that shows no
      // logs still has it in the hub's own.
      console.warn(
        `[hub] ` +
          providerWarning(
            `this hub does not understand ${mapped.dropped.join(', ')} — the box is being built without ${mapped.dropped.length === 1 ? 'it' : 'them'} (upgrade the control box)`,
          ),
      );
    }
    const id = randomUUID();
    await handle.store.enqueueCreateJob({
      id,
      status: 'queued',
      request: mapped.request,
      createdAt: new Date().toISOString(),
    });
    return { ok: true, jobId: id };
  }
  const hub: HubBackend = {
    ...checkouts,
    ...skills,
    ...pcSkills,
    ...createHostSessionsBackend(),
    ...accounts,
    ...accountLogin,
    ...createGitIdentityBackend(),
    ...createGitAccessBackend(),
    ...gitAccounts,
    ...gitAccountLogin,
    ...workspaces,
    ...managers,
    ...timeline,
    // authMode is layered on by source.ts (an env-derived concern), so the host
    // backend produces everything else.
    async getData(opts): Promise<Omit<HubState, 'authMode'>> {
      const [listed, jobs] = await Promise.all([listBoxes(), loadQueue()]);
      // Workspace facts for the two payload fields they own. Read once here so
      // the mapping below stays synchronous.
      const [workspaceViews, wsByProject, taskSummaries, managerByBox] = await Promise.all([
        workspaces.listWorkspaces().catch(() => []),
        workspaces.workspaceIdByProject().catch(() => new Map<string, string>()),
        workspaces.taskSummaries().catch(() => ({
          byBox: new Map<string, BoxTaskSummary>(),
          byJob: new Map<string, BoxTaskSummary>(),
        })),
        managers.managerByBox().catch(() => new Map<string, string>()),
      ]);
      const prOf = await boxPrs.resolver(wsByProject);
      // `?live=1` (opt-in, expensive — mirrors providers' `?freshness=1`): refresh
      // each cloud box's `state` with an authoritative SDK probe before mapping.
      // Off the default path — a plain listing shows the fast persisted state.
      if (opts?.live) await applyLiveCloudStates(listed);
      // Surface in-flight create jobs as synthetic `creating` boxes (and just-
      // failed ones as `error`) until the real box lands in listBoxes() and
      // takes over — matched by the boxId the worker writes back to the manifest.
      const liveIds = new Set(listed.map((b) => b.id));
      const liveSandboxIds = new Set(
        listed.map((b) => b.cloud?.sandboxId).filter((s): s is string => Boolean(s)),
      );
      const jobBoxes: Box[] = [];
      for (const j of jobs) {
        // A prepare (image-bake) job produces an artifact, not a box — it never
        // surfaces in the box list (its progress is provider status instead).
        if (j.kind === 'prepare') continue;
        if (j.boxId && liveIds.has(j.boxId)) continue;
        const jobTasks = taskSummaries.byJob.get(j.id);
        const jobManager = managerByBox.get(j.id);
        const withTasks = (box: Box): Box => ({
          ...box,
          ...(jobTasks ? { tasks: jobTasks } : {}),
          ...(jobManager ? { managerId: jobManager } : {}),
        });
        if (j.status === 'queued' || j.status === 'running')
          jobBoxes.push(withTasks(mapJobToBox(j, 'creating')));
        else if (j.status === 'failed') jobBoxes.push(withTasks(mapJobToBox(j, 'error')));
      }
      const allRegistrations = await handle.store.listBoxes().catch(() => []);
      // Boxes the Store holds but this VPS's local state doesn't — i.e.
      // registered from a PC. Deduped by box id AND sandbox id (a box the
      // control box created locally is in both, under possibly different ids).
      const registered = allRegistrations.filter(
        (r) => !liveIds.has(r.boxId) && !(r.sandboxId && liveSandboxIds.has(r.sandboxId)),
      );
      const registeredBoxes = registered.map(mapRegistrationToBox);
      // A local box whose project folder is gone (every control-box create: it
      // builds from a per-job clone and deletes it) has no project card to group
      // under. Its own registration carries the durable identity — the repo — so
      // regroup it there, which is also what gives the card the repo's name
      // instead of the clone dir's.
      const regByBoxId = new Map(allRegistrations.map((r) => [r.boxId, r]));
      const repoGrouped = new Map<string, ProjectRegrouping>();
      for (const b of listed) {
        const root = projectRootOf(b);
        if (!isHubWorkerClone(root) && existsSync(root)) continue;
        const reg = regByBoxId.get(b.id);
        if (!reg) continue;
        const { id, repo } = registrationProjectKey(reg);
        repoGrouped.set(b.id, { projectId: id, repo, reg });
      }
      // Each registered box needs a project to render under (the dashboard groups
      // strictly by projectId). Add a synthetic one per new project key not
      // already produced by listProjects — sharing the box row's id.
      const projects = await Promise.all(
        (await listProjects(listed)).map(async (p) => ({
          ...p,
          custodySlugs: await custodySlugs.local(p),
        })),
      );
      const projectIds = new Set(projects.map((p) => p.id));
      // Repo-identity cards for the regrouped local boxes, before the registered
      // ones (same shape, same dedupe by project id).
      for (const { projectId, repo, reg } of repoGrouped.values()) {
        if (projectIds.has(projectId)) continue;
        projectIds.add(projectId);
        projects.push({
          id: projectId,
          name: repo,
          repo,
          defaultBranch: reg.worktrees?.[0]?.branch ?? 'main',
          provider: reg.backend ?? 'cloud',
          createdAt: Date.parse(reg.createdAt ?? reg.registeredAt) || Date.now(),
          ...custodyIdentityFromRegistration(reg),
          custodySlugs: custodySlugs.registered(reg),
        });
      }
      for (const reg of registered) {
        const { id, repo } = registrationProjectKey(reg);
        if (projectIds.has(id)) continue;
        projectIds.add(id);
        projects.push({
          id,
          name: repo,
          repo,
          defaultBranch: reg.worktrees?.[0]?.branch ?? 'main',
          provider: reg.backend ?? 'cloud',
          createdAt: Date.parse(reg.createdAt ?? reg.registeredAt) || Date.now(),
          // The registration carries the box's git identity — thread it onto the
          // synthetic project so the seed/custody panel can resolve its custody
          // slug (`seedSlugsFor`). Without this, the primary self-hosted control
          // box (SQLite store, no Postgres source) shows an empty panel even when
          // custody genuinely holds the seed.
          ...custodyIdentityFromRegistration(reg),
          custodySlugs: custodySlugs.registered(reg),
        });
      }
      // Resolved before mapping because `mapBox` is sync and the git answer is a
      // filesystem probe; the resolver caches per project root, so a fleet of
      // boxes over three projects costs three stats, not one per box.
      const hasGitOf = boxHasGitResolver();
      // One store read per listing: label + kind for every box's named accounts.
      const accountFile = await readAccounts().catch(() => null);
      const withTasks = (box: Box): Box => {
        const summary = taskSummaries.byBox.get(box.id);
        const managerId = managerByBox.get(box.id);
        const pr = prOf(box);
        const accountsInfo = accountsInfoOf(box.accounts, accountFile);
        const subscriptions = subscriptionsOf(box);
        return {
          ...box,
          ...(subscriptions ? { subscriptions } : {}),
          ...(summary ? { tasks: summary } : {}),
          ...(managerId ? { managerId } : {}),
          ...(pr ? { pr } : {}),
          ...(accountsInfo ? { accountsInfo } : {}),
        };
      };
      const listedBoxes = await Promise.all(
        listed.map(async (b) =>
          withTasks(
            withRegisteredAgent(
              {
                ...mapBox(
                  b,
                  repoGrouped.get(b.id),
                  regByBoxId.get(b.id)?.originUrl,
                  await hasGitOf(b),
                ),
                ...originOfRegistration(regByBoxId.get(b.id)),
              },
              regByBoxId.get(b.id),
            ),
          ),
        ),
      );
      return {
        user: currentUser(),
        projects: projects.map((p) => {
          const wsId = wsByProject.get(p.id);
          return wsId ? { ...p, workspaceId: wsId } : p;
        }),
        workspaces: workspaceViews,
        boxes: [
          ...jobBoxes,
          ...(await Promise.all(
            [...listedBoxes, ...registeredBoxes.map(withTasks)].map((b) => liveStatus.apply(b)),
          )),
        ],
        // Block-mode approvals live in-process on the relay handle, not the Store.
        approvals: handle.prompts.all().map(mapApproval),
        providers: await withRemoteProviders(listProviders(jobs)),
        controlPlane: await readControlPlane(),
      };
    },
    async providersWithFreshness(opts): Promise<ProviderOption[]> {
      const fresh = await listProvidersWithFreshness(
        await withRemoteProviders(listProviders(await loadQueue())),
      );
      return opts?.expandRemoteDockerHosts ? expandRemoteDockerHosts(fresh) : fresh;
    },
    start: (id) =>
      runLifecycle(
        id,
        async (box, provider) => {
          // The box's *compute* lifecycle: docker `start` rejects a paused
          // container, so probe first. No-op when already running (idempotent).
          // Restoring the agent's tmux session is deliberately NOT done here — it
          // is box IO (read per-box session pointers, relaunch a detached tmux
          // over exec) that lives on the direct IO plane. The CLI layers
          // `restoreAgentSessions` on after this returns; a hub-UI/tray start
          // brings the box up and the agent resumes on next attach.
          const state = await provider.probeState(box);
          if (state === 'running') return;
          if (state === 'paused') await provider.resume(box);
          else await provider.start(box);
          // Refresh the box's SSH-config alias now it's back online (IP may have changed).
          await hubWriteSshConfig(box, provider);
        },
        hydrate,
      ),
    pause: (id) =>
      runLifecycle(
        id,
        async (box, provider) => {
          await flushHistoryBefore(box, provider, 'pause');
          await provider.pause(box);
        },
        hydrate,
      ),
    resume: (id) =>
      runLifecycle(
        id,
        async (box, provider) => {
          await provider.resume(box);
          // Refresh the box's SSH-config alias now it's back online (IP may have changed).
          await hubWriteSshConfig(box, provider);
        },
        hydrate,
      ),
    stop: (id) =>
      runLifecycle(
        id,
        async (box, provider) => {
          await flushHistoryBefore(box, provider, 'stop');
          await provider.stop(box);
        },
        hydrate,
      ),
    screen: (id) =>
      runLifecycle(
        id,
        async (box, provider) => {
          // The open-VNC prep step: mirror `agentbox screen` so the viewer shows
          // the box's web app, not a blank X desktop. Browser-launch failures are
          // logged, not thrown — the viewer URL still works without it.
          if ((box.provider ?? 'docker') === 'docker') {
            const br = await ensureBoxBrowserShowingApp(box, provider);
            if (!br.up)
              console.warn(
                `[hub] screen ${box.name}: in-box browser failed: ${br.reason ?? 'unknown'}`,
              );
          } else {
            const br = await openWebAppOnVncScreen(box, provider);
            if (!br.opened && br.reason && br.reason !== 'no web service') {
              console.warn(`[hub] screen ${box.name}: in-box browser failed: ${br.reason}`);
            }
          }
        },
        hydrate,
      ),
    async destroy(id, opts): Promise<ActionResult> {
      // A synthetic `job:` box is a failed create with no real container — "destroy"
      // it by clearing its queue manifest (what the tray/UI Dismiss action hits).
      if (id.startsWith('job:')) {
        // Mirror runLifecycle's contract: a thrown fs error becomes { ok:false, error }.
        try {
          const jobId = id.slice('job:'.length);
          const job = await readJob(jobId);
          if (!job) return { ok: true }; // already gone — idempotent
          if (job.status !== 'failed' && job.status !== 'cancelled' && job.status !== 'done') {
            return { ok: false, error: 'box is still being created; dismiss is not available yet' };
          }
          await deleteJob(jobId);
          return { ok: true };
        } catch (err) {
          return { ok: false, error: errMsg(err) };
        }
      }
      // `hydrate` reverse-adopts a registration-only box (PC-created / worker-
      // created whose temp clone was cleaned) so `provider.destroy` tears down the
      // REAL cloud resource — not just a state reap.
      const box = await findOrHydrateBox(id, hydrate);
      if (box && isSwitchingAccount(box.id)) return { ok: false, error: SWITCHING_REFUSAL };
      if (!box) {
        // Nothing under this id to tear down. Reap any dangling Store registration
        // + custody so it stops showing, but report `not found` — we did NOT
        // confirm a teardown, so a caller must not drop a local record on the
        // strength of this (a box unknown here may be a docker box the caller
        // should retry on its own local hub, or a stale record to drop only with an
        // explicit `--force`).
        await reapStoreState(handle, id);
        return { ok: false, error: `box ${id} not found` };
      }
      try {
        const provider = await providerForBox(box);
        await flushHistoryBefore(box, provider, 'destroy');
        await provider.destroy(box, { keepSnapshot: opts?.keepSnapshot });
        // Drop the destroyed box's `~/.agentbox/ssh/config` block (regenerate from state).
        await syncAgentboxSshConfig().catch(() => {});
      } catch (err) {
        // The provider teardown FAILED (no creds here, provider unreachable, ...).
        // The resource may still be running, so do NOT reap the registration (keep
        // the box visible + retryable) and report the failure — `{ ok: true }` here
        // would let a caller drop the only record of a live sandbox, since reaping
        // the registration alone is NOT a teardown.
        return { ok: false, error: errMsg(err) };
      }
      // Confirmed teardown — now reap the now-dead Store registration + custody
      // (idempotent; also cleans up a locally-created box's lingering registration).
      await reapStoreState(handle, id);
      return { ok: true };
    },
    async rename(id, displayName): Promise<ActionResult> {
      // Pure state mutation — no provider round-trip. Empty/blank clears the label.
      // Enforce the same 60-char cap the CLI + REST route apply here, so the web
      // server action (which calls this directly, bypassing parseRenameBox) can't
      // persist an over-long label.
      try {
        if (displayName.trim().length > DISPLAY_NAME_MAX) {
          return { ok: false, error: `name too long (max ${DISPLAY_NAME_MAX} chars)` };
        }
        const { boxes } = await readState();
        const box = boxes.find((b) => b.id === id);
        if (!box) return { ok: false, error: `box ${id} not found` };
        await setBoxDisplayName(id, displayName);
        return { ok: true };
      } catch (err) {
        return { ok: false, error: errMsg(err) };
      }
    },
    // Mirror POST /admin/prompts/answer's block branch, in-process: resolving
    // the entry fulfills the Promise the /rpc handler is awaiting (box unblocks),
    // and the broadcast clears any attached-terminal footer.
    answerApproval(id, answer, cancelled, openedByClient): Promise<ActionResult> {
      const boxId = handle.prompts.boxFor(id);
      if (!boxId) return Promise.resolve({ ok: false, error: 'no pending approval' });
      // The bool is the claim: several surfaces may race to open the same
      // `open-link`, and only the first one through here gets `ok: true`.
      if (!handle.prompts.resolve(id, answer, cancelled, openedByClient)) {
        return Promise.resolve({ ok: false, error: 'no pending approval' });
      }
      handle.subscribers.broadcast(boxId, 'prompt-resolved', { id });
      return Promise.resolve({ ok: true });
    },
    async create(input: CreateBoxInput): Promise<CreateBoxResult> {
      try {
        // The canonical fork (same route, behavior differs inside): a `repoUrl`
        // (or a projectId with no local folder — a control box's projects are
        // repos, not folders) goes to the control-plane clone queue, the one path
        // that leases a token, clones the repo and applies the custody seed. A
        // resolvable local workspace goes to the file queue. Same 202 {jobId}.
        // Resolve the project by id server-side — never trust a client path.
        const workspace = input.projectId ? await resolveProjectPath(input.projectId) : null;
        const noAgent = input.agent === 'none';
        // A SERVICE agent's box hosts a daemon: an autopause or an idle lapse is
        // an outage, so it defaults to always-on. Derived from the registry row's
        // `caps.surface`, never from an agent id, and left `undefined` when there
        // is no opinion so the worker's own `box.persistent` still decides.
        //
        // Derived ABOVE the control-plane fork, not inside the local-queue branch
        // below it: a repo-based create takes that fork first, so deriving it
        // there gave a hub-cloned service box no `persistent: true` at all.
        const persistent = resolveCreatePersistent({
          spec: noAgent ? undefined : findAgentSpec(input.agent),
          flag: input.opts?.persistent,
        });
        // Refuse here rather than let the worker's `provider.create` fail: a
        // service agent on a capped provider must be told no, not handed the
        // expendable box it did not ask for.
        if (persistent) {
          const refusal = persistentRefusal((input.provider ?? 'docker').trim());
          if (refusal) return { ok: false, error: refusal };
        }
        if (input.repoUrl || !workspace || !existsSync(workspace)) {
          // Carry the derived value on the request: the control-plane mapping
          // only forwards `opts.persistent`, so an unset one would drop it.
          return await createViaControlPlane(
            persistent === undefined ? input : { ...input, opts: { ...input.opts, persistent } },
          );
        }
        // Provider gate (defense-in-depth: a client could bypass the disabled UI
        // option). Default docker; reject unknown kinds and unconfigured providers.
        const provider = (input.provider ?? 'docker').trim();
        // A host-qualified `docker:<alias>` / `remote-docker:<alias>` spec targets a
        // registered remote-docker host — validate the alias (the worker parses the
        // spec out of providerName). Bare names take the configured-provider gate.
        const spec = parseProviderSpec(provider);
        if (spec.remoteHost) {
          const alias = spec.remoteHost;
          const rd = await import('@agentbox/sandbox-remote-docker');
          if (!rd.getHostAlias(alias)) {
            return {
              ok: false,
              error: `unknown remote-docker host '${alias}' — add it in Settings`,
            };
          }
        } else if (!isProviderKind(provider)) {
          // Provider PLUGIN: registration in ~/.agentbox/plugins.json is the
          // gate. Plugins own their own setup story (a `prepare` step is
          // optional for them), so there is no prepared-state `base` marker to
          // check — `isProviderConfigured` would reject every one of them.
          if (!isRuntimeProviderName(provider))
            return { ok: false, error: `unknown provider ${provider}` };
        } else {
          if (!isProviderConfigured(provider)) {
            // With a control box configured, cloud boxes are ITS job — this UI
            // is a mirror, not a second create path — so say where to go rather
            // than tell the user to set up a provider this host won't use.
            const hub = isHubRoutableProvider(provider) ? await resolveRemoteHub() : null;
            if (hub) {
              return {
                ok: false,
                error: `create ${provider} boxes on the control box (${hub.url}) — this host mirrors its state`,
              };
            }
            return { ok: false, error: `provider ${provider} is not set up on this host` };
          }
        }
        // Remember what this create picked, so the next open of a create picker
        // (web, tray) starts from it. Past the gates above, so a refused create
        // records nothing; at ENQUEUE rather than on the worker's success,
        // because it is a UI default and the provider the user just chose is the
        // right pre-selection even if that build later fails. Update-only, so a
        // control box's per-job clone can never register itself as a project.
        // An agentless create records only the provider: "I once made a bare
        // box" is no evidence about which agent to pre-select.
        if (!isHubWorkerClone(workspace)) {
          void recordProjectLastUsed(workspace, {
            provider,
            ...(noAgent ? {} : { agent: input.agent }),
          }).catch(() => {});
        }
        // For a no-agent box `agent` is inert (the worker ignores it when noAgent);
        // keep a valid placeholder so the closed QueueAgentKind union holds.
        const agent: QueueAgentKind =
          input.agent === 'claude' || input.agent === 'none' ? 'claude-code' : input.agent;
        const name = input.name?.trim() || undefined;
        // Base ref for the box's per-box branch (else HEAD). Validate against the
        // host repo up front so a typo fails here, not mid-build.
        const fromBranch = input.fromBranch?.trim() || undefined;
        if (fromBranch) {
          const v = await verifyFromBranch(workspace, fromBranch);
          if (!v.ok) return { ok: false, error: v.error };
          // Cloud providers seed via `git clone --branch <ref>`, which only accepts
          // branch/tag names — a SHA passes rev-parse but fails at provisioning, so
          // reject it here rather than leave a half-built box.
          if (provider !== 'docker' && SHA_RE.test(fromBranch)) {
            return {
              ok: false,
              error: `base ref "${fromBranch}" is a commit SHA; ${provider} boxes can only branch from a branch or tag name`,
            };
          }
        }
        // Setup wizard: seed the agent's first turn to generate agentbox.yaml.
        // Inert for a no-agent box (nothing to run it).
        const setupWizard = !noAgent && input.setupWizard === true;
        // Enqueue a detached create job (the same pipeline as `agentbox <agent>
        // -i`): the worker runs createBox() — including the full sync layer —
        // then starts the agent in a detached tmux session (unless noAgent, which
        // stops after create, like `agentbox create`). It never attaches. The
        // worker names the box from `createOpts.name` (like the CLI's
        // pickCreateOpts), so the typed name must go there, not only on boxName.
        // Box-shaping knobs the CLI `create` resolved (image, snapshot, limits,
        // carry, size/location, credential-sync, ...). Threaded end-to-end so a
        // hub-routed create builds the SAME box the old inline path did — dropping
        // one is an invisible capability regression. Absent (web-UI create) → the
        // worker's config defaults. `workspace`/`name`/`fromBranch` are authoritative
        // here (resolved server-side), so they win over any opts echo.
        const o = input.opts ?? {};
        // The host-boundary gates (`carry:`, model auth) run HERE, before the job
        // is queued — the same front-loading the CLI's `-i` path does. A client
        // that ran the preflight replays its answers; one that did not gets each
        // prompt's fallback, and a `required` one (carry, which moves host
        // secrets) fails the create loudly instead of silently skipping.
        let gated;
        try {
          gated = await runCreateGates({
            workspace,
            agent: input.agent,
            ask: answerMapAsker(o.promptAnswers as PromptAnswer[] | undefined),
            // Both are the API equivalents of a CLI flag, so they are threaded
            // INTO the gate rather than merged with its answer afterwards —
            // precedence lives in one place, and an explicit empty
            // `borrowCredentials` (a deliberate "none") cannot lose to a
            // fall-through.
            ...(o.carryYes ? { carryYes: true } : {}),
            // A CLI create ran this same gate on the host and posts its answer;
            // a skip has to arrive as a decision, not as an absent one, or the
            // `required` carry prompt is re-asked with nobody there to answer.
            ...(o.carrySkip ? { carrySkip: true } : {}),
            // `--carry ask`'s API twin. Accepted on the wire since the preflight
            // shipped but never threaded here, so a GUI client could show the
            // table again and then create a box that silently reused the grant.
            ...(o.carryAsk ? { carryAsk: true } : {}),
            ...(o.borrowCredentials !== undefined
              ? { borrowCredentials: o.borrowCredentials }
              : {}),
          });
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : String(err) };
        }
        if (gated.cancelled) return { ok: false, error: 'create cancelled' };
        let accounts: Record<string, string> = {};
        try {
          accounts = await resolveCreateAccounts({
            workspace,
            ...(input.agent ? { agent: input.agent } : {}),
            ...(o.accounts ? { accounts: o.accounts } : {}),
            borrowCredentials: gated.borrowCredentials,
          });
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : String(err) };
        }
        const gitIdentity = await createGitIdentity(o.gitIdentity);
        // The hub egress proxy (llm-accounts Phase 7): the mode is the client's
        // or the project's; port and URL are THIS hub's (global config only).
        let llmProxy: LlmProxyRecord | undefined;
        try {
          llmProxy = resolveLlmProxyRecord(
            provider,
            (await loadEffectiveConfig(os.homedir())).effective.llm,
            o.llmProxy ?? (await loadEffectiveConfig(workspace)).effective.llm.proxy,
          );
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : String(err) };
        }
        // Declined after a re-review: withdraw the standing approval, or the
        // next create would silently copy what the user just refused.
        if (gated.carryDeclined && !isHubWorkerClone(workspace)) {
          void removeCarryGrant(workspace).catch(() => {});
        }
        // Record the carry approval as this project's standing grant, so the
        // next create — from any surface — does not re-ask for the same list.
        // Only a fresh human approval: `carryFromGrant` is already stored, and
        // `opts.carryYes` (clone/restore) is a one-shot bypass, not a review.
        // Same clone guard as the last-used memo: a control box's per-job
        // checkout is not a project anyone approves files for.
        if (
          gated.carryGrantId &&
          !gated.carryFromGrant &&
          !o.carryYes &&
          !isHubWorkerClone(workspace)
        ) {
          void writeCarryGrant(workspace, {
            approvedId: gated.carryGrantId,
            approvedAt: new Date().toISOString(),
            files: gated.carry.map((e) => {
              const row = toFileRow(e);
              return {
                src: row.src,
                dest: row.dest,
                kind: row.kind,
                ...(row.mode !== undefined ? { mode: row.mode } : {}),
                ...(row.user !== undefined ? { user: row.user } : {}),
                ...(row.flags.length > 0 ? { flags: row.flags } : {}),
              };
            }),
          }).catch(() => {});
        }
        const { job } = await enqueueQueueJob({
          agent,
          boxName: name ?? '',
          providerName: provider,
          prompt: noAgent ? '' : (input.prompt ?? ''),
          agentArgs: input.agentArgs ?? [],
          ...(noAgent ? { noAgent: true } : {}),
          ...(setupWizard ? { setupWizard: true } : {}),
          ...(input.foreground ? { foreground: true } : {}),
          createOpts: {
            workspace,
            name,
            fromBranch,
            image: o.image,
            snapshot: o.snapshot,
            hostSnapshot: o.hostSnapshot,
            withPlaywright: o.withPlaywright,
            withEnv: o.withEnv,
            envFiles: o.envFiles,
            vnc: o.vnc,
            persistent,
            ...(o.skills ? { skills: o.skills } : {}),
            resync: o.resync,
            sharedDockerCache: o.sharedDockerCache,
            portless: o.portless,
            sessionName: o.sessionName,
            dangerouslySkipPermissions: o.dangerouslySkipPermissions,
            memory: o.memory,
            cpus: o.cpus,
            pidsLimit: o.pidsLimit,
            disk: o.disk,
            build: o.build,
            imageRegistry: o.imageRegistry,
            credentialSync: o.credentialSync,
            bundleDepth: o.bundleDepth,
            useBranch: o.useBranch,
            gitPushMode: o.gitPushMode,
            size: o.size,
            location: o.location,
            // A pin only when the caller says so: a create built by
            // `buildHubCreateOpts` carries it in providerOptions, the CLI's own
            // hub create as a field. A bare `location` (web, clone) may fail over.
            ...(o.locationPinned === true || o.providerOptions?.['locationPinned'] === true
              ? { locationPinned: true }
              : {}),
            inbound: o.inbound,
            remoteHost: o.remoteHost,
            // Resolved server-side by the gates above, so a tray/web create
            // carries the same files and borrows the same login a CLI one does.
            // These win over any client echo: the answer is the client's, the
            // resolution is ours.
            carry: gated.carry as QueueJobCreateOpts['carry'],
            borrowCredentials: gated.borrowCredentials,
            ...(Object.keys(accounts).length > 0 ? { accounts } : {}),
            ...(llmProxy ? { llmProxy } : {}),
            // Same precedence as the worker's clones: the requester's, then the
            // hub default; the folder's own effective git config (repo-local
            // override included) and the fallback come after, in the provider.
            // A web or tray create from a folder here sends none.
            ...(gitIdentity ? { gitIdentity } : {}),
            // Restore only. Not reachable from the wire — `parseCreateBox` does
            // not accept it — so a plain create cannot ask the worker to push an
            // arbitrary directory into a box's agent config dir.
            ...(o.restore ? { restore: o.restore } : {}),
          },
        });
        handle.pokeQueue();
        return { ok: true, jobId: job.id };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
    async createPreflight(input): Promise<CreatePreflightResult> {
      const empty: CreatePreflightResult = { prompts: [], unavailable: [] };
      const workspace = input.projectId ? await resolveProjectPath(input.projectId) : null;
      // A control box's projects are repos, not folders: its worker clones them
      // on the VPS and can read neither the caller's `agentbox.yaml` nor their
      // host logins. Say so — a client that is told carry is unavailable can
      // tell the user, where a silent empty list looks like "nothing to ask".
      if (!workspace || !existsSync(workspace)) {
        return {
          prompts: [],
          unavailable: [
            {
              topic: 'carry',
              reason:
                "This hub runs somewhere else, so it can't reach files on your machine. They won't be copied.",
            },
            {
              topic: 'model-auth',
              reason: "This hub runs somewhere else, so it can't reach your logins.",
            },
          ],
        };
      }
      try {
        const asker = collectAsker();
        const res = await runCreateGates({
          workspace,
          agent: input.agent,
          ask: asker.ask,
          collecting: true,
          ...(input.carryAsk ? { carryAsk: true } : {}),
        });
        return { prompts: asker.collected, unavailable: res.unavailable };
      } catch (err) {
        // A hard resolver error (a missing non-optional src, an over-cap entry)
        // is the same failure `create` would hit. Surface it as an unavailable
        // gate so the form can show it before the user commits to a box.
        return {
          ...empty,
          unavailable: [
            { topic: 'carry', reason: err instanceof Error ? err.message : String(err) },
          ],
        };
      }
    },
    async setProviderCredentials(id, fields): Promise<ActionResult> {
      try {
        if (!isRuntimeProviderName(id)) return { ok: false, error: `unknown provider ${id}` };
        // Nothing to store for a provider that declares no credential fields
        // (docker; remote-docker connects as you over your own ssh config).
        if (resolveProviderDescriptor(id)?.credentials.fields.length === 0) return { ok: true };
        const mod = await loadProviderModuleByName(id);
        if (!mod.setCredentials) {
          return { ok: false, error: `provider ${id} does not support credential setup` };
        }
        const res = await mod.setCredentials(fields);
        // Never surface secret values; only ok/error.
        return res.ok ? { ok: true } : { ok: false, error: res.error ?? 'invalid credentials' };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
    async checkProviderSize(id, size, query): Promise<ProviderSizeCheck> {
      const spec = size.trim();
      const where = query?.location?.trim() ?? '';
      if (spec.length === 0 && where.length === 0) return { rebakeRequired: false };
      // Advisory, never fatal: an unknown provider, a plugin that fails to
      // import, or a backend without the hook all mean "nothing to say", and a
      // create form must not be blocked by a question it only asked to be
      // helpful. Mirrors `apps/cli/src/lib/size-advisory.ts`.
      try {
        if (!isRuntimeProviderName(id)) return { rebakeRequired: false };
        const mod = await loadProviderModuleByName(id);
        const reason = spec ? (mod.sizeIgnoredReason?.(spec) ?? null) : null;
        const out: ProviderSizeCheck = reason
          ? { rebakeRequired: true, reason }
          : { rebakeRequired: false };
        if (where && mod.checkPlacement) {
          // An empty size is what the create would use: the project's
          // configured one (global when no project), else the provider's own
          // default, which the hook applies.
          const root = query?.projectId ? await resolveProjectPath(query.projectId) : null;
          const effective =
            spec ||
            (await loadEffectiveConfig(root ?? os.homedir())
              .then((c) => resolveBoxSize(c.effective, id))
              .catch(() => ''));
          const verdict = await mod.checkPlacement({
            size: effective,
            location: where,
            ...(query?.agent && query.agent !== 'none' ? { agents: [query.agent] } : {}),
          });
          if (verdict) {
            out.offered = verdict.offered;
            if (!verdict.offered && verdict.reason) out.offeredReason = verdict.reason;
          }
        }
        return out;
      } catch {
        return { rebakeRequired: false };
      }
    },
    prepareProvider(id, opts): Promise<CreateBoxResult> {
      if (!isRuntimeProviderName(id))
        return Promise.resolve({ ok: false, error: `unknown provider ${id}` });
      // Serialize per provider so concurrent POSTs can't both miss the in-flight
      // job and enqueue duplicates (the check+enqueue below isn't atomic on its own).
      const prev = prepareEnqueueChain.get(id) ?? Promise.resolve();
      const run = prev.then(async (): Promise<CreateBoxResult> => {
        try {
          // One bake per provider AND agent set at a time. Keying on the
          // provider alone would hand a `--agents codex` request the jobId of an
          // in-flight `--agents claude` bake, and the caller would wait on, and
          // report success for, an artifact that never contains codex.
          const wantAgents = normalizeAgents(opts?.agents);
          const existing = (await loadQueue()).find(
            (j) =>
              j.kind === 'prepare' &&
              j.providerName === id &&
              normalizeAgents(j.prepare?.agents) === wantAgents &&
              (j.status === 'queued' || j.status === 'running'),
          );
          if (existing) return { ok: true, jobId: existing.id };
          const precheck = await preparePrecheck(id);
          if (precheck) return { ok: false, error: precheck };
          const { job } = await enqueuePrepareJob({
            providerName: id,
            force: opts?.force,
            ...(opts?.agentSettings ? { agentSettings: opts.agentSettings } : {}),
            ...(opts?.agents ? { agents: opts.agents } : {}),
            build: opts?.build,
            size: opts?.size,
            location: opts?.location,
            name: opts?.name,
          });
          handle.pokeQueue();
          return { ok: true, jobId: job.id };
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : String(err) };
        }
      });
      // Keep the chain alive for the next call without letting a rejection break it.
      prepareEnqueueChain.set(
        id,
        run.catch(() => {}),
      );
      return run;
    },
    async listBranches(projectId: string): Promise<BranchList> {
      const repo = await resolveProjectPath(projectId);
      if (!repo) return { ok: false, error: `unknown project ${projectId}` };
      return branchListHost(repo);
    },
    async addProject(absPath: string): Promise<ProjectResult> {
      try {
        if (!absPath || !path.isAbsolute(absPath)) {
          return { ok: false, error: 'an absolute path is required' };
        }
        const st = await stat(absPath).catch(() => null);
        if (!st || !st.isDirectory()) return { ok: false, error: `not a directory: ${absPath}` };
        // Canonicalize to a project root (walks up to an agentbox.yaml if any),
        // matching how create resolves the workspace.
        const root = (await findProjectRoot(absPath)).root;
        await registerProject(root);
        return { ok: true, id: hashProjectPath(root), path: root };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
    async createProject(input: CreateProjectInput): Promise<ProjectResult> {
      // The folder work is the pure module's; only the registry write is here.
      const made = await createProjectDir(input);
      if (!made.ok) return made;
      try {
        await registerProject(made.root);
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
      return { ok: true, id: hashProjectPath(made.root), path: made.root };
    },
    async removeProject(projectId: string): Promise<ActionResult> {
      try {
        // Empty-only: refuse if any live box OR any create job that still SURFACES
        // as a box in getData() belongs to this project — otherwise DELETE would
        // unregister a project the dashboard still lists (and the UI hides Delete
        // for). Mirror getData()'s exact surfacing predicate: a job shows as a box
        // unless a live box already superseded it and its status is queued/running
        // ('creating') or failed ('error'). done/cancelled never surface.
        const [boxes, jobs] = await Promise.all([listBoxes(), loadQueue()]);
        const hasBox = boxes.some((b) => hashProjectPath(projectRootOf(b)) === projectId);
        const liveIds = new Set(boxes.map((b) => b.id));
        const hasJob = jobs.some(
          (j) =>
            j.kind !== 'prepare' && // a bake isn't a project box
            !(j.boxId && liveIds.has(j.boxId)) &&
            (j.status === 'queued' || j.status === 'running' || j.status === 'failed') &&
            hashProjectPath(j.createOpts.workspace) === projectId,
        );
        if (hasBox || hasJob) return { ok: false, error: 'project has boxes; delete them first' };
        // Idempotent: unregisterProject returns false when already gone — still ok,
        // the goal state is "not registered".
        await unregisterProject(projectId);
        return { ok: true };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
    browseDir: (dir) => browseDirHost(dir),
    async getJob(id) {
      const job = await readJob(id);
      if (!job) {
        // Not a local queue manifest — it may be a control-plane create job (the
        // path a control box takes, where there is no host checkout to build
        // from). Same shape, so the UI's poll + log stream work unchanged.
        const cp = await handle.store.getCreateJob?.(id).catch(() => null);
        if (!cp) return null;
        return {
          id: cp.id,
          status: cp.status,
          logPath: queueLogPath(cp.id),
          boxId: cp.result?.boxId,
          // A failed control-plane create carries its reason in result.error —
          // surface it so the CLI create path reports the failure faithfully.
          error: cp.result?.error,
          // What it did differently from what was asked (a default checkpoint the
          // hub does not have, …), for the requester to print.
          ...(cp.result?.warnings?.length ? { warnings: cp.result.warnings } : {}),
          provider: cp.request.provider,
          name: cp.request.name,
          agent: cp.request.agent,
          createdAt: cp.createdAt,
          ...createJobTiming(cp),
        };
      }
      // Surface the worker-written login sub-state (the inbound code rides a
      // separate file, never the manifest).
      const login = job.login
        ? {
            required: job.login.required,
            phase: job.login.phase,
            url: job.login.url,
            error: job.login.error,
            lastError: job.login.lastError,
          }
        : undefined;
      return {
        id: job.id,
        status: job.status,
        logPath: job.logPath,
        boxId: job.boxId,
        login,
        // `reason` is the failure message the worker writes on a failed job.
        error: job.status === 'failed' ? job.reason : undefined,
        provider: job.providerName,
        name: job.boxName || undefined,
        agent: job.noAgent ? 'none' : job.agent,
        createdAt: job.createdAt,
        ...queueJobTiming(job),
      };
    },
    async listJobs() {
      // The unified job view: local file-queue create jobs + (on a control box)
      // the control-plane create queue. Prepare (bake) jobs are excluded — they
      // produce an artifact, not a box. Newest first.
      const [local, cp] = await Promise.all([
        loadQueue(),
        handle.store.listCreateJobs?.({ limit: 100 }).catch(() => []) ?? Promise.resolve([]),
      ]);
      const items: JobListItem[] = [];
      for (const j of local) {
        if (j.kind === 'prepare') continue;
        items.push({
          id: j.id,
          status: j.status,
          boxId: j.boxId,
          error: j.status === 'failed' ? j.reason : undefined,
          provider: j.providerName,
          name: j.boxName || undefined,
          agent: j.noAgent ? 'none' : j.agent,
          createdAt: j.createdAt,
          ...queueJobTiming(j),
        });
      }
      for (const j of cp) {
        items.push({
          id: j.id,
          status: j.status,
          boxId: j.result?.boxId,
          error: j.result?.error,
          ...(j.result?.warnings?.length ? { warnings: j.result.warnings } : {}),
          provider: j.request.provider,
          name: j.request.name,
          agent: j.request.agent,
          createdAt: j.createdAt,
          ...createJobTiming(j),
        });
      }
      items.sort((a, b) => ((a.createdAt ?? '') < (b.createdAt ?? '') ? 1 : -1));
      return items;
    },
    async submitLoginCode(id, code) {
      const job = await readJob(id);
      if (!job) {
        // A control-plane create job (visible to getJob via the Store) has no
        // in-box login-code channel — the clone-side worker seeds creds from
        // custody rather than driving an interactive browser re-login. Say that
        // distinctly from a genuinely-missing job rather than a bare "not found".
        const cp = await handle.store.getCreateJob?.(id).catch(() => null);
        if (cp) {
          return {
            ok: false,
            error: `job ${id} is a control-plane create — it has no in-box login-code channel`,
          };
        }
        return { ok: false, error: `job not found: ${id}` };
      }
      // Deliver via the dedicated code file (worker reads+consumes it) — never a
      // manifest write, so it can't race the worker's `login` phase/url updates.
      await writeQueueLoginCode(id, code);
      return { ok: true };
    },

    // ── box git operations (delegate to the shared, provider-agnostic helpers) ──
    // checkout/branch additionally sanction the resulting branch so a later
    // in-box push to it isn't prompted (best-effort; see sanctionBranch).
    gitCheckout: (id, branch, args) =>
      gitOp(
        id,
        async (box, provider) => {
          const r = await boxGitCheckout(provider, box, branch, args);
          // Only a real switch: a checkout with args restores paths, and a SHA,
          // tag or remote ref leaves HEAD detached on no branch to push.
          if (r.exitCode === 0 && !args?.length) {
            const head = await boxGitCurrentBranch(provider, box);
            if (head) await sanctionBranch(box, head);
          }
          return r;
        },
        hydrate,
      ),
    gitNewBranch: (id, input) =>
      gitOp(
        id,
        async (box, provider) => {
          const r = await boxGitNewBranch(provider, box, input.name, input.from);
          if (r.exitCode === 0) await sanctionBranch(box, scratchBranchName(input.name));
          return r;
        },
        hydrate,
      ),
    gitPush: (id, input = {}) =>
      gitOp(id, (box, provider) => boxGitPush(provider, box, input, hubGitDeps(id)), hydrate),
    gitPull: (id, input = {}) =>
      gitOp(id, (box, provider) => boxGitPull(provider, box, input, hubGitDeps(id)), hydrate),
    gitPushHost: (id, input = {}) =>
      gitOp(id, (box, provider) => boxGitPushHost(provider, box, input, hubGitDeps(id)), hydrate),
    async getGit(id): Promise<GitInfo> {
      try {
        const rp = await resolveBoxProvider(id, hydrate);
        if (!rp) return { ok: false, error: `box ${id} not found` };
        const r = await rp.provider.exec(rp.box, ['git', 'status', '--porcelain=v2', '--branch'], {
          cwd: BOX_WORKSPACE,
        });
        if (r.exitCode !== 0)
          return {
            ok: false,
            error: (r.stderr || `git status exited ${String(r.exitCode)}`).trim(),
          };
        return parseGitStatus(r.stdout);
      } catch (err) {
        return { ok: false, error: errMsg(err) };
      }
    },

    async webUrl(id): Promise<BoxWebUrlResult> {
      try {
        const rp = await resolveBoxProvider(id, hydrate);
        if (!rp) return { ok: false, error: `box ${id} not found` };
        // Probe rather than trust the record: a URL minted against a stopped
        // box answers with a connection error, and the token read below would
        // be an exec into a box that is not there.
        const state = await rp.provider.probeState(rp.box);
        if (state !== 'running') {
          return { ok: false, error: `box ${rp.box.name} is ${state}; start it first` };
        }
        const url = await rp.provider.resolveUrl(rp.box, { kind: 'web' });
        if (!url) return { ok: false, error: `box ${rp.box.name} publishes no web URL` };
        // Only a service agent has a UI of its own to sign in to. Everything
        // else gets its plain URL back, which is what every client already had.
        // Scanned across the box's agents, not read off `lastAgent`: running
        // `agentbox claude` in a bot's box moves that field while the gateway
        // keeps running, and the dashboard would silently go back to prompting.
        const spec = serviceAgentForBox(rp.box);
        const fields = spec?.service?.urlFields ?? [];
        if (fields.length === 0) return { ok: true, url, signInUrl: null, signInPending: false };
        const values = await readServiceUrlFields(rp.provider, rp.box, fields);
        const signInUrl = serviceSignInUrl(url, values);
        // A daemon that declares a token and gave none is not up yet: reading it
        // goes through the daemon's own CLI, which needs the gateway running.
        // Say so, rather than hand back a URL that opens on a dead port.
        return { ok: true, url, signInUrl, signInPending: signInUrl === null };
      } catch (err) {
        return { ok: false, error: errMsg(err) };
      }
    },
    async vncUrl(id, opts): Promise<VncUrlResult> {
      try {
        const rp = await resolveBoxProvider(id, hydrate);
        if (!rp) return { ok: false, error: `box ${id} not found` };
        // Probe rather than trust `cloud.lastState`: it lags an out-of-band stop,
        // and a signed URL minted against a stopped sandbox 502s in the browser.
        const state = await rp.provider.probeState(rp.box);
        const why = vncUnavailableReason(rp.box, state);
        if (why) return { ok: false, error: why };
        const url = await resolveVncViewerUrl(rp.box, rp.provider, opts ?? {});
        return { ok: true, url, ...(opts?.ttl === undefined ? {} : { ttl: opts.ttl }) };
      } catch (err) {
        return { ok: false, error: errMsg(err) };
      }
    },

    // ── box service control ──
    async getServices(id): Promise<ServicesResult> {
      const rp = await resolveBoxProvider(id, hydrate).catch(() => null);
      if (!rp)
        return {
          source: 'unavailable',
          services: [],
          tasks: [],
          ports: [],
          error: `box ${id} not found`,
        };
      const live = await liveServices(rp.provider, rp.box);
      if (live) return mapLiveServices(live);
      const snap = handle.statusStore.get(id);
      if (snap && isValidBoxStatus(snap))
        return mapPersistedServices(snap as unknown as CtlBoxStatus);
      return { source: 'unavailable', services: [], tasks: [], ports: [] };
    },
    async restartService(id, name): Promise<BoxOpResult> {
      try {
        const rp = await resolveBoxProvider(id, hydrate);
        if (!rp) return { ok: false, error: `box ${id} not found` };
        if (name) {
          const r = await boxRestartService(rp.provider, rp.box, name);
          return r.exitCode === 0
            ? { ok: true, stdout: r.stdout, stderr: r.stderr }
            : {
                ok: false,
                error: (r.stderr || `restart ${name} exited ${String(r.exitCode)}`).trim(),
              };
        }
        // Restart all: read the live service list, then restart each in sequence.
        const live = await liveServices(rp.provider, rp.box);
        if (!live)
          return { ok: false, error: 'could not reach the box supervisor (is the box running?)' };
        const names = live.services.map((s) => s.name);
        if (names.length === 0) return { ok: true };
        const results = await boxRestartServices(rp.provider, rp.box, names);
        const failed = results.filter((r) => r.result.exitCode !== 0).map((r) => r.name);
        return failed.length > 0
          ? { ok: false, error: `failed to restart: ${failed.join(', ')}` }
          : { ok: true };
      } catch (err) {
        return { ok: false, error: errMsg(err) };
      }
    },

    // ── checkpoints (durable project assets) ──
    async createCheckpoint(id, opts): Promise<CheckpointCreateResult> {
      try {
        const rp = await resolveBoxProvider(id, hydrate);
        if (!rp) return { ok: false, error: `box ${id} not found`, refused: true };
        const { box, provider } = rp;
        const providerName = box.provider ?? 'docker';
        // A box on a named LLM account carries that account's login in its
        // filesystem (cloud) — making it every new box's default would hand the
        // account to boxes that never chose it (llm-accounts Phase 3).
        const refusal = opts.setDefault ? setDefaultCheckpointRefusal(box) : null;
        if (refusal) return { ok: false, error: refusal, refused: true };
        await ensureBoxRunning(provider, box);
        const projectRoot = box.projectRoot ?? (await findProjectRoot(box.workspacePath)).root;

        // Warn attached sessions the box is about to freeze (docker commit / a
        // pausing cloud snapshot). Best-effort — a null id means the relay is
        // unreachable and there is nothing to clear.
        const noticeId = await setRelayNotice(
          box.id,
          'checkpoint',
          CHECKPOINT_NOTICE,
          CHECKPOINT_NOTICE_TTL_MS,
        ).catch(() => null);
        try {
          if (providerName === 'docker') {
            const cfg = await loadEffectiveConfig(projectRoot);
            const info = await createCheckpoint({
              box,
              projectRoot,
              name: opts.name,
              merged: opts.merged === true,
              setDefault: opts.setDefault === true,
              replace: opts.replace === true,
              maxLayers: cfg.effective.checkpoint.maxLayers,
              onLog: (line) => console.log(`[hub] ${line}`),
            });
            return {
              ok: true,
              name: info.name,
              kind: info.manifest.type,
              ref: info.name,
              provider: 'docker',
              dir: info.dir,
              setDefaultKey: opts.setDefault ? 'box.defaultCheckpointDocker' : undefined,
            };
          }
          if (!provider.checkpoint) {
            return {
              ok: false,
              error: `provider '${providerName}' doesn't support checkpoints`,
              refused: true,
            };
          }
          const name = opts.name ?? `${box.name}-${String(Date.now()).slice(-6)}`;
          // When this becomes the project default, save the box's agent login(s)
          // back to the host BEFORE the (possibly pausing) snapshot, so the next
          // box seeded from it inherits them. Best-effort — never blocks capture.
          if (opts.setDefault && provider.extractAgentCredentials) {
            await provider.extractAgentCredentials(box).catch(() => []);
          }
          // A worker-built box files its checkpoint under its repo, not under the
          // clone it was built from (docs/hub-checkpoints-plan.md).
          const byRepo = await repoCheckpoints.captureWorkerBox(
            box,
            providerName,
            opts.setDefault === true,
            (b) => provider.checkpoint!.create(b, name),
          );
          if (byRepo) {
            const { ref, ...where } = byRepo;
            return { ok: true, name: ref, kind: 'snapshot', ref, provider: providerName, ...where };
          }
          const result = await provider.checkpoint.create(box, name);
          let setDefaultKey: string | undefined;
          if (opts.setDefault) {
            setDefaultKey = defaultCheckpointConfigKey(providerName);
            await setConfigValue('project', setDefaultKey, result.ref, projectRoot);
          }
          return {
            ok: true,
            name: result.ref,
            kind: 'snapshot',
            ref: result.ref,
            provider: providerName,
            setDefaultKey,
          };
        } finally {
          if (noticeId) await clearRelayNotice(box.id, noticeId).catch(() => {});
        }
      } catch (err) {
        // A provider that cannot checkpoint (or a box without a project root)
        // refuses: not a lifecycle failure.
        return isRefusalError(err)
          ? { ok: false, error: errMsg(err), refused: true }
          : { ok: false, error: errMsg(err) };
      }
    },
    async listCheckpoints(opts): Promise<CheckpointListing> {
      if (opts.repo) return { projects: [await repoCheckpoints.list(opts.repo, opts.subdir)] };
      await repoCheckpoints.adopt();
      if (opts.global) return { projects: await buildGlobalCheckpointListing() };
      // The route requires `?project=` for the scoped listing (the hub's cwd is
      // not the user's project), so `project` is present here.
      const projectRoot = opts.project ?? (await findProjectRoot(process.cwd())).root;
      const items = await listSingleProjectCheckpointItems(projectRoot);
      return {
        projects: [
          {
            segment: hashProjectPath(projectRoot),
            projectRoot,
            label: path.basename(projectRoot),
            items,
          },
        ],
      };
    },
    async removeCheckpoint(opts): Promise<CheckpointRemoveResult> {
      try {
        if (opts.repo || opts.segment) {
          const where = opts.repo
            ? { repo: opts.repo, ...(opts.subdir ? { subdir: opts.subdir } : {}) }
            : { segment: opts.segment as string };
          return await repoCheckpoints.remove(where, opts.ref, opts.provider);
        }
        await repoCheckpoints.adopt();
        if (!opts.project) return { ok: false, error: 'project, repo or segment is required' };
        return await removeCheckpointEverywhere(opts.project, opts.ref, opts.provider);
      } catch (err) {
        return { ok: false, error: errMsg(err) };
      }
    },
    async setCheckpointDefault(opts): Promise<CheckpointDefaultResult> {
      try {
        return await repoCheckpoints.setDefault(opts);
      } catch (err) {
        return { ok: false, error: errMsg(err) };
      }
    },

    // ── prune (fleet cleanup) ──
    async pruneFleet(opts): Promise<PruneView> {
      try {
        const dryRun = opts.dryRun === true;
        const provider = opts.provider;
        if (!provider || provider === 'docker') {
          const view = await pruneGeneral(opts.all === true, dryRun);
          // Reap the Store registration of every docker record we just removed, so
          // a pruned orphan (its container vanished — crash, manual `docker rm`,
          // OOM) doesn't linger in the hub-store-backed `agentbox ls` as a ghost.
          // A normal `destroy` already reaps the Store; prune must too now that the
          // listing comes from the Store, not state.json. Idempotent + best-effort.
          if (!dryRun && view.kind === 'general') {
            for (const id of view.result.removedRecords) {
              await reapStoreState(handle, id).catch(() => false);
              // A pruned record is a box that is gone: nothing else will say so,
              // and reconciliation no longer infers it from the inventory.
              await workspaces.boxGone(id).catch(() => {});
            }
          }
          return view;
        }
        const enumRes = await enumerateCloudOrphans(provider);
        if (!enumRes.ok) return { kind: 'error', error: enumRes.error };
        const orphanViews = enumRes.orphans.map(orphanView);
        if (dryRun || enumRes.orphans.length === 0) {
          return {
            kind: 'cloud',
            provider,
            dryRun: true,
            orphans: orphanViews,
            deleted: 0,
            failed: 0,
            reaped: 0,
          };
        }
        let deleted = 0;
        let failed = 0;
        const deletedIds: string[] = [];
        for (const sb of enumRes.orphans) {
          try {
            await enumRes.backend.destroy({ sandboxId: sb.sandboxId });
            deleted++;
            deletedIds.push(sb.sandboxId);
          } catch {
            failed++;
          }
        }
        // Reap the control-box Store registrations of the just-deleted sandboxes
        // (server-side, replacing the CLI's old reapSandboxesOnControlBox): map
        // sandbox id -> box id through the store, then reap that box's state.
        let reaped = 0;
        if (deletedIds.length > 0) {
          const wanted = new Set(deletedIds);
          const regs = await handle.store.listBoxes().catch(() => []);
          for (const reg of regs) {
            if (reg.sandboxId && wanted.has(reg.sandboxId)) {
              if (await reapStoreState(handle, reg.boxId)) reaped++;
              await workspaces.boxGone(reg.boxId).catch(() => {});
            }
          }
        }
        return {
          kind: 'cloud',
          provider,
          dryRun: false,
          orphans: orphanViews,
          deleted,
          failed,
          reaped,
        };
      } catch (err) {
        return { kind: 'error', error: errMsg(err) };
      }
    },

    async addBoxAgent(id, agent) {
      const res = await addBoxAgent(
        {
          findBox: (ref) => findOrHydrateBox(ref, hydrate).catch(() => null),
          recordAgent: (boxId, a) => recordAgentAdded(boxId, a),
          getRegistration: (boxId) => handle.store.getBox(boxId).catch(() => undefined),
          register: (reg) => handle.store.registerBox(reg),
          agentId: (name) => findAgentSpec(name)?.id,
        },
        id,
        agent,
      );
      if (res.kind === 'ok') handle.hubNotifier.notify();
      return res;
    },

    async switchBoxAccount(id, req) {
      const res = await switchBoxAccount(
        {
          // By id, name or unique prefix, as the CLI passes what the user typed.
          findBox: async (ref) => {
            const found = findBoxRecord(ref, await readState());
            if (found.kind === 'ok') return found.box;
            return findOrHydrateBox(ref, hydrate).catch(() => null);
          },
          agentSpec: (agent) => findAgentSpec(agent),
          accountKind: async (agent, account) =>
            findAccount(await readAccounts(), agent, account)?.kind ?? null,
          accountInject: async (agent, account) =>
            (await accountEnvPolicy(resolveAgentSpec(agent), account)).inject,
          boxState: async (box) => (await providerForBox(box)).probeState(box),
          writeLogin: async (box, agent, account) =>
            writeBoxLogin(await providerForBox(box), box, agent, account),
          captureLogin: async (box, agent, account) => {
            await captureBoxLogin(await providerForBox(box), box, agent, account);
          },
          rewriteCloudEnv: async (box) => rewriteCloudAgentEnv(await providerForBox(box), box),
          restartAgent: async (box, agent) =>
            restartBoxAgent(await providerForBox(box), box, agent),
          recordSwitch: (boxId, entry) => recordAccountSwitch(boxId, entry),
          revertSwitch: (boxId, previous) => revertAccountSwitch(boxId, previous),
          reregister: async (box) => {
            const reg = await handle.store.getBox(box.id).catch(() => undefined);
            if (reg) {
              await handle.store.registerBox(
                withRecordAccounts({ ...reg, ...registrationFromRecord(box) }, box),
              );
            }
          },
          now: () => new Date(),
          log: (line) => console.log(`[hub] account switch: ${line}`),
        },
        id,
        req,
      );
      if (res.kind === 'ok') handle.hubNotifier.notify();
      return res;
    },

    // ── agent state ──
    async getAgentState(id): Promise<AgentStateResult | null> {
      const box = await findOrHydrateBox(id, hydrate).catch(() => null);
      if (!box) return null;
      // Prefer the on-disk status.json (exactly what the CLI's readBoxStatus read):
      // the relay writes it on every push, so it is the DURABLE snapshot and
      // survives a hub/relay restart — unlike the in-memory statusStore, which is
      // empty after a restart until the box pushes again. Fall back to the in-memory
      // store for a box whose status file isn't on this machine (a registered-only /
      // reverse-adopted box).
      const disk = await readBoxStatus(box).catch(() => null);
      const mem = handle.statusStore.get(id);
      const snap = disk ?? (mem && isValidBoxStatus(mem) ? (mem as unknown as CtlBoxStatus) : null);
      const agents = normalizeAgentStatus(snap);
      return { agents, claude: agents.claude ?? null };
    },

    // ── box service logs ──
    async boxLogSnapshot(id, opts): Promise<BoxOpResult> {
      try {
        const rp = await resolveBoxProvider(id, hydrate);
        if (!rp) return { ok: false, error: `box ${id} not found` };
        const argv = opts.daemon
          ? ['tail', '-n', String(opts.tail), DAEMON_LOG_PATH]
          : boxLogsArgv(opts.service ?? '', { tail: opts.tail, follow: false });
        const r = await rp.provider.exec(rp.box, argv, { user: 'vscode' });
        return r.exitCode === 0
          ? { ok: true, stdout: r.stdout, stderr: r.stderr }
          : {
              ok: false,
              error: (r.stderr || r.stdout || `logs exited ${String(r.exitCode)}`).trim(),
              exitCode: r.exitCode,
            };
      } catch (err) {
        return { ok: false, error: errMsg(err) };
      }
    },
    async boxLogAttach(id, opts): Promise<BoxLogAttachSpec> {
      try {
        const rp = await resolveBoxProvider(id, hydrate);
        if (!rp) return { ok: false, error: `box ${id} not found` };
        const { box, provider } = rp;
        // Split on the same signal logs.ts used inline: docker follows via a raw
        // `docker exec`; every other provider builds an attach argv (SSH/SDK).
        if ((box.provider ?? 'docker') === 'docker') {
          if (!box.container) return { ok: false, error: `box ${box.name} has no container` };
          const inner = opts.daemon
            ? ['tail', '-n', String(opts.tail), '-F', DAEMON_LOG_PATH]
            : boxLogsArgv(opts.service ?? '', { tail: opts.tail, follow: true });
          return {
            ok: true,
            argv: ['docker', 'exec', '--user', 'vscode', box.container, ...inner],
          };
        }
        if (!provider.buildAttach) {
          return { ok: false, error: `provider '${provider.name}' does not support log streaming` };
        }
        const spec = opts.daemon
          ? // `logs`, not `shell`: a non-TTY stream. Vercel runs it on the SDK
            // helper instead of `sbx exec -i`, and SSH backends skip the PTY hop.
            await provider.buildAttach(box, 'logs', {
              user: 'vscode',
              command: `tail -n ${opts.tail} -F ${DAEMON_LOG_PATH}`,
            })
          : await provider.buildAttach(box, 'logs', {
              service: opts.service ?? '',
              tail: opts.tail,
              follow: true,
              user: 'vscode',
            });
        if (spec.argv.length === 0) {
          return { ok: false, error: 'provider.buildAttach returned an empty argv' };
        }
        return { ok: true, argv: spec.argv, env: spec.env, cleanup: spec.cleanup };
      } catch (err) {
        return { ok: false, error: errMsg(err) };
      }
    },

    async openTargets(): Promise<OpenTargets> {
      if (!canOpenInHostApps()) return { supported: false, targets: null };
      return { supported: true, targets: await probeOpenTargets() };
    },

    async openIn(id, app: OpenInApp): Promise<ActionResult> {
      if (!canOpenInHostApps()) {
        return { ok: false, error: 'open-in actions require a local hub running on macOS' };
      }
      const entry = process.env['AGENTBOX_CLI_ENTRY'];
      if (!entry)
        return { ok: false, error: 'hub is missing AGENTBOX_CLI_ENTRY; cannot launch host apps' };
      try {
        // Re-shell `agentbox open <id> --in <app>` (routes vscode -> code, the
        // rest to their host-app launchers). It launches and returns; the timeout
        // guards against a hung launcher, not the app staying open.
        await execFileAsync(process.execPath, [entry, 'open', id, '--in', app], {
          timeout: 20_000,
        });
        return { ok: true };
      } catch (err) {
        // execFile rejects on non-zero exit. The CLI prints its real error via
        // clack (stdout, with gutter glyphs), not stderr — clean that up so the
        // UI shows the reason (e.g. the codex "only Hetzner boxes qualify" gate)
        // rather than execFile's generic "Command failed: node …".
        const e = err as { stderr?: string; stdout?: string; message?: string };
        return { ok: false, error: cleanCliError(e) };
      }
    },

    // ── remote-docker host aliases ──
    async listRemoteDockerHosts(): Promise<RemoteDockerHostView[]> {
      return loadRemoteDockerHostViews();
    },
    async addRemoteDockerHost(alias, ssh, opts): Promise<ActionResult> {
      try {
        const rd = await import('@agentbox/sandbox-remote-docker');
        const trimmedSsh = ssh.trim();
        if (!rd.isValidAlias(alias)) {
          return {
            ok: false,
            error: `invalid host alias "${alias}" — use a plain name (letters, digits, ., _, -; no @, :, /)`,
          };
        }
        if (!trimmedSsh) return { ok: false, error: 'SSH connection is required' };
        if (rd.getHostAlias(alias)) {
          return { ok: false, error: `host alias "${alias}" already exists` };
        }
        // A shared host arrives with its own key. Write it before probing — the
        // probe has to run as the registered entry will, or a 201 would only
        // prove that whatever ssh picked by default happened to work.
        // Structural, not the package's exported type: the remote-docker package
        // is only ever dynamically imported here, to keep it out of the bundle.
        let connection: HostDialConnection | undefined = opts?.connection
          ? { ...opts.connection }
          : undefined;
        if (opts?.identity) {
          if (!connection) {
            return { ok: false, error: 'identity requires connection (the ssh -G expansion)' };
          }
          const dir = rd.hostKeyDir(alias);
          await mkdir(dir, { recursive: true, mode: 0o700 });
          const keyPath = path.join(dir, 'id_ed25519');
          const body = opts.identity.endsWith('\n') ? opts.identity : `${opts.identity}\n`;
          await writeFile(keyPath, body, { mode: 0o600 });
          // writeFile's mode is umask-masked; ssh refuses a group-readable key.
          await chmod(keyPath, 0o600);
          connection = { ...connection, identityFile: keyPath };
        }
        // Probe before saving so an unreachable host / missing docker is rejected.
        // With a connection, probe THAT — the ssh string may be an alias only the
        // sharing machine can resolve.
        const probeSpec = connection ? describeHostConnection(connection) : trimmedSsh;
        const probe = await rd.probeRemoteEngine(
          probeSpec,
          connection?.identityFile
            ? {
                identity: connection.identityFile,
                knownHosts: path.join(rd.hostKeyDir(alias), 'known_hosts'),
              }
            : undefined,
        );
        if (!probe.ok)
          return { ok: false, error: probe.error ?? `${probeSpec}: remote engine unusable` };
        rd.upsertHostAlias(alias, trimmedSsh, connection);
        if (opts?.default) {
          await setConfigValue('global', 'box.remoteDockerHost', alias, os.homedir(), {
            raw: true,
          });
        }
        return { ok: true };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
    async removeRemoteDockerHost(alias) {
      try {
        const rd = await import('@agentbox/sandbox-remote-docker');
        rd.removeHostAlias(alias);
        rd.removePreparedHost(alias);
        // Clear the global default if it pointed at this alias.
        const cfg = await loadEffectiveConfig(os.homedir());
        if (cfg.layers.global.values.box?.remoteDockerHost === alias) {
          await unsetConfigValue('global', 'box.remoteDockerHost', os.homedir());
        }
        // Boxes whose sandbox id was baked against this alias are now unreachable.
        const { boxes } = await readState();
        const boxesAffected = boxes
          .filter(
            (b) =>
              b.provider === 'remote-docker' &&
              typeof b.cloud?.sandboxId === 'string' &&
              b.cloud.sandboxId.startsWith(`${alias}/`),
          )
          .map((b) => b.name);
        return { ok: true, boxesAffected };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
    async bakeRemoteDockerHost(alias): Promise<CreateBoxResult> {
      try {
        const rd = await import('@agentbox/sandbox-remote-docker');
        if (!rd.getHostAlias(alias)) return { ok: false, error: `no such host alias ${alias}` };
        // The `docker:<alias>` spec bakes THIS host (the worker parses it out).
        const spec = `docker:${alias}`;
        // Reuse an in-flight bake for the same host if present.
        const existing = (await loadQueue()).find(
          (j) =>
            j.kind === 'prepare' &&
            j.providerName === spec &&
            (j.status === 'queued' || j.status === 'running'),
        );
        if (existing) return { ok: true, jobId: existing.id };
        const { job } = await enqueuePrepareJob({ providerName: spec });
        handle.pokeQueue();
        return { ok: true, jobId: job.id };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    },

    // ── workspace sync / clone ──
    // Both go through the same shared concerns the CLI uses, so the web UI and
    // the tray get exactly the operation `agentbox sync` / `agentbox clone` do.
    async uploadBox(id, opts): Promise<UploadBoxResult> {
      try {
        const rp = await resolveBoxProvider(id, hydrate);
        if (!rp) return { ok: false, error: `box ${id} not found` };
        await ensureBoxRunning(rp.provider, rp.box);
        const result = await uploadWorkspaceToBox({
          provider: rp.provider,
          box: rp.box,
          all: opts?.all,
          onLog: (line) => {
            console.log(`[hub] ${line}`);
          },
        });
        return {
          ok: true,
          mode: result.mode,
          copied: result.copied,
          conflicts: result.conflicts,
        };
      } catch (err) {
        return { ok: false, error: errMsg(err) };
      }
    },
    async backupBox(id, input): Promise<BackupBoxResult> {
      try {
        const rp = await resolveBoxProvider(id, hydrate);
        if (!rp) return { ok: false, error: `box ${id} not found` };
        // Resolved BEFORE the box is started: a bad `name`/`keep`/`agent`
        // should cost nothing, and a paused box should not be woken to be told
        // its request was invalid.
        const target = resolveBackupTarget(rp.box, {
          ...(input?.name !== undefined ? { name: input.name } : {}),
          ...(input?.keep !== undefined ? { keep: input.keep } : {}),
          ...(input?.agent !== undefined ? { agent: input.agent } : {}),
        });
        await ensureBoxRunning(rp.provider, rp.box);
        await prepareBackupDir(target);

        // `dropAgentScaffolding: false` is what separates this from a clone.
        // Clone drops what the new bot regenerates for itself; a backup must
        // reproduce the bot it captured, scaffolding the user edited included.
        const exported = await exportBoxWorkspace({
          provider: rp.provider,
          box: rp.box,
          destDir: target.workspaceDir,
          dropAgentScaffolding: false,
          ...(input?.all ? { all: true } : {}),
          onLog: (line) => {
            console.log(`[hub] ${line}`);
          },
        });

        // Best-effort, exactly as the CLI's `runBackup` is: a box whose agent
        // cannot be reached still leaves a usable workspace bundle, and the
        // manifest says `state: false` so a restore knows before it starts.
        let state = false;
        let databases: string[] | undefined;
        if (target.agent) {
          const transport = rp.provider.syncTransport?.(rp.box);
          if (!transport) {
            console.warn(
              `[hub] provider ${rp.box.provider ?? 'docker'} cannot read agent state; workspace only`,
            );
          } else {
            try {
              const r = await backupAgentState({
                agent: target.agent,
                transport,
                destDir: path.join(target.dir, 'state'),
              });
              state = true;
              databases = r.databases;
            } catch (err) {
              console.warn(`[hub] could not capture ${target.agent} state: ${errMsg(err)}`);
            }
          }
        }

        await writeBackupManifest(target.dir, {
          version: 1,
          stamp: target.stamp,
          bot: target.bot,
          boxId: rp.box.id,
          boxName: rp.box.name,
          provider: rp.box.provider ?? 'docker',
          ...(target.agent ? { agent: target.agent } : {}),
          state,
          ...(databases && databases.length > 0 ? { databases } : {}),
          ...(input?.all ? { all: true } : {}),
        });
        await linkLatest(target.projectRoot, target.bot, target.stamp);
        const pruned = await pruneBackups(target.projectRoot, target.bot, target.keep);
        const wroteGitignore = await ensureBackupGitignored(target.projectRoot);

        return {
          ok: true,
          bot: target.bot,
          stamp: target.stamp,
          dir: target.dir,
          ...(target.agent ? { agent: target.agent } : {}),
          state,
          ...(databases && databases.length > 0 ? { databases } : {}),
          files: exported.files,
          pruned,
          wroteGitignore,
        };
      } catch (err) {
        return { ok: false, error: errMsg(err) };
      }
    },
    async listBots(projectId): Promise<BotsResult> {
      const root = await resolveProjectPath(projectId);
      if (!root) return { ok: false, error: `unknown project ${projectId}` };
      try {
        // `botWorkspaceRoot`, not the raw root: a RESTORED bot's box runs on
        // `<proj>/.agentbox/bots/<bot>/workspace`, and `prepareRestore` registers
        // that directory as its own project. Looking for bundles under it would
        // find none, so the box page would report a bot that has been backed up
        // for weeks as never backed up.
        return { ok: true, bots: await listBots(botWorkspaceRoot(root)) };
      } catch (err) {
        return { ok: false, error: errMsg(err) };
      }
    },
    async prepareRestore(projectId, input): Promise<PrepareRestoreResult> {
      try {
        const root = await resolveProjectPath(projectId);
        if (!root) return { ok: false, error: `unknown project ${projectId}` };
        const bot = input.bot.trim();
        if (bot.length === 0 || bot.includes('/') || bot === '.' || bot === '..') {
          return { ok: false, error: 'bot must be a single path segment' };
        }
        // Same normalization as `listBots` and the destination below — all three
        // must agree, or a restore resolves a bundle from one tree and stages it
        // into another.
        const botsRoot = botWorkspaceRoot(root);
        const bundle = await resolveBotBundle(botsRoot, bot, input.stamp?.trim() || undefined);
        // A bundle with no state half restores a workspace and a FRESH identity,
        // which is what clone already does and is not what this route promises.
        // Refused by name rather than half-delivered.
        if (restoreScope(bundle) === 'workspace') {
          return {
            ok: false,
            error:
              `${bundle.dir} captured no agent state — there is no identity in it to restore. ` +
              `Use POST /boxes/{id}/clone to start a fresh bot from these files.`,
          };
        }
        const declared = bundle.manifest.agent;
        const agent = declared ? findAgentSpec(declared)?.id : undefined;
        if (!agent) {
          return {
            ok: false,
            error:
              `${bundle.dir} holds ${declared ?? 'unknown'} state, and this hub has no such agent ` +
              `installed — install it (\`agentbox agent add\`) and try again`,
          };
        }

        // Absolute by contract, like clone's `into`: this process's cwd is
        // wherever the hub daemon was started and has nothing to do with the
        // caller's.
        const rawInto = input.into?.trim();
        if (rawInto !== undefined && rawInto.length > 0 && !path.isAbsolute(rawInto)) {
          return { ok: false, error: `into must be an absolute path (got "${rawInto}")` };
        }
        const workspace = rawInto
          ? path.normalize(rawInto)
          : restoreWorkspaceDir(botsRoot, bundle.bot);

        // Both refusals run BEFORE the copy, so a rejected restore leaves the
        // filesystem exactly as it found it — `force` must never be able to
        // clobber a live box's workspace on its way to being refused.
        const boxes = (await readState().catch(() => null))?.boxes ?? [];
        const source = boxes.find((b) => b.id === bundle.manifest.boxId);
        if (source && !input.force) {
          let live: string | null = null;
          try {
            live = await (await providerForBox(source)).probeState(source);
          } catch {
            live = null; // unprobeable is the normal case for a box that is gone
          }
          // Client-NEUTRAL wording (the shared default). Every API client sees
          // this string, and the tray offers no force control at all — naming a
          // checkbox there would point at nothing. "Stop or destroy it" is the
          // instruction that works everywhere.
          const refusal = sourceBoxRunningRefusal(source, live, bundle.bot);
          if (refusal) return { ok: false, error: refusal };
        }
        // Gated on `force` like the running-source check above it. It was not,
        // which made the API's own "force overrides both" a lie and left the web
        // UI with no way past a destination its previous attempt had staged.
        if (!input.force) {
          const occupant = boxes.find((b) => (b.projectRoot ?? b.workspacePath) === workspace);
          const occupied = existingBoxRefusal(occupant, workspace, 'set a different destination');
          if (occupied) return { ok: false, error: occupied };
        }

        const staged = await stageRestoreWorkspace({
          bundle,
          workspaceDir: workspace,
          ...(input.force ? { force: true } : {}),
        });

        const name = sanitizeMnemonic(input.name?.trim() || bundle.bot);
        const provider = input.provider ?? bundle.manifest.provider ?? 'docker';
        // A bot is an always-on box, and a restored one is the same bot. Refused
        // here rather than in the worker so a capped provider fails the request
        // instead of leaving a failed create job behind.
        const persistent = input.persistent ?? true;
        if (persistent) {
          const refusal = persistentRefusal(provider);
          if (refusal) return { ok: false, error: refusal };
        }

        // The staged dir is its own project, so the create below resolves it by
        // id and never by a client-supplied path.
        await registerProject(workspace);
        if (!rawInto) await ensureBackupGitignored(botsRoot).catch(() => false);

        return {
          ok: true,
          projectId: hashProjectPath(workspace),
          workspace,
          bundleDir: bundle.dir,
          name,
          provider,
          bot: bundle.bot,
          stamp: bundle.stamp,
          files: staged.files,
          agent,
          persistent,
        };
      } catch (err) {
        return { ok: false, error: errMsg(err) };
      }
    },
    async prepareClone(id, input): Promise<PrepareCloneResult> {
      try {
        const rp = await resolveBoxProvider(id, hydrate);
        if (!rp) return { ok: false, error: `box ${id} not found` };
        await ensureBoxRunning(rp.provider, rp.box);
        const name = sanitizeMnemonic(input?.name?.trim() || `${rp.box.name}-clone`);
        // `into` is ABSOLUTE by contract — `parseCloneBox` refuses anything else,
        // because this process's cwd is wherever the hub daemon happened to be
        // started and has nothing to do with the caller's. `normalize` only
        // tidies `..`/duplicate separators; it never consults a cwd.
        const rawInto = input?.into?.trim();
        if (rawInto !== undefined && rawInto.length > 0 && !path.isAbsolute(rawInto)) {
          return { ok: false, error: `into must be an absolute path (got "${rawInto}")` };
        }
        // Decision 7: a bot spawned from a project lives beside its template,
        // under the project's own (gitignored, never-seeded) `.agentbox/bots/`.
        // Only a box with no project root falls back to the home dir.
        const workspace = rawInto
          ? path.normalize(rawInto)
          : rp.box.projectRoot
            ? path.join(botWorkspaceRoot(rp.box.projectRoot), BOTS_DIR_REL, name, 'workspace')
            : path.join(os.homedir(), '.agentbox', 'clones', name);
        const provider = input?.provider ?? rp.box.provider ?? 'docker';
        // An always-on source gives an always-on clone unless the caller says
        // otherwise — a clone of a service box is the same kind of thing the
        // source is. Refuse here rather than in the worker so a capped provider
        // fails the request instead of leaving a failed create job behind.
        const persistent = input?.persistent ?? (rp.box.persistent === true ? true : undefined);
        if (persistent) {
          const refusal = persistentRefusal(provider);
          if (refusal) return { ok: false, error: refusal };
        }
        // A SERVICE agent (a bot) is what the box IS, so its clone runs the same
        // agent: an agentless copy of an openclaw workspace is not a second bot,
        // it is a directory. A TUI agent keeps the historical `agent: 'none'` —
        // there is no identity to reproduce, and `agentbox claude <box>` adds it.
        const sourceSpec = serviceAgentForBox(rp.box);
        const agent = sourceSpec?.id;
        // What the EXPORT is scoped by is a different question: a coding-agent
        // box has no service spec, and leaving this undefined would fall back to
        // every agent's drop list and take `AGENTS.md` / `USER.md` -- the
        // project's own instructions -- out of a claude box's clone.
        const boxAgent = sourceSpec?.id ?? rp.box.lastAgent ?? rp.box.agents?.[0];

        // Before the export, so a refusal leaves NOTHING behind: no directory,
        // no registered project, no box. The per-box secrets are what make the
        // clone a separate bot rather than a second copy of the source's
        // identity, so a missing one is a refusal even when the spec marked it
        // optional (which only ever covers a first box, with nobody to collide
        // with).
        const perBox = await resolvePerBoxCarry(sourceSpec, { boxName: name });
        const secretsRefusal = clonePerBoxCarryRefusal(perBox.missing, name);
        if (secretsRefusal) return { ok: false, error: secretsRefusal };

        const exported = await exportBoxWorkspace({
          provider: rp.provider,
          box: rp.box,
          destDir: workspace,
          all: input?.all,
          ...(boxAgent ? { agent: boxAgent } : {}),
          onLog: (line) => {
            console.log(`[hub] ${line}`);
          },
        });
        // The identity half: the source bot's name still appears in the files it
        // wrote about itself, and they were just copied verbatim.
        const renderPaths = sourceSpec?.clone?.render ?? [];
        if (renderPaths.length > 0) {
          const r = await renderCloneIdentity({
            dir: workspace,
            paths: renderPaths,
            boxName: name,
            onLog: (line) => {
              console.log(`[hub] ${line}`);
            },
          });
          if (r.rendered.length > 0) {
            console.log(`[hub] rendered ${r.rendered.join(', ')} for ${name}`);
          } else if (!r.hadRules) {
            console.log(
              `[hub] no "${IDENTITY_RULE_SET}" rule-set in agentbox.yaml — ` +
                `${renderPaths.join(', ')} copied as-is; the bot writes one with /agentbox-identity`,
            );
          }
        }
        // The clone's workspace dir is its own project: register it so the
        // create below can resolve it by id (never by a client-supplied path).
        await registerProject(workspace);
        // A bot's tree lives under the project's `.agentbox/`, which must never
        // reach the repo — the same entry `download --backup` writes.
        if (!rawInto && rp.box.projectRoot) {
          await ensureBackupGitignored(botWorkspaceRoot(rp.box.projectRoot)).catch(() => false);
        }
        return {
          ok: true,
          projectId: hashProjectPath(workspace),
          workspace,
          name,
          provider,
          files: exported.files,
          ...(agent ? { agent } : {}),
          ...(persistent !== undefined ? { persistent } : {}),
          sourceBoxId: rp.box.id,
          carried: cloneCarryOpts(rp.box, provider),
        };
      } catch (err) {
        return { ok: false, error: errMsg(err) };
      }
    },
  };
  // A create that came from a manager session groups under it: the job id is
  // recorded now and promoted to the box id once the worker writes it back.
  // Wrapped here rather than threaded through create()'s many return paths, and
  // best-effort — a bookkeeping miss must never fail a create that succeeded.
  const createBox = hub.create;
  hub.create = async (input, meta) => {
    const res = await createBox(input, meta);
    if (res.ok && input.managerId) {
      const attached = await managers
        .attachManagerBox(input.managerId, { boxJobId: res.jobId })
        .catch((e: unknown) => ({ ok: false as const, error: String(e) }));
      if (!attached.ok) console.warn(`[hub] create ${res.jobId}: ${attached.error}`);
    }
    return res;
  };
  return withBoxTimeline(withBoxActivity(hub, backendDeps), {
    deps: backendDeps,
    stampFor: (ref, wsId) => managers.timelineStamp(ref, wsId),
    boxGone: (boxId) => workspaces.boxGone(boxId),
  });
}
