// The `since`/`until` window every perf procedure takes: ISO-8601 or a
// duration back from now, [since, until), optionally clamped to a retention.
import { apiError } from '@agentbox/hub-api';
import { timeParam } from '@/app/(dashboard)/api/v1/lib/time-param';

export function perfWindow(
  p: { since?: string; until?: string } | undefined,
  defaultSinceMs: number,
  retentionDays?: number,
): { sinceMs: number; untilMs: number } {
  const now = Date.now();
  const bound = (k: 'since' | 'until', fallback: number): number | null => {
    const raw = p?.[k]?.trim();
    return raw ? timeParam(raw, now) : fallback;
  };
  const until = bound('until', now);
  const since = bound('since', now - defaultSinceMs);
  if (since === null || until === null) {
    throw apiError(
      'invalid_request',
      'since and until must be ISO-8601 times or durations like 7d',
    );
  }
  if (since >= until) throw apiError('invalid_request', 'since must be before until');
  if (retentionDays === undefined) return { sinceMs: since, untilMs: until };
  const floor = now - retentionDays * 86_400_000;
  // A window wholly past retention reads as empty, not as since > until.
  return { sinceMs: Math.min(Math.max(since, floor), until), untilMs: until };
}

export function minTokensParam(raw: string | undefined, fallback: number): number {
  const v = raw?.trim();
  const n = v ? Number(v) : fallback;
  if (!Number.isInteger(n) || n < 0) {
    throw apiError('invalid_request', 'minTokens must be a non-negative integer');
  }
  return n;
}

export function storeError(e: unknown, what: string) {
  return apiError(
    'backend_unavailable',
    `${what} could not be read: ${e instanceof Error ? e.message : String(e)}`,
  );
}
