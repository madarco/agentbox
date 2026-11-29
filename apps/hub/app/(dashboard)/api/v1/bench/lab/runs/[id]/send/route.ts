// GET  /api/v1/bench/lab/runs/{id}/send — what the run posts to the site:
//      `{submission, body}`, `body` the exact `BenchLabSubmission` (null until
//      the run has ended and been built; docs/bench-lab-plan.md, Phase 3).
// POST /api/v1/bench/lab/runs/{id}/send — post it now, also when it was sent
//      or refused already (the site replaces a run by its id). `{submission}`.
import { fail, ok } from '../../../../../lib/envelope';
import { lab } from '../../../_lab';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type Ctx = { params: Promise<{ id: string }> };

function sender() {
  return globalThis.__AGENTBOX_HUB_BENCH_LAB_SEND;
}

export async function GET(_req: Request, ctx: Ctx): Promise<Response> {
  const l = lab();
  if (!l.ok) return l.res;
  const send = sender();
  if (!send) return fail('backend_unavailable', 'the lab sender is not running');
  const { id } = await ctx.params;
  if (!l.s.get(id)) return fail('not_found', `lab run ${id} not found`);
  return ok({ submission: send.view(id), body: send.body(id) });
}

export async function POST(_req: Request, ctx: Ctx): Promise<Response> {
  const l = lab();
  if (!l.ok) return l.res;
  const send = sender();
  if (!send) return fail('backend_unavailable', 'the lab sender is not running');
  const { id } = await ctx.params;
  if (!l.s.get(id)) return fail('not_found', `lab run ${id} not found`);
  const view = send.view(id);
  if (
    view.state === 'not-built' ||
    view.state === 'empty' ||
    view.state === 'invalid' ||
    view.state === 'expired'
  ) {
    return fail(
      'conflict',
      view.state === 'not-built'
        ? `lab run ${id} has not been built for sending yet (it is built a few minutes after the run ends)`
        : view.state === 'expired'
          ? `lab run ${id} is older than the site takes`
          : `lab run ${id} has nothing to send (${view.state}${view.lastError ? `: ${view.lastError}` : ''})`,
    );
  }
  return ok({ submission: await send.sendNow(id) });
}
