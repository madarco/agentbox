// MCP clients over OAuth (docs/plans/hub-mcp-access-plan.md, Phase 2): the
// redirect and PKCE rules, the grant lifecycle (code, refresh rotation, reuse,
// revocation, a person removed), the gate's handling of a grant, scope
// enforcement in the MCP server, and who may list, approve and revoke.
import { createHash } from 'node:crypto';
import { call } from '@orpc/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createMcpGrantService, type McpGrantService } from '../app/(mcp-clients)/lib/grants';
import {
  authorizationServerMetadata,
  hubOrigin,
  mcpChallenge,
  parseScopes,
  pkceMatches,
  protectedResourceMetadata,
  redirectUriAllowed,
  redirectUriProblem,
} from '../app/(mcp-clients)/lib/oauth';
import { mcpClientsRouter } from '../app/(mcp-clients)/lib/procedures';
import { createMcpServer, type McpHubScope } from '../lib/mcp-server';
import { boxesMcpTools } from '../app/(boxes)/lib/mcp-boxes';
import { openSqliteMcpGrantRepo } from '../lib/mcp-grants-sqlite';
import type { HubRpcContext } from '../lib/orpc';
import type { MemberRole } from '../lib/permissions';
import { gateScope } from '../lib/request-scope';
import { parseActor } from '../lib/request-actor';
import { gateActor, gateCredential, gateOutcome, type GateInput } from '../lib/session-gate';

vi.mock('server-only', () => ({}));
vi.mock('../app/(iam)/lib/people', () => ({
  userNames: async (ids: Iterable<string>) =>
    new Map([...ids].filter((id) => id === 'u-a').map((id) => [id, 'Ada'])),
}));

const VERIFIER = 'v'.repeat(43);
const CHALLENGE = createHash('sha256').update(VERIFIER).digest('base64url');
const REDIRECT = 'http://localhost:33418/callback';

describe('OAuth rules', () => {
  it('registers https anywhere and http on loopback only', () => {
    expect(redirectUriProblem('http://localhost:1/callback')).toBeNull();
    expect(redirectUriProblem('http://127.0.0.1:41135/callback/abc')).toBeNull();
    expect(redirectUriProblem('https://claude.ai/api/mcp/auth_callback')).toBeNull();
    expect(redirectUriProblem('http://evil.example/cb')).toMatch(/only https/);
    expect(redirectUriProblem('https://a.example/cb#x')).toMatch(/fragment/);
    expect(redirectUriProblem('javascript:alert(1)')).toMatch(/only https/);
  });

  it('accepts another port on a registered loopback redirect, never another path or host', () => {
    const reg = ['http://127.0.0.1:41135/callback/E4K'];
    expect(redirectUriAllowed(reg, 'http://127.0.0.1:35945/callback/E4K')).toBe(true);
    expect(redirectUriAllowed(reg, 'http://127.0.0.1:35945/callback/other')).toBe(false);
    expect(redirectUriAllowed(reg, 'http://localhost:35945/callback/E4K')).toBe(false);
    expect(redirectUriAllowed(['https://a.example/cb'], 'https://a.example:444/cb')).toBe(false);
  });

  it('keeps only the scopes the hub offers; none asked is all', () => {
    expect(parseScopes('read boxes:write boxes:destroy x')).toEqual(['read', 'boxes:write']);
    expect(parseScopes('')).toEqual(['read', 'boxes:write']);
    expect(parseScopes('x')).toEqual([]);
  });

  it('checks PKCE S256', () => {
    expect(pkceMatches(VERIFIER, CHALLENGE)).toBe(true);
    expect(pkceMatches('w'.repeat(43), CHALLENGE)).toBe(false);
    expect(pkceMatches('short', CHALLENGE)).toBe(false);
  });

  it('publishes the metadata the clients read, under the pinned origin when there is one', () => {
    const req = {
      url: 'http://127.0.0.1:8787/x',
      headers: new Headers({ host: '127.0.0.1:8787' }),
    };
    expect(hubOrigin(req, undefined)).toBe('http://127.0.0.1:8787');
    expect(hubOrigin(req, 'https://hub.example.com/')).toBe('https://hub.example.com');
    const proxied = {
      url: 'http://127.0.0.1:8787/x',
      headers: new Headers({
        host: '127.0.0.1:8787',
        'x-forwarded-proto': 'https',
        'x-forwarded-host': 'h.example',
      }),
    };
    expect(hubOrigin(proxied, undefined)).toBe('https://h.example');
    const o = 'https://h.example';
    expect(protectedResourceMetadata(o)).toMatchObject({
      resource: `${o}/api/mcp`,
      authorization_servers: [o],
    });
    expect(authorizationServerMetadata(o)).toMatchObject({
      registration_endpoint: `${o}/api/oauth/register`,
      code_challenge_methods_supported: ['S256'],
    });
    expect(mcpChallenge(o)).toBe(
      `Bearer resource_metadata="${o}/.well-known/oauth-protected-resource/api/mcp"`,
    );
  });
});

