// POST /api/oauth/register: OAuth dynamic client registration (RFC 7591) for
// MCP clients. A registration grants nothing: a person still approves the
// client on /oauth/authorize. Ungated (lib/api-surface.ts OAUTH_UNGATED_PREFIXES).
import { grantsUnavailable, oauthJson, preflight, rateLimiter } from '../../../lib/http';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

// Codex registers on every add and login; this is far above that and far below abuse.
const allowed = rateLimiter(30, 60 * 60 * 1000);

export async function POST(req: Request): Promise<Response> {
  const grants = globalThis.__AGENTBOX_HUB_MCP_GRANTS;
  if (!grants) return grantsUnavailable();
  if (!allowed(req)) {
    return oauthJson({ error: 'slow_down', error_description: 'too many registrations' }, 429);
  }
  const text = await req.text();
  if (text.length > 16 * 1024) {
    return oauthJson({ error: 'invalid_client_metadata', error_description: 'too large' }, 400);
  }
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return oauthJson({ error: 'invalid_client_metadata', error_description: 'not JSON' }, 400);
  }
  const res = grants.register(body);
  return oauthJson(res.body, res.status);
}

export const OPTIONS = preflight;
