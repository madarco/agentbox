// The whole state a client lists (`getData`): boxes of every source, their
// projects, workspaces, approvals and providers.
import { ownsQueueJob, type BoxScope } from './box-scope';
import { DEFAULT_TENANT_SCOPE, type TenantFilter } from '@agentbox/core';
import type { ManagerBackend, WorkspaceBackend } from '../../(workspaces)/lib/backend-types';
import { existsSync } from 'node:fs';
import os from 'node:os';
import {
  loadEffectiveConfig,
  projectNames,
  tryGetMachineId,
  type ProjectNameSource,
} from '@agentbox/config';
import { loadQueue, repoProjectKey, type RelayServerHandle } from '@agentbox/relay';
import { readAccounts, STATE_FILE } from '@agentbox/sandbox-core';
import { listBoxes, type ListedBox } from '@agentbox/sandbox-docker';
import { listApprovals } from '../../(approvals)/lib/approvals';
import { createProjectCustodySlugs } from '../../(projects)/lib/project-custody';
import {
  isLabRegistration,
  namingFolder,
  registrationNameSource,
  registrationProjectKey,
} from '../../(projects)/lib/project-key';
import { joinMultiRepoProjects, type BoxFolderKey } from '../../(projects)/lib/multi-repo-join';
import type { MultiRepoStore } from '../../(projects)/lib/multi-repo-store';
import type { RepoProjectStore } from '../../(projects)/lib/repo-project-store';
import { listProjects } from '../../(projects)/lib/project-list';
import { custodyIdentityFromRegistration } from '../../(projects)/lib/seed-slug';
import { accountsInfoOf, subscriptionsOf } from '../../(subscriptions)/lib/accounts';
import { listProviders, withRemoteProviders } from '../../(system)/lib/provider-list';
import type { HubBackend } from '../../../lib/boxes/backend-types';
import { createSharedRead } from '../../../lib/shared-read';
import { fileStamp } from '../../../lib/stamped-cache';
import type { Box, BoxTaskSummary, HubState, User } from '../../../lib/boxes/types';
import { providerForBox } from './box-access';
import { createBoxPrLookup } from './box-prs';
import {
  boxHasGitResolver,
  localFolderOf,
  mapBox,
  mapJobToBox,
  mapRegistrationToBox,
  originOfRegistration,
  ownerOfRegistration,
  registrationOfRecord,
  type ProjectRegrouping,
  withRegisteredAgent,
} from './box-view';
import type { ControlBoxStatus } from './control-box-status';
import { createLiveStatus } from './live-status';
import type { createVzMemory } from './vz-memory';

/**
 * Each box's `(machine, folder)`: a box on this hub's machine by its project
 * folder, a registered one by the origin its PC stamped.
 */
