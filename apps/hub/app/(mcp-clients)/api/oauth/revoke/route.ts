// POST /api/oauth/revoke: token revocation (RFC 7009). Revoking either token
// ends the whole grant. Always 200, whether the token was known or not.
import { grantsUnavailable, oauthJson, preflight, readForm } from '../../../lib/http';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(req: Request): Promise<Response> {
  const grants = globalThis.__AGENTBOX_HUB_MCP_GRANTS;
  if (!grants) return grantsUnavailable();
  const form = await readForm(req);
  if (form.token) grants.revokeToken(form.token);
  return oauthJson({});
}

export const OPTIONS = preflight;
