// GET    /api/v1/settings/git-accounts/login/:session — poll a device sign-in.
// DELETE /api/v1/settings/git-accounts/login/:session — cancel it (kills gh, deletes
//   its folder).
import { backendOrNull } from '../../../../lib/backend';
import { fail, ok } from '../../../../lib/envelope';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type Ctx = { params: Promise<{ session: string }> };

export async function GET(_req: Request, ctx: Ctx): Promise<Response> {
  const backend = backendOrNull();
  if (!backend) return fail('backend_unavailable', 'hub backend unavailable (run the hub server)');
  const { session } = await ctx.params;
  try {
    const r = await backend.getGitAccountLogin(session);
    return r.ok ? ok(r.value) : fail(r.code, r.error);
  } catch (e) {
    return fail('internal', e instanceof Error ? e.message : String(e));
  }
}

export async function DELETE(_req: Request, ctx: Ctx): Promise<Response> {
  const backend = backendOrNull();
  if (!backend) return fail('backend_unavailable', 'hub backend unavailable (run the hub server)');
  const { session } = await ctx.params;
  try {
    const r = await backend.cancelGitAccountLogin(session);
    return r.ok ? ok(r.value) : fail(r.code, r.error);
  } catch (e) {
    return fail('internal', e instanceof Error ? e.message : String(e));
  }
}
