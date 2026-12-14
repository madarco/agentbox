// GET /.well-known/oauth-protected-resource[/api/mcp]: RFC 9728 metadata for the
// hub's MCP endpoint, which a client finds from `/api/mcp`'s 401.
import { hubOrigin, protectedResourceMetadata } from '../../../lib/oauth';
import { oauthJson, preflight } from '../../../lib/http';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export function GET(req: Request): Response {
  // No OAuth where the grant service does not run (vercel): a client then asks for a Bearer.
  if (!globalThis.__AGENTBOX_HUB_MCP_GRANTS) return new Response(null, { status: 404 });
  return oauthJson(protectedResourceMetadata(hubOrigin(req, process.env.BETTER_AUTH_URL)));
}

export const OPTIONS = preflight;
