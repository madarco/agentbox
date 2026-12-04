// A box's agents: adding one, switching its account, and what each reports.
import {
  accountOwnedBy,
  findAccount,
  isDefaultAccount,
  namedAccounts,
  normalizeAgentStatus,
  resolveOwnerAccount,
  registrationFromRecord,
  ALL_ORGANIZATIONS,
} from '@agentbox/core';
import type { BoxStatus as CtlBoxStatus } from '@agentbox/ctl';
import { isValidBoxStatus } from '@agentbox/relay';
import { rewriteCloudAgentEnv } from '@agentbox/sandbox-cloud';
import {
  accountEnvPolicy,
  findAgentSpec,
  findBox as findBoxRecord,
  readAccounts,
  readState,
  recordAccountSwitch,
  recordAgentAdded,
  resolveAgentSpec,
  revertAccountSwitch,
} from '@agentbox/sandbox-core';
import { readBoxStatus } from '@agentbox/sandbox-docker';
import { switchBoxAccount, withRecordAccounts } from '../../(subscriptions)/lib/account-switch';
import type { TokenApplyDeps } from '../../(subscriptions)/lib/token-apply';
import { firstOwnerId } from '../../(iam)/lib/people';
import type { AgentStateResult, HubBackend } from '../../../lib/boxes/backend-types';
import { prepareBoxTokenAccounts, restartBoxAgent } from './agent-restart';
import { findOrHydrateBox, providerForBox, type BoxBackendDeps } from './box-access';
import { addBoxAgent } from './box-agents';
import { captureBoxLogin, writeBoxLogin } from './box-login';

/**
 * What a pasted account's new token needs of the boxes on it (`token-apply.ts`):
 * the same rewrite and restart a switch does, for boxes that stay on the account.
 */
export function boxTokenOps({ handle, hydrate }: BoxBackendDeps): TokenApplyDeps {
  return {
    async boxesOn(agent, account) {
      const local = (await readState()).boxes;
      const on = local.filter((b) => (b.accounts?.[agent] ?? 'default') === account);
      const seen = new Set(local.map((b) => b.id));
      const regs = await handle.store.listBoxes(ALL_ORGANIZATIONS).catch(() => []);
      for (const r of regs) {
        if (seen.has(r.boxId) || namedAccounts(r.accounts)?.[agent] !== account) continue;
        const box = await findOrHydrateBox(r.boxId, hydrate).catch(() => null);
        if (box) on.push(box);
      }
      return on;
    },
    boxState: async (box) => (await providerForBox(box)).probeState(box),
    rewriteCloudEnv: async (box) => rewriteCloudAgentEnv(await providerForBox(box), box),
    prepareToken: async (box, agent, account) =>
      prepareBoxTokenAccounts(await providerForBox(box), box, { agent, account }),
    restartAgent: async (box, agent) => restartBoxAgent(await providerForBox(box), box, agent),
  };
}

export function createBoxAgentBackend({
  handle,
  hydrate,
}: BoxBackendDeps): Pick<HubBackend, 'addBoxAgent' | 'switchBoxAccount' | 'getAgentState'> {
  return {
    async addBoxAgent(id, agent) {
      const res = await addBoxAgent(
        {
          findBox: (ref) => findOrHydrateBox(ref, hydrate).catch(() => null),
          recordAgent: (boxId, a) => recordAgentAdded(boxId, a),
          getRegistration: (boxId) =>
            handle.store.getBox(boxId, ALL_ORGANIZATIONS).catch(() => undefined),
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
          resolveForBoxOwner: async (box, agent, requested) => {
            const firstOwner = await firstOwnerId();
            if (!firstOwner) return { id: requested };
            return resolveOwnerAccount({
              file: await readAccounts(),
              agent,
              requested,
              owner: box.ownerUserId ?? firstOwner,
              firstOwner,
            });
          },
          ownedByBoxOwner: async (box, agent, account) => {
            const firstOwner = await firstOwnerId();
            if (!firstOwner) return true;
            const row = findAccount(await readAccounts(), agent, account);
            if (!row)
              return isDefaultAccount(account) && (box.ownerUserId ?? firstOwner) === firstOwner;
            return accountOwnedBy(row, box.ownerUserId ?? firstOwner, firstOwner);
          },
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
          prepareToken: async (box, agent, account) =>
            prepareBoxTokenAccounts(await providerForBox(box), box, { agent, account }),
          recordSwitch: (boxId, entry) => recordAccountSwitch(boxId, entry),
          revertSwitch: (boxId, previous) => revertAccountSwitch(boxId, previous),
          reregister: async (box) => {
            const reg = await handle.store.getBox(box.id, ALL_ORGANIZATIONS).catch(() => undefined);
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
  };
}
