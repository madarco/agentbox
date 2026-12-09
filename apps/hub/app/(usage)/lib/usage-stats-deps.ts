// The one set of inputs every `/api/v1/usage/*` route builds `UsageStats` from:
// this hub's history and ledger plus other PCs' usage contributions (Phase 4b).
// One helper, because `usageStats` caches per window: a route that left the
// contributions out would cache an answer the other routes then return.
import { tryGetMachineId } from '@agentbox/config';
import type { TenantFilter } from '@agentbox/core';
import type { UsageStatsDeps } from './usage-stats';

export function hubUsageStatsDeps(scope: TenantFilter): UsageStatsDeps {
  const selfMachineId = tryGetMachineId();
  const backend = globalThis.__AGENTBOX_HUB_BACKEND;
  return {
    scope,
    history: globalThis.__AGENTBOX_HUB_HISTORY?.repo ?? null,
    ledger: globalThis.__AGENTBOX_HUB_ACTIVITY ?? null,
    contributions: globalThis.__AGENTBOX_HUB_USAGE_CONTRIBUTIONS ?? null,
    ...(backend
      ? {
          prDetails: () => backend.prDetails(),
          accountPlans: async () => {
            const out: Record<string, string> = {};
            for (const a of (await backend.listAccounts()).accounts) {
              if (a.identity?.plan) out[`${a.agent}/${a.id}`] = a.identity.plan;
            }
            return out;
          },
          managerTitles: async () => {
            const out: Record<string, string> = {};
            for (const m of await backend.listManagers()) {
              out[m.id] = m.title?.trim() || `${m.agent} in ${m.workspaceName}`;
            }
            return out;
          },
        }
      : {}),
    ...(selfMachineId ? { selfMachineId } : {}),
  };
}
