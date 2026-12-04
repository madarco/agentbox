// The removal job wired to this hub: every domain's step with its real deps,
// the job files under `STATE_DIR/hub/removals`, and the hub keys it waits on.
// A slice of the hub backend (`lib/hub-backend.ts`), because the steps reach
// the relay and the providers, which never enter Next's bundle.
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { rm } from 'node:fs/promises';
import {
  agentIds,
  findAgentSpec,
  readAccounts,
  resolveAgentSpec,
  STATE_DIR,
} from '@agentbox/sandbox-core';
import type { Removal } from '@agentbox/hub-api';
import { getAuthDb } from '@/lib/db/index';
import { accessRemovalStep } from './removal-access';
import {
  createRemovalBackend,
  fileRemovalStore,
  registerRemovalStep,
  removalFailure,
  removalSteps,
  type RemovalResult,
  type RemovalSlice,
  type RemovalTarget,
} from './removal';
import { accountOwnedBy } from '@agentbox/core';
import { subscriptionsRemovalStep } from '../../(subscriptions)/lib/subscription-removal';
import { forgetPersonalChoices } from '../../(subscriptions)/lib/account-owners';
import {
  approvalsRemovalStep,
  boxesRemovalStep,
  boxLoginsRemovalStep,
  consumersOfLogin,
  hubBoxRemovalDeps,
  type BoxRemovalDeps,
} from '../../(boxes)/lib/box-removal';
import { githubRemovalStep, hubGitHubRemovalDeps } from '../../(user)/lib/github-removal';
import {
  hubManagerRemovalDeps,
  managersRemovalStep,
  tasksRemovalStep,
  type ManagerRemovalDeps,
} from '../../(workspaces)/lib/manager-removal';

export const ROTATE_COMMAND = 'agentbox hub update --rotate-keys';

/** A hash of the shared hub keys this process runs with; null when it has none. */
export function hubKeysFingerprint(env: NodeJS.ProcessEnv = process.env): string | null {
  const admin = env.AGENTBOX_RELAY_ADMIN_TOKEN ?? '';
  const api = env.AGENTBOX_HUB_API_KEY ?? '';
  if (!admin && !api) return null;
  return createHash('sha256').update(`${admin}\n${api}`).digest('hex');
}

// Deps built once, on the first step that needs them (after the server set the globals).
let boxDeps: Promise<BoxRemovalDeps> | null = null;
let managerDeps: Promise<ManagerRemovalDeps> | null = null;
const boxes = (): Promise<BoxRemovalDeps> => (boxDeps ??= hubBoxRemovalDeps());
const managers = (): Promise<ManagerRemovalDeps> => (managerDeps ??= hubManagerRemovalDeps());

/** Each step forwards to the real deps, resolved lazily. */
const lazyBox: BoxRemovalDeps = {
  boxes: async (org) => (await boxes()).boxes(org),
  hasCredential: (agent) => Boolean(findAgentSpec(agent)?.credential),
  credentialAgents: () => agentIds().filter((a) => Boolean(findAgentSpec(a)?.credential)),
  allAgents: () => agentIds(),
  consumersOf: (lender, agents) => consumersOfLogin(findAgentSpec, lender, agents),
  stopAgent: async (p, r, a) => (await boxes()).stopAgent(p, r, a),
  accounts: async () => (await boxes()).accounts(),
  record: async (id) => (await boxes()).record(id),
  provider: async (r) => (await boxes()).provider(r),
  clearLogin: async (p, r, a) => (await boxes()).clearLogin(p, r, a),
  start: async (id) => (await boxes()).start(id),
  stop: async (id) => (await boxes()).stop(id),
  probe: async (r) => (await boxes()).probe(r),
  clearOwner: async (id) => (await boxes()).clearOwner(id),
  pendingApprovals: async (id) => (await boxes()).pendingApprovals(id),
  marks: {
    of: async (id) => (await boxes()).marks.of(id),
    add: async (id, a) => (await boxes()).marks.add(id, a),
    drop: async (id, a) => (await boxes()).marks.drop(id, a),
  },
};
const lazyManagers: ManagerRemovalDeps = {
  managers: async () => (await managers()).managers(),
  stop: async (id) => (await managers()).stop(id),
  clearOwner: async (ws, id) => (await managers()).clearOwner(ws, id),
  openTasks: async (u) => (await managers()).openTasks(u),
};

