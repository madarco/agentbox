// GET /.well-known/oauth-protected-resource[/api/mcp]: RFC 9728 metadata for the
// hub's MCP endpoint, which a client finds from `/api/mcp`'s 401.
import { hubOrigin, protectedResourceMetadata } from '../../../lib/oauth';
import { oauthJson, preflight } from '../../../lib/http';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export function GET(req: Request): Response {
  return oauthJson(protectedResourceMetadata(hubOrigin(req, process.env.BETTER_AUTH_URL)));
}

export const OPTIONS = preflight;
