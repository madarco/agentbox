// The MCP procedures: the hub's library of MCP servers (docs/mcp-servers-plan.md),
// served at /api/v1/mcp/* and /api/rpc/mcp/*. The library lives in custody
// (`mcp/`), hub-wide like skills: nothing here reads `context.tenant`. No route
// ever answers a secret value; the only reader of values is the relay's
// `mcp.env`, which hands one server's env to one box process.
import { ORPCError } from '@orpc/server';
import { apiError } from '@agentbox/hub-api';
import {
  deleteMcpServer,
  listMcpServers,
  McpLibraryError,
  patchMcpServer,
  putMcpServer,
  readMcpServer,
  setMcpSecrets,
  type McpLibraryStore,
} from '@agentbox/core';
import { hub } from '@/lib/orpc';
import { CUSTODY_UNAVAILABLE } from '@/lib/envelope';

async function mcpCall<T>(fallback: string, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof ORPCError) throw err;
    if (err instanceof McpLibraryError) throw apiError(err.code, err.message);
    throw apiError('internal', `${fallback}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** The custody store the library lives in; 503 on a hub without custody. */
const withStore = hub.middleware(async ({ next }) => {
  const store: McpLibraryStore | null | undefined = globalThis.__AGENTBOX_HUB_CUSTODY;
  if (!store) throw apiError('backend_unavailable', CUSTODY_UNAVAILABLE);
  return next({ context: { store } });
});

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

const m = hub.mcp;

export const mcpRouter = m.router({
  list: m.list
    .use(withStore)
    .handler(({ context }) =>
      mcpCall('MCP library read failed', () => listMcpServers(context.store)),
    ),

  get: m.get.use(withStore).handler(({ context, input }) =>
    mcpCall('MCP server read failed', async () => {
      const rec = await readMcpServer(context.store, input.name);
      if (!rec) throw apiError('not_found', `no MCP server '${input.name}'`);
      return rec;
    }),
  ),

  put: m.put.use(withStore).handler(({ context, input }) => {
    // An empty or unparseable body reaches the handler as undefined, a JSON null as null.
    if (!isPlainObject(input.body)) throw apiError('invalid_request', 'body must be a JSON object');
    const { secrets, ...def } = input.body;
    return mcpCall('MCP server write failed', () =>
      putMcpServer(context.store, def, {
        name: input.params.name,
        ...(secrets ? { secrets } : {}),
      }),
    );
  }),

  patch: m.patch.use(withStore).handler(({ context, input }) => {
    if (!isPlainObject(input.body)) throw apiError('invalid_request', 'body must be a JSON object');
    return mcpCall('MCP server write failed', () =>
      patchMcpServer(context.store, input.params.name, input.body),
    );
  }),

  remove: m.remove.use(withStore).handler(({ context, input }) =>
    mcpCall('MCP server delete failed', async () => {
      if (!(await deleteMcpServer(context.store, input.name))) {
        throw apiError('not_found', `no MCP server '${input.name}'`);
      }
      return { ok: true as const, name: input.name };
    }),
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
});
