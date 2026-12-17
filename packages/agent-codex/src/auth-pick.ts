/**
 * Which codex `auth.json` a box gets when the host has two: the AgentBox backup
 * (`~/.agentbox/codex-credentials.json`, renewed by the credential fan-out) and
 * the host CLI's own `~/.codex/auth.json` (renewed whenever codex runs on the
 * host). OpenAI rotates the refresh token on every renewal, so the older copy of
 * the same account holds a dead refresh token: a box seeded with it lands on
 * codex's sign-in screen.
 */

interface CodexAuthShape {
  last_refresh?: unknown;
  tokens?: { account_id?: unknown } | null;
}

function parse(text: string | null): CodexAuthShape | null {
  if (text === null) return null;
  try {
    const v: unknown = JSON.parse(text);
    return v !== null && typeof v === 'object' ? (v as CodexAuthShape) : null;
  } catch {
    return null;
  }
}

function refreshedAt(a: CodexAuthShape): number {
  const t = typeof a.last_refresh === 'string' ? Date.parse(a.last_refresh) : NaN;
  return Number.isNaN(t) ? -Infinity : t;
}

function accountOf(a: CodexAuthShape): string | null {
  const id = a.tokens?.account_id;
  return typeof id === 'string' && id.length > 0 ? id : null;
}

/**
 * `'backup'` or `'host'`. The backup wins unless the host file is a login of the
 * same account renewed later; another account, or an API key, is never swapped
 * in, since the backup is the one `agentbox codex login` chose.
 */
export function pickCodexAuth(
  backupText: string | null,
  hostText: string | null,
): 'backup' | 'host' | null {
  const backup = parse(backupText);
  const host = parse(hostText);
  if (!backup) return host ? 'host' : null;
  if (!host) return 'backup';
  const a = accountOf(backup);
  const b = accountOf(host);
  // Only a login of the same account replaces the backup: an API-key backup has
  // no account id, and must not turn into the host's ChatGPT login.
  if (a === null || b === null || a !== b) return 'backup';
  return refreshedAt(host) > refreshedAt(backup) ? 'host' : 'backup';
}
