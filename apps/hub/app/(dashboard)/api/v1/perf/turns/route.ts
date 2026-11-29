// GET /api/v1/perf/turns — agent throughput and model API errors
// (docs/sandbox-benchmark-plan.md, Phase 3), aggregated per agent, model,
// provider and location: turn count, p10/p50/p90 output tokens/s, p50 time to
// first token where the agent records it, error counts by category. Derived
// hub-side from the history it ingests (`__AGENTBOX_HUB_PERF_TURNS`).
//   since/until: ISO-8601 or a duration back from now (`30m`, `24h`, `7d`);
//                the window is [since, until) on the turn's start, default the
//                last 24 hours, at most `perf.retentionDays` back
//   agent, model, provider, location: exact-match filters
//   minTokens:   turns with fewer output tokens are counted but left out of
//                the percentiles (default 200)
import { fail, ok } from '../../lib/envelope';
import { timeParam } from '../../lib/time-param';
import { DEFAULT_MIN_TOKENS } from '@/lib/backend/perf-turns';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export function GET(req: Request): Response {
  const turns = globalThis.__AGENTBOX_HUB_PERF_TURNS;
  if (!turns) return fail('backend_unavailable', 'the perf store is not enabled on this hub');
  const p = new URL(req.url).searchParams;
  const now = Date.now();
  const bound = (k: 'since' | 'until', fallback: number): number | null => {
    const raw = p.get(k)?.trim();
    return raw ? timeParam(raw, now) : fallback;
  };
  const until = bound('until', now);
  const since = bound('since', now - 86_400_000);
  if (since === null || until === null) {
    return fail('invalid_request', 'since and until must be ISO-8601 times or durations like 7d');
  }
  if (since >= until) return fail('invalid_request', 'since must be before until');
  const rawMin = p.get('minTokens')?.trim();
  const minTokens = rawMin ? Number(rawMin) : DEFAULT_MIN_TOKENS;
  if (!Number.isInteger(minTokens) || minTokens < 0) {
    return fail('invalid_request', 'minTokens must be a non-negative integer');
  }
  const filter = (k: 'agent' | 'model' | 'provider' | 'location'): { [x: string]: string } => {
    const v = p.get(k)?.trim();
    return v ? { [k]: v } : {};
  };
  const floor = now - turns.retentionDays * 86_400_000;
  try {
    return ok(
      turns.report(
        {
          // A window wholly past retention reads as empty, not as since > until.
          sinceMs: Math.min(Math.max(since, floor), until),
          untilMs: until,
          ...filter('agent'),
          ...filter('model'),
          ...filter('provider'),
          ...filter('location'),
        },
        minTokens,
      ),
    );
  } catch (e) {
    return fail(
      'backend_unavailable',
      `the perf store could not be read: ${e instanceof Error ? e.message : String(e)}`,
    );
  }
}
