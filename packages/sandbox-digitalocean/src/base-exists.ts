import { makeDigitalOceanClient } from './client.js';
import { readDigitalOceanCredStatus } from './credentials.js';
import { preparedEntryFor, type PreparedDigitalOceanState } from './prepared-state.js';

/** See the hetzner twin: true / false, or undefined when it cannot tell. */
export async function digitalOceanPreparedBaseExists(
  record: unknown,
  /** The agent set (`claude`, `claude,codex`); '' = the agentless base. */
  variant = '',
): Promise<boolean | undefined> {
  const entry = preparedEntryFor(record as PreparedDigitalOceanState | null, variant);
  if (!entry || !readDigitalOceanCredStatus().token) return undefined;
  try {
    return (await makeDigitalOceanClient().getSnapshot(String(entry.imageId))) !== null;
  } catch {
    return undefined;
  }
}
