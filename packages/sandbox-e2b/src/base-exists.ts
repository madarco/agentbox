import { hasUsableCredentials, resolveApiKey, Template } from './sdk.js';
import { preparedEntryFor, type PreparedE2bState } from './prepared-state.js';

/** See the hetzner twin: whether the recorded template is still bootable on E2B. */
export async function e2bPreparedBaseExists(record: unknown): Promise<boolean | undefined> {
  const entry = preparedEntryFor(record as PreparedE2bState | null, '');
  if (!entry || !hasUsableCredentials()) return undefined;
  try {
    return await Template.exists(entry.templateId, { apiKey: resolveApiKey() });
  } catch {
    return undefined;
  }
}
