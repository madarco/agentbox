// MCP client grants (docs/plans/hub-mcp-access-plan.md, Phase 2): a person's
// approval of one MCP client, the credential that client then uses on
// `/api/mcp`. Like a device token it is per person, revocable, hashed at rest,
// and acts with the person's current role; unlike one, it opens `/api/mcp` only
// and carries scopes.
//
// The service holds the logic; the repo (lib/mcp-grants-sqlite.ts) only stores
// rows. Authorization codes live in memory: they last a minute, and a grant row
// exists only once a code is exchanged.
import type { MemberRole } from '@/lib/permissions';
import {
  ACCESS_TOKEN_PREFIX,
  ACCESS_TOKEN_TTL_MS,
  AUTH_CODE_TTL_MS,
  hashSecret,
  MCP_RESOURCE_PATH,
  newSecret,
  parseRegistration,
  parseScopes,
  pkceMatches,
  redirectUriAllowed,
  REFRESH_TOKEN_PREFIX,
  REFRESH_TOKEN_TTL_MS,
  UNUSED_CLIENT_TTL_MS,
  type McpOAuthScope,
} from './oauth';

export interface McpClientRecord {
  clientId: string;
  clientName: string;
  redirectUris: string[];
  createdAt: number;
}

export interface McpGrantRecord {
  id: string;
  clientId: string;
  /** The person who approved it; null on a hub without users (acts as its operator). */
  userId: string | null;
  organizationId: string;
  teamId: string | null;
  scopes: string[];
  redirectUri: string;
  createdAt: number;
  lastUsedAt: number | null;
  revokedAt: number | null;
  accessHash: string | null;
  accessExpiresAt: number | null;
  /** The access token the last refresh replaced: still good until it expires. */
  prevAccessHash: string | null;
  prevAccessExpiresAt: number | null;
  refreshHash: string | null;
  /** The refresh token this one replaced: presenting it again revokes the grant. */
  prevRefreshHash: string | null;
  refreshExpiresAt: number | null;
}

export interface McpGrantRepo {
  insertClient(c: McpClientRecord): void;
  getClient(clientId: string): McpClientRecord | null;
  /** Clients created before `before` that never got a grant. */
  deleteUnusedClients(before: number): number;
  insertGrant(g: McpGrantRecord): void;
  updateGrant(id: string, patch: Partial<McpGrantRecord>): void;
  getGrant(id: string): McpGrantRecord | null;
  grantBy(
    column: 'access' | 'prevAccess' | 'refresh' | 'prevRefresh',
    hash: string,
  ): McpGrantRecord | null;
  listGrants(): McpGrantRecord[];
  /** Revoked or refresh-expired grants older than `before`. */
  deleteStaleGrants(before: number): number;
}

/** The approver of an authorization request: a signed-in person, or a hub without users. */
export interface McpGrantApprover {
  userId: string | null;
  organizationId: string;
  teamId: string | null;
}

export interface AuthorizeRequest {
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  state: string | null;
  scopes: McpOAuthScope[];
  resource: string | null;
}

export type AuthorizeCheck =
  | { ok: true; request: AuthorizeRequest; client: McpClientRecord }
  /** `redirectTo` set: the error goes back to the client; absent: show it, never redirect. */
  | { ok: false; error: string; description: string; redirectTo?: string };

export interface TokenResponse {
  status: number;
  body: Record<string, unknown>;
}

export interface VerifiedGrant {
  grant: McpGrantRecord;
  role: MemberRole;
}

export interface McpGrantService {
  register(body: unknown): TokenResponse;
  client(clientId: string): McpClientRecord | null;
  checkAuthorize(params: Record<string, string | undefined>): AuthorizeCheck;
  /** The redirect back to the client, carrying a single-use code. */
  approve(req: AuthorizeRequest, scopes: readonly string[], who: McpGrantApprover): string;
  deny(req: AuthorizeRequest): string;
  token(form: Record<string, string | undefined>): TokenResponse;
  /** RFC 7009: revokes the grant a token belongs to; unknown tokens are fine. */
  revokeToken(token: string): void;
  /** The grant and role an access token acts with, or null (unknown, expired, revoked, no longer a member). */
  verifyAccess(token: string): VerifiedGrant | null;
  list(): Array<McpGrantRecord & { clientName: string }>;
  get(id: string): McpGrantRecord | null;
  revoke(id: string): boolean;
  sweep(): void;
}