let t = 1_000_000;
let roles: Map<string, MemberRole>;
let operator: MemberRole | null;
let grants: McpGrantService;

beforeEach(async () => {
  t = 1_000_000;
  operator = 'owner';
  roles = new Map([
    ['u-a', 'member'],
    ['u-o', 'owner'],
  ]);
  grants = createMcpGrantService({
    repo: await openSqliteMcpGrantRepo(':memory:'),
    roleOf: (userId) => roles.get(userId) ?? null,
    operatorRole: () => operator,
    now: () => t,
  });
});

function register(redirect = REDIRECT): string {
  const r = grants.register({
    client_name: 'Claude Code (agentbox)',
    redirect_uris: [redirect],
    token_endpoint_auth_method: 'none',
  });
  expect(r.status).toBe(201);
  return r.body.client_id as string;
}

const authorizeParams = (clientId: string, extra: Record<string, string> = {}) => ({
  response_type: 'code',
  client_id: clientId,
  redirect_uri: REDIRECT,
  code_challenge: CHALLENGE,
  code_challenge_method: 'S256',
  state: 'st',
  scope: 'read boxes:write',
  resource: 'http://127.0.0.1:8787/api/mcp',
  ...extra,
});

function codeFor(
  clientId: string,
  userId: string | null = 'u-a',
  scopes = ['read', 'boxes:write'],
) {
  const check = grants.checkAuthorize(authorizeParams(clientId));
  if (!check.ok) throw new Error(check.description);
  const to = new URL(
    grants.approve(check.request, scopes, { userId, organizationId: 'org_default', teamId: null }),
  );
  expect(to.searchParams.get('state')).toBe('st');
  return to.searchParams.get('code')!;
}

function exchange(clientId: string, code: string, verifier = VERIFIER) {
  return grants.token({
    grant_type: 'authorization_code',
    code,
    code_verifier: verifier,
    client_id: clientId,
    redirect_uri: REDIRECT,
    resource: 'http://127.0.0.1:8787/api/mcp',
  });
}

