import { getClient } from './backend.js';
import { readDaytonaCredStatus } from './credentials.js';
import { preparedEntryFor, type PreparedDaytonaState } from './prepared-state.js';
import { isDaytonaNotFound } from './retry.js';

/**
 * `ProviderModule.preparedBaseExists`: does the recorded base image still exist
 * and boot? Undefined when there is no record or no credential, or the lookup
 * failed for a reason other than "not found".
 */
export async function daytonaPreparedBaseExists(
  record: unknown,
  variant = '',
): Promise<boolean | undefined> {
  const entry = preparedEntryFor(record as PreparedDaytonaState | null, variant);
  if (!entry || readDaytonaCredStatus().source === 'none') return undefined;
  try {
    const img = await getClient().images.get(entry.imageRef);
    // An image still building, or one that failed to build, boots nothing.
    return img.status === 'ready';
  } catch (err) {
    return isDaytonaNotFound(err) ? false : undefined;
  }
}
