/**
 * Routes `mcp.message {server}` for a library server by its placement
 * (docs/mcp-servers-plan.md, "Phase 2 implementation notes"). The relay checks
 * that the server exists, is enabled and is bound to the calling box, then
 * hands the message to the placement's handler: `hub` to the hub's upstream
 * client, `pc` to the PC (Phase 3). A `box` server runs in the box and never
 * comes here.
 */
import {
  hasWorkspaceBindings,
  mcpForwardTimeoutMs,
  readBindings,
  readMcpServer,
  resolveBindings,
  type McpBoxScope,
  type McpLibraryStore,
  type McpPlacement,
  type McpProxyHandler,
  type McpServerDef,
} from '@agentbox/core';
import type { BoxSkillContext } from './skills-rpc.js';

/** What the router needs; built per box by server.ts. */
export interface McpRouteDeps {
  /** The custody store the library lives in; null on a relay without custody. */
  library: McpLibraryStore | null;
  /** The box's binding context (the same one `skills.get` resolves with). */
  context: BoxSkillContext;
  /** One handler per proxied placement; absent = not served by this relay. */
  handlers: Partial<Record<Exclude<McpPlacement, 'box'>, McpProxyHandler>>;
}

export type McpResolution =
  | { ok: true; def: McpServerDef }
  | { ok: false; reason: 'no-library' | 'unknown' | 'disabled' | 'unbound' };

/**
 * One library server as this box may reach it. Bindings only for now: the
 * box's create-flag selection (`--mcp`, `--skip-mcp`, `--no-mcp`) joins when
 * Phase 1 records it on the registration and serves the resolved set as
 * `mcp.servers`; that resolver then replaces this one.
 */
export async function resolveBoxMcpServer(
  library: McpLibraryStore | null,
  name: string,
  ctx: BoxSkillContext,
): Promise<McpResolution> {
  if (!library) return { ok: false, reason: 'no-library' };
  const rec = await readMcpServer(library, name);
  if (!rec) return { ok: false, reason: 'unknown' };
  if (rec.def.enabled === false) return { ok: false, reason: 'disabled' };
  const doc = await readBindings(library, { kind: 'mcp' });
  const workspaceId =
    ctx.workspaceId && hasWorkspaceBindings(doc) ? await ctx.workspaceId() : undefined;
  const [decision] = resolveBindings([name], doc, {
    ...(ctx.boxId ? { boxId: ctx.boxId } : {}),
    ...(ctx.projectKey ? { projectKey: ctx.projectKey } : {}),
    ...(workspaceId ? { workspaceId } : {}),
  });
  if (!decision?.included) return { ok: false, reason: 'unbound' };
  return { ok: true, def: rec.def };
}

const REFUSAL: Record<Exclude<McpResolution, { ok: true }>['reason'], string> = {
  'no-library': 'this relay has no MCP library',
  unknown: 'is not in the MCP library',
  disabled: 'is turned off in the MCP library',
  unbound: 'is not bound to this box',
};

/** JSON-RPC error codes the router answers with. */
export const MCP_ROUTE_NOT_FOUND = -32601;
/** Implementation-defined server error: the proxied server did not answer in time. */
export const MCP_ROUTE_TIMEOUT = -32001;

export class McpRouteError extends Error {
  constructor(
    readonly code: number,
    message: string,
  ) {
    super(message);
    this.name = 'McpRouteError';
  }
}

/**
 * Resolve, dispatch and time-box one message for a library server. Throws
 * {@link McpRouteError} with the JSON-RPC code to answer; any other throw is a
 * handler failure the caller reports as `-32603`.
 */
export async function routeMcpMessage(
  deps: McpRouteDeps,
  scope: () => Promise<McpBoxScope>,
  name: string,
  message: unknown,
): Promise<unknown> {
  const found = await resolveBoxMcpServer(deps.library, name, deps.context);
  if (!found.ok) {
    throw new McpRouteError(
      MCP_ROUTE_NOT_FOUND,
      found.reason === 'no-library'
        ? `MCP server '${name}': ${REFUSAL['no-library']}`
        : `MCP server '${name}' ${REFUSAL[found.reason]}`,
    );
  }
  const def = found.def;
  if (def.placement === 'box') {
    throw new McpRouteError(
      MCP_ROUTE_NOT_FOUND,
      `MCP server '${name}' runs in the box (box placement), not through the relay: use \`agentbox-ctl mcp run ${name}\``,
    );
  }
  const handler = deps.handlers[def.placement];
  if (!handler) {
    throw new McpRouteError(
      MCP_ROUTE_NOT_FOUND,
      def.placement === 'pc'
        ? `MCP server '${name}' runs on a PC (pc placement), which this release cannot reach yet`
        : `MCP server '${name}' needs the hub (hub placement), and this relay has none`,
    );
  }
  const timeoutMs = mcpForwardTimeoutMs(def);
  const ctrl = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const timedOut = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      // Reject before aborting: an abort listener may settle the handler first.
      reject(
        new McpRouteError(
          MCP_ROUTE_TIMEOUT,
          `MCP server '${name}' did not answer within ${String(Math.round(timeoutMs / 1000))} s (its timeoutMs)`,
        ),
      );
      ctrl.abort();
    }, timeoutMs);
  });
  try {
    return await Promise.race([
      handler(await scope(), def, message, { signal: ctrl.signal }),
      timedOut,
    ]);
  } finally {
    clearTimeout(timer);
  }
}
