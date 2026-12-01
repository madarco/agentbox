// POST /api/v1/boxes/:id/clone — a new box from this box's workspace files and
// its `agentbox.yaml`, with a FRESH agent identity (the agent's config volume
// and credential are deliberately not copied, so it onboards from scratch).
// Two steps, one route: `prepareClone` exports the workspace into a new host
// project dir, then the normal create enqueues the box. Returns the create job
// so the CLI, the web UI and the tray all stream the same progress.
import { copyBoxBindingsWhenCreated } from '@/app/(skills)/lib/skill-bindings';
import { cloneCreateInput } from '@/lib/boxes/clone-create';
import { backendOrNull } from '../../../lib/backend';
import { fail, failFromAction, ok } from '../../../lib/envelope';
import { parseCloneBox, readJson } from '../../../lib/validate';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(
  req: Request,
  ctx: { params: Promise<{ id: string }> },
): Promise<Response> {
  const { id } = await ctx.params;
  if (id.startsWith('job:')) {
    return fail('conflict', `box ${id} is still being created; clone is not available yet`);
  }
  const backend = backendOrNull();
  if (!backend) return fail('backend_unavailable', 'hub backend unavailable (run the hub server)');

  const raw = await readJson(req);
  if (!raw.ok) return fail('invalid_request', raw.message);
  const parsed = parseCloneBox(raw.value);
  if (!parsed.ok) return fail('invalid_request', parsed.message);

  const prepared = await backend.prepareClone(id, parsed.value);
  if (!prepared.ok) return failFromAction(prepared.error);

  const created = await backend.create(cloneCreateInput(prepared, parsed.value.gitIdentity));
  if (!created.ok) return failFromAction(created.error);
  // The source's box-scope skill bindings follow the clone once its id exists.
  // Not awaited: the caller streams the create job meanwhile.
  const custody = globalThis.__AGENTBOX_HUB_CUSTODY;
  if (custody) {
    void copyBoxBindingsWhenCreated({
      store: custody,
      fromBoxId: prepared.sourceBoxId,
      getJob: (jobId) => backend.getJob(jobId),
      jobId: created.jobId,
      log: (line) => console.warn(`[hub] ${line}`),
    });
  }
  return ok({
    jobId: created.jobId,
    name: prepared.name,
    workspace: prepared.workspace,
    provider: prepared.provider,
    files: prepared.files,
    ...(prepared.agent ? { agent: prepared.agent } : {}),
    ...(prepared.persistent !== undefined ? { persistent: prepared.persistent } : {}),
  });
}
