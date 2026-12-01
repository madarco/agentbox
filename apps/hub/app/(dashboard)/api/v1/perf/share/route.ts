// PUT /api/v1/perf/share `{share: "on"|"off"}` — turn the anonymous benchmark
// (`bench.share`) on or off in the hub machine's GLOBAL config, as
// `agentbox config set bench.share on --global` does. The sender reads it on
// every hourly tick: no restart. `{share}`.
// DELETE /api/v1/perf/share — delete every benchmark submission this hub made,
// on the site that holds each one (with that submitter's secret), and never send
// the days before today again. `{deleted, failed}`: a failed one is kept, to retry.
import { homedir } from 'node:os';
import { setConfigValue } from '@agentbox/config';
import { fail, ok } from '../../lib/envelope';
import { readJson } from '../../lib/validate';
import { benchShare, failBench, unavailable } from './fail';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function PUT(req: Request): Promise<Response> {
  const body = await readJson(req);
  if (!body.ok) return fail('invalid_request', body.message);
  const share = (body.value as { share?: unknown } | null)?.share;
  if (share !== 'on' && share !== 'off') {
    return fail('invalid_request', 'share must be "on" or "off"');
  }
  try {
    await setConfigValue('global', 'bench.share', share, homedir());
    return ok({ share });
  } catch (e) {
    return fail(
      'internal',
      `bench.share could not be written: ${e instanceof Error ? e.message : String(e)}`,
    );
  }
}

export async function DELETE(): Promise<Response> {
  const s = benchShare();
  if (!s) return unavailable();
  try {
    return ok(await s.deleteAll());
  } catch (e) {
    return failBench(e);
  }
}
