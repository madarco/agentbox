// DELETE /api/v1/perf/share — delete every benchmark submission this hub made,
// on the site that holds each one (with that submitter's secret), and never send
// the days before today again. `{deleted, failed}`: a failed one is kept, to retry.
import { ok } from '../../lib/envelope';
import { benchShare, failBench, unavailable } from './fail';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function DELETE(): Promise<Response> {
  const s = benchShare();
  if (!s) return unavailable();
  try {
    return ok(await s.deleteAll());
  } catch (e) {
    return failBench(e);
  }
}
