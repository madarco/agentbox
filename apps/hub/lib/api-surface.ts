// Which paths the gate (proxy.ts) treats as the API surface (JSON 401s, Bearer
// accepted, CSRF on cookie writes), and which of those need no credentials.

// Public REST API surface. It shares the hub's gate but answers JSON 401s (never a
// /signin redirect, which a non-browser client can't follow) and accepts a Bearer
// token, since an IDE/API client can't carry the browser cookie.
const API_PREFIX = '/api/v1';
// The live-updates SSE stream is gated the same way as /api/v1: a headless client
// (the tray against a remote control box) reaches it with a Bearer key, not the
// browser session cookie. Kept out of API_PREFIX because it lives at /api/events.
const API_EVENTS = '/api/events';
// The job log stream, likewise polled by headless clients — it belongs to the API
// surface so a failure is a JSON 401 and not a redirect the client can't follow.
const API_JOBS = '/api/jobs/';
// The MCP endpoint (POST /api/mcp): an API client like /api/v1, so a JSON 401.
const API_MCP = '/api/mcp';
// The contract's RPC surface (`/api/rpc/<domain>/<procedure>`): the same API as
// /api/v1 in another encoding, for the hub's own pages. Gated exactly like it.
const API_RPC = '/api/rpc';
// Endpoints that never require auth: liveness + the spec + its docs page (no state),
// and the two halves of device enrollment a not-yet-enrolled PC must reach. Those
// two hand out nothing without an owner's approval in the UI (see
// app/(devices)/lib/devices.ts), and the set of open codes is bounded. Enrollment is
// public under both encodings; test/proxy-public-paths.test.ts keeps this set
// equal to the procedures the contract marks `access: 'public'`.
export const API_PUBLIC = new Set([
  '/api/v1/health',
  '/api/v1/openapi.json',
  '/api/v1/docs',
  '/api/v1/devices/code',
  '/api/v1/devices/token',
  '/api/rpc/devices/code',
  '/api/rpc/devices/token',
  // An invitee may have no session (no account yet, or removed and unable to
  // sign in): the token in the link is the proof, with a password to accept.
  '/api/v1/invitations/lookup',
  '/api/v1/invitations/register',
  '/api/v1/invitations/accept',
  '/api/rpc/iam/previewInvitation',
  '/api/rpc/iam/registerInvitation',
  '/api/rpc/iam/acceptInvitation',
  '/api/rpc/system/health',
  // An MCP server's OAuth redirect: the browser has no bearer; the single-use
  // state of a login an admin started is the proof (app/(mcp)/api/.../callback).
  '/api/v1/mcp/oauth/callback',
]);

/**
 * The OAuth authorization server for MCP clients (app/(mcp-clients)/): the
 * metadata, registration, token and revocation endpoints. They take no cookie
 * and no hub credential (the client authenticates with its code, PKCE verifier
 * or refresh token), so the gate's matcher leaves them out, as it does
 * `/api/auth`. The consent page (`/oauth/authorize`) is a normal gated page.
 */
export const OAUTH_UNGATED_PREFIXES = ['/api/oauth/', '/.well-known/'] as const;

export function isApiSurface(pathname: string): boolean {
  return (
    pathname.startsWith(API_PREFIX) ||
    pathname === API_RPC ||
    pathname.startsWith(`${API_RPC}/`) ||
    pathname === API_EVENTS ||
    pathname.startsWith(API_JOBS) ||
    pathname === API_MCP
  );
}
