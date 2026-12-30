// How a box is shown: a listed box, a Store registration or an in-flight create
// job, as the `Box` every client reads.
import path from 'node:path';
import { hasNativeScreen, hashProjectPath, repoKey } from '@agentbox/config';
import {
  LEGACY_AGENT_STATUS_KEYS,
  boxOwningHubIsLocal,
  isSshForwardProvider,
  normalizeLastAgent,
  ownerStampOf,
  registrationFromRecord,
  type BoxRecord,
} from '@agentbox/core';
import {
  registrationAgents,
  type BoxRegistration,
  type QueueAgentKind,
  type QueueJob,
} from '@agentbox/relay';
import {
  boxRepos,
  detectGitRepos,
  findAgentSpec,
  isHubWorkerClone,
  recordHostFolder,
} from '@agentbox/sandbox-core';
import type { ListedBox } from '@agentbox/sandbox-docker';
import { registrationProjectKey } from '../../(projects)/lib/project-key';
import type { AgentStatusWire, Box, BoxRepoView, BoxStatus } from '../../../lib/boxes/types';

// ── ListedBox → UI view model ──
// Project id = the config registry's canonical key (SHA-1/16 of the path), so
// registry-derived and box-derived projects share one id and `create` can
// resolve a projectId back to its registered path.
export function projectRootOf(b: ListedBox): string {
  return b.projectRoot ?? b.workspacePath ?? b.id;
}

/** The box's project folder on this machine, if it has one: never a worker's throwaway clone. */
export function localFolderOf(b: BoxRecord): string | undefined {
  const root = recordHostFolder(b);
  return root && !isHubWorkerClone(root) ? root : undefined;
}

/**
 * What a registration of this box would say, for grouping one that has no local
 * folder and no Store registration (a PC's local hub, for a box adopted from a
 * control box).
 */
export function registrationOfRecord(b: BoxRecord): BoxRegistration {
  return {
    boxId: b.id,
    token: '',
    name: b.name,
    registeredAt: b.createdAt,
    createdAt: b.createdAt,
    backend: b.provider,
    ...registrationFromRecord(b),
  };
}

/**
 * The session title to label a box by: the first agent that set one, built-ins
 * in their historical claude > codex > opencode order and anything else after.
 *
 * Iterating rather than naming the three is what lets a fourth agent's title
 * become the box's label — the old chain would have fallen through to the raw
 * box name for it.
 */
export function firstSessionTitle(b: {
  agentStatus: Record<string, { sessionTitle?: string }>;
}): string | undefined {
  const rank = (id: string): number => {
    const i = LEGACY_AGENT_STATUS_KEYS.indexOf(id);
    return i === -1 ? LEGACY_AGENT_STATUS_KEYS.length : i;
  };
  return Object.entries(b.agentStatus)
    .sort(([x], [y]) => rank(x) - rank(y) || x.localeCompare(y))
    .find(([, e]) => e.sessionTitle)?.[1].sessionTitle;
}

/**
 * Trim the internal status map down to what the API promises: state + session
 * title per agent.
 *
 * `updatedAt` / `sessionRunning` are deliberately not published — no client has
 * ever had them, and `plan` / `question` carry agent output that belongs to
 * `GET /boxes/{id}/agent`, not to a list row every UI polls.
 */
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
      ...(remoteControlUrlOf(id, entry.remoteControlUrl)
        ? { remoteControlUrl: entry.remoteControlUrl }
        : {}),
    };
  }
  return out;
}

/**
 * A box's reported takeover link, only when it is the whole of what the
 * agent's registry row says it prints (`AgentSyncSpec.remoteControlUrl`): the
 * box is untrusted, and the UIs label it "Remote control".
 */
