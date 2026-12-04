import { makeHetznerClient } from './client.js';
import { readHetznerCredStatus } from './credentials.js';
import { preparedEntryFor, type PreparedHetznerState } from './prepared-state.js';

/**
 * Whether the base a `hetzner-prepared.json` record names still exists on
 * Hetzner. Undefined when it cannot tell (no base in the record, no token, an
 * API error): a record is refused only on a definite "gone".
 */
export async function hetznerPreparedBaseExists(
  record: unknown,
  /** The agent set (`claude`, `claude,codex`); '' = the agentless base. */
  variant = '',
): Promise<boolean | undefined> {
  const entry = preparedEntryFor(record as PreparedHetznerState | null, variant);
  if (!entry || !readHetznerCredStatus().token) return undefined;
  try {
    return (await makeHetznerClient().getImage(entry.imageId)) !== null;
  } catch {
    return undefined;
  }
}
