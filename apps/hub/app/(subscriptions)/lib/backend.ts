// The subscriptions part of the host backend (lib/hub-backend.ts): the account
// store of this hub's machine and the hub-driven sign-in, wired to the relay.
import {
  ALL_ORGANIZATIONS,
  DEFAULT_ACCOUNT_ID,
  findAccount,
  isDefaultAccount,
  namedAccounts,
} from '@agentbox/core';
import type { RelayServerHandle } from '@agentbox/relay';
import { readAccounts, readAccountSecret, readState } from '@agentbox/sandbox-core';
import { firstOwnerId } from '@/app/(iam)/lib/people';
import { historyAccountAuth, historyAccountLimits } from '@/app/(history)/lib/history-accounts';
import { createLimitsSource } from './account-limits';
import { createAccountLoginBackend } from './account-login';
import { cliPropagate, createAccountBackend } from './accounts';
import type { AccountBackend, AccountLoginBackend } from './types';
import type { ImportCustody } from './account-import';
import { applyTokenToBoxes, type TokenApplyDeps, type TokenApplyRequest } from './token-apply';
import { firstOwnerCustody } from '@/app/(system)/lib/custody-slots';

export function createSubscriptionsBackend(
  handle: Pick<RelayServerHandle, 'credentialsFanout' | 'custody' | 'store'>,
  opts: {
    /** The boxes a pasted account's new token goes to (the boxes slice's `boxTokenOps`). */
    tokenBoxes?: TokenApplyDeps;
  } = {},
): AccountBackend & AccountLoginBackend {
  // One per hub: it caches each account's last usage-endpoint read.
  const accountLimits = createLimitsSource({
    readSecret: (agent, id) => readAccountSecret(agent, id),
    transcriptLimits: historyAccountLimits,
    log: (line) => process.stdout.write(`agentbox-hub: ${line}\n`),
  });
  // A box records its account in state.json AND in its relay registration;
  // a Store-only box has only the latter, and must still block `credentials rm`.
  // Each registered box's account for the agent (a registration wins over this
  // machine's records either way), and on a hub with users each box's owner,
  // so a login only reaches boxes whose owner owns the account.
  const registeredArgs = async (agent: string, id: string): Promise<string[]> => {
    const regs = await handle.store.listBoxes(ALL_ORGANIZATIONS).catch(() => []);
    const args = regs.flatMap((r) => [
      '--registered',
      `${r.boxId}=${namedAccounts(r.accounts)?.[agent] ?? DEFAULT_ACCOUNT_ID}`,
    ]);
    const first = await firstOwnerId();
    if (!first) return args;
    const row = isDefaultAccount(id) ? undefined : findAccount(await readAccounts(), agent, id);
    return [
      ...args,
      '--first-owner',
      first,
      '--account-owner',
      row?.ownerUserId ?? first,
      ...regs.flatMap((r) => (r.ownerUserId ? ['--box-owner', `${r.boxId}=${r.ownerUserId}`] : [])),
    ];
  };
  const accounts = createAccountBackend({
    limits: accountLimits,
    // On the relay's per-(agent, account) chain: a renew never pushes at the
    // same time as a box's refresh fan-out of that account.
    runPropagate: (agent, id) => {
      const run = async () => cliPropagate(agent, id, await registeredArgs(agent, id));
      return handle.credentialsFanout
        ? handle.credentialsFanout.runExclusive(agent, id, run)
        : run();
    },
    runPropagateTo: async (agent, id, boxIds) => {
      const extra = await registeredArgs(agent, id);
      let exitCode = 0;
      let output = '';
      for (const boxId of boxIds) {
        const run = () => cliPropagate(agent, id, ['--box', boxId, ...extra]);
        const r = handle.credentialsFanout
          ? await handle.credentialsFanout.runExclusive(agent, id, run)
          : await run();
        if (r.exitCode !== 0) exitCode = r.exitCode;
        output += r.output;
      }
      return { exitCode, output };
    },
    // Imports mirror a login into the hub's custody; `rm` drops its copies.
    // The hub's default login is the first owner's, and so is its custody copy.
    custody: () => (handle.custody ? (firstOwnerCustody(handle.custody) as ImportCustody) : null),
    authEvidence: historyAccountAuth,
    // On the same per-(agent, account) chain as the login fan-out.
    ...(opts.tokenBoxes
      ? {
          applyToken: (req: TokenApplyRequest) => {
            const run = () => applyTokenToBoxes(opts.tokenBoxes!, req);
            return handle.credentialsFanout
              ? handle.credentialsFanout.runExclusive(req.agent, req.account, run)
              : run();
          },
        }
      : {}),
    // A local box is in both: its state.json record (the richer one) wins.
    boxes: async () => {
      const local = (await readState()).boxes;
      const seen = new Set(local.map((b) => b.id));
      return [
        ...local,
        ...(await handle.store.listBoxes(ALL_ORGANIZATIONS).catch(() => []))
          .filter((r) => !seen.has(r.boxId))
          .map((r) => ({ name: r.name, ...(r.accounts ? { accounts: r.accounts } : {}) })),
      ];
    },
  });
  const accountLogin = createAccountLoginBackend({
    renew: (agent, id) => accounts.renewAccount(agent, id),
  });
  return { ...accounts, ...accountLogin };
}
