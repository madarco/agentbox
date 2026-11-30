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
import { DEFAULT_MIN_TOKENS } from '@/lib/backend/perf-turns';
import { minTokensParam, perfWindow, storeError } from '../_window';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export function GET(req: Request): Response {
  const turns = globalThis.__AGENTBOX_HUB_PERF_TURNS;
  if (!turns) return fail('backend_unavailable', 'the perf store is not enabled on this hub');
  const p = new URL(req.url).searchParams;
  const w = perfWindow(p, 86_400_000, turns.retentionDays);
  if (w instanceof Response) return w;
  const minTokens = minTokensParam(p, DEFAULT_MIN_TOKENS);
  if (minTokens instanceof Response) return minTokens;
  const filter = (k: 'agent' | 'model' | 'provider' | 'location'): { [x: string]: string } => {
    const v = p.get(k)?.trim();
    return v ? { [k]: v } : {};
  };
  try {
    return ok(
      turns.report(
        {
          ...w,
          ...filter('agent'),
          ...filter('model'),
          ...filter('provider'),
          ...filter('location'),
        },
        minTokens,
      ),
    );
  } catch (e) {
    return storeError(e, 'the perf store');
  }
}
