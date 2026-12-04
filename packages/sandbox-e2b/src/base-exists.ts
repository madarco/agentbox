import { hasUsableCredentials, resolveApiKey, Template } from './sdk.js';
import { preparedEntryFor, type PreparedE2bState } from './prepared-state.js';

/** See the hetzner twin: whether the recorded template is still bootable on E2B. */
export async function e2bPreparedBaseExists(
  record: unknown,
  /** The agent set (`claude`, `claude,codex`); '' = the agentless base. */
  variant = '',
): Promise<boolean | undefined> {
  const entry = preparedEntryFor(record as PreparedE2bState | null, variant);
  if (!entry || !hasUsableCredentials()) return undefined;
  try {
    return await Template.exists(entry.templateId, { apiKey: resolveApiKey() });
  } catch {
    return undefined;
  }
}
