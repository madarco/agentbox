/**
 * Antigravity's host-side credential check: a forwarded `GEMINI_API_KEY`, a
 * real token in the `~/.agentbox` backup or in a Linux host's own `~/.gemini`,
 * or a token already in the shared volume. On macOS agy keeps its token in the
 * Keychain, so the host's own sign-in never counts there.
 */
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { requireAgentCredential } from '@agentbox/core';
import { resolveAgentSpec } from '@agentbox/sandbox-core';
import { antigravityTokenIsReal } from '../auth-shape.js';
import { SHARED_ANTIGRAVITY_VOLUME, volumeHasAntigravityAuth } from '../docker-sync.js';

const CREDENTIAL = requireAgentCredential(resolveAgentSpec('antigravity'));

/**
 * agy uses `GEMINI_API_KEY` only when the user's `settings.json` (synced into
 * every box) selects `"modelProvider": "gemini"`; otherwise it asks for a
 * Google sign-in, so the key alone is not a login.
 */
export async function antigravityApiKeyUsable(
  env: NodeJS.ProcessEnv = process.env,
  hostHome: string = homedir(),
): Promise<boolean> {
  if ((env['GEMINI_API_KEY'] ?? '').length === 0) return false;
  try {
    const settings = JSON.parse(
      await readFile(join(hostHome, '.gemini', 'antigravity-cli', 'settings.json'), 'utf8'),
    ) as { modelProvider?: unknown };
    return settings.modelProvider === 'gemini';
  } catch {
    return false;
  }
}

/** A source the cloud push can seed from (a usable API key, the backup or a host token). */
export async function antigravityHostCredAvailable(
  env: NodeJS.ProcessEnv = process.env,
): Promise<boolean> {
  if (await antigravityApiKeyUsable(env)) return true;
  for (const p of [CREDENTIAL.hostBackup, join(homedir(), '.gemini', CREDENTIAL.boxRelPath)]) {
    if (await antigravityTokenIsReal(p)) return true;
  }
  return false;
}

export async function antigravityAuthAvailable(
  image: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<boolean> {
  if (await antigravityHostCredAvailable(env)) return true;
  return volumeHasAntigravityAuth(SHARED_ANTIGRAVITY_VOLUME, image);
}