describe('the grant lifecycle', () => {
  it('a code becomes tokens once, with PKCE; the access token acts with the role', () => {
    const client = register();
    const code = codeFor(client);
    expect(exchange(client, code, 'w'.repeat(43)).status).toBe(400);
    // A failed attempt spends the code too.
    expect(exchange(client, code).status).toBe(400);
    const code2 = codeFor(client);
    const ok = exchange(client, code2);
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ token_type: 'Bearer', scope: 'read boxes:write' });
    expect(exchange(client, code2).body.error).toBe('invalid_grant');
    const v = grants.verifyAccess(ok.body.access_token as string);
    expect(v?.role).toBe('member');
    expect(v?.grant.userId).toBe('u-a');
    expect(grants.list()[0]).toMatchObject({ clientName: 'Claude Code (agentbox)' });
  });

  it('refuses a request the client did not register, and sends other errors back to it', () => {
    const client = register();
    const bad = grants.checkAuthorize(
      authorizeParams(client, { redirect_uri: 'http://localhost:1/other' }),
    );
    expect(bad).toMatchObject({ ok: false });
    expect((bad as { redirectTo?: string }).redirectTo).toBeUndefined();
    const plain = grants.checkAuthorize(
      authorizeParams(client, { code_challenge_method: 'plain' }),
    );
    expect((plain as { redirectTo?: string }).redirectTo).toContain('error=invalid_request');
    expect(grants.checkAuthorize(authorizeParams('mcpc_nope'))).toMatchObject({
      error: 'invalid_client',
    });
  });

  it('a code expires after a minute', () => {
    const client = register();
    const code = codeFor(client);
    t += 61_000;
    expect(exchange(client, code).body.error).toBe('invalid_grant');
  });

  it('refresh rotates; a retry within a minute gets the same pair, a later reuse revokes the grant', () => {
    const client = register();
    const first = exchange(client, codeFor(client)).body;
    const refresh = (token: unknown) =>
      grants.token({
        grant_type: 'refresh_token',
        refresh_token: token as string,
        client_id: client,
      });
    const second = refresh(first.refresh_token);
    expect(second.status).toBe(200);
    // The access token it replaced still works until it expires (another process may hold it).
    expect(grants.verifyAccess(first.access_token as string)).not.toBeNull();
    expect(grants.verifyAccess(second.body.access_token as string)).not.toBeNull();
    // A retry, or a second process sharing the stored tokens: the same answer, no alarm.
    const replay = refresh(first.refresh_token);
    expect(replay.body).toEqual(second.body);
    t += 61_000;
    const reuse = refresh(first.refresh_token);
    expect(reuse.body.error).toBe('invalid_grant');
    expect(grants.verifyAccess(second.body.access_token as string)).toBeNull();
    expect(grants.list()[0]!.revokedAt).not.toBeNull();
  });

  it('an expired access token is refused and refreshes', () => {
    const client = register();
    const tokens = exchange(client, codeFor(client)).body;
    t += 60 * 60 * 1000 + 1;
    expect(grants.verifyAccess(tokens.access_token as string)).toBeNull();
    const again = grants.token({
      grant_type: 'refresh_token',
      refresh_token: tokens.refresh_token as string,
    });
    expect(grants.verifyAccess(again.body.access_token as string)).not.toBeNull();
  });

  it('a revoke ends both tokens at once', () => {
    const client = register();
    const tokens = exchange(client, codeFor(client)).body;
    const id = grants.list()[0]!.id;
    expect(grants.revoke(id)).toBe(true);
    expect(grants.verifyAccess(tokens.access_token as string)).toBeNull();
    expect(
      grants.token({ grant_type: 'refresh_token', refresh_token: tokens.refresh_token as string })
        .body.error,
    ).toBe('invalid_grant');
  });

  it('RFC 7009 revocation by either token', () => {
    const client = register();
    const tokens = exchange(client, codeFor(client)).body;
    grants.revokeToken(tokens.refresh_token as string);
    expect(grants.verifyAccess(tokens.access_token as string)).toBeNull();
  });

  it('a person removed from the organization loses the grant on the next call', () => {
    const client = register();
    const tokens = exchange(client, codeFor(client)).body;
    roles.delete('u-a');
    expect(grants.verifyAccess(tokens.access_token as string)).toBeNull();
    expect(
      grants.token({ grant_type: 'refresh_token', refresh_token: tokens.refresh_token as string })
        .body.error,
    ).toBe('invalid_grant');
  });

  it('a hub without users: the grant acts as its operator, and dies when the hub gets users', () => {
    const client = register();
    const tokens = exchange(client, codeFor(client, null)).body;
    expect(grants.verifyAccess(tokens.access_token as string)?.role).toBe('owner');
    operator = null;
    expect(grants.verifyAccess(tokens.access_token as string)).toBeNull();
    expect(
      grants.token({ grant_type: 'refresh_token', refresh_token: tokens.refresh_token as string })
        .body.error,
    ).toBe('invalid_grant');
  });

  it('never grants a scope nobody chose', () => {
    const client = register();
    const check = grants.checkAuthorize(authorizeParams(client, { scope: 'boxes:write' }));
    if (!check.ok) throw new Error(check.description);
    expect(() =>
      grants.approve(check.request, ['read'], {
        userId: 'u-a',
        organizationId: 'org_default',
        teamId: null,
      }),
    ).toThrow(/none of the chosen scopes/);
  });

  it('one live grant per client and person: approving again replaces it', () => {
    const client = register();
    const old = exchange(client, codeFor(client)).body;
    exchange(client, codeFor(client, 'u-a', ['read']));
    expect(grants.verifyAccess(old.access_token as string)).toBeNull();
    const live = grants.list().filter((g) => !g.revokedAt);
    expect(live).toHaveLength(1);
    expect(live[0]!.scopes).toEqual(['read']);
  });

  it('drops registrations that never got a grant after a day', () => {
    const unused = register();
    const used = register();
    exchange(used, codeFor(used));
    t += 25 * 60 * 60 * 1000;
    grants.sweep();
    expect(grants.client(unused)).toBeNull();
    expect(grants.client(used)).not.toBeNull();
    // A revoked client's grant is swept after 30 days; its registration stays, so it can sign in again.
    grants.revoke(grants.list()[0]!.id);
    t += 31 * 24 * 60 * 60 * 1000;
    grants.sweep();
    expect(grants.list()).toHaveLength(0);
    expect(grants.client(used)).not.toBeNull();
  });

  it('refuses a confidential client and a bad redirect at registration', () => {
    expect(
      grants.register({
        redirect_uris: [REDIRECT],
        token_endpoint_auth_method: 'client_secret_basic',
      }).status,
    ).toBe(400);
    expect(grants.register({ redirect_uris: ['http://evil.example/cb'] }).body.error).toBe(
      'invalid_redirect_uri',
    );
  });
});

