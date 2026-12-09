// The OAuth 2.1 pieces the hub needs as an authorization server for MCP clients
// (docs/plans/hub-mcp-access-plan.md, Phase 2). Pure: no I/O, no clock, no env.
//
// What the clients need was measured in Phase 0: Claude Code and Codex both
// register themselves (RFC 7591, public clients, `token_endpoint_auth_method:
// none`), use PKCE S256 and the RFC 8707 `resource` parameter, and redirect to a
// loopback listener whose port Codex picks anew on every login.
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

/** What a client may be granted. `boxes:destroy` is not offered until a destroy tool exists. */
export const MCP_OAUTH_SCOPES = ['read', 'boxes:write'] as const;
export type McpOAuthScope = (typeof MCP_OAUTH_SCOPES)[number];

export const ACCESS_TOKEN_TTL_MS = 60 * 60 * 1000;
export const REFRESH_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const AUTH_CODE_TTL_MS = 60 * 1000;
/** A registration that never got a grant is dropped after this (Codex registers one per login). */
export const UNUSED_CLIENT_TTL_MS = 24 * 60 * 60 * 1000;

export const ACCESS_TOKEN_PREFIX = 'abmcp_at_';
export const REFRESH_TOKEN_PREFIX = 'abmcp_rt_';

/** The MCP endpoint the tokens are for (the protected resource). */
export const MCP_RESOURCE_PATH = '/api/mcp';

const MAX_REDIRECT_URIS = 10;
const MAX_URI_LENGTH = 2000;
const MAX_CLIENT_NAME = 200;

export function newSecret(prefix: string): string {
  return `${prefix}${randomBytes(32).toString('base64url')}`;
}

export function hashSecret(secret: string): string {
  return createHash('sha256').update(secret).digest('hex');
}

/** RFC 7636 S256: BASE64URL(SHA256(verifier)) === challenge, in constant time. */
export function pkceMatches(verifier: string, challenge: string): boolean {
  if (!/^[A-Za-z0-9\-._~]{43,128}$/.test(verifier)) return false;
  const a = Buffer.from(createHash('sha256').update(verifier).digest('base64url'));
  const b = Buffer.from(challenge);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function isLoopbackHost(hostname: string): boolean {
  const h = hostname.toLowerCase();
  return h === 'localhost' || h === '127.0.0.1' || h === '[::1]' || h === '::1';
}

/**
 * Whether `raw` may be registered as a redirect: `https` anywhere, or `http` on a
 * loopback host (a native client's listener, RFC 8252 §7.3). Null when it may,
 * else why not.
 */
export function redirectUriProblem(raw: unknown): string | null {
  if (typeof raw !== 'string' || raw.length === 0) return 'a redirect URI must be a string';
  if (raw.length > MAX_URI_LENGTH) return 'redirect URI too long';
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return `not a URL: ${raw}`;
  }
  if (u.hash) return 'a redirect URI must not have a fragment';
  if (u.username || u.password) return 'a redirect URI must not carry credentials';
  if (u.protocol === 'https:') return null;
  if (u.protocol === 'http:' && isLoopbackHost(u.hostname)) return null;
  return `only https, or http on localhost/127.0.0.1, may be a redirect URI: ${raw}`;
}

/**
 * `given` is one of `registered`: exactly, or (a loopback `http` URI) the same
 * URI on another port, which RFC 8252 §7.3 requires servers to allow.
 */
export function redirectUriAllowed(registered: readonly string[], given: string): boolean {
  if (registered.includes(given)) return true;
  let g: URL;
  try {
    g = new URL(given);
  } catch {
    return false;
  }
  if (g.protocol !== 'http:' || !isLoopbackHost(g.hostname)) return false;
  return registered.some((r) => {
    try {
      const u = new URL(r);
      return (
        u.protocol === 'http:' &&
        u.hostname === g.hostname &&
        u.pathname === g.pathname &&
        u.search === g.search
      );
    } catch {
      return false;
    }
  });
}

/** Space-separated scopes, kept to the ones the hub offers; none asked = all of them. */
export function parseScopes(raw: unknown): McpOAuthScope[] {
  if (typeof raw !== 'string' || raw.trim() === '') return [...MCP_OAUTH_SCOPES];
  const asked = new Set(raw.split(/\s+/));
  return MCP_OAUTH_SCOPES.filter((s) => asked.has(s));
}

