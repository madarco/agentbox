/**
 * The display identity of a captured agy login: agy keeps the signed-in
 * Google address beside the token (`id_token_email`), so no JWT is decoded.
 */
import type { LlmAccountIdentity } from '@agentbox/core';
import type { AccountIdentityReader } from '@agentbox/sandbox-docker';
import { AGY_TOKEN_REL } from '../docker-sync.js';

export function parseAntigravityAccountIdentity(
  files: Readonly<Record<string, string | null>>,
): LlmAccountIdentity | undefined {
  try {
    const email = (JSON.parse(files[AGY_TOKEN_REL] ?? '') as { id_token_email?: unknown } | null)
      ?.id_token_email;
    return typeof email === 'string' && email.length > 0 ? { email } : undefined;
  } catch {
    return undefined;
  }
}

export const antigravityAccountIdentity: AccountIdentityReader = {
  files: [AGY_TOKEN_REL],
  parse: parseAntigravityAccountIdentity,
};
