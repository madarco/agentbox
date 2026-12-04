import { hasUsableCredentials, resolveCredentials, Snapshot } from './sdk.js';
import { preparedEntryFor, type PreparedVercelState } from './prepared-state.js';

/**
 * See the hetzner twin. `Snapshot.get` resolves for a deleted snapshot too
 * (its status says so): only `created` is a base a box can boot.
 */
export async function vercelPreparedBaseExists(
  record: unknown,
  /** The agent set (`claude`, `claude,codex`); '' = the agentless base. */
  variant = '',
): Promise<boolean | undefined> {
  const entry = preparedEntryFor(record as PreparedVercelState | null, variant);
  if (!entry || !hasUsableCredentials()) return undefined;
  try {
    const snap = await Snapshot.get({ snapshotId: entry.snapshotId, ...resolveCredentials() });
    return snap.status === 'created';
  } catch {
    return undefined;
  }
}
