// GET /.well-known/oauth-authorization-server: RFC 8414 metadata of the hub as
// the authorization server for MCP clients.
import { authorizationServerMetadata, hubOrigin } from '../../../lib/oauth';
import { oauthJson, preflight } from '../../../lib/http';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export function GET(req: Request): Response {
  // No OAuth where the grant service does not run (vercel): a client then asks for a Bearer.
  if (!globalThis.__AGENTBOX_HUB_MCP_GRANTS) return new Response(null, { status: 404 });
  return oauthJson(authorizationServerMetadata(hubOrigin(req, process.env.BETTER_AUTH_URL)));
}

export const OPTIONS = preflight;
