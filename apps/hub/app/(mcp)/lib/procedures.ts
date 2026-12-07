// The MCP procedures: the hub's library of MCP servers (docs/mcp-servers-plan.md),
// served at /api/v1/mcp/* and /api/rpc/mcp/*. The library lives in custody
// (`mcp/`), hub-wide like skills: nothing here reads `context.tenant`. No route
// ever answers a secret value; the only reader of values is the relay's
// `mcp.env`, which hands one server's env to one box process.
import { ORPCError } from '@orpc/server';
import { apiError } from '@agentbox/hub-api';
import {
  deleteMcpServer,
  listMcpServers as listLibrary,
  type McpServerDef,
  type McpServerRecord,
  McpLibraryError,
  patchMcpServer,
  putMcpServer,
  readMcpServer,
  seedMcpLibrary,
  setMcpSecrets,
  type McpLibraryStore,
} from '@agentbox/core';
import { hub } from '@/lib/orpc';
import { isRoleHigherOrEqual } from '@/lib/permissions';
import { CUSTODY_UNAVAILABLE } from '@/lib/envelope';
import { mcpStatus, testServer } from './live';
import type { McpAuthState } from './oauth-flows';
import { pcHostIdProblem, withPcHosts, type McpPcHostDeps } from './pc-hosts';
import { needsAuthReason } from './upstream-hub';

const PROXY_UNAVAILABLE = 'the MCP proxy is not running on this hub';

