/**
 * OAuth for a remote MCP server, per the MCP authorization spec: protected
 * resource metadata (RFC 9728), authorization server metadata (RFC 8414 /
 * OpenID discovery), dynamic client registration (RFC 7591) when offered, the
 * authorization code flow with PKCE S256, `resource` indicators (RFC 8707) and
 * refresh. Pure apart from the injected fetch; the hub stores what it returns
 * in custody (`mcp/oauth/<name>.json`) and never serves it.
 */
import { createHash, randomBytes } from 'node:crypto';
import { readCappedJson } from './body.js';
import type { FetchLike } from './client.js';

export interface McpOAuthServerMeta {
  issuer?: string;
  authorization_endpoint: string;
  token_endpoint: string;
  registration_endpoint?: string;
  scopes_supported?: string[];
  code_challenge_methods_supported?: string[];
}

export interface McpOAuthDiscovery {
  /** The resource the token is for (the server's canonical URL). */
  resource: string;
  /** Scopes the resource metadata lists, if any. */
  scopes?: string[];
  authServer: McpOAuthServerMeta;
}

export interface McpOAuthTokens {
  accessToken: string;
  refreshToken?: string;
  /** Epoch ms. */
  expiresAt?: number;
  scope?: string;
  tokenType?: string;
}

/** `mcp/oauth/<name>.json`. Admin-only custody; no route ever serves it. */
export interface McpOAuthRecord {
  clientId: string;
  clientSecret?: string;
  redirectUri: string;
  resource: string;
  authServer: McpOAuthServerMeta;
  tokens?: McpOAuthTokens;
  /** The server definition's url when the login happened: another url needs a new login. */
  url: string;
  connectedAt?: string;
}

export class McpOAuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'McpOAuthError';
  }
}

const TIMEOUT_MS = 15_000;
/** Metadata, registration and token answers are small; refuse anything larger. */
const MAX_METADATA_BYTES = 256 * 1024;
/** Authorization servers tried from one resource's metadata. */
const MAX_ISSUERS = 3;

/** A URL without its trailing slashes, for comparing identifiers. */
function sameId(a: string, b: string): boolean {
  return a.replace(/\/+$/, '') === b.replace(/\/+$/, '');
}

