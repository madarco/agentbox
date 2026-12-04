import { DAYTONA_VM_REGION } from '@agentbox/config';
import { getClient } from './backend.js';
import { readDaytonaCredStatus } from './credentials.js';
import { preparedEntryFor, type PreparedDaytonaState } from './prepared-state.js';

const UNBOOTABLE = ['removing', 'error', 'build_failed'];

/** See the hetzner twin: a 404 is gone; any other failure is "cannot tell". */
export async function daytonaPreparedBaseExists(
  record: unknown,
  /** The agent set (`claude`, `claude,codex`); '' = the agentless base. */
  variant = '',
): Promise<boolean | undefined> {
  const entry = preparedEntryFor(record as PreparedDaytonaState | null, variant);
  if (!entry || readDaytonaCredStatus().source === 'none') return undefined;
  try {
    // Snapshot lookups are region-scoped: a linux-vm snapshot is baked in the
    // VM region, a container one in the default target (the bake's own split).
    const region = entry.extras?.class === 'linux-vm' ? DAYTONA_VM_REGION : '';
    const snap = await getClient(region).snapshot.get(entry.imageRef);
    // A snapshot being removed, or one that failed to build, boots nothing.
    const state = String((snap as { state?: unknown } | undefined)?.state ?? '').toLowerCase();
    return Boolean(snap?.name) && !UNBOOTABLE.includes(state);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return /not found|404/i.test(msg) ? false : undefined;
  }
}
