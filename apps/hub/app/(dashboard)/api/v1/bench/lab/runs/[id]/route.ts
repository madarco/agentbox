// GET /api/v1/bench/lab/runs/{id} — one lab benchmark run with its cells: each
// box's state, and once measured its create steps, work score, disk probe, claude
// turn, API errors and list price (`{run}`).
import { fail, ok } from '../../../../lib/envelope';
import { lab, unavailable } from '../../_lab';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(
  _req: Request,
  ctx: { params: Promise<{ id: string }> },
): Promise<Response> {
  const s = lab();
  if (!s) return unavailable();
  const { id } = await ctx.params;
  const run = s.get(id);
  return run ? ok({ run }) : fail('not_found', `lab run ${id} not found`);
}
