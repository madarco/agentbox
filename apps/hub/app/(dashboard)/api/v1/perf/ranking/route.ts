// GET /api/v1/perf/ranking — the Benchmarks page's hero: one bar per provider
// for boot time, CPU speed, I/O speed and cost, best first, from this hub's own
// data (docs/sandbox-benchmark-plan.md, Phase 6b; the same chart and price
// table as agent-box.sh/bench). Boot from the activity ledger's `box.ready`
// rows, CPU from each box's median work score, I/O from its latest disk probe,
// cost from the list price of the provider's busiest size.
//   since/until: ISO-8601 or a duration back from now; default the last 7 days
// Each bar is the provider's size and location with the most samples for that
// metric; its p10-p90 whisker needs `minSpread` (5) samples. No box name.
import type { ActivityType } from '@agentbox/relay';
import { localRankings, RANK_MIN_SPREAD } from '@agentbox/usage-view';
import { fail, ok } from '../../lib/envelope';
import { rankingGroups } from '@/lib/backend/perf-report';
import { perfWindow, storeError } from '../_window';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const MAX_ROWS = 50_000;

export async function GET(req: Request): Promise<Response> {
  const ledger = globalThis.__AGENTBOX_HUB_ACTIVITY;
  const perf = globalThis.__AGENTBOX_HUB_PERF;
  if (!ledger && !perf) {
    return fail('backend_unavailable', 'neither the activity ledger nor the perf store is enabled');
  }
  const w = perfWindow(new URL(req.url).searchParams, 7 * 86_400_000);
  if (w instanceof Response) return w;
  try {
    const events = ledger
      ? await ledger.list({
          sinceMs: w.sinceMs,
          untilMs: w.untilMs,
          types: ['box.ready'] as readonly ActivityType[],
          order: 'desc',
          limit: MAX_ROWS,
        })
      : [];
    const machines = perf ? await perf.machines(w.sinceMs, w.untilMs) : [];
    return ok({
      since: new Date(w.sinceMs).toISOString(),
      until: new Date(w.untilMs).toISOString(),
      minSpread: RANK_MIN_SPREAD,
      rankings: localRankings(rankingGroups(events, machines)),
      // What this hub has: a missing store reads as no samples for its metrics.
      sources: { ledger: !!ledger, perf: !!perf },
      truncated: events.length === MAX_ROWS,
    });
  } catch (e) {
    return storeError(e, 'the benchmark data');
  }
}
