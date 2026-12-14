/**
 * Doctor probes + normalized credential status for the daytona provider,
 * assembled into `providerModule` in `index.ts`. Moved out of apps/cli so the
 * CLI dispatches to it generically (see `@agentbox/sandbox-core`'s `ProviderModule`).
 */

import { errSummary, type CheckResult, type CredStatusSummary } from '@agentbox/sandbox-core';
import { readPreparedDaytonaState } from './prepared-state.js';
import { getDaytonaStatus, hasDaytonaCredentials } from './status.js';

export function readCredStatusSummary(): CredStatusSummary {
  // Credentials only — no network. This runs in the install wizard's provider
  // step just to answer "logged in?".
  return { configured: hasDaytonaCredentials().configured };
}

export async function doctorChecks(): Promise<CheckResult[]> {
  try {
    const status = await getDaytonaStatus();
    if (!status.configured) {
      return [
        {
          label: 'credentials',
          status: 'warn',
          // The SDK's reason is a paragraph (env-var enumeration) — doctor just
          // needs the vercel/e2b-style one-liner; `prepare --status` keeps it.
          detail: 'not configured',
          hint: '`agentbox daytona login`',
        },
      ];
    }
    const credRes: CheckResult = { label: 'credentials', status: 'ok', detail: 'configured' };
    return [credRes, baseSnapshotCheck(status.snapshots.length)];
  } catch (err) {
    return [{ label: 'credentials', status: 'warn', detail: errSummary(err) }];
  }
}

/** Is there a baked base image? The count covers bases, variants and checkpoints. */
function baseSnapshotCheck(imageCount: number): CheckResult {
  if (imageCount === 0 || !readPreparedDaytonaState()?.base) {
    return {
      label: 'base image',
      status: 'warn',
      detail: 'none',
      hint: '`agentbox prepare --provider daytona`',
    };
  }
  return {
    label: 'base image',
    status: 'ok',
    detail: `${String(imageCount)} agentbox image(s)`,
  };
}
