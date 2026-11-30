// DELETE /api/v1/settings/git-accounts/:host/:login[?owner=<owner>] — remove the
// account, or only one of its owners (the account goes with its last owner).
import { backendOrNull } from '../../../../lib/backend';
import { fail, ok } from '../../../../lib/envelope';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type Ctx = { params: Promise<{ host: string; login: string }> };

export async function DELETE(req: Request, ctx: Ctx): Promise<Response> {
  const backend = backendOrNull();
  if (!backend) return fail('backend_unavailable', 'hub backend unavailable (run the hub server)');
  const { host, login } = await ctx.params;
  const owner = new URL(req.url).searchParams.get('owner') ?? undefined;
  try {
    const r = await backend.removeGitAccount(
      decodeURIComponent(host),
      decodeURIComponent(login),
      owner,
    );
    return r.ok ? ok(r.value) : fail(r.code, r.error);
  } catch (e) {
    return fail('internal', e instanceof Error ? e.message : String(e));
  }
}
