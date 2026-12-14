// The MCP clients procedures: the grants people gave MCP clients over OAuth,
// and the consent screen's check and answer. Served at /api/v1/mcp-clients/*
// and /api/rpc/mcpClients/* (lib/orpc-handlers.ts). The OAuth protocol
// endpoints live in app/(mcp-clients)/api/oauth/.
import { apiError, type McpClientGrant } from '@agentbox/hub-api';
import { userNames } from '@/app/(iam)/lib/people';
import { hub, memberProcedure, type HubRpcContext } from '@/lib/orpc';
import type { McpGrantRecord, McpGrantService } from './grants';
import { hubOrigin, isLoopbackHost, MCP_RESOURCE_PATH, redirectHost } from './oauth';

const withGrants = hub.middleware(async ({ next }) => {
  const grants = globalThis.__AGENTBOX_HUB_MCP_GRANTS;
  if (!grants) {
    throw apiError('backend_unavailable', 'MCP client sign-in is not running on this hub');
  }
  return next({ context: { grants } });
});

/**
 * Only a person at the hub's own pages approves a client: a signed-in user, or
 * the hub cookie on a hub without users (auth off counts as its operator).
 * Never the API key, a device or another MCP client: a credential that can
 * mint more credentials would outlive its own revocation.
 */
const approver = hub.middleware(async ({ context, next }) => {
  const kind = context.actor.kind;
  if (kind === 'session' && context.userId) return next();
  if (kind === 'hub-token' || kind === 'open') return next();
  throw apiError('forbidden', 'only a person signed in to the hub can approve an MCP client');
});

type Ctx = HubRpcContext & { grants: McpGrantService };

/** Whose grants the caller sees: an owner every one in the organization, anyone else their own. */
function visible(context: HubRpcContext, g: McpGrantRecord): boolean {
  if (g.organizationId !== context.organizationId) return false;
  if (context.role === 'owner') return true;
  return context.userId !== null && g.userId === context.userId;
}

const iso = (ms: number | null): string | null => (ms === null ? null : new Date(ms).toISOString());

function grantJson(
  g: McpGrantRecord & { clientName: string },
  names: Map<string, string>,
): McpClientGrant {
  const name = g.userId ? names.get(g.userId) : undefined;
  return {
    id: g.id,
    clientId: g.clientId,
    clientName: g.clientName,
    redirectHost: redirectHost(g.redirectUri),
    scopes: g.scopes,
    createdAt: new Date(g.createdAt).toISOString(),
    lastUsedAt: iso(g.lastUsedAt),
    revokedAt: iso(g.revokedAt),
    userId: g.userId,
    ...(g.userId && name ? { user: { id: g.userId, name } } : {}),
  };
}

const origin = (context: HubRpcContext): string => {
  // The procedures see headers, not the request URL: the host header is the origin's host.
  const host =
    context.headers.get('x-forwarded-host') ?? context.headers.get('host') ?? 'localhost';
  return hubOrigin(
    { url: `http://${host}/`, headers: context.headers },
    process.env.BETTER_AUTH_URL,
  );
};

export const mcpClientsRouter = hub.mcpClients.router({
  list: memberProcedure.mcpClients.list.use(withGrants).handler(async ({ context }) => {
    const rows = (context as Ctx).grants.list().filter((g) => visible(context, g));
    const names = await userNames(rows.map((r) => r.userId ?? '')).catch(
      () => new Map<string, string>(),
    );
    return { grants: rows.map((r) => grantJson(r, names)) };
  }),

  revoke: memberProcedure.mcpClients.revoke.use(withGrants).handler(async ({ context, input }) => {
    const { grants } = context as Ctx;
    const g = grants.get(input.id);
    // Someone else's grant does not exist for a member.
    if (!g || !visible(context, g)) throw apiError('not_found', `no MCP client grant ${input.id}`);
    grants.revoke(g.id);
    return { ok: true as const };
  }),

  authorizeView: memberProcedure.mcpClients.authorizeView
    .use(withGrants)
    .use(approver)
    .handler(async ({ context, input }) => {
      const check = (context as Ctx).grants.checkAuthorize(input);
      if (!check.ok) {
        return {
          ok: false as const,
          error: check.error,
          description: check.description,
          ...(check.redirectTo ? { redirectTo: check.redirectTo } : {}),
        };
      }
      const host = redirectHost(check.request.redirectUri);
      let loopback = false;
      try {
        loopback = isLoopbackHost(new URL(check.request.redirectUri).hostname);
      } catch {
        loopback = false;
      }
      return {
        ok: true as const,
        clientName: check.client.clientName,
        redirectUri: check.request.redirectUri,
        redirectHost: host,
        redirectLoopback: loopback,
        scopes: check.request.scopes,
        mcpUrl: `${origin(context)}${MCP_RESOURCE_PATH}`,
      };
    }),

  authorize: memberProcedure.mcpClients.authorize
    .use(withGrants)
    .use(approver)
    .handler(async ({ context, input }) => {
      const { grants } = context as Ctx;
      const { approve, scopes: chosen, ...request } = input;
      const check = grants.checkAuthorize(request);
      if (!check.ok) {
        if (check.redirectTo) return { redirectTo: check.redirectTo };
        throw apiError('invalid_request', check.description);
      }
      if (!approve) return { redirectTo: grants.deny(check.request) };
      const scopes = (chosen ?? check.request.scopes).filter((s) =>
        check.request.scopes.includes(s),
      );
      if (scopes.length === 0) {
        throw apiError('invalid_request', 'choose at least one of the scopes the client asked for');
      }
      const redirectTo = grants.approve(check.request, scopes, {
        userId: context.actor.kind === 'session' ? context.userId : null,
        organizationId: context.organizationId,
        teamId: context.teamId,
      });
      return { redirectTo };
    }),
});