export function remoteControlUrlOf(agent: string, url: string | undefined): string | undefined {
  const source = url ? findAgentSpec(agent)?.remoteControlUrl : undefined;
  if (!url || !source) return undefined;
  try {
    return new RegExp(`^(?:${source})$`, 'u').test(url) ? url : undefined;
  } catch {
    return undefined;
  }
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
export interface ProjectRegrouping {
  projectId: string;
  repo: string;
  reg: BoxRegistration;
}

/**
 * A box whose record never learned its agents (a hub-built box from before
 * the hub worker passed them) still reports the registration's agent, so `hub
 * adopt` on another PC keeps it and a service agent's gateway survives.
 */
export function withRegisteredAgent(
  box: Box,
  reg: { agent?: string; agents?: string[] } | undefined,
): Box {
  if (box.agents && box.agents.length > 0) return box;
  const agents = reg ? registrationAgents(reg) : undefined;
  return agents ? { ...box, agents: [...agents] } : box;
}

/**
 * The owner fields of the Box payload, from a registration when it names an
 * owner: the hub's copy is the one a reassign changes.
 */
export function ownerOfRegistration(
  reg: { ownerUserId?: string; createdByUserId?: string; triggeredByUserId?: string } | undefined,
): Pick<Box, 'ownerUserId' | 'createdByUserId' | 'triggeredByUserId'> {
  return reg?.ownerUserId ? ownerStampOf(reg) : {};
}

/** The origin-machine fields of the Box payload, from a registration. */
export function originOfRegistration(
  reg: { originMachineId?: string; originMachineLabel?: string } | undefined,
): Pick<Box, 'originMachineId' | 'originMachineLabel'> {
  return {
    ...(reg?.originMachineId ? { originMachineId: reg.originMachineId } : {}),
    ...(reg?.originMachineLabel ? { originMachineLabel: reg.originMachineLabel } : {}),
  };
}

/**
 * `Box.repos`: one entry per repo, ONLY when the box records two or more, so a
 * single-repo box's payload does not change. A root entry recorded before
 * repos carried their own origin uses the box's (`originUrl`), as push does.
 */
export function reposOfRecord(
  b: Pick<BoxRecord, 'gitWorktrees'>,
  originUrl?: string,
): BoxRepoView[] | undefined {
  if ((b.gitWorktrees?.length ?? 0) < 2) return undefined;
  return boxRepos(b).map((r) => {
    const w = r.worktree;
    const origin = w?.originUrl ?? (w?.kind === 'root' ? originUrl : undefined);
    const key = w?.repoKey ?? (origin ? repoKey(origin) : undefined);
    return {
      path: r.name,
      ...(key ? { repoKey: key } : {}),
      // Where the host last put this repo (`checkout --repo`), else its create-time branch.
      branch: w?.sanctionedBranch ?? w?.branch ?? '',
      ...(r.primary ? { primary: true as const } : {}),
    };
  });
}

export function mapBox(
  b: ListedBox,
  regroup?: ProjectRegrouping,
  originUrl?: string,
  hasGit?: boolean,
): Box {
  const root = projectRootOf(b);
  const createdAt = Date.parse(b.createdAt) || Date.now();
  const status = mapStatus(b);
  const eps = b.endpoints?.endpoints ?? [];
  const repos = reposOfRecord(b, originUrl);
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
    // A cloud create always records it, so a cloud record without it was rebuilt
    // from a registration, which does not say: unknown, never "off".
    vncEnabled: b.vncEnabled ?? (b.cloud ? undefined : false),
    persistent: b.persistent === true,
    gitWorktrees: b.gitWorktrees?.map((w) => ({ kind: w.kind, branch: w.branch })),
    ...(repos ? { repos } : {}),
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
    hostedHere: boxOwningHubIsLocal(b),
    ...(hasNativeScreen(b.provider ?? 'docker') ? { nativeScreen: true } : {}),
    ...(isSshForwardProvider(b.provider ?? 'docker') ? { sshForwardLinks: true } : {}),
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
    ...(b.skipPermissions ? { skipPermissions: { ...b.skipPermissions } } : {}),
    ...(b.remoteControl ? { remoteControl: { ...b.remoteControl } } : {}),
    ...ownerStampOf(b),
    topology: b.cloud?.topology,
  };
}

/**
 * "Does this box have a git repo at all?", resolved per project root and cached
 * for the life of one `getData()`.
 *
 * The recorded worktree list is the fast path but not a sufficient one: cloud
 * boxes created before cloud records listed their repos have no
 * `gitWorktrees`, so they would read as repo-less. Falling through to the same `detectGitRepos` probe the create paths
 * use is what keeps the answer honest across providers — and, being a read-time
 * probe rather than a persisted bit, it needs no migration for boxes that
 * already exist and follows a project that gains a repo later.
 */
export function boxHasGitResolver(): (b: ListedBox) => Promise<boolean | undefined> {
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
export function mapRegistrationToBox(reg: BoxRegistration): Box {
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
    // The hub knows this box only through its registration (no record, so no
    // recorded plane to apply the ownership predicate to): it does not run it.
    hostedHere: false,
    ...(isSshForwardProvider(reg.backend ?? 'docker') ? { sshForwardLinks: true } : {}),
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
    ...(reg.skipPermissions ? { skipPermissions: { ...reg.skipPermissions } } : {}),
    ...(reg.remoteControl ? { remoteControl: { ...reg.remoteControl } } : {}),
    ...ownerStampOf(reg),
    // A control box only knows a registered box through the plane, so it is by
    // definition a control-plane-topology box.
    topology: 'control-plane',
  };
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
export function mapJobToBox(job: QueueJob, status: BoxStatus): Box {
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
    // A job on this hub's queue is a create this hub runs; the provider says
    // whether the box it builds stays here (docker, vz) or is a cloud box.
    hostedHere: boxOwningHubIsLocal({ provider: job.providerName ?? 'docker' }),
    commits: null,
    filesTouched: null,
    error: status === 'error' ? (job.reason ?? 'create failed') : null,
    // Raw host-side fields so native clients can group/label the synthetic row.
    // `state` is deliberately absent — that's the synthetic-box marker.
    name: job.boxName,
    projectRoot: root,
    ...ownerStampOf(job.createOpts),
  };
}
