/**
 * One opencode `auth.json` from the copies the host holds: the AgentBox backup
 * (`~/.agentbox/opencode-credentials.json`, written by `agentbox opencode login`
 * and renewed by the credential fan-out), the host CLI's own
 * `~/.local/share/opencode/auth.json`, and on docker the box volume's current
 * file. The file is keyed by provider; for a provider in several copies the
 * OAuth entry that expires last wins (a refresh rotates the refresh token, so
 * the older entry is dead), otherwise the earlier source in the list wins.
 */

type AuthEntry = Record<string, unknown>;
type AuthFile = Record<string, AuthEntry>;

function parse(text: string | null): AuthFile | null {
  if (text === null) return null;
  try {
    const v: unknown = JSON.parse(text);
    if (v === null || typeof v !== 'object' || Array.isArray(v)) return null;
    const out: AuthFile = {};
    for (const [k, e] of Object.entries(v as Record<string, unknown>)) {
      if (e !== null && typeof e === 'object' && !Array.isArray(e)) out[k] = e as AuthEntry;
    }
    return out;
  } catch {
    return null;
  }
}

function expiresOf(e: AuthEntry): number | null {
  return e['type'] === 'oauth' && typeof e['expires'] === 'number' ? e['expires'] : null;
}

/**
 * Merge `auth.json` texts, highest priority first. Null when none parses.
 */
export function mergeOpencodeAuth(texts: (string | null)[]): string | null {
  const files = texts.map(parse).filter((f): f is AuthFile => f !== null);
  if (files.length === 0) return null;
  const merged: AuthFile = {};
  for (const file of files) {
    for (const [provider, entry] of Object.entries(file)) {
      const have = merged[provider];
      if (!have) {
        merged[provider] = entry;
        continue;
      }
      const a = expiresOf(have);
      const b = expiresOf(entry);
      if (a !== null && b !== null && b > a) merged[provider] = entry;
    }
  }
  return `${JSON.stringify(merged, null, 2)}\n`;
}