interface PendingCode {
  grantId: string;
  request: AuthorizeRequest;
  scopes: string[];
  who: McpGrantApprover;
  expiresAt: number;
}

/** How often `lastUsedAt` is written for one grant. */
const TOUCH_EVERY_MS = 60_000;
/** How long a spent refresh token still gets back the pair it was exchanged for. */
const REFRESH_REPLAY_MS = 60_000;

/** A cached refresh answer without the grant id kept beside it. */
function publicResponse(r: TokenResponse): TokenResponse {
  const body = { ...r.body };
  delete body.grantId;
  return { status: r.status, body };
}

function withQuery(uri: string, params: Record<string, string | null>): string {
  const u = new URL(uri);
  for (const [k, v] of Object.entries(params)) if (v !== null) u.searchParams.set(k, v);
  return u.toString();
}

const oauthError = (status: number, error: string, description: string): TokenResponse => ({
  status,
  body: { error, error_description: description },
});

export function createMcpGrantService(deps: {
  repo: McpGrantRepo;
  /** A person's current role in an organization; null = not a member. */
  roleOf: (userId: string, organizationId: string) => MemberRole | null;
  /**
   * The role of a grant with no person (approved with the hub cookie, or with
   * auth off): the operator's while the hub has no users, else none, so such a
   * grant dies when the hub moves to a password profile.
   */
  operatorRole: () => MemberRole | null;
  now?: () => number;
  newId?: () => string;
}): McpGrantService {
  const { repo } = deps;
  const now = deps.now ?? Date.now;
  const newId = deps.newId ?? (() => newSecret('').slice(0, 22));
  const codes = new Map<string, PendingCode>(); // by code hash
  const touched = new Map<string, number>();
  // A refresh answered in the last minute, by the refresh token it spent: a
  // retry, or a second process sharing the client's stored tokens, gets the
  // same pair instead of tripping the reuse check.
  const recentRefresh = new Map<string, { response: TokenResponse; until: number }>();

  const resourceOk = (resource: string | null | undefined): boolean => {
    if (!resource) return true;
    try {
      return new URL(resource).pathname === MCP_RESOURCE_PATH;
    } catch {
      return false;
    }
  };

  const roleFor = (g: McpGrantRecord): MemberRole | null =>
    g.userId === null ? deps.operatorRole() : deps.roleOf(g.userId, g.organizationId);

  function issue(grant: McpGrantRecord): TokenResponse {
    const t = now();
    const access = newSecret(ACCESS_TOKEN_PREFIX);
    const refresh = newSecret(REFRESH_TOKEN_PREFIX);
    repo.updateGrant(grant.id, {
      accessHash: hashSecret(access),
      accessExpiresAt: t + ACCESS_TOKEN_TTL_MS,
      prevAccessHash: grant.accessHash,
      prevAccessExpiresAt: grant.accessExpiresAt,
      prevRefreshHash: grant.refreshHash,
      refreshHash: hashSecret(refresh),
      refreshExpiresAt: t + REFRESH_TOKEN_TTL_MS,
    });
    return {
      status: 200,
      body: {
        access_token: access,
        token_type: 'Bearer',
        expires_in: Math.floor(ACCESS_TOKEN_TTL_MS / 1000),
        refresh_token: refresh,
        scope: grant.scopes.join(' '),
      },
    };
  }

  function revokeGrant(id: string): boolean {
    const g = repo.getGrant(id);
    if (!g) return false;
    if (g.revokedAt === null) {
      repo.updateGrant(id, {
        revokedAt: now(),
        accessHash: null,
        accessExpiresAt: null,
        prevAccessHash: null,
        prevAccessExpiresAt: null,
        refreshHash: null,
        prevRefreshHash: null,
        refreshExpiresAt: null,
      });
    }
    for (const [hash, c] of codes) if (c.grantId === id) codes.delete(hash);
    for (const [hash, r] of recentRefresh) {
      if (r.response.body.grantId === id) recentRefresh.delete(hash);
    }
    touched.delete(id);
    return true;
  }

  return {
    register(body) {
      const parsed = parseRegistration(body);
      if (!parsed.ok) return oauthError(400, parsed.error, parsed.description);
      const record: McpClientRecord = {
        clientId: `mcpc_${newId()}`,
        clientName: parsed.value.clientName,
        redirectUris: parsed.value.redirectUris,
        createdAt: now(),
      };
      repo.insertClient(record);
      return {
        status: 201,
        body: {
          client_id: record.clientId,
          client_id_issued_at: Math.floor(record.createdAt / 1000),
          client_name: record.clientName,
          redirect_uris: record.redirectUris,
          grant_types: ['authorization_code', 'refresh_token'],
          response_types: ['code'],
          token_endpoint_auth_method: 'none',
        },
      };
    },

    client: (clientId) => repo.getClient(clientId),

    checkAuthorize(p) {
      const client = p.client_id ? repo.getClient(p.client_id) : null;
      if (!client) {
        return {
          ok: false,
          error: 'invalid_client',
          description: 'This client is not registered with this hub. Add the server to it again.',
        };
      }
      const redirectUri = p.redirect_uri ?? '';
      if (!redirectUri || !redirectUriAllowed(client.redirectUris, redirectUri)) {
        return {
          ok: false,
          error: 'invalid_request',
          description: 'redirect_uri is not one this client registered',
        };
      }
      const back = (error: string, description: string): AuthorizeCheck => ({
        ok: false,
        error,
        description,
        redirectTo: withQuery(redirectUri, {
          error,
          error_description: description,
          state: p.state ?? null,
        }),
      });
      if (p.response_type !== 'code') {
        return back('unsupported_response_type', 'response_type must be code');
      }
      if (!p.code_challenge || p.code_challenge_method !== 'S256') {
        return back('invalid_request', 'PKCE with code_challenge_method S256 is required');
      }
      if (!resourceOk(p.resource)) {
        return back('invalid_target', 'resource must be this hub’s /api/mcp');
      }
      const scopes = parseScopes(p.scope);
      if (scopes.length === 0) return back('invalid_scope', 'none of the asked scopes exists');
      return {
        ok: true,
        client,
        request: {
          clientId: client.clientId,
          redirectUri,
          codeChallenge: p.code_challenge,
          state: p.state ?? null,
          scopes,
          resource: p.resource ?? null,
        },
      };
    },

    approve(req, scopes, who) {
      const granted = parseScopes(scopes.join(' ')).filter((s) => req.scopes.includes(s));
      if (granted.length === 0) throw new Error('none of the chosen scopes was asked for');
      const code = newSecret('');
      codes.set(hashSecret(code), {
        grantId: `mcpg_${newId()}`,
        request: req,
        scopes: granted,
        who,
        expiresAt: now() + AUTH_CODE_TTL_MS,
      });
      return withQuery(req.redirectUri, { code, state: req.state });
    },

    deny(req) {
      return withQuery(req.redirectUri, {
        error: 'access_denied',
        error_description: 'the person declined',
        state: req.state,
      });
    },

    token(form) {
      const clientId = form.client_id ?? '';
      if (form.grant_type === 'authorization_code') {
        const key = hashSecret(form.code ?? '');
        const pending = codes.get(key);
        codes.delete(key);
        if (!pending || pending.expiresAt < now()) {
          return oauthError(400, 'invalid_grant', 'the code is unknown, used or expired');
        }
        const req = pending.request;
        if (clientId !== req.clientId || form.redirect_uri !== req.redirectUri) {
          return oauthError(400, 'invalid_grant', 'client_id or redirect_uri does not match');
        }
        if (!pkceMatches(form.code_verifier ?? '', req.codeChallenge)) {
          return oauthError(400, 'invalid_grant', 'code_verifier does not match');
        }
        if (!resourceOk(form.resource)) {
          return oauthError(400, 'invalid_target', 'resource must be this hub’s /api/mcp');
        }
        // One live grant per client and person: a new approval replaces the old.
        for (const g of repo.listGrants()) {
          if (g.clientId === req.clientId && g.userId === pending.who.userId && !g.revokedAt) {
            revokeGrant(g.id);
          }
        }
        const grant: McpGrantRecord = {
          id: pending.grantId,
          clientId: req.clientId,
          userId: pending.who.userId,
          organizationId: pending.who.organizationId,
          teamId: pending.who.teamId,
          scopes: pending.scopes,
          redirectUri: req.redirectUri,
          createdAt: now(),
          lastUsedAt: null,
          revokedAt: null,
          accessHash: null,
          accessExpiresAt: null,
          prevAccessHash: null,
          prevAccessExpiresAt: null,
          refreshHash: null,
          prevRefreshHash: null,
          refreshExpiresAt: null,
        };
        repo.insertGrant(grant);
        return issue(grant);
      }
      if (form.grant_type === 'refresh_token') {
        const hash = hashSecret(form.refresh_token ?? '');
        const recent = recentRefresh.get(hash);
        if (recent && recent.until >= now()) {
          const g = repo.getGrant(String(recent.response.body.grantId));
          if (g && !g.revokedAt) return publicResponse(recent.response);
        }
        const reused = repo.grantBy('prevRefresh', hash);
        if (reused) {
          // A refresh token that was already rotated: someone else holds a copy.
          revokeGrant(reused.id);
          return oauthError(400, 'invalid_grant', 'refresh token reused; the grant is revoked');
        }
        const grant = repo.grantBy('refresh', hash);
        if (!grant || grant.revokedAt || (grant.refreshExpiresAt ?? 0) < now()) {
          return oauthError(
            400,
            'invalid_grant',
            'the refresh token is unknown, revoked or expired',
          );
        }
        if (clientId && clientId !== grant.clientId) {
          return oauthError(400, 'invalid_grant', 'the refresh token belongs to another client');
        }
        if (!resourceOk(form.resource)) {
          return oauthError(400, 'invalid_target', 'resource must be this hub’s /api/mcp');
        }
        if (roleFor(grant) === null) {
          return oauthError(400, 'invalid_grant', 'the person is no longer a member of this hub');
        }
        const response = issue(grant);
        recentRefresh.set(hash, {
          response: { ...response, body: { ...response.body, grantId: grant.id } },
          until: now() + REFRESH_REPLAY_MS,
        });
        return response;
      }
      return oauthError(
        400,
        'unsupported_grant_type',
        'grant_type must be authorization_code or refresh_token',
      );
    },

    revokeToken(token) {
      const hash = hashSecret(token);
      const g = repo.grantBy('access', hash) ?? repo.grantBy('refresh', hash) ?? null;
      if (g) revokeGrant(g.id);
    },

    verifyAccess(token) {
      if (!token.startsWith(ACCESS_TOKEN_PREFIX)) return null;
      const hash = hashSecret(token);
      const current = repo.grantBy('access', hash);
      const previous = current ? null : repo.grantBy('prevAccess', hash);
      const grant = current ?? previous;
      const expiresAt = current ? current.accessExpiresAt : previous?.prevAccessExpiresAt;
      if (!grant || grant.revokedAt || (expiresAt ?? 0) < now()) return null;
      const role = roleFor(grant);
      if (!role) return null;
      const t = now();
      if (t - (touched.get(grant.id) ?? 0) >= TOUCH_EVERY_MS) {
        touched.set(grant.id, t);
        repo.updateGrant(grant.id, { lastUsedAt: t });
      }
      return { grant, role };
    },

    list() {
      const names = new Map<string, string>();
      return repo.listGrants().map((g) => {
        if (!names.has(g.clientId)) {
          names.set(g.clientId, repo.getClient(g.clientId)?.clientName ?? 'removed client');
        }
        return { ...g, clientName: names.get(g.clientId)! };
      });
    },

    get: (id) => repo.getGrant(id),

    revoke: revokeGrant,

    sweep() {
      const t = now();
      for (const [hash, c] of codes) if (c.expiresAt < t) codes.delete(hash);
      for (const [hash, r] of recentRefresh) if (r.until < t) recentRefresh.delete(hash);
      for (const [id, at] of touched) if (t - at > TOUCH_EVERY_MS) touched.delete(id);
      repo.deleteStaleGrants(t - REFRESH_TOKEN_TTL_MS);
      repo.deleteUnusedClients(t - UNUSED_CLIENT_TTL_MS);
    },
  };
}
