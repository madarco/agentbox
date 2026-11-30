// GET    /api/v1/bench/lab/token — `{set}`: whether the hub has a lab token
//        (AGENTBOX_BENCH_LAB_TOKEN). Never the token.
// PUT    /api/v1/bench/lab/token `{token}` — store it in the hub machine's
//        ~/.agentbox/secrets.env (0600); pending runs retry at the next tick.
// DELETE /api/v1/bench/lab/token — remove it. Sending stops until one is set.
// docs/bench-lab-plan.md, "The secret's lifecycle". Owner-only, like every lab route.
import { fail, ok } from '../../../lib/envelope';
import { readJson } from '../../../lib/validate';
import { lab } from '../_lab';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function sender() {
  return globalThis.__AGENTBOX_HUB_BENCH_LAB_SEND;
}

const failToken = (e: unknown): Response =>
  (e as { name?: unknown })?.name === 'LabTokenError'
    ? fail('invalid_request', String((e as Error).message))
    : // Never the error text: it could quote the value.
      fail('internal', 'the lab token could not be stored');

export function GET(): Response {
  const l = lab();
  if (!l.ok) return l.res;
  const send = sender();
  if (!send) return fail('backend_unavailable', 'the lab sender is not running');
  return ok({ set: send.tokenSet() });
}

export async function PUT(req: Request): Promise<Response> {
  const l = lab();
  if (!l.ok) return l.res;
  const send = sender();
  if (!send) return fail('backend_unavailable', 'the lab sender is not running');
  const body = await readJson(req);
  if (!body.ok) return fail('invalid_request', 'body must be JSON');
  const v = body.value as { token?: unknown } | null;
  if (!v || typeof v.token !== 'string' || Object.keys(v).length !== 1) {
    return fail('invalid_request', 'body must be {token}');
  }
  try {
    send.setToken(v.token);
  } catch (e) {
    return failToken(e);
  }
  return ok({ set: true });
}

export function DELETE(): Response {
  const l = lab();
  if (!l.ok) return l.res;
  const send = sender();
  if (!send) return fail('backend_unavailable', 'the lab sender is not running');
  try {
    send.setToken(null);
  } catch (e) {
    return failToken(e);
  }
  return ok({ set: false });
}
