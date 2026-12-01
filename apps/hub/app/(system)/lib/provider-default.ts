// The hub's configured default provider, marked on the catalog rows it serves.
import os from 'node:os';
import { loadEffectiveConfig } from '@agentbox/config';
import { withDefaultProvider } from '../../../lib/boxes/provider-origin';
import type { ProviderOption } from '../../../lib/boxes/types';

/** Best-effort: an unreadable config marks nothing, it never fails the listing. */
export async function markDefaultProvider(
  providers: readonly ProviderOption[],
): Promise<ProviderOption[]> {
  const box = await loadEffectiveConfig(os.homedir())
    .then((c) => c.effective.box)
    .catch(() => null);
  return withDefaultProvider(providers, box);
}
