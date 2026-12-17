/**
 * Antigravity's host-side credential check: a forwarded `GEMINI_API_KEY`, a
 * real token in the `~/.agentbox` backup or in a Linux host's own `~/.gemini`,
 * or a token already in the shared volume. On macOS agy keeps its token in the
 * Keychain, so the host's own sign-in never counts there.
 */
import { homedir } from 'node:os';
import { join } from 'node:path';
import { requireAgentCredential } from '@agentbox/core';
import { resolveAgentSpec } from '@agentbox/sandbox-core';
import { antigravityTokenIsReal } from '../auth-shape.js';
import { SHARED_ANTIGRAVITY_VOLUME, volumeHasAntigravityAuth } from '../docker-sync.js';

const CREDENTIAL = requireAgentCredential(resolveAgentSpec('antigravity'));

/** A source the cloud push can seed from (env key, backup or host token). */
export async function antigravityHostCredAvailable(
  env: NodeJS.ProcessEnv = process.env,
): Promise<boolean> {
  if ((env['GEMINI_API_KEY'] ?? '').length > 0) return true;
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
