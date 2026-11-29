// GET /api/v1/perf/share/preview — the anonymous benchmark submission
// (docs/sandbox-benchmark-plan.md, Phase 5), read-only: whether `bench.share` is
// on, the endpoint, the last run, and `submissions`, the exact JSON a run now
// would post (one per month; days the endpoint already holds unchanged are
// listed in `sentDays` and left out). Posts and saves nothing, whatever
// `bench.share` says: a month never sent shows a fresh submitter id.
import { ok } from '../../../lib/envelope';
import { benchShare, failBench, unavailable } from '../fail';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(): Promise<Response> {
  const s = benchShare();
  if (!s) return unavailable();
  try {
    return ok(await s.preview());
  } catch (e) {
    return failBench(e);
  }
}
