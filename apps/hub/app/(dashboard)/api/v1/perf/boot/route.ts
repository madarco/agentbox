// GET /api/v1/perf/boot — boot time per provider, size and location, create
// failure rates per provider, and lifecycle op timings per provider (docs/sandbox-benchmark-plan.md,
// Phase 4), from the activity ledger's `box.ready`/`box.failed` and lifecycle rows.
//   since/until: ISO-8601 or a duration back from now; default the last 7 days
//   provider:    only this provider (`docker`, `hetzner`, ...); applied to the
//                window's newest 50 000 rows, so a busy hub's `truncated` window
//                can hold fewer of that provider's rows than it had
// Percentiles are null under `minSamples` (5); every aggregate carries its count.
import type { ActivityType } from '@agentbox/relay';
import { fail, ok } from '../../lib/envelope';
import {
  aggregateBoot,
  aggregateFailures,
  aggregateOps,
  BOOT_EVENT_TYPES,
  MIN_SAMPLES,
} from '@/lib/backend/perf-report';
import { perfWindow, storeError } from '../_window';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const MAX_ROWS = 50_000;

export async function GET(req: Request): Promise<Response> {
  const ledger = globalThis.__AGENTBOX_HUB_ACTIVITY;
  if (!ledger) return fail('backend_unavailable', 'the activity ledger is not enabled on this hub');
  const p = new URL(req.url).searchParams;
  const w = perfWindow(p, 7 * 86_400_000);
  if (w instanceof Response) return w;
  const provider = p.get('provider')?.trim() || undefined;
  try {
    const rows = await ledger.list({
      sinceMs: w.sinceMs,
      untilMs: w.untilMs,
      types: BOOT_EVENT_TYPES as readonly ActivityType[],
      order: 'desc',
      limit: MAX_ROWS,
    });
    const events = provider ? rows.filter((e) => e.provider === provider) : rows;
    return ok({
      since: new Date(w.sinceMs).toISOString(),
      until: new Date(w.untilMs).toISOString(),
      minSamples: MIN_SAMPLES,
      groups: aggregateBoot(events),
      failures: aggregateFailures(events),
      ops: aggregateOps(events),
      // The newest rows were kept: the window's start is short of what it says.
      truncated: rows.length === MAX_ROWS,
    });
  } catch (e) {
    return storeError(e, 'the activity ledger');
  }
}