function boxFolderKeys(
  listed: readonly ListedBox[],
  registered: readonly { boxId: string; originMachineId?: string; originFolder?: string }[],
): Map<string, BoxFolderKey> {
  const out = new Map<string, BoxFolderKey>();
  const me = tryGetMachineId();
  for (const b of listed) {
    const folder = localFolderOf(b);
    if (me && folder) out.set(b.id, { machineId: me, folder });
  }
  for (const r of registered) {
    if (r.originMachineId && r.originFolder) {
      out.set(r.boxId, { machineId: r.originMachineId, folder: r.originFolder });
    }
  }
  return out;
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

/** How long callers share one computed state when no hub change arrives. */
const SHARED_STATE_MAX_AGE_MS = 1500;

function currentUser(): User {
  let login = 'user';
  try {
    login = os.userInfo().username || 'user';
  } catch {
    // os.userInfo can throw on some images; fall back.
  }
  return { login, name: login };
}

export function createDashboardState(deps: {
  handle: RelayServerHandle;
  boxScope: BoxScope;
  workspaces: Pick<WorkspaceBackend, 'listWorkspaces' | 'workspaceIdByProject' | 'taskSummaries'>;
  managers: Pick<ManagerBackend, 'managerByBox'>;
  boxPrs: ReturnType<typeof createBoxPrLookup>;
  custodySlugs: ReturnType<typeof createProjectCustodySlugs>;
  liveStatus: ReturnType<typeof createLiveStatus>;
  /** Agent status of boxes that report to the control box instead of here. */
  controlBoxStatus?: Pick<ControlBoxStatus, 'apply'>;
  /** A running vz box's memory, from its helper. */
  vzMemory?: ReturnType<typeof createVzMemory>;
  /** Multi-repo project records; boxes join them by folder (multi-repo-join.ts). */
  multiRepoStore?: Pick<MultiRepoStore, 'list'>;
  /** Repos registered by URL (`hub project push`), listed before their first box. */
  repoProjects?: Pick<RepoProjectStore, 'list'>;
  /** Each box's library MCP servers (`Box.mcpServers`), from the MCP domain. */
  boxMcpServers?: () => Promise<Map<string, NonNullable<Box['mcpServers']>>>;
}): Pick<HubBackend, 'getData'> {
  const { handle, boxScope, workspaces, managers, boxPrs, custodySlugs, liveStatus, vzMemory } =
    deps;
  // authMode is layered on by source.ts (an env-derived concern), so the host
  // backend produces everything else.
  async function computeData(opts?: {
    live?: boolean;
    tenant?: TenantFilter;
  }): Promise<Omit<HubState, 'authMode'>> {
    const tenant = opts?.tenant ?? DEFAULT_TENANT_SCOPE;
    const [records, jobs, registrations] = await Promise.all([
      listBoxes(),
      loadQueue(),
      handle.store.listBoxes(tenant).catch(() => []),
    ]);
    const visible = await boxScope.visible(records, tenant, registrations);
    const listed = records.filter((b) => visible.has(b.id));
    // Independent of the workspace reads below: run alongside them.
    const localP = listProjects(listed);
    const tailP = Promise.all([
      listApprovals(handle, tenant),
      withRemoteProviders(listProviders(jobs)),
      readControlPlane(),
    ]);
    // Awaited later; keep an early failure from reading as unhandled meanwhile.
    localP.catch(() => {});
    tailP.catch(() => {});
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
      if (j.kind === 'prepare' || !ownsQueueJob(j, tenant)) continue;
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
    // Boxes the Store holds but this VPS's local state doesn't — i.e.
    // registered from a PC. Deduped by box id AND sandbox id (a box the
    // control box created locally is in both, under possibly different ids).
    const registered = registrations.filter(
      (r) => !liveIds.has(r.boxId) && !(r.sandboxId && liveSandboxIds.has(r.sandboxId)),
    );
    const registeredBoxes = registered.map(mapRegistrationToBox);
    // A local box whose project folder is gone (every control-box create: it
    // builds from a per-job clone and deletes it) has no project card to group
    // under. Its own registration carries the durable identity — the repo — so
    // regroup it there, which is also what gives the card the repo's name
    // instead of the clone dir's.
    const regByBoxId = new Map(registrations.map((r) => [r.boxId, r]));
    const repoGrouped = new Map<string, ProjectRegrouping>();
    for (const b of listed) {
      const root = localFolderOf(b);
      if (root && existsSync(root)) continue;
      // A deleted folder still names its project, so only a box that never had
      // one is grouped by what its own record says.
      const reg = regByBoxId.get(b.id) ?? (root ? undefined : registrationOfRecord(b));
      if (!reg) continue;
      const { id, repo } = registrationProjectKey(reg);
      repoGrouped.set(b.id, { projectId: id, repo, reg });
    }
    // Each registered box needs a project to render under (the dashboard groups
    // strictly by projectId). Add a synthetic one per new project key not
    // already produced by listProjects — sharing the box row's id.
    const local = await localP;
    const projects = await Promise.all(
      local.projects.map(async (p) => ({
        ...p,
        custodySlugs: await custodySlugs.local(p),
      })),
    );
    const projectIds = new Set(projects.map((p) => p.id));
    // Repo-identity cards for the regrouped local boxes, before the registered
    // ones (same shape, same dedupe by project id).
    for (const { projectId, repo, reg } of repoGrouped.values()) {
      if (projectIds.has(projectId) || isLabRegistration(reg)) continue;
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
      if (projectIds.has(id) || isLabRegistration(reg)) continue;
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
    // Repos registered by URL with no folder here and no box yet. Keyed like a
    // registered box of the repo, so its first box joins this card; skipped
    // when a listed project already is that repo (a folder of it on this hub).
    const repoKeys = new Set(
      projects.map((p) => (p.originUrl ? repoProjectKey(p.originUrl) : undefined)),
    );
    const repoRecords = (await deps.repoProjects?.list(tenant).catch(() => [])) ?? [];
    const listedRepoRecords = repoRecords.filter(
      (r) => !projectIds.has(r.id) && !repoKeys.has(r.id),
    );
    for (const r of listedRepoRecords) {
      projectIds.add(r.id);
      projects.push({
        id: r.id,
        name: r.name,
        repo: r.name,
        defaultBranch: 'main',
        provider: 'cloud',
        createdAt: Date.parse(r.createdAt) || Date.now(),
        ...custodyIdentityFromRegistration(r),
        custodySlugs: custodySlugs.registered(r),
      });
    }
    // Resolved before mapping because `mapBox` is sync and the git answer is a
    // filesystem probe; the resolver caches per project root, so a fleet of
    // boxes over three projects costs three stats, not one per box.
    const hasGitOf = boxHasGitResolver();
    // One store read per listing: label + kind for every box's named accounts.
    const accountFile = await readAccounts().catch(() => null);
    // One custody pass per listing: each box's served MCP servers.
    const mcpByBox =
      (await deps.boxMcpServers?.().catch(() => null)) ??
      new Map<string, NonNullable<Box['mcpServers']>>();
    const withTasks = (box: Box): Box => {
      const summary = taskSummaries.byBox.get(box.id);
      const managerId = managerByBox.get(box.id);
      const pr = prOf(box);
      const repos = prOf.repos?.(box);
      const accountsInfo = accountsInfoOf(box.accounts, accountFile);
      const subscriptions = subscriptionsOf(box, undefined, accountFile);
      const mcpServers = mcpByBox.get(box.id);
      return {
        ...box,
        ...(mcpServers && mcpServers.length > 0 ? { mcpServers } : {}),
        ...(subscriptions ? { subscriptions } : {}),
        ...(summary ? { tasks: summary } : {}),
        ...(managerId ? { managerId } : {}),
        ...(pr ? { pr } : {}),
        ...(repos ? { repos } : {}),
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
                regByBoxId.get(b.id)?.originUrl ?? b.originUrl,
                await hasGitOf(b),
              ),
              ...originOfRegistration(regByBoxId.get(b.id)),
              ...ownerOfRegistration(regByBoxId.get(b.id)),
            },
            regByBoxId.get(b.id),
          ),
        ),
      ),
    );
    const boxes: Box[] = [
      ...jobBoxes,
      ...(await Promise.all(
        [...listedBoxes, ...registeredBoxes.map(withTasks)].map(async (b) => {
          const own = await liveStatus.apply(b);
          const live = deps.controlBoxStatus?.apply(own) ?? own;
          return vzMemory ? vzMemory.apply(live) : live;
        }),
      )),
    ];
    // Named together, once the whole listing is known: a clash between two
    // projects is what adds a parent folder to both.
    const nameSources: ProjectNameSource[] = [
      ...local.projects.map((p) => ({
        id: p.id,
        folder: local.folders.get(p.id),
        fallback: p.name,
      })),
      ...[...repoGrouped.values()].map((g) => registrationNameSource(g.reg)),
      ...registered.map(registrationNameSource),
      ...listedRepoRecords.map((r) => ({ id: r.id, originUrl: r.originUrl, fallback: r.name })),
      // Boxes under no card: one still being created, or whose folder is gone.
      ...[...jobBoxes, ...listedBoxes]
        .filter((b) => !repoGrouped.has(b.id))
        .map((b) => ({
          id: b.projectId,
          folder: namingFolder(b.projectRoot),
          fallback: b.name ?? b.repo,
        })),
    ];
    const names = projectNames(nameSources);
    // Multi-repo projects last: a box seeded from a record's container folder
    // moves onto the record's card (joined by folder, never by repo).
    const [approvals, providers, controlPlane] = await tailP;
    const joined = joinMultiRepoProjects({
      projects: projects.map((p) => {
        const wsId = wsByProject.get(p.id);
        const named = { ...p, name: names.get(p.id) ?? p.name };
        return wsId ? { ...named, workspaceId: wsId } : named;
      }),
      boxes: boxes.map((b) => {
        const projectName = names.get(b.projectId);
        return projectName ? { ...b, projectName } : b;
      }),
      records: (await deps.multiRepoStore?.list(tenant).catch(() => [])) ?? [],
      boxKeys: boxFolderKeys(listed, registered),
      thisMachineId: tryGetMachineId(),
      localFolders: local.folders,
      custodySlugsOf: (originUrl) => custodySlugs.registered({ originUrl }),
      workspaceOf: (id) => wsByProject.get(id),
    });
    return {
      user: currentUser(),
      projects: joined.projects,
      workspaces: workspaceViews,
      boxes: joined.boxes,
      // Block-mode approvals live in-process on the relay handle, not the Store.
      approvals,
      providers,
      controlPlane,
    };
  }
  // Every open client polls this (the tray, the web UI, each Claude Code session's
  // status plugin: dozens of callers on one PC), and one computation spawns git,
  // tmux and docker probes. Callers within a moment of each other share one; a
  // hub change notification (a box's status, an approval, a lifecycle op) makes
  // the next caller compute again, and so does a write to the box state file: the
  // CLI records a box there itself, and must find it listed the moment it exits.
  // `?live=1` always computes.
  const shared = createSharedRead<Omit<HubState, 'authMode'>>(SHARED_STATE_MAX_AGE_MS);
  let subscribed = false;
  // A REST write (Next's route bundle, a separate module graph) clears it through here.
  globalThis.__AGENTBOX_HUB_STATE_CHANGED = () => shared.invalidate();
  return {
    async getData(opts) {
      if (opts?.live) return computeData(opts);
      if (!subscribed && globalThis.__AGENTBOX_HUB_NOTIFIER) {
        globalThis.__AGENTBOX_HUB_NOTIFIER.subscribe(() => shared.invalidate());
        subscribed = true;
      }
      const tenant = opts?.tenant ?? DEFAULT_TENANT_SCOPE;
      const key =
        typeof tenant === 'string' ? tenant : `${tenant.organizationId}/${tenant.teamId ?? ''}`;
      // Each caller gets its own copy: callers decorate the rows they return.
      const stamp = await fileStamp(STATE_FILE);
      return structuredClone(await shared.read(key, () => computeData(opts), stamp));
    },
  };
}
