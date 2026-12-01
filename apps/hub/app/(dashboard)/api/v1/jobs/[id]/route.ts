// GET /api/v1/jobs/:id — create-job status. In-process backend only (the queue is
// a laptop/hetzner concern; hosted jobs are a follow-up).
import { backendOrNull } from '../../lib/backend';
import { fail, ok } from '../../lib/envelope';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(
  _req: Request,
  ctx: { params: Promise<{ id: string }> },
): Promise<Response> {
  const { id } = await ctx.params;
  const backend = backendOrNull();
  if (!backend) return fail('backend_unavailable', 'hub backend unavailable (run the hub server)');
  const job = await backend.getJob(id);
  if (!job) return fail('not_found', `job not found: ${id}`);
  return ok({
    id,
    status: job.status,
    ...(job.boxId ? { boxId: job.boxId } : {}),
    ...(job.login ? { login: job.login } : {}),
    // `error` lets the CLI create path report a failure faithfully rather than a
    // silent "done"; provider/name/agent/createdAt round out the poll view.
    ...(job.error ? { error: job.error } : {}),
    // What a control-plane create did differently from what was asked (a default
    // checkpoint this hub does not have, …); the CLI prints them.
    ...(job.warnings?.length ? { warnings: job.warnings } : {}),
    ...(job.provider ? { provider: job.provider } : {}),
    ...(job.name ? { name: job.name } : {}),
    ...(job.agent ? { agent: job.agent } : {}),
    ...(job.createdAt ? { createdAt: job.createdAt } : {}),
    // Timing and the failure category (benchmark Phase 1).
    ...(job.startedAt ? { startedAt: job.startedAt } : {}),
    ...(job.finishedAt ? { finishedAt: job.finishedAt } : {}),
    ...(job.steps ? { steps: job.steps } : {}),
    ...(job.errorCategory ? { errorCategory: job.errorCategory } : {}),
  });
}
