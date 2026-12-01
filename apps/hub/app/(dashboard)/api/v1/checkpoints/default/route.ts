// PUT /api/v1/checkpoints/default — set (or clear, `ref: null`) this hub's default
// checkpoint for a repo (+ folder) and provider: what a worker create from that
// repo starts from when the requester sends no snapshot. Body:
// `{repo, subdir?, provider, ref}`. docs/hub-checkpoints-plan.md.
import { backendOrNull } from '../../lib/backend';
import { fail, failFromAction, ok } from '../../lib/envelope';
import { parseCheckpointDefault, readJson } from '../../lib/validate';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function PUT(req: Request): Promise<Response> {
  const backend = backendOrNull();
  if (!backend) return fail('backend_unavailable', 'hub backend unavailable (run the hub server)');
  const raw = await readJson(req);
  if (!raw.ok) return fail('invalid_request', raw.message);
  const parsed = parseCheckpointDefault(raw.value);
  if (!parsed.ok) return fail('invalid_request', parsed.message);
  const res = await backend.setCheckpointDefault(parsed.value);
  if (!res.ok) return failFromAction(res.error);
  return ok(res);
}
