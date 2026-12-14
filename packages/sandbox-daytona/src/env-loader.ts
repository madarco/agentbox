import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { parseEnvFile } from '@agentbox/sandbox-core';

/**
 * Daytona env auto-loader. The SDK reads `DAYTONA_API_KEY` /
 * `DAYTONA_JWT_TOKEN` + `DAYTONA_ORGANIZATION_ID` from `process.env`. We pull
 * those keys in from `~/.agentbox/secrets.env` so the SDK Just Works after
 * the user runs `agentbox daytona login` once.
 *
 * Lookup order (first wins; process.env is never overwritten):
 *   1. `process.env` (already set in the shell).
 *   2. `~/.agentbox/secrets.env` — written by `agentbox daytona login`.
 *
 * Project-level `.env` / `.env.local` are intentionally NOT consulted: those
 * files belong to the app code being developed, and a `DAYTONA_API_KEY`
 * there is typically meant for in-box code execution, not for the host CLI
 * to harvest and provision sandboxes with.
 *
 * Only Daytona-prefixed keys are imported; the rest of the file is left
 * alone. The loader is idempotent and side-effect-free after the first call.
 */
// SDK 2.x reads these itself. `DAYTONA_V2_API_URL` is its endpoint override;
// the v0-era `DAYTONA_API_URL` / `DAYTONA_TARGET` mean nothing to the v2 client.
const DAYTONA_KEYS = [
  'DAYTONA_API_KEY',
  'DAYTONA_JWT_TOKEN',
  'DAYTONA_PROJECT_ID',
  'DAYTONA_V2_API_URL',
] as const;

let loaded = false;

export function ensureDaytonaEnvLoaded(): void {
  if (loaded) return;
  loaded = true;
  importDaytonaFromFile(resolve(homedir(), '.agentbox', 'secrets.env'));
}

function importDaytonaFromFile(path: string): void {
  if (!existsSync(path)) return;
  let body: string;
  try {
    body = readFileSync(path, 'utf8');
  } catch {
    return;
  }
  const parsed = parseEnvFile(body);
  for (const key of DAYTONA_KEYS) {
    if (process.env[key] !== undefined) continue;
    const value = parsed[key];
    if (typeof value === 'string') {
      process.env[key] = value;
    }
  }
}

// The shared secrets.env parser; re-exported for this package's callers and tests.
export { parseEnvFile } from '@agentbox/sandbox-core';
