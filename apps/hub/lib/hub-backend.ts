import { existsSync } from 'node:fs';
import { ALL_ORGANIZATIONS } from '@agentbox/core';
import type { BoxMcpStateView } from '@agentbox/hub-api';
import { authMode } from './auth-config';
import {
  configureBoxPushStat,
  listWorkspaces as listWorkspaceRecords,
  loadQueue,
  readCurrentBranch,
  resolveControlBox,
  type RelayServerHandle,
} from '@agentbox/relay';
import { readState } from '@agentbox/sandbox-core';
import { listBoxes } from '@agentbox/sandbox-docker';
import { installActivityBoxContext, withBoxActivity } from '../app/(approvals)/lib/activity';
import { answerApproval, listApprovals } from '../app/(approvals)/lib/approvals';
import {
  hydrateRegisteredBox,
  providerForBox,
  resolveBoxProvider,
  type BoxBackendDeps,
  type HydrateFn,
} from '../app/(boxes)/lib/box-access';
import { boxTokenOps, createBoxAgentBackend } from '../app/(boxes)/lib/box-agent-backend';
import { createBoxAssignBackend } from '../app/(boxes)/lib/assign-backend';
import { createBoxRemovalBackend } from '../app/(boxes)/lib/box-removal';
import { createHubRemovalSlice } from '../app/(iam)/lib/removal-backend';
import { createBoxCheckpointBackend } from '../app/(boxes)/lib/box-checkpoint';
import { createBoxFactSeams } from '../app/(boxes)/lib/box-facts';
import { createBoxGitBackend } from '../app/(boxes)/lib/box-git';
import { createBoxLinksBackend } from '../app/(boxes)/lib/box-links';
import { createBoxDisplayBackend } from '../app/(boxes)/lib/box-display';
import { createBoxScope } from '../app/(boxes)/lib/box-scope';
import { createBoxPrLookup } from '../app/(boxes)/lib/box-prs';
import { createBoxServicesBackend } from '../app/(boxes)/lib/box-services';
import { createBoxTransferBackend } from '../app/(boxes)/lib/box-transfer';
import { createBoxShellBackend } from '../app/(boxes)/lib/box-shell';
import { createBoxInstructionsBackend } from '../app/(boxes)/lib/box-instructions-backend';
import { localFolderOf } from '../app/(boxes)/lib/box-view';
import { createBoxCreateBackend } from '../app/(boxes)/lib/create';
import { createControlBoxStatus } from '../app/(boxes)/lib/control-box-status';
import { createDashboardState } from '../app/(boxes)/lib/dashboard-state';
import { createJobsBackend } from '../app/(boxes)/lib/jobs';
import { createLifecycleBackend } from '../app/(boxes)/lib/lifecycle';
import { createLiveStatus } from '../app/(boxes)/lib/live-status';
import { createVzMemory } from '../app/(boxes)/lib/vz-memory';
import { openInBackend } from '../app/(boxes)/lib/open-in';
import { lifecycleHistoryFlush } from '../app/(history)/lib/history-flush';
import { createHostSessionsBackend } from '../app/(history)/lib/history-host';
import { createCheckoutBackend } from '../app/(projects)/lib/checkouts';
import { createProjectCustodySlugs } from '../app/(projects)/lib/project-custody';
import { createBoxMcpBackend } from '../app/(mcp)/lib/box-mcp-backend';
import { isHubWorkerClone } from '../app/(projects)/lib/project-key';
import { resolveProjectPath } from '../app/(projects)/lib/project-list';
import { createProjectsBackend } from '../app/(projects)/lib/projects-backend';
import {
  allCloudBackends,
  cloudProviderForBackend,
  repoCheckpoints,
} from '../app/(projects)/lib/repo-checkpoints';
import { createHubSkillsBackend } from '../app/(skills)/lib/hub-skills';
import { createSubscriptionsBackend } from '../app/(subscriptions)/lib/backend';
import { createGitAccessBackend } from '../app/(system)/lib/git-access';
import { createGitAccountLoginBackend } from '../app/(system)/lib/git-account-login';
import { createGitAccountsBackend } from '../app/(system)/lib/git-accounts';
import { createGitIdentityBackend } from '../app/(system)/lib/git-identity';
import { openTargetsBackend } from '../app/(system)/lib/open-targets';
import { createProvidersBackend } from '../app/(system)/lib/providers-backend';
import { createPruneBackend } from '../app/(system)/lib/prune';
import { createSystemBackend } from '../app/(system)/lib/system-backend';
import { refreshUsageAfterFlush } from '../app/(usage)/lib/usage-stats';
import { createMultiRepoProjectsBackend } from '../app/(projects)/lib/multi-repo-projects';
import { createMultiRepoStore } from '../app/(projects)/lib/multi-repo-store';
import { createRepoProjectsBackend } from '../app/(projects)/lib/repo-projects';
import { createRepoProjectStore } from '../app/(projects)/lib/repo-project-store';
import { createGithubPrSync } from '../app/(workspaces)/lib/github-prs';
import { createManagerBackend } from '../app/(workspaces)/lib/managers';
import { createTimelineBackend, withBoxTimeline } from '../app/(workspaces)/lib/timeline';
import { createWorkspaceBackend } from '../app/(workspaces)/lib/workspaces';
import type { BackendDeps } from './backend-deps';
import type { HubBackend } from './boxes/backend-types';
import { branchListHost, hostRepoFacts } from './host-git';

