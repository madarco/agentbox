// GET  /api/v1/bench/lab/runs?limit= — the lab benchmark runs this hub made,
//      newest first (`{runs}`; docs/bench-lab-plan.md, Phase 1).
// POST /api/v1/bench/lab/runs `{matrix?, providers?, dryRun?}` — start a run in
//      the background: `202 {run}` with its cells, or with `dryRun` `{plan}`:
//      the cells it would run, the ones it skips and why, and the list-price
//      estimate. `409 conflict` while a run is going (`details.runId`).
import { fail, ok } from '../../../lib/envelope';
import { readJson } from '../../../lib/validate';
import { failLab, lab, parseLabRequest } from '../_lab';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export function GET(req: Request): Response {
  const l = lab();
  if (!l.ok) return l.res;
  const s = l.s;
  const raw = new URL(req.url).searchParams.get('limit');
  const limit = raw === null ? 20 : Number(raw);
  if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
    return fail('invalid_request', 'limit must be an integer from 1 to 200');
  }
  const send = globalThis.__AGENTBOX_HUB_BENCH_LAB_SEND;
  const runs = s.list(limit);
  return ok({
    runs: send
      ? (() => {
          const states = send.states(runs.map((r) => r.id));
          return runs.map((r) => ({ ...r, submission: states.get(r.id) }));
        })()
      : runs,
  });
}

export async function POST(req: Request): Promise<Response> {
  const l = lab();
  if (!l.ok) return l.res;
  const s = l.s;
  const body = await readJson(req);
  if (!body.ok) return fail('invalid_request', body.message);
  const value = body.value;
  const parsed = parseLabRequest(value);
  if (!parsed.ok) return fail('invalid_request', parsed.message);
  const opts = {
    ...(parsed.matrix ? { matrix: parsed.matrix } : {}),
    ...(parsed.providers ? { providers: parsed.providers } : {}),
  };
  try {
    if (parsed.dryRun) {
      return ok({ plan: await s.plan(opts) });
    }
    return ok({ run: await s.run(opts) }, 202);
  } catch (e) {
    return failLab(e);
  }
}
