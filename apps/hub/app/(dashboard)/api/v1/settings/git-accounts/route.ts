// Per-owner GitHub accounts on a control-box hub (docs/hub-git-accounts-plan.md).
// GET  /api/v1/settings/git-accounts  `{ available, reason?, accounts }` — never a token.
// POST /api/v1/settings/git-accounts  `{ host?, owners, token, source?: 'token'|'gh-user', replace? }`
//   checks the token with GitHub (login, scopes, read access to the known repos of
//   those owners), then stores it. An owner another login already holds is a 409
//   unless `replace` moves it. Answers `{ account, check, warnings, moved }`.
// Same gate as every /api/v1 settings route; a box has no /api/v1 credential.
import { backendOrNull } from '../../lib/backend';
import { fail, ok } from '../../lib/envelope';
import { readJson } from '../../lib/validate';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(): Promise<Response> {
  const backend = backendOrNull();
  if (!backend) return fail('backend_unavailable', 'hub backend unavailable (run the hub server)');
  try {
    return ok(await backend.listGitAccounts());
  } catch (e) {
    return fail('internal', e instanceof Error ? e.message : String(e));
  }
}

export async function POST(req: Request): Promise<Response> {
  const backend = backendOrNull();
  if (!backend) return fail('backend_unavailable', 'hub backend unavailable (run the hub server)');
  const body = await readJson(req);
  if (!body.ok) return fail('invalid_request', body.message);
  try {
    const r = await backend.addGitAccount(body.value);
    return r.ok ? ok(r.value, 201) : fail(r.code, r.error);
  } catch (e) {
    return fail('internal', e instanceof Error ? e.message : String(e));
  }
}
