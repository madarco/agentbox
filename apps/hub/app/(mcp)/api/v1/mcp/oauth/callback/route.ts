// GET /api/v1/mcp/oauth/callback: where an MCP server's authorization server
// sends the browser back (docs/mcp-servers-plan.md, "Phase 2 implementation
// notes"). Public in lib/api-surface.ts: the browser carries no bearer, so the
// single-use `state` of a login an admin started is the proof. Answers a short
// page, never a token.

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => `&#${String(c.charCodeAt(0))};`);
}

function page(status: number, title: string, line: string): Response {
  const body = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)}</title><style>body{font:16px system-ui,sans-serif;max-width:32rem;margin:15vh auto;padding:0 16px;color:#222;background:#fff}@media (prefers-color-scheme:dark){body{color:#eee;background:#111}}</style></head><body><h1>${escapeHtml(title)}</h1><p>${escapeHtml(line)}</p></body></html>`;
  return new Response(body, {
    status,
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'referrer-policy': 'no-referrer',
    },
  });
}

export async function GET(req: Request): Promise<Response> {
  const live = globalThis.__AGENTBOX_HUB_MCP_PROXY;
  if (!live) return page(503, 'MCP login', 'The MCP proxy is not running on this hub.');
  const url = new URL(req.url);
  const state = url.searchParams.get('state');
  if (!state) return page(400, 'MCP login', 'This link carries no login state.');
  const code = url.searchParams.get('code') ?? undefined;
  const error = url.searchParams.get('error') ?? undefined;
  const iss = url.searchParams.get('iss') ?? undefined;
  try {
    const { name } = await live.oauth.finish({
      state,
      ...(code ? { code } : {}),
      ...(error ? { error: error.slice(0, 100) } : {}),
      ...(iss !== undefined ? { iss } : {}),
    });
    live.proxy.closeServer(name);
    return page(
      200,
      'Connected',
      `The hub is now logged in to MCP server ${name}. You can close this tab.`,
    );
  } catch (err) {
    return page(400, 'MCP login failed', err instanceof Error ? err.message : String(err));
  }
}
