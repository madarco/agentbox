// POST /api/v1/settings/git-accounts/login  `{ host?, owners, replace? }` — start a
// GitHub device sign-in on the hub (`gh auth login --web` in a throwaway config
// folder). Answers once gh shows the one-time code (`state: waiting`, `userCode`,
// `url`), or still `starting`: poll GET …/login/:session. The token never leaves
// the hub; on success it is checked and stored like a pasted one.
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
    const r = await backend.startGitAccountLogin(body.value);
    return r.ok ? ok(r.value) : fail(r.code, r.error);
  } catch (e) {
    return fail('internal', e instanceof Error ? e.message : String(e));
  }
}
