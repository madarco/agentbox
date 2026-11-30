// GET /api/v1/bench/lab/runs/{id} — one lab benchmark run with its cells: each
// box's state, and once measured its create steps, work score, disk probe, claude
// turn, API errors and list price (`{run}`), and `run.submission`: whether the
// run went to the site (`state`, `attempts`, `bytes`, `sentAt`, `nextAttemptAt`,
// `lastError`; never the token).
import { fail, ok } from '../../../../lib/envelope';
import { lab } from '../../_lab';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(
  _req: Request,
  ctx: { params: Promise<{ id: string }> },
): Promise<Response> {
  const l = lab();
  if (!l.ok) return l.res;
  const s = l.s;
  const { id } = await ctx.params;
  const run = s.get(id);
  if (!run) return fail('not_found', `lab run ${id} not found`);
  const send = globalThis.__AGENTBOX_HUB_BENCH_LAB_SEND;
  return ok({ run: send ? { ...run, submission: send.view(id) } : run });
}
