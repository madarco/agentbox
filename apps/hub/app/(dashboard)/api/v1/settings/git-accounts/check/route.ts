// POST /api/v1/settings/git-accounts/check  `{ host?, token, owners? }` — what GitHub says
// about a token (login, scopes, overbroad scopes, read access to the known repos of
// `owners`) without storing anything. The CLI shows it before `--gh-user` sends a
// token from the PC's keyring.
import { backendOrNull } from '../../../lib/backend';
import { fail, ok } from '../../../lib/envelope';
import { readJson } from '../../../lib/validate';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(req: Request): Promise<Response> {
  const backend = backendOrNull();
  if (!backend) return fail('backend_unavailable', 'hub backend unavailable (run the hub server)');
  const body = await readJson(req);
  if (!body.ok) return fail('invalid_request', body.message);
  try {
    const r = await backend.checkGitAccountToken(body.value);
    return r.ok ? ok(r.value) : fail(r.code, r.error);
  } catch (e) {
    return fail('internal', e instanceof Error ? e.message : String(e));
  }
}