function registerHubSteps(): void {
  if (removalSteps().length > 0) return;
  registerRemovalStep(
    accessRemovalStep({
      authDb: () => getAuthDb(),
      devices: (userId, organizationId) =>
        (globalThis.__AGENTBOX_HUB_DEVICES?.list() ?? [])
          .filter(
            (d) =>
              d.userId === userId && d.organizationId === organizationId && d.revokedAt === null,
          )
          .map((d) => ({ id: d.id, label: d.label })),
    }),
  );
  registerRemovalStep(
    subscriptionsRemovalStep({
      accounts: () => readAccounts(),
      async removeAccount(agent, id) {
        const backend = globalThis.__AGENTBOX_HUB_BACKEND;
        if (!backend) return { ok: false, code: 'unavailable', error: 'the hub backend is not up' };
        const r = await backend.removeAccount(agent, id, { force: true });
        return r.ok ? { ok: true } : { ok: false, code: r.code, error: r.error };
      },
      async defaultBackups() {
        const out: Record<string, string> = {};
        const { access } = await import('node:fs/promises').then((m) => ({ access: m.access }));
        for (const row of (await readAccounts()).accounts) {
          const backup = resolveAgentSpec(row.agent).credential?.hostBackup;
          if (!backup || out[row.agent]) continue;
          if (
            await access(backup).then(
              () => true,
              () => false,
            )
          )
            out[row.agent] = backup;
        }
        return out;
      },
      async custodyList(prefix) {
        const custody = globalThis.__AGENTBOX_HUB_CUSTODY;
        if (!custody) return null;
        return (await custody.list(prefix)).map((e) => e.path);
      },
      async custodyDelete(path) {
        await globalThis.__AGENTBOX_HUB_CUSTODY?.delete(path);
      },
      forgetChoices: (userId) => forgetPersonalChoices(userId),
      stateDir: STATE_DIR,
      removeFile: (path) => rm(path, { recursive: true, force: true }),
    }),
  );
  registerRemovalStep(boxLoginsRemovalStep(lazyBox));
  registerRemovalStep(
    githubRemovalStep({
      hasLink: async (u) => (await hubGitHubRemovalDeps()).hasLink(u),
      removeLink: async (u) => (await hubGitHubRemovalDeps()).removeLink(u),
      gitAccounts: async () => (await hubGitHubRemovalDeps()).gitAccounts(),
      removeGitAccount: async (h, l) => (await hubGitHubRemovalDeps()).removeGitAccount(h, l),
    }),
  );
  registerRemovalStep(boxesRemovalStep(lazyBox));
  registerRemovalStep(managersRemovalStep(lazyManagers));
  registerRemovalStep(tasksRemovalStep(lazyManagers));
  registerRemovalStep(approvalsRemovalStep(lazyBox));
}

/** The accounts `t` owns now, per agent (phase 6's `accountOwnedBy`). */
async function ownedAccounts(t: RemovalTarget): Promise<Record<string, string[]>> {
  const out: Record<string, string[]> = {};
  if (!t.firstOwnerId) return out;
  for (const row of (await readAccounts()).accounts) {
    if (!accountOwnedBy(row, t.userId, t.firstOwnerId)) continue;
    (out[row.agent] ??= []).push(row.id);
  }
  return out;
}

/** The hub backend's removal slice. */
export function createHubRemovalSlice(deps: { notify(): void }): RemovalSlice {
  registerHubSteps();
  const backend = createRemovalBackend({
    store: fileRemovalStore(join(STATE_DIR, 'hub', 'removals')),
    keysFingerprint: () => hubKeysFingerprint(),
    rotateCommand: ROTATE_COMMAND,
    snapshot: async (t) => ({ ...t, ownedAccounts: await ownedAccounts(t) }),
    notify: deps.notify,
    log: (line) => process.stdout.write(`agentbox-hub: ${line}\n`),
  });
  const result = async (fn: () => Promise<Removal | null>): Promise<RemovalResult> => {
    try {
      const removal = await fn();
      return removal
        ? { ok: true, removal }
        : { ok: false, code: 'not_found', error: 'no removal of that person' };
    } catch (err) {
      return removalFailure(err);
    }
  };
  return {
    removalPreview: (t, self) => backend.preview(t, self),
    startRemoval: (t, who) => result(() => backend.start(t, who)),
    retryRemoval: (userId, opts) => result(() => backend.retry(userId, opts)),
    getRemoval: (userId) => backend.get(userId),
    removalByMember: async (memberId) => (await backend.byMember(memberId))?.target ?? null,
    removedFrom: (userId) => backend.organizationOf(userId),
    unfinishedRemovals: (org) => backend.unfinished(org),
    supersedeRemoval: (userId) => backend.supersede(userId),
    confirmRemovalRotation: (userId) => result(() => backend.confirmRotation(userId)),
    sweepRemovals: () => backend.sweep(),
  };
}
