// GET /api/v1/perf/boxes — every box that reported resource samples in the
// window, most recent first, with its latest minute (CPU, steal, throttling,
// PSI, memory), what it was doing (boot / failed / agent / idle), the stalls
// flagged then and across the window, and its latest work score
// (docs/sandbox-benchmark-plan.md, Phase 4).
//   since/until: ISO-8601 or a duration back from now; default the last hour,
//                at most 24 hours before `until` (the box timeline route reads
//                longer windows). One bounded read: each box's newest bucket,
//                and minute counts from the flag bits stored with each bucket
// A destroyed box is listed until retention drops its buckets, with no name.
import { readState } from '../../lib/backend';
import { fail, ok } from '../../lib/envelope';
import { summarizeBox } from '@/lib/backend/perf-report';
import { perfWindow, storeError } from '../_window';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const MAX_WINDOW_MS = 86_400_000;

export async function GET(req: Request): Promise<Response> {
  const perf = globalThis.__AGENTBOX_HUB_PERF;
  if (!perf) return fail('backend_unavailable', 'the perf store is not enabled on this hub');
  const p = new URL(req.url).searchParams;
  const w = perfWindow(p, 3_600_000, perf.retentionDays);
  if (w instanceof Response) return w;
  // Clamped: a box list over a week is not what this route is for, and the
  // per-box timeline route serves any window.
  const sinceMs = Math.max(w.sinceMs, w.untilMs - MAX_WINDOW_MS);
  try {
    const rows = perf.boxSummaries(sinceMs, w.untilMs);
    const known = rows.length
      ? new Map((await readState()).boxes.map((b) => [b.id, b] as const))
      : new Map();
    const boxes = rows.map((r) => {
      const b = known.get(r.boxId);
      return {
        id: r.boxId,
        name: b?.name ?? null,
        provider: b?.provider ?? null,
        state: b?.state ?? null,
        ...summarizeBox(r.latest, r, r.score),
      };
    });
    return ok({
      since: new Date(sinceMs).toISOString(),
      until: new Date(w.untilMs).toISOString(),
      retentionDays: perf.retentionDays,
      // The window asked for was longer than a day and was cut to the last one.
      clamped: sinceMs > w.sinceMs,
      boxes,
    });
  } catch (e) {
    return storeError(e, 'the perf store');
  }
}
