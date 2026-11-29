// POST /api/v1/perf/share/send — run the benchmark submission now instead of
// waiting for the daily run. `{force: true}` resends days the endpoint already
// holds unchanged (the site de-duplicates them). 409 while `bench.share` is off.
import { ok, fail } from '../../../lib/envelope';
import { readJson } from '../../../lib/validate';
import { benchShare, failBench, unavailable } from '../fail';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(req: Request): Promise<Response> {
  const s = benchShare();
  if (!s) return unavailable();
  const body = await readJson(req);
  if (!body.ok) return fail('invalid_request', body.message);
  const v = body.value as { force?: unknown } | null;
  if (typeof v !== 'object' || v === null || Array.isArray(v)) {
    return fail('invalid_request', 'body must be a JSON object');
  }
  if (v.force !== undefined && typeof v.force !== 'boolean') {
    return fail('invalid_request', 'force must be a boolean');
  }
  const force = v.force === true;
  try {
    return ok(await s.send({ force }));
  } catch (e) {
    return failBench(e);
  }
}
