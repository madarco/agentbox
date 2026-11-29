// GET /api/v1/perf/ranking — the Benchmarks page's hero: one bar per provider
// for boot time, CPU speed, I/O speed and cost, best first, from this hub's own
// data (docs/sandbox-benchmark-plan.md, Phase 6b; the same chart and price
// table as agent-box.sh/bench). Boot from the activity ledger's `box.ready`
// rows, CPU from each box's median work score, I/O from its latest disk probe,
// cost from the list price of the provider's busiest size.
//   since/until: ISO-8601 or a duration back from now; default the last 7 days
//   source: `all` (default), `boxes` (this hub's own boxes, lab runs left out)
//           or `lab` (only the lab benchmark's boxes, docs/bench-lab-plan.md)
// Each bar is the provider's size and location with the most samples for that
// metric; its p10-p90 whisker needs `minSpread` (5) samples. No box name.
import type { ActivityType } from '@agentbox/relay';
import { localRankings, RANK_MIN_SPREAD } from '@agentbox/usage-view';
import { fail, ok } from '../../lib/envelope';
import { rankingGroups } from '@/lib/backend/perf-report';
import { isLabRow } from '@/lib/backend/bench-share';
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
  const params = new URL(req.url).searchParams;
  const w = perfWindow(params, 7 * 86_400_000);
  if (w instanceof Response) return w;
  const source = params.get('source') ?? 'all';
  if (source !== 'all' && source !== 'boxes' && source !== 'lab') {
    return fail('invalid_request', 'source must be "all", "boxes" or "lab"');
  }
  const lab = globalThis.__AGENTBOX_HUB_BENCH_LAB;
  // Fail closed: without the lab store, lab boxes can't be told from the user's.
  if (source !== 'all' && !lab) {
    return fail(
      'backend_unavailable',
      'lab runs are not available on this hub, so its lab boxes cannot be told apart',
    );
  }
  const refs = source === 'all' ? null : lab!.labRefs();
  const keep = (row: { boxId?: string | null; jobId?: string | null; boxName?: string | null }) =>
    refs === null ? true : isLabRow(refs, row) === (source === 'lab');
  try {
    const types = ['box.ready'] as readonly ActivityType[];
    let events: Awaited<ReturnType<NonNullable<typeof ledger>['list']>> = [];
    if (ledger && source === 'lab') {
      // The lab's own boxes by id, so the user's newest rows never crowd them
      // out of the row cap. Their create rows land at most a run's deadline
      // after the cell started.
      for (const boxId of lab!.boxesBetween(w.sinceMs - 3 * 3_600_000, w.untilMs)) {
        events.push(
          ...(await ledger.list({ boxId, sinceMs: w.sinceMs, untilMs: w.untilMs, types })),
        );
      }
    } else if (ledger) {
      events = await ledger.list({
        sinceMs: w.sinceMs,
        untilMs: w.untilMs,
        types,
        order: 'desc',
        limit: MAX_ROWS,
      });
    }
    const machines = (perf ? await perf.machines(w.sinceMs, w.untilMs) : []).filter(keep);
    return ok({
      source,
      since: new Date(w.sinceMs).toISOString(),
      until: new Date(w.untilMs).toISOString(),
      minSpread: RANK_MIN_SPREAD,
      rankings: localRankings(rankingGroups(events.filter(keep), machines)),
      // What this hub has: a missing store reads as no samples for its metrics.
      sources: { ledger: !!ledger, perf: !!perf },
      truncated: source !== 'lab' && events.length === MAX_ROWS,
    });
  } catch (e) {
    return storeError(e, 'the benchmark data');
  }
}
