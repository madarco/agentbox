// POST /api/oauth/token: the authorization-code (PKCE S256) and refresh-token
// grants for MCP clients. Ungated: the code with its verifier, or the refresh
// token, is the proof.
import { grantsUnavailable, oauthJson, preflight, readForm } from '../../../lib/http';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(req: Request): Promise<Response> {
  const grants = globalThis.__AGENTBOX_HUB_MCP_GRANTS;
  if (!grants) return grantsUnavailable();
  const res = grants.token(await readForm(req));
  return oauthJson(res.body, res.status);
}

export const OPTIONS = preflight;
