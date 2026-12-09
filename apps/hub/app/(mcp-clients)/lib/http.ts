// Shared by the OAuth protocol routes (app/(mcp-clients)/api/oauth/, .well-known/):
// they take no cookie, so any origin may call them, which a browser-based MCP
// client needs.
import { SOURCE_IP_HEADER } from '@/lib/peer';

const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, POST, OPTIONS',
  'access-control-allow-headers': 'content-type, authorization, mcp-protocol-version',
};

export function oauthJson(body: unknown, status = 200): Response {
  return Response.json(body, {
    status,
    headers: { ...CORS, 'cache-control': 'no-store', pragma: 'no-cache' },
  });
}

export function preflight(): Response {
  return new Response(null, { status: 204, headers: CORS });
}

export function grantsUnavailable(): Response {
  return oauthJson(
    { error: 'temporarily_unavailable', error_description: 'MCP client sign-in is not running' },
    503,
  );
}

/** A form (`application/x-www-form-urlencoded`, what OAuth uses) or a JSON object, as strings. */
export async function readForm(req: Request): Promise<Record<string, string>> {
  const text = await req.text();
  if (text.length > 64 * 1024) return {};
  const type = (req.headers.get('content-type') ?? '').toLowerCase();
  if (type.includes('application/json')) {
    try {
      const v = JSON.parse(text) as Record<string, unknown>;
      return Object.fromEntries(
        Object.entries(v).filter((e): e is [string, string] => typeof e[1] === 'string'),
      );
    } catch {
      return {};
    }
  }
  return Object.fromEntries(new URLSearchParams(text));
}

/** At most `limit` calls per source address per window, in this process. */
export function rateLimiter(limit: number, windowMs: number) {
  const hits = new Map<string, number[]>();
  return (req: Request): boolean => {
    const key = req.headers.get(SOURCE_IP_HEADER) ?? 'unknown';
    const t = Date.now();
    const recent = (hits.get(key) ?? []).filter((x) => t - x < windowMs);
    if (recent.length >= limit) {
      hits.set(key, recent);
      return false;
    }
    recent.push(t);
    hits.set(key, recent);
    if (hits.size > 10_000) hits.clear();
    return true;
  };
}
