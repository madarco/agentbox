// GET /api/v1/perf/boxes — every box that reported resource samples in the
// window, most recent first, with its latest minute (CPU, steal, throttling,
// PSI, memory), what it was doing (boot / failed / agent / idle), the stalls
// flagged then and across the window, and its latest work score
// (docs/sandbox-benchmark-plan.md, Phase 4).
//   since/until: ISO-8601 or a duration back from now; default the last hour,
//                at most `perf.retentionDays` back
// A destroyed box is listed until retention drops its buckets, with no name.
import { readState } from '../../lib/backend';
import { fail, ok } from '../../lib/envelope';
import { summarizeBox } from '@/lib/backend/perf-report';
import { perfWindow, storeError } from '../_window';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(req: Request): Promise<Response> {
  const perf = globalThis.__AGENTBOX_HUB_PERF;
  if (!perf) return fail('backend_unavailable', 'the perf store is not enabled on this hub');
  const p = new URL(req.url).searchParams;
  const w = perfWindow(p, 3_600_000, perf.retentionDays);
  if (w instanceof Response) return w;
  try {
    const ids = perf.boxIds(w.sinceMs, w.untilMs);
    const known = ids.length
      ? new Map((await readState()).boxes.map((b) => [b.id, b] as const))
      : new Map();
    const boxes = ids.flatMap((id) => {
      const r = perf.read(id, w.sinceMs, w.untilMs);
      const summary = summarizeBox(r.buckets, r.scores);
      if (!summary) return [];
      const b = known.get(id);
      return [
        {
          id,
          name: b?.name ?? null,
          provider: b?.provider ?? null,
          state: b?.state ?? null,
          ...summary,
        },
      ];
    });
    return ok({
      since: new Date(w.sinceMs).toISOString(),
      until: new Date(w.untilMs).toISOString(),
      retentionDays: perf.retentionDays,
      boxes,
    });
  } catch (e) {
    return storeError(e, 'the perf store');
  }
}