export interface ClientRegistration {
  clientName: string;
  redirectUris: string[];
}

/** Validates an RFC 7591 registration body: what the hub keeps of it, or the error. */
export function parseRegistration(
  body: unknown,
): { ok: true; value: ClientRegistration } | { ok: false; error: string; description: string } {
  const b = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
  const uris = b.redirect_uris;
  if (!Array.isArray(uris) || uris.length === 0 || uris.length > MAX_REDIRECT_URIS) {
    return {
      ok: false,
      error: 'invalid_redirect_uri',
      description: `redirect_uris must list 1 to ${String(MAX_REDIRECT_URIS)} URIs`,
    };
  }
  for (const u of uris) {
    const problem = redirectUriProblem(u);
    if (problem) return { ok: false, error: 'invalid_redirect_uri', description: problem };
  }
  const method = b.token_endpoint_auth_method;
  if (method !== undefined && method !== 'none') {
    return {
      ok: false,
      error: 'invalid_client_metadata',
      description: 'only public clients are supported (token_endpoint_auth_method: none)',
    };
  }
  const grants = b.grant_types;
  if (
    grants !== undefined &&
    (!Array.isArray(grants) ||
      !grants.every((g) => g === 'authorization_code' || g === 'refresh_token'))
  ) {
    return {
      ok: false,
      error: 'invalid_client_metadata',
      description: 'grant_types may be authorization_code and refresh_token only',
    };
  }
  const name = typeof b.client_name === 'string' ? b.client_name.trim() : '';
  return {
    ok: true,
    value: {
      clientName: (name || 'MCP client').slice(0, MAX_CLIENT_NAME),
      redirectUris: uris as string[],
    },
  };
}

/** The host a redirect goes to, as the consent screen shows it (`localhost:33418`). */
export function redirectHost(uri: string): string {
  try {
    return new URL(uri).host;
  } catch {
    return uri;
  }
}

/** RFC 9728 protected-resource metadata for `<origin>/api/mcp`. */
export function protectedResourceMetadata(origin: string): Record<string, unknown> {
  return {
    resource: `${origin}${MCP_RESOURCE_PATH}`,
    authorization_servers: [origin],
    scopes_supported: [...MCP_OAUTH_SCOPES],
    bearer_methods_supported: ['header'],
    resource_name: 'AgentBox hub',
  };
}

/** RFC 8414 authorization-server metadata. */
export function authorizationServerMetadata(origin: string): Record<string, unknown> {
  return {
    issuer: origin,
    authorization_endpoint: `${origin}/oauth/authorize`,
    token_endpoint: `${origin}/api/oauth/token`,
    registration_endpoint: `${origin}/api/oauth/register`,
    revocation_endpoint: `${origin}/api/oauth/revoke`,
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none'],
    revocation_endpoint_auth_methods_supported: ['none'],
    scopes_supported: [...MCP_OAUTH_SCOPES],
  };
}

/** The `WWW-Authenticate` an unauthenticated `/api/mcp` answers, pointing at the metadata. */
export function mcpChallenge(origin: string): string {
  return `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource${MCP_RESOURCE_PATH}"`;
}

/**
 * The origin the hub names itself by: `BETTER_AUTH_URL` when set (every
 * deployed hub), else the request's own, as `trustedOrigins` (lib/auth.ts)
 * decides for a hub that does not know its address. A proxy's
 * `x-forwarded-proto`/`-host` win over the socket's view.
 */
export function hubOrigin(
  request: { url: string; headers: Headers },
  pinned: string | undefined,
): string {
  if (pinned) {
    try {
      return new URL(pinned).origin;
    } catch {
      // A malformed BETTER_AUTH_URL fails better-auth's start-up; fall through.
    }
  }
  const url = new URL(request.url);
  const proto = request.headers.get('x-forwarded-proto')?.split(',')[0]?.trim();
  const host =
    request.headers.get('x-forwarded-host')?.split(',')[0]?.trim() ??
    request.headers.get('host') ??
    url.host;
  return `${proto === 'https' || proto === 'http' ? proto : url.protocol.replace(':', '')}://${host}`;
}
