import { getClient } from './backend.js';
import { readDaytonaCredStatus } from './credentials.js';
import { preparedEntryFor, type PreparedDaytonaState } from './prepared-state.js';

/** See the hetzner twin: a 404 is gone; any other failure is "cannot tell". */
export async function daytonaPreparedBaseExists(record: unknown): Promise<boolean | undefined> {
  const entry = preparedEntryFor(record as PreparedDaytonaState | null, '');
  if (!entry || readDaytonaCredStatus().source === 'none') return undefined;
  try {
    const snap = await getClient().snapshot.get(entry.imageRef);
    return Boolean(snap?.name);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return /not found|404/i.test(msg) ? false : undefined;
  }
}
