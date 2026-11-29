// POST /api/v1/bench/lab/runs/{id}/cancel — stop starting cells. Running cells
// end early and are destroyed like any other: a cancel never skips a destroy.
// `{cancelled: true}`; `409` when that run is not the one running.
import { fail, ok } from '../../../../../lib/envelope';
import { lab } from '../../../_lab';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(
  _req: Request,
  ctx: { params: Promise<{ id: string }> },
): Promise<Response> {
  const l = lab();
  if (!l.ok) return l.res;
  const s = l.s;
  const { id } = await ctx.params;
  if (!s.get(id)) return fail('not_found', `lab run ${id} not found`);
  return s.cancel(id) ? ok({ cancelled: true }) : fail('conflict', `lab run ${id} is not running`);
}