/*
 * Node-only host backend, assembled from the domains' slices. This module imports
 * the sandbox/relay toolchain and is loaded ONLY by the custom server (server.ts,
 * run via tsx). Next never imports it — it reaches these methods through
 * globalThis.__AGENTBOX_HUB_BACKEND — so the docker/ssh/cloud-SDK graph never
 * enters Next's bundle.
 */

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
  const boxDeps: BoxBackendDeps = { handle, hydrate };
  const boxScope = createBoxScope({ store: handle.store });

  // Title, working-on line and tokens per agent, from the shipped history.
  const liveStatus = createLiveStatus({
    history: () => globalThis.__AGENTBOX_HUB_HISTORY,
    notify: () => handle.hubNotifier.notify(),
  });
  liveStatus.start();
  const controlBoxStatus = createControlBoxStatus({
    target: () => resolveControlBox(),
    notify: () => handle.hubNotifier.notify(),
  });

  const backendDeps: BackendDeps = {
    notify: () => handle.hubNotifier.notify(),
    async liveBoxIds() {
      // Local records UNION Store registrations: on a control box a PC's cloud
      // box has a registration and no local record, and treating it as gone
      // would unassign its tasks on every dashboard poll.
      const [local, registered] = await Promise.all([
        listBoxes().catch(() => []),
        handle.store.listBoxes(ALL_ORGANIZATIONS).catch(() => []),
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
          const { origin } = await hostRepoFacts(root);
          if (origin) return origin;
        }
        const reg = await handle.store.getBox(box.id, ALL_ORGANIZATIONS).catch(() => undefined);
        return reg?.originUrl ?? undefined;
      },
    }),
    boxTenant: (id) => boxScope.tenantOf(id),
    async boxOwner(id) {
      const reg = await handle.store.getBox(id, ALL_ORGANIZATIONS).catch(() => undefined);
      if (reg?.ownerUserId) return reg.ownerUserId;
      const rec = (
        await readState().catch(() => ({ boxes: [] as { id: string; ownerUserId?: string }[] }))
      ).boxes.find((b) => b.id === id);
      return rec?.ownerUserId;
    },
    async storeCreateJob(id) {
      return (await handle.store.getCreateJob?.(id, ALL_ORGANIZATIONS).catch(() => null)) ?? null;
    },
    async userNames(ids) {
      if (authMode() !== 'password') return new Map();
      const [{ getAuthDb }, { userNames }] = await Promise.all([
        import('./db/index'),
        import('./user-names'),
      ]);
      return userNames(await getAuthDb(), ids);
    },
    pendingApprovalBoxIds: () => handle.prompts.all().map((p) => p.boxId),
    // The hub's own machinery (timeline, managers): every organization's projects.
    async projectBranch(projectId) {
      const root = await resolveProjectPath(projectId, ALL_ORGANIZATIONS);
      return root ? readCurrentBranch(root) : undefined;
    },
    projectRoot: async (projectId) =>
      (await resolveProjectPath(projectId, ALL_ORGANIZATIONS)) ?? undefined,
  };
  // The relay records a push a box made with its own credentials (a leased or
  // `direct` push), and has no provider modules to measure it with — it never
  // creates or drives a box. It runs in THIS process, so hand it the reader.
  configureBoxPushStat(backendDeps.boxPushStat ?? null);
  installActivityBoxContext(backendDeps, handle.store);
  const checkouts = createCheckoutBackend(backendDeps);
  const projectRegistry = createProjectsBackend({
    resolveProjectPath,
    branchListHost,
    localFolderOf,
    repoCheckpoints,
    allCloudBackends,
    cloudProviderForBackend,
  });
  const skillBoxOps = {
    async probeState(id: string) {
      const rp = await resolveBoxProvider(id, hydrate);
      return rp ? rp.provider.probeState(rp.box) : 'missing';
    },
    async exec(id: string, argv: string[]) {
      const rp = await resolveBoxProvider(id, hydrate);
      if (!rp) throw new Error(`box ${id} not found`);
      return rp.provider.exec(rp.box, argv, { user: 'vscode' });
    },
  };
  const skills = createHubSkillsBackend(handle, {
    boxIds: async () => [...(await backendDeps.liveBoxIds())],
    ...skillBoxOps,
  });
  const boxMcp = createBoxMcpBackend({
    store: () => globalThis.__AGENTBOX_HUB_CUSTODY ?? null,
    registration: (id) => handle.store.getBox(id, ALL_ORGANIZATIONS),
    boxIds: async () => [...(await backendDeps.liveBoxIds())],
    probeState: (id) => skillBoxOps.probeState(id),
    exec: (id, argv) => skillBoxOps.exec(id, argv),
    lastCalls: (id) => {
      const out = new Map<string, NonNullable<BoxMcpStateView['lastCall']>>();
      const ring = globalThis.__AGENTBOX_HUB_MCP_PROXY?.proxy.lastCallsOfBox(id);
      for (const [server, c] of ring ?? []) {
        out.set(server, {
          at: c.at,
          tool: c.tool,
          decision: c.decision,
          durationMs: c.durationMs,
          ...(c.error ? { error: c.error } : {}),
        });
      }
      return out;
    },
    log: (m) => console.warn(`[hub] ${m}`),
  });
  // A resumed box's ctl daemon was frozen, not restarted, so it never re-reads
  // its MCP set on its own: the hub syncs it after every resume it makes.
  globalThis.__AGENTBOX_HUB_BOX_RESUMED = (id) => {
    void boxMcp.syncMcpBox(id).then((r) => {
      if (r.status === 'synced') console.warn(`[hub] mcp: ${id} synced after resume`);
    });
  };
  const subscriptions = createSubscriptionsBackend(handle, { tokenBoxes: boxTokenOps(boxDeps) });
  const multiRepoStore = createMultiRepoStore();
  const repoProjects = createRepoProjectStore();
  const gitAccounts = createGitAccountsBackend({
    // The repos an access check may probe: what boxes registered and what
    // workspaces and projects name, never anything a client sends.
    knownRepoUrls: async (scope) => {
      const regs = await handle.store.listBoxes(ALL_ORGANIZATIONS).catch(() => []);
      // One person's repos: workspaces and multi-repo projects carry no owner.
      if (scope) {
        return regs
          .filter((r) => (r.ownerUserId ?? r.createdByUserId) === scope.ownerUserId)
          .flatMap((r) => [r.originUrl ?? '', ...(r.worktrees ?? []).map((w) => w.originUrl ?? '')])
          .filter((u) => u.length > 0);
      }
      const ws = await listWorkspaceRecords().catch(() => []);
      const projects = await multiRepoStore.list().catch(() => []);
      const repoRecords = await repoProjects.list().catch(() => []);
      return [
        ...regs.flatMap((r) => [
          r.originUrl ?? '',
          ...(r.worktrees ?? []).map((w) => w.originUrl ?? ''),
        ]),
        ...ws.flatMap((w) => w.projects.map((p) => p.repoUrl ?? '')),
        ...projects.flatMap((p) => p.repos.map((r) => r.url)),
        ...repoRecords.map((r) => r.originUrl),
      ].filter((u) => u.length > 0);
    },
  });
  const gitAccountLogin = createGitAccountLoginBackend({
    save: (input, opts) => gitAccounts.saveGitAccount(input, opts),
    inactiveReason: async () => (await gitAccounts.listGitAccounts()).reason ?? 'unavailable',
  });
  const workspaces = createWorkspaceBackend(backendDeps, { multiRepoStore });
  const custodySlugs = createProjectCustodySlugs();
  const prSync = createGithubPrSync(backendDeps);
  const timeline = createTimelineBackend(backendDeps, { sync: prSync });
  const boxPrs = createBoxPrLookup({ sync: prSync });
  const managers = createManagerBackend(backendDeps, {
    workspaceView: (id) => workspaces.getWorkspace(id),
  });

  const lifecycle = createLifecycleBackend({ ...boxDeps, flushHistoryBefore });
  const hub: HubBackend = {
    ...createSystemBackend({ pokeQueue: () => handle.pokeQueue(), resolveProjectPath }),
    ...checkouts,
    ...projectRegistry,
    ...createMultiRepoProjectsBackend(backendDeps, multiRepoStore),
    ...createRepoProjectsBackend(backendDeps, repoProjects),
    ...skills,
    ...boxMcp,
    ...createHostSessionsBackend(),
    ...subscriptions,
    ...createGitIdentityBackend(),
    ...createGitAccessBackend(),
    ...gitAccounts,
    ...gitAccountLogin,
    ...workspaces,
    ...managers,
    ...timeline,
    ...createDashboardState({
      handle,
      boxScope,
      workspaces,
      managers,
      boxPrs,
      custodySlugs,
      liveStatus,
      controlBoxStatus,
      vzMemory: createVzMemory(),
      multiRepoStore,
      repoProjects,
      boxMcpServers: () => boxMcp.boxMcpServers(),
    }),
    async controlBoxSkills(id) {
      const rec = (await readState()).boxes.find((x) => x.id === id);
      return rec?.cloud?.topology === 'control-plane' ? controlBoxStatus.skills(id) : null;
    },
    boxInOrganization: (id, filter) => boxScope.owns(id, filter),
    ...createProvidersBackend({ pokeQueue: () => handle.pokeQueue() }),
    ...createPruneBackend({ handle, boxGone: (id) => workspaces.boxGone(id) }),
    ...openTargetsBackend,
    ...lifecycle,
    ...createBoxCreateBackend({ ...boxDeps, multiRepoStore, repoProjects }),
    ...createJobsBackend(boxDeps),
    ...createBoxGitBackend(boxDeps),
    ...createBoxLinksBackend(boxDeps),
    ...createBoxDisplayBackend(boxDeps),
    ...createBoxServicesBackend(boxDeps),
    ...createBoxCheckpointBackend(boxDeps),
    ...createBoxAgentBackend(boxDeps),
    ...createBoxAssignBackend(boxDeps),
    ...createBoxRemovalBackend({ start: (id) => lifecycle.start(id) }),
    ...createHubRemovalSlice({ notify: () => handle.hubNotifier.notify() }),
    ...createBoxTransferBackend(boxDeps),
    ...createBoxShellBackend(boxDeps),
    ...createBoxInstructionsBackend(boxDeps),
    ...openInBackend,
    listApprovals: (filter) => listApprovals(handle, filter),
    answerApproval: (...args) => answerApproval(handle, ...args),
  };
  // A create that came from a manager session groups under it: the job id is
  // recorded now and promoted to the box id once the worker writes it back.
  // Wrapped here rather than threaded through create()'s many return paths, and
  // best-effort — a bookkeeping miss must never fail a create that succeeded.
  const createBox = hub.create;
  hub.create = async (input, meta, scope, owner) => {
    const res = await createBox(input, meta, scope, owner);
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