describe('the gate', () => {
  const base: GateInput = {
    mode: 'password',
    surface: 'api',
    publicPath: false,
    bearerApiKeyOk: false,
    hubTokenOk: false,
    hubTokenFromQuery: false,
    evidence: { kind: 'absent' },
    probe: 'skipped',
    now: 0,
  };

  it('lets a stamped grant in on both profiles, as its own actor and a bearer', () => {
    for (const mode of ['password', 'token', 'off'] as const) {
      const i = { ...base, mode, mcpGrantId: 'mcpg_1' };
      expect(gateOutcome(i)).toEqual({ kind: 'allow' });
      expect(gateActor(i)).toBe('mcp:mcpg_1');
      expect(gateCredential(i)).toBe('bearer');
    }
    expect(gateOutcome({ ...base, mode: 'token' })).toEqual({ kind: 'api-401' });
  });

  it('the grant decides the organization, person and role', () => {
    const scope = gateScope({
      actor: 'mcp:mcpg_1',
      mcpGrant: { organizationId: 'org_x', teamId: null, userId: 'u-a', role: 'member' },
    });
    expect(scope).toEqual({ organizationId: 'org_x', teamId: null, role: 'member', userId: 'u-a' });
    expect(parseActor('mcp:mcpg_1')).toEqual({ kind: 'mcp-client', grantId: 'mcpg_1' });
  });
});

