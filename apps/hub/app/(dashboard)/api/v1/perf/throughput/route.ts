// GET /api/v1/perf/throughput — one model's agent throughput and API error rate
// per hour, one series per provider and location (docs/sandbox-benchmark-plan.md,
// Phase 4): the "is this egress IP throttled" comparison, the same model at the
// same hour side by side. From the per-turn rows the hub derives from history.
//   model:       the model to compare; default the window's most used
//   agent:       only this agent
//   since/until: ISO-8601 or a duration back from now; default the last 24 hours,
//                at most `perf.retentionDays` back
//   minTokens:   turns shorter than this are counted but left out of tokens/s (200)
import { fail, ok } from '../../lib/envelope';
import { DEFAULT_MIN_TOKENS } from '@/lib/backend/perf-turns';
import { MIN_SAMPLES, modelsByTurns, throughputSeries } from '@/lib/backend/perf-report';
import { minTokensParam, perfWindow, storeError } from '../_window';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const BUCKET_MS = 3_600_000;

export function GET(req: Request): Response {
  const store = globalThis.__AGENTBOX_HUB_PERF_TURNS;
  if (!store) return fail('backend_unavailable', 'the perf store is not enabled on this hub');
  const p = new URL(req.url).searchParams;
  const w = perfWindow(p, 86_400_000, store.retentionDays);
  if (w instanceof Response) return w;
  const minTokens = minTokensParam(p, DEFAULT_MIN_TOKENS);
  if (minTokens instanceof Response) return minTokens;
  const agent = p.get('agent')?.trim() || undefined;
  try {
    const all = store.rows({ ...w, ...(agent ? { agent } : {}) });
    const models = modelsByTurns(all.turns);
    const model = p.get('model')?.trim() || models[0]?.model || null;
    // Bucket from the hour holding `since`, so points line up on clock hours.
    const since = w.sinceMs - (w.sinceMs % BUCKET_MS);
    const series = model
      ? throughputSeries(
          all.turns.filter((t) => t.model === model),
          // An error with no model is from a session that never named one (Phase 3
          // gives every other error its turn's): it belongs to no model's series.
          all.errors.filter((e) => e.model === model),
          { sinceMs: since, bucketMs: BUCKET_MS, minTokens },
        )
      : [];
    return ok({
      since: new Date(w.sinceMs).toISOString(),
      until: new Date(w.untilMs).toISOString(),
      retentionDays: store.retentionDays,
      model,
      models,
      bucketMs: BUCKET_MS,
      minTokens,
      minSamples: MIN_SAMPLES,
      series,
    });
  } catch (e) {
    return storeError(e, 'the perf store');
  }
}
