// The `since`/`until` window every `/api/v1/perf/*` route takes: ISO-8601 or a
// duration back from now, [since, until), optionally clamped to a retention.
import { fail } from '../lib/envelope';
import { timeParam } from '../lib/time-param';

export function perfWindow(
  p: URLSearchParams,
  defaultSinceMs: number,
  retentionDays?: number,
): { sinceMs: number; untilMs: number } | Response {
  const now = Date.now();
  const bound = (k: 'since' | 'until', fallback: number): number | null => {
    const raw = p.get(k)?.trim();
    return raw ? timeParam(raw, now) : fallback;
  };
  const until = bound('until', now);
  const since = bound('since', now - defaultSinceMs);
  if (since === null || until === null) {
    return fail('invalid_request', 'since and until must be ISO-8601 times or durations like 7d');
  }
  if (since >= until) return fail('invalid_request', 'since must be before until');
  if (retentionDays === undefined) return { sinceMs: since, untilMs: until };
  const floor = now - retentionDays * 86_400_000;
  // A window wholly past retention reads as empty, not as since > until.
  return { sinceMs: Math.min(Math.max(since, floor), until), untilMs: until };
}

export function minTokensParam(p: URLSearchParams, fallback: number): number | Response {
  const raw = p.get('minTokens')?.trim();
  const n = raw ? Number(raw) : fallback;
  if (!Number.isInteger(n) || n < 0) {
    return fail('invalid_request', 'minTokens must be a non-negative integer');
  }
  return n;
}

export function storeError(e: unknown, what: string): Response {
  return fail(
    'backend_unavailable',
    `${what} could not be read: ${e instanceof Error ? e.message : String(e)}`,
  );
}
