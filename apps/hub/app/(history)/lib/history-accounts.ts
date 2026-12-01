// What the subscriptions read from session history: the plan limits a
// transcript reported and the credential evidence of each box. Accounts are the
// machine's (`~/.agentbox/accounts.json`), so every organization's sessions on
// one count toward it.
import { ALL_ORGANIZATIONS } from '@agentbox/core';
import type { HistoryAccountAuth, HistoryAccountLimits } from './history';

export async function historyAccountLimits(
  subscription: string,
): Promise<HistoryAccountLimits | null> {
  return (
    (await globalThis.__AGENTBOX_HUB_HISTORY?.repo.accountLimits(
      subscription,
      ALL_ORGANIZATIONS,
    )) ?? null
  );
}

export async function historyAccountAuth(subscription: string): Promise<HistoryAccountAuth | null> {
  return (
    (await globalThis.__AGENTBOX_HUB_HISTORY?.repo.accountAuth(subscription, ALL_ORGANIZATIONS)) ??
    null
  );
}
