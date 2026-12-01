import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { parseEnvFile } from '@agentbox/sandbox-core';

/**
 * DigitalOcean env auto-loader — mirrors `ensureDaytonaEnvLoaded()`. The DigitalOcean
 * REST client reads `DIGITALOCEAN_TOKEN` from `process.env`. We pull it in from
 * `~/.agentbox/secrets.env` so the client Just Works after the user runs
 * `agentbox digitalocean login` once.
 *
 * Lookup order (first wins; process.env is never overwritten):
 *   1. `process.env` (already set in the shell).
 *   2. `~/.agentbox/secrets.env` — written by `agentbox digitalocean login`.
 *
 * Project-level `.env` / `.env.local` are intentionally NOT consulted: those
 * files belong to the app code being developed, and a `DIGITALOCEAN_TOKEN` there
 * is typically meant for in-box infrastructure work, not for the host CLI to
 * harvest and provision Droplets with.
 *
 * Only DigitalOcean-prefixed keys are imported. Idempotent + side-effect-free
 * after the first call.
 */
const DIGITALOCEAN_KEYS = ['DIGITALOCEAN_TOKEN', 'DIGITALOCEAN_API_URL'] as const;

let loaded = false;

export function ensureDigitalOceanEnvLoaded(): void {
  if (loaded) return;
  loaded = true;
  importDigitalOceanFromFile(resolve(homedir(), '.agentbox', 'secrets.env'));
}

function importDigitalOceanFromFile(path: string): void {
  if (!existsSync(path)) return;
  let body: string;
  try {
    body = readFileSync(path, 'utf8');
  } catch {
    return;
  }
  const parsed = parseEnvFile(body);
  for (const key of DIGITALOCEAN_KEYS) {
    if (process.env[key] !== undefined) continue;
    const value = parsed[key];
    if (typeof value === 'string') {
      process.env[key] = value;
    }
  }
}

// The shared secrets.env parser; re-exported for this package's callers and tests.
export { parseEnvFile } from '@agentbox/sandbox-core';
