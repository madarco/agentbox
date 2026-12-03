// The subscriptions part of the host backend (lib/hub-backend.ts): the account
// store of this hub's machine and the hub-driven sign-in, wired to the relay.
import { ALL_ORGANIZATIONS, DEFAULT_ACCOUNT_ID, namedAccounts } from '@agentbox/core';
import type { RelayServerHandle } from '@agentbox/relay';
import { readAccountSecret, readState } from '@agentbox/sandbox-core';
import { historyAccountAuth, historyAccountLimits } from '@/app/(history)/lib/history-accounts';
import { createLimitsSource } from './account-limits';
import { createAccountLoginBackend } from './account-login';
import { cliPropagate, createAccountBackend } from './accounts';
import type { AccountBackend, AccountLoginBackend } from './types';
import type { ImportCustody } from './account-import';
import { firstOwnerCustody } from '@/app/(system)/lib/custody-slots';

export function createSubscriptionsBackend(
  handle: Pick<RelayServerHandle, 'credentialsFanout' | 'custody' | 'store'>,
): AccountBackend & AccountLoginBackend {
  // One per hub: it caches each account's last usage-endpoint read.
  const accountLimits = createLimitsSource({
    readSecret: (agent, id) => readAccountSecret(agent, id),
    transcriptLimits: historyAccountLimits,
    log: (line) => process.stdout.write(`agentbox-hub: ${line}\n`),
  });
  // A box records its account in state.json AND in its relay registration;
  // a Store-only box has only the latter, and must still block `credentials rm`.
  // The boxes whose registration names the account: a box the hub built may not
  // say so in this machine's records, and the propagate run would skip it.
  const onAccountArgs = async (agent: string, id: string): Promise<string[]> =>
    (await handle.store.listBoxes(ALL_ORGANIZATIONS).catch(() => []))
      .filter((r) => (namedAccounts(r.accounts)?.[agent] ?? DEFAULT_ACCOUNT_ID) === id)
      .flatMap((r) => ['--on-account', r.boxId]);
  const accounts = createAccountBackend({
    limits: accountLimits,
    // On the relay's per-(agent, account) chain: a renew never pushes at the
    // same time as a box's refresh fan-out of that account.
    runPropagate: (agent, id) => {
      const run = async () => cliPropagate(agent, id, await onAccountArgs(agent, id));
      return handle.credentialsFanout
        ? handle.credentialsFanout.runExclusive(agent, id, run)
        : run();
    },
    runPropagateTo: async (agent, id, boxIds) => {
      const extra = await onAccountArgs(agent, id);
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
