import { getClient } from './backend.js';
import { readDaytonaCredStatus } from './credentials.js';
import { preparedEntryFor, type PreparedDaytonaState } from './prepared-state.js';

const UNBOOTABLE = ['removing', 'error', 'build_failed'];

/** See the hetzner twin: a 404 is gone; any other failure is "cannot tell". */
export async function daytonaPreparedBaseExists(record: unknown): Promise<boolean | undefined> {
  const entry = preparedEntryFor(record as PreparedDaytonaState | null, '');
  if (!entry || readDaytonaCredStatus().source === 'none') return undefined;
  try {
    const snap = await getClient().snapshot.get(entry.imageRef);
    // A snapshot being removed, or one that failed to build, boots nothing.
    const state = String((snap as { state?: unknown } | undefined)?.state ?? '').toLowerCase();
    return Boolean(snap?.name) && !UNBOOTABLE.includes(state);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return /not found|404/i.test(msg) ? false : undefined;
  }
}