async function mcpCall<T>(fallback: string, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof ORPCError) throw err;
    if (err instanceof McpLibraryError) throw apiError(err.code, err.message);
    // By name: the proxy (server.ts) and these routes load separate module copies.
    if (err instanceof Error && err.name === 'McpOAuthError') {
      throw apiError('invalid_request', err.message);
    }
    if (needsAuthReason(err)) throw apiError('conflict', (err as Error).message);
    throw apiError('internal', `${fallback}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** The custody store the library lives in; 503 on a hub without custody. */
const withStore = hub.middleware(async ({ next }) => {
  const store: McpLibraryStore | null | undefined = globalThis.__AGENTBOX_HUB_CUSTODY;
  if (!store) throw apiError('backend_unavailable', CUSTODY_UNAVAILABLE);
  return next({ context: { store } });
});

/** The hub's upstream proxy and its OAuth flows (set by server.ts). */
const withProxy = hub.middleware(async ({ next }) => {
  const store: McpLibraryStore | null | undefined = globalThis.__AGENTBOX_HUB_CUSTODY;
  if (!store) throw apiError('backend_unavailable', CUSTODY_UNAVAILABLE);
  const live = globalThis.__AGENTBOX_HUB_MCP_PROXY;
  if (!live) throw apiError('backend_unavailable', PROXY_UNAVAILABLE);
  return next({ context: { store, live } });
});

async function requireServer(store: McpLibraryStore, name: string): Promise<McpServerDef> {
  const rec = await readMcpServer(store, name);
  if (!rec) throw apiError('not_found', `no MCP server '${name}'`);
  return rec.def;
}

/** The record with its hub login state, when the proxy runs. */
async function withAuth(rec: McpServerRecord): Promise<McpServerRecord & { auth?: McpAuthState }> {
  const live = globalThis.__AGENTBOX_HUB_MCP_PROXY;
  if (!live || rec.def.placement !== 'hub') return rec;
  try {
    return { ...rec, auth: await live.oauth.authState(rec.def) };
  } catch {
    return rec;
  }
}

/** The machines a `pc` server may name: the skills page's list (devices + this hub's machine). */
const pcHosts: McpPcHostDeps = {
  async machines() {
    const backend = globalThis.__AGENTBOX_HUB_BACKEND;
    if (!backend) return null;
    return (await backend.skillMachines()).machines;
  },
};

async function refusePcHostId(value: unknown): Promise<void> {
  const problem = await pcHostIdProblem(value, pcHosts);
  if (problem) throw apiError('invalid_request', problem);
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

const m = hub.mcp;

export const mcpRouter = m.router({
  list: m.list.use(withStore).handler(({ context }) =>
    mcpCall('MCP library read failed', async () => {
      const listing = await listLibrary(context.store);
      const servers = await Promise.all(listing.servers.map(withAuth));
      return { ...listing, servers: await withPcHosts(servers, pcHosts) };
    }),
  ),

  get: m.get.use(withStore).handler(({ context, input }) =>
    mcpCall('MCP server read failed', async () => {
      const rec = await readMcpServer(context.store, input.name);
      if (!rec) throw apiError('not_found', `no MCP server '${input.name}'`);
      const [withHost] = await withPcHosts([await withAuth(rec)], pcHosts);
      return withHost!;
    }),
  ),

  put: m.put.use(withStore).handler(({ context, input }) => {
    // An empty or unparseable body reaches the handler as undefined, a JSON null as null.
    if (!isPlainObject(input.body)) throw apiError('invalid_request', 'body must be a JSON object');
    const { secrets, ...def } = input.body;
    return mcpCall('MCP server write failed', async () => {
      await refusePcHostId(def.pcHostId);
      return putMcpServer(context.store, def, {
        name: input.params.name,
        ...(secrets ? { secrets } : {}),
      });
    });
  }),

  patch: m.patch.use(withStore).handler(({ context, input }) => {
    if (!isPlainObject(input.body)) throw apiError('invalid_request', 'body must be a JSON object');
    const body = input.body;
    return mcpCall('MCP server write failed', async () => {
      await refusePcHostId(body.pcHostId);
      return patchMcpServer(context.store, input.params.name, body);
    });
  }),

  remove: m.remove.use(withStore).handler(({ context, input }) =>
    mcpCall('MCP server delete failed', async () => {
      if (!(await deleteMcpServer(context.store, input.name))) {
        throw apiError('not_found', `no MCP server '${input.name}'`);
      }
      globalThis.__AGENTBOX_HUB_MCP_PROXY?.proxy.closeServer(input.name);
      return { ok: true as const, name: input.name };
    }),
  ),

  seed: m.seed.use(withStore).handler(({ context, input }) =>
    mcpCall('MCP seed failed', () =>
      seedMcpLibrary(
        context.store,
        input.servers.map((entry) => {
          const { secrets, ...def } = entry;
          return { def, ...(secrets ? { secrets } : {}) };
        }),
      ),
    ),
  ),

  putSecrets: m.putSecrets.use(withStore).handler(({ context, input }) =>
    mcpCall('MCP secrets write failed', async () => {
      if (!isPlainObject(input.body)) {
        throw apiError('invalid_request', 'body must be a JSON object {KEY: value | null}');
      }
      const rec = await setMcpSecrets(context.store, input.params.name, input.body);
      return { name: rec.def.name, version: rec.def.version, secrets: rec.secrets };
    }),
  ),

  test: m.test
    .use(withProxy)
    .handler(({ context, input }) =>
      mcpCall('MCP server test failed', async () =>
        testServer(context.live, await requireServer(context.store, input.name)),
      ),
    ),

  tools: m.tools.use(withProxy).handler(({ context, input }) =>
    mcpCall('MCP tools read failed', async () => {
      const def = await requireServer(context.store, input.name);
      if (def.placement !== 'hub') {
        throw apiError(
          'conflict',
          `MCP server '${def.name}' is in ${def.placement} placement: only hub servers are listed live in this release`,
        );
      }
      // A live listing opens a session with the hub's login (and may refresh
      // it), so only an admin asks for one; members read the last list.
      const admin = isRoleHigherOrEqual(context.role, 'admin');
      const live = input.live === '1' || input.live === 'true';
      if (live && !admin) {
        throw apiError('forbidden', 'a live tool listing needs the admin role');
      }
      const cached = context.live.proxy.cachedTools(def);
      if (cached && !live) return { name: def.name, ...cached };
      if (!admin) {
        throw apiError(
          'conflict',
          `no tool list of MCP server '${def.name}' yet: an admin loads one (Test, or this route with live=1)`,
        );
      }
      try {
        const { tools } = await context.live.proxy.test(def, AbortSignal.timeout(60_000));
        return { name: def.name, fetchedAt: new Date().toISOString(), tools };
      } catch (err) {
        const text = context.live.proxy.scrub(
          def.name,
          err instanceof Error ? err.message : String(err),
        );
        throw apiError(needsAuthReason(err) ? 'conflict' : 'internal', text);
      }
    }),
  ),

  calls: m.calls.use(withProxy).handler(({ context, input }) => ({
    calls: context.live.proxy.callsOf(input.name, input.limit ?? 50, context.organizationId),
  })),

  oauthStart: m.oauthStart
    .use(withProxy)
    .handler(({ context, input }) =>
      mcpCall('MCP login failed to start', async () =>
        context.live.oauth.start(await requireServer(context.store, input.name)),
      ),
    ),

  oauthFinish: m.oauthFinish.use(withProxy).handler(({ context, input }) =>
    mcpCall('MCP login failed', async () => {
      const body = input.body;
      let state = body.state;
      let code = body.code;
      let error: string | undefined;
      let iss: string | undefined;
      if (body.callbackUrl) {
        let u: URL;
        try {
          u = new URL(body.callbackUrl);
        } catch {
          throw apiError('invalid_request', 'callbackUrl is not a URL');
        }
        state = u.searchParams.get('state') ?? undefined;
        code = u.searchParams.get('code') ?? undefined;
        error = u.searchParams.get('error') ?? undefined;
        iss = u.searchParams.get('iss') ?? undefined;
      }
      if (!state) throw apiError('invalid_request', 'state (or callbackUrl) is required');
      const done = await context.live.oauth.finish({
        state,
        ...(code ? { code } : {}),
        ...(error ? { error } : {}),
        ...(iss !== undefined ? { iss } : {}),
        name: input.params.name,
      });
      context.live.proxy.closeServer(done.name);
      return { ok: true as const, name: done.name };
    }),
  ),

  oauthFlow: m.oauthFlow.use(withProxy).handler(({ context, input }) => {
    const flow = context.live.oauth.status(input.state);
    if (!flow) throw apiError('not_found', 'no such login (it finished long ago or never started)');
    return flow;
  }),

  oauthLogout: m.oauthLogout.use(withProxy).handler(({ context, input }) =>
    mcpCall('MCP logout failed', async () => {
      await requireServer(context.store, input.name);
      await context.live.oauth.logout(input.name);
      context.live.proxy.closeServer(input.name);
      return { ok: true as const, name: input.name };
    }),
  ),

  status: m.status
    .use(withProxy)
    .handler(({ context }) =>
      mcpCall('MCP status failed', () => mcpStatus(context.store, context.live)),
    ),
});