describe('scopes in the MCP server', () => {
  const server = createMcpServer({ name: 't', version: '0', toolSets: [() => boxesMcpTools()] });
  const scope = (grantScopes?: string[]): McpHubScope => ({
    kind: 'hub',
    origin: { boxId: null, boxName: 'hub' },
    approve: async () => false,
    redact: async (b) => b,
    ...(grantScopes ? { grantScopes } : {}),
  });
  const names = async (s: McpHubScope) =>
    (
      (await server.handle({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, s)) as {
        result: { tools: Array<{ name: string }> };
      }
    ).result.tools.map((x) => x.name);

  it('a read-only client sees no write tool and is told which scope a write needs', async () => {
    const read = await names(scope(['read']));
    expect(read).toContain('boxes_list');
    expect(read).not.toContain('box_create');
    expect(read).not.toContain('box_stop');
    const reply = (await server.handle(
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'box_create', arguments: {} },
      },
      scope(['read']),
    )) as { error: { message: string } };
    expect(reply.error.message).toMatch(/needs the boxes:write scope/);
  });

  it('a hub credential (no grant) sees every tool', async () => {
    expect(await names(scope())).toContain('box_create');
    expect(await names(scope(['read', 'boxes:write']))).toContain('box_create');
  });
});

describe('who lists, approves and revokes', () => {
  afterEach(() => {
    globalThis.__AGENTBOX_HUB_MCP_GRANTS = undefined;
  });

  function ctx(
    kind: 'session' | 'api-key' | 'hub-token',
    role: MemberRole,
    userId: string | null,
  ): HubRpcContext {
    return {
      actor: { kind } as HubRpcContext['actor'],
      organizationId: 'org_default',
      teamId: null,
      role,
      userId,
      tenant: { organizationId: 'org_default', teamId: null },
      adminToken: false,
      headers: new Headers({ host: '127.0.0.1:8787' }),
    };
  }

  it('approves as the signed-in person; never the API key', async () => {
    globalThis.__AGENTBOX_HUB_MCP_GRANTS = grants;
    const client = register();
    const params = authorizeParams(client);
    const view = await call(mcpClientsRouter.authorizeView, params, {
      context: ctx('session', 'member', 'u-a'),
    });
    expect(view).toMatchObject({
      ok: true,
      clientName: 'Claude Code (agentbox)',
      redirectLoopback: true,
      scopes: ['read', 'boxes:write'],
    });
    await expect(
      call(
        mcpClientsRouter.authorize,
        { ...params, approve: true },
        { context: ctx('api-key', 'owner', null) },
      ),
    ).rejects.toMatchObject({ code: 'forbidden' });
    const { redirectTo } = await call(
      mcpClientsRouter.authorize,
      { ...params, approve: true, scopes: ['read'] },
      { context: ctx('session', 'member', 'u-a') },
    );
    const code = new URL(redirectTo).searchParams.get('code')!;
    expect(exchange(client, code).body.scope).toBe('read');
    const denied = await call(
      mcpClientsRouter.authorize,
      { ...params, approve: false },
      { context: ctx('hub-token', 'owner', null) },
    );
    expect(denied.redirectTo).toContain('error=access_denied');
  });

  it('a member sees and revokes their own; an owner anyone’s', async () => {
    globalThis.__AGENTBOX_HUB_MCP_GRANTS = grants;
    const client = register();
    exchange(client, codeFor(client, 'u-a'));
    const other = register();
    exchange(other, codeFor(other, 'u-b'));
    const mine = await call(mcpClientsRouter.list, undefined, {
      context: ctx('session', 'member', 'u-a'),
    });
    expect(mine.grants.map((g) => g.userId)).toEqual(['u-a']);
    expect(mine.grants[0]!.user).toEqual({ id: 'u-a', name: 'Ada' });
    const theirs = grants.list().find((g) => g.userId === 'u-b')!;
    await expect(
      call(
        mcpClientsRouter.revoke,
        { id: theirs.id },
        { context: ctx('session', 'member', 'u-a') },
      ),
    ).rejects.toMatchObject({ code: 'not_found' });
    const all = await call(mcpClientsRouter.list, undefined, {
      context: ctx('session', 'owner', 'u-o'),
    });
    expect(all.grants).toHaveLength(2);
    await call(
      mcpClientsRouter.revoke,
      { id: theirs.id },
      { context: ctx('session', 'owner', 'u-o') },
    );
    expect(grants.get(theirs.id)!.revokedAt).not.toBeNull();
  });
});
