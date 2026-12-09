// POST /api/mcp — the hub's MCP server over streamable HTTP
// (docs/agent-history-plan.md, Phase 6). Gated like /api/v1 (proxy.ts: Bearer
// hub token or the hub cookie, JSON 401). Stateless: every reply is one JSON
// body, never an SSE stream, and there is no session id. Boxes do not come
// here; they reach the same server through their relay (`agentbox-ctl mcp`).
import { skillBytesReadAllowed } from '@/app/(skills)/lib/http';
import { contextFromRequest } from '@/lib/orpc';
import { hubRouter } from '@/lib/orpc-router';
import { MCP_GRANT_HEADER, parseMcpGrantStamp } from '@/lib/peer';
import { requestActor } from '@/lib/request-actor';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const MAX_BODY_BYTES = 1024 * 1024;

const rpcError = (status: number, code: number, message: string): Response =>
  Response.json({ jsonrpc: '2.0', id: null, error: { code, message } }, { status });

export async function POST(req: Request): Promise<Response> {
  const mcp = globalThis.__AGENTBOX_HUB_MCP;
  if (!mcp) return rpcError(503, -32603, 'the MCP server is not running on this hub');
  // DNS-rebinding guard (MCP transport spec): a browser page on another origin
  // must not drive this endpoint with the hub cookie.
  const origin = req.headers.get('origin');
  if (origin) {
    let sameHost = false;
    try {
      sameHost = new URL(origin).host === new URL(req.url).host;
    } catch {
      sameHost = false;
    }
    if (!sameHost) return rpcError(403, -32600, 'cross-origin request refused');
  }
  const text = await req.text();
  if (Buffer.byteLength(text) > MAX_BODY_BYTES) return rpcError(413, -32600, 'body too large');
  let message: unknown;
  try {
    message = JSON.parse(text);
  } catch {
    return rpcError(400, -32700, 'parse error');
  }
  // The box tools call the `/api/v1` procedures with this context, so they
  // act with the caller's role, person and organization exactly as REST does.
  const context = contextFromRequest(req);
  // An OAuth-approved client (the gate let it in on the grant server.ts stamped):
  // its scopes limit the tools; a hub credential has them all.
  const grant =
    context.actor.kind === 'mcp-client'
      ? parseMcpGrantStamp(req.headers.get(MCP_GRANT_HEADER))
      : null;
  const reply = await mcp.handle(message, {
    // Never for an OAuth client: the byte read is for the PC's own credentials.
    skillBytes:
      context.actor.kind !== 'mcp-client' && skillBytesReadAllowed(requestActor(req), req.headers),
    tenant: context.tenant,
    rpc: { context, router: hubRouter },
    ...(context.actor.kind === 'mcp-client' ? { grantScopes: grant?.scopes ?? [] } : {}),
  });
  if (reply === null || reply === undefined) return new Response(null, { status: 202 });
  return Response.json(reply);
}

// No server-initiated stream and no session to end.
export function GET(): Response {
  return new Response(null, { status: 405, headers: { allow: 'POST' } });
}

export function DELETE(): Response {
  return new Response(null, { status: 405, headers: { allow: 'POST' } });
}
