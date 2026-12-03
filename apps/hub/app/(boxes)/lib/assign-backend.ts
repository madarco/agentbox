// The reassign slice (assign.ts) wired to this hub: the relay store holds the
// registration, `state.json` the record, the provider reaches the box's tmux.
import { ALL_ORGANIZATIONS, isDefaultAccount } from '@agentbox/core';
import { dropLoginClear, loginClearOf, recordActivity } from '@agentbox/relay';
import {
  findAgentSpec,
  mutateState,
  readAccounts,
  readAccountSecret,
  readState,
  resolveHostCredentialFile,
} from '@agentbox/sandbox-core';
import { firstOwnerId, isMember, userNames } from '../../(iam)/lib/people';
import { personalChoices } from '../../(subscriptions)/lib/account-owners';
import { subscriptionsAssignStep } from '../../(subscriptions)/lib/subscription-reassign';
import { skillsAssignStep } from '../../(skills)/lib/skill-reassign';
import { createAssignBackend, registerAssignStep } from './assign';
// Registers the git identity step (multi-user phase 7) with every reassign.
import '../../(user)/lib/assign-git-identity';
import { providerForBox, type BoxBackendDeps } from './box-access';

/** Detach every client of the box user's tmux server; prints how many. */
const DETACH_SCRIPT = [
  'n=0',
  'for c in $(tmux list-clients -F "#{client_name}" 2>/dev/null); do',
  '  tmux detach-client -t "$c" 2>/dev/null && n=$((n+1))',
  'done',
  'echo "$n"',
].join('\n');

// What moves with the owner, after the built-in steps: the box's library skills.
registerAssignStep(
  skillsAssignStep(() => {
    const backend = globalThis.__AGENTBOX_HUB_BACKEND;
    return backend && globalThis.__AGENTBOX_HUB_CUSTODY ? backend : null;
  }),
);

// The box's subscriptions: each agent moves onto the new owner's account. Its
// check stops a reassign to someone with no login before anything changes.
registerAssignStep(
  subscriptionsAssignStep(() => {
    const backend = globalThis.__AGENTBOX_HUB_BACKEND;
    if (!backend) return null;
    return {
      firstOwner: () => firstOwnerId(),
      accounts: () => readAccounts(),
      choices: (userId) => personalChoices(userId),
      hasLogin: async (agent, account) =>
        isDefaultAccount(account)
          ? (await resolveHostCredentialFile(agent).catch(() => null)) !== null
          : (await readAccountSecret(agent, account)) !== null,
      agentSpec: (agent) => findAgentSpec(agent),
      switchAccount: (boxId, req) => backend.switchBoxAccount(boxId, req),
      personName: async (userId) => (await userNames([userId])).get(userId) ?? userId,
    };
  }),
);

// After the box moved onto its new owner's subscriptions: a login a removal
// marked for deletion was the old owner's, and the new owner's is in place now.
registerAssignStep({
  name: 'removal-marks',
  async run(ctx) {
    const marked = await loginClearOf(ctx.boxId);
    if (marked.length === 0) return;
    await dropLoginClear(ctx.boxId);
    return `dropped the pending removal of ${marked.join(', ')} login(s)`;
  },
});

export function createBoxAssignBackend({ handle }: Pick<BoxBackendDeps, 'handle'>) {
  return createAssignBackend({
    getRegistration: (id) => handle.store.getBox(id, ALL_ORGANIZATIONS),
    // A box keeps its organization (a re-registration never moves it); named anyway.
    putRegistration: async (reg) =>
      handle.store.registerBox(reg, await handle.store.boxTenant?.(reg.boxId)),
    getRecord: async (id) => (await readState()).boxes.find((b) => b.id === id),
    setRecordOwner: (id, userId) =>
      mutateState((state) => ({
        ...state,
        boxes: state.boxes.map((b) => (b.id === id ? { ...b, ownerUserId: userId } : b)),
      })),
    async recordAssigned(ctx) {
      await recordActivity({
        type: 'box.assigned',
        id: `${ctx.jobId}:assigned`,
        actor: 'human',
        boxId: ctx.boxId,
        toUserId: ctx.to,
        ...(ctx.from ? { fromUserId: ctx.from } : {}),
        ...(ctx.by ? { actorUserId: ctx.by } : {}),
        tenant: ctx.tenant,
      });
    },
    notify: () => handle.hubNotifier.notify(),
    async detachClients(record) {
      const provider = await providerForBox(record);
      // A stopped box has no terminals; asking a paused cloud box would wake it.
      if ((await provider.probeState(record).catch(() => 'running')) !== 'running') return null;
      const r = await provider.exec(record, ['bash', '-lc', DETACH_SCRIPT], { user: 'vscode' });
      if (r.exitCode !== 0) throw new Error(r.stderr.trim() || `exit ${String(r.exitCode)}`);
      return Number.parseInt(r.stdout.trim(), 10) || 0;
    },
    async execInBox(record, argv) {
      const provider = await providerForBox(record);
      if ((await provider.probeState(record).catch(() => 'running')) !== 'running') return null;
      return provider.exec(record, argv, { user: 'vscode' });
    },
    isMember,
  });
}