async function getJson(fetchFn: FetchLike, url: string): Promise<Record<string, unknown> | null> {
  let res: Response;
  try {
    res = await fetchFn(url, {
      headers: { accept: 'application/json', 'mcp-protocol-version': '2025-06-18' },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch {
    return null;
  }
  if (!res.ok) {
    await res.body?.cancel().catch(() => undefined);
    return null;
  }
  try {
    const v = await readCappedJson(res, MAX_METADATA_BYTES);
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** `resource_metadata="…"` from a `WWW-Authenticate: Bearer …` challenge. */
export function resourceMetadataFromChallenge(header: string | null | undefined): string | null {
  if (!header) return null;
  const m = /resource_metadata\s*=\s*"([^"]+)"|resource_metadata\s*=\s*([^\s,]+)/i.exec(header);
  return m ? (m[1] ?? m[2] ?? null) : null;
}

function wellKnown(base: URL, suffix: string, pathAware: boolean): string {
  const path = base.pathname.replace(/\/+$/, '');
  return `${base.origin}/.well-known/${suffix}${pathAware && path ? path : ''}`;
}

function isHttpsOrLoopback(raw: string): boolean {
  try {
    const u = new URL(raw);
    if (u.protocol === 'https:') return true;
    return u.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname);
  } catch {
    return false;
  }
}

function strList(v: unknown): string[] | undefined {
  return Array.isArray(v) && v.every((s) => typeof s === 'string') ? (v as string[]) : undefined;
}

function parseServerMeta(raw: Record<string, unknown> | null): McpOAuthServerMeta | null {
  if (!raw) return null;
  const a = raw.authorization_endpoint;
  const t = raw.token_endpoint;
  if (typeof a !== 'string' || typeof t !== 'string') return null;
  if (!isHttpsOrLoopback(a) || !isHttpsOrLoopback(t)) return null;
  const out: McpOAuthServerMeta = { authorization_endpoint: a, token_endpoint: t };
  if (typeof raw.issuer === 'string') out.issuer = raw.issuer;
  if (
    typeof raw.registration_endpoint === 'string' &&
    isHttpsOrLoopback(raw.registration_endpoint)
  ) {
    out.registration_endpoint = raw.registration_endpoint;
  }
  const scopes = strList(raw.scopes_supported);
  if (scopes) out.scopes_supported = scopes;
  const methods = strList(raw.code_challenge_methods_supported);
  if (methods) out.code_challenge_methods_supported = methods;
  return out;
}

/** The canonical resource URI of a server url: no fragment, no trailing slash. */
export function canonicalResource(url: string): string {
  const u = new URL(url);
  u.hash = '';
  return u.toString().replace(/\/$/, '');
}

/**
 * Find the authorization server for a resource. `challenge` is the 401's
 * `WWW-Authenticate`, when the server gave one.
 */
export async function discoverOAuth(
  serverUrl: string,
  challenge: string | null,
  fetchFn: FetchLike,
): Promise<McpOAuthDiscovery> {
  const base = new URL(serverUrl);
  const candidates = [
    resourceMetadataFromChallenge(challenge),
    wellKnown(base, 'oauth-protected-resource', true),
    wellKnown(base, 'oauth-protected-resource', false),
  ].filter((u): u is string => typeof u === 'string');
  let resource = canonicalResource(serverUrl);
  let scopes: string[] | undefined;
  let issuers: string[] = [];
  for (const url of [...new Set(candidates)]) {
    const meta = await getJson(fetchFn, url);
    const servers = strList(meta?.authorization_servers);
    if (meta && servers && servers.length > 0) {
      // RFC 9728: the metadata names the resource it is for. A server may not
      // claim another one's (its token would then be minted for that audience).
      const claimed = typeof meta.resource === 'string' ? meta.resource : '';
      if (!sameId(claimed, resource) && !sameId(claimed, base.origin)) {
        throw new McpOAuthError(
          `the resource metadata is for '${claimed.slice(0, 200)}', not ${resource}`,
        );
      }
      issuers = servers.slice(0, MAX_ISSUERS);
      resource = claimed.replace(/\/+$/, '');
      scopes = strList(meta.scopes_supported);
      break;
    }
  }
  // A server with no resource metadata: the 2025-03-26 spec put the
  // authorization server at the server's own origin.
  if (issuers.length === 0) issuers = [base.origin];
  for (const issuer of issuers) {
    const iss = new URL(issuer);
    for (const url of [
      wellKnown(iss, 'oauth-authorization-server', true),
      wellKnown(iss, 'openid-configuration', true),
      `${iss.origin}${iss.pathname.replace(/\/+$/, '')}/.well-known/openid-configuration`,
      wellKnown(iss, 'oauth-authorization-server', false),
    ]) {
      const meta = parseServerMeta(await getJson(fetchFn, url));
      if (!meta) continue;
      // RFC 8414 section 3.3: the metadata must name the issuer it was fetched for.
      if (!meta.issuer || !sameId(meta.issuer, issuer)) {
        throw new McpOAuthError(
          `the authorization server metadata names issuer '${(meta.issuer ?? '').slice(0, 200)}', not ${issuer}`,
        );
      }
      return { resource, ...(scopes ? { scopes } : {}), authServer: meta };
    }
  }
  throw new McpOAuthError(
    `no OAuth authorization server found for ${base.origin} (tried the resource metadata and ${issuers.join(', ')})`,
  );
}

/** Register a public client (RFC 7591). */
export async function registerOAuthClient(
  meta: McpOAuthServerMeta,
  redirectUri: string,
  clientName: string,
  fetchFn: FetchLike,
): Promise<{ clientId: string; clientSecret?: string }> {
  if (!meta.registration_endpoint) {
    throw new McpOAuthError(
      'the authorization server offers no dynamic client registration: set the secrets OAUTH_CLIENT_ID (and OAUTH_CLIENT_SECRET) on the server',
    );
  }
  const res = await fetchFn(meta.registration_endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({
      client_name: clientName,
      redirect_uris: [redirectUri],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const body = (await readCappedJson(res, MAX_METADATA_BYTES).catch(() => null)) as Record<
    string,
    unknown
  > | null;
  if (!res.ok || !body || typeof body.client_id !== 'string') {
    throw new McpOAuthError(`client registration failed (HTTP ${String(res.status)})`);
  }
  return {
    clientId: body.client_id,
    ...(typeof body.client_secret === 'string' ? { clientSecret: body.client_secret } : {}),
  };
}

export interface McpPkce {
  verifier: string;
  challenge: string;
}

export function createPkce(): McpPkce {
  const verifier = randomBytes(32).toString('base64url');
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') };
}

export function oauthState(): string {
  return randomBytes(24).toString('base64url');
}

export function buildAuthorizeUrl(opts: {
  meta: McpOAuthServerMeta;
  clientId: string;
  redirectUri: string;
  state: string;
  challenge: string;
  resource: string;
  scopes?: string[];
}): string {
  const u = new URL(opts.meta.authorization_endpoint);
  u.searchParams.set('response_type', 'code');
  u.searchParams.set('client_id', opts.clientId);
  u.searchParams.set('redirect_uri', opts.redirectUri);
  u.searchParams.set('state', opts.state);
  u.searchParams.set('code_challenge', opts.challenge);
  u.searchParams.set('code_challenge_method', 'S256');
  u.searchParams.set('resource', opts.resource);
  if (opts.scopes && opts.scopes.length > 0) u.searchParams.set('scope', opts.scopes.join(' '));
  return u.toString();
}

async function tokenRequest(
  meta: McpOAuthServerMeta,
  client: { clientId: string; clientSecret?: string },
  form: Record<string, string>,
  fetchFn: FetchLike,
): Promise<McpOAuthTokens> {
  const body = new URLSearchParams({ ...form, client_id: client.clientId });
  const headers: Record<string, string> = {
    'content-type': 'application/x-www-form-urlencoded',
    accept: 'application/json',
  };
  if (client.clientSecret) {
    headers.authorization = `Basic ${Buffer.from(
      `${encodeURIComponent(client.clientId)}:${encodeURIComponent(client.clientSecret)}`,
    ).toString('base64')}`;
  }
  const res = await fetchFn(meta.token_endpoint, {
    method: 'POST',
    headers,
    body: body.toString(),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const json = (await readCappedJson(res, MAX_METADATA_BYTES).catch(() => null)) as Record<
    string,
    unknown
  > | null;
  if (!res.ok || !json || typeof json.access_token !== 'string') {
    const code = json && typeof json.error === 'string' ? json.error : `HTTP ${String(res.status)}`;
    throw new McpOAuthError(`the token request failed (${code})`);
  }
  const expiresIn = typeof json.expires_in === 'number' ? json.expires_in : undefined;
  return {
    accessToken: json.access_token,
    ...(typeof json.refresh_token === 'string' ? { refreshToken: json.refresh_token } : {}),
    ...(expiresIn !== undefined ? { expiresAt: Date.now() + expiresIn * 1000 } : {}),
    ...(typeof json.scope === 'string' ? { scope: json.scope } : {}),
    ...(typeof json.token_type === 'string' ? { tokenType: json.token_type } : {}),
  };
}

export function exchangeOAuthCode(
  rec: Pick<
    McpOAuthRecord,
    'authServer' | 'clientId' | 'clientSecret' | 'redirectUri' | 'resource'
  >,
  code: string,
  verifier: string,
  fetchFn: FetchLike,
): Promise<McpOAuthTokens> {
  return tokenRequest(
    rec.authServer,
    rec,
    {
      grant_type: 'authorization_code',
      code,
      redirect_uri: rec.redirectUri,
      code_verifier: verifier,
      resource: rec.resource,
    },
    fetchFn,
  );
}

/** A new token set; a server that rotates refresh tokens returns a new one. */
export async function refreshOAuthTokens(
  rec: Pick<McpOAuthRecord, 'authServer' | 'clientId' | 'clientSecret' | 'resource' | 'tokens'>,
  fetchFn: FetchLike,
): Promise<McpOAuthTokens> {
  const refresh = rec.tokens?.refreshToken;
  if (!refresh) throw new McpOAuthError('no refresh token: log in again');
  const next = await tokenRequest(
    rec.authServer,
    rec,
    { grant_type: 'refresh_token', refresh_token: refresh, resource: rec.resource },
    fetchFn,
  );
  return next.refreshToken ? next : { ...next, refreshToken: refresh };
}

/** Expired, or expiring within `skewMs`. */
export function oauthTokenExpired(tokens: McpOAuthTokens | undefined, skewMs = 60_000): boolean {
  if (!tokens) return true;
  return tokens.expiresAt !== undefined && tokens.expiresAt - skewMs <= Date.now();
}
