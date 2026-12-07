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
  markMcpServerEdited,
  patchMcpServer,
  putMcpServer,
  mcpServerNameProblem,
  readMcpServer,
  seedMcpLibrary,
  setMcpSecrets,
  type McpLibraryStore,
} from '@agentbox/core';
import { hub } from '@/lib/orpc';
import { isRoleHigherOrEqual } from '@/lib/permissions';
import { CUSTODY_UNAVAILABLE } from '@/lib/envelope';
import { readState } from '@/lib/api-state';
import { mcpStatus, testServer } from './live';
import type { McpAuthState } from './oauth-flows';
import { pcHostIdProblem, withPcHosts, type McpPcHostDeps } from './pc-hosts';
import { needsAuthReason } from './upstream-hub';
import { isMcpInstallTarget, type McpInstallTarget } from '@agentbox/sandbox-core';
import { skillMachineActAllowed, skillMachineCompareAllowed } from '@/app/(skills)/lib/http';
import {
  answerMcpRequest,
  listMcpRequests,
  reopenMcpRequestsFor,
  reportMcpRequests,
} from './requests';
import { mayAnswerFor } from './request-access';

const PROXY_UNAVAILABLE = 'the MCP proxy is not running on this hub';

async function mcpCall<T>(fallback: string, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof ORPCError) throw err;
    if (err instanceof McpLibraryError) throw apiError(err.code, err.message);
    if (err instanceof Error && err.name === 'McpRequestError') {
      const code = (
        err as Error & {
          code: 'invalid_request' | 'forbidden' | 'not_found' | 'conflict';
        }
      ).code;
      throw apiError(code, err.message);
    }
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

/** The machine side of the page (compare, pull, send); 503 before the relay runs. */
const withMachines = hub.middleware(async ({ next }) => {
  const machines = globalThis.__AGENTBOX_HUB_MCP_PC;
  if (!machines) throw apiError('backend_unavailable', 'the hub relay is not running yet');
  return next({ context: { machines } });
});

/** Pull and send act on a PC: the owner only, never a device token (as for skills). */
const machineAct = hub.middleware(async ({ context, next }) => {
  if (!skillMachineActAllowed(context, context.headers)) {
    throw apiError(
      'forbidden',
      'moving MCP servers to and from a machine needs the owner session or the admin token (a device token is refused)',
    );
  }
  return next();
});

/** Compare: the owner, or that machine's own device token. */
const machineCompare = hub.middleware(async ({ context, next }, input: unknown) => {
  const id = (input as { id?: unknown } | undefined)?.id;
  if (!skillMachineCompareAllowed(context, context.headers, typeof id === 'string' ? id : '')) {
    throw apiError(
      'forbidden',
      "reading a machine's MCP servers needs the owner session, the admin token, or that machine's own device token",
    );
  }
  return next();
});

/** `names` as the routes take it: 1 to 100 valid server names. */
function serverNames(v: unknown): string[] {
  if (!Array.isArray(v) || v.length === 0 || v.length > 100) {
    throw apiError('invalid_request', 'body needs {names: string[]} (1 to 100 names)');
  }
  const names = [...new Set(v)];
  for (const n of names) {
    if (typeof n !== 'string' || mcpServerNameProblem(n)) {
      throw apiError('invalid_request', `'${String(n)}' is not an MCP server name`);
    }
  }
  return names as string[];
}

function installTargets(v: unknown): McpInstallTarget[] {
  if (!Array.isArray(v) || v.length === 0 || !v.every(isMcpInstallTarget)) {
    throw apiError(
      'invalid_request',
      'body needs {targets: ("claude" | "codex" | "opencode" | "mcp.json")[]}',
    );
  }
  return [...new Set(v)];
}

/**
 * A library edit of what a project server runs makes it the admin's: a later
 * project request can no longer replace it.
 */
const RUN_FIELDS = [
  'transport',
  'command',
  'args',
  'url',
  'env',
  'headers',
  'placement',
  'pcHostId',
];
function markEdited(def: Record<string, unknown>): Record<string, unknown> {
  const src = def.source as { kind?: unknown } | undefined;
  return src && src.kind === 'project' ? { ...def, source: { ...src, edited: true } } : def;
}

/** Re-park the approvals after a report or an answer; never fails the call. */
function syncRequestApprovals(): void {
  void globalThis.__AGENTBOX_HUB_MCP_PROXY?.requests.sync();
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
      return putMcpServer(context.store, markEdited(def), {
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
      const rec = await patchMcpServer(context.store, input.params.name, body);
      if (
        Object.keys(body).some((k) => RUN_FIELDS.includes(k)) &&
        rec.def.source.kind === 'project'
      ) {
        return markMcpServerEdited(context.store, rec.def.name);
      }
      return rec;
    });
  }),

  remove: m.remove.use(withStore).handler(({ context, input }) =>
    mcpCall('MCP server delete failed', async () => {
      if (!(await deleteMcpServer(context.store, input.name))) {
        throw apiError('not_found', `no MCP server '${input.name}'`);
      }
      globalThis.__AGENTBOX_HUB_MCP_PROXY?.proxy.closeServer(input.name);
      // Its project bindings went with it: the projects that asked are asked again.
      if ((await reopenMcpRequestsFor(context.store, input.name)) > 0) syncRequestApprovals();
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

  machineCompare: m.machineCompare
    .use(withStore)
    .use(withMachines)
    .use(machineCompare)
    .handler(({ context, input }) =>
      mcpCall('MCP comparison failed', () => context.machines.compare(input.id)),
    ),

  machinePull: m.machinePull
    .use(withStore)
    .use(withMachines)
    .use(machineAct)
    .handler(({ context, input }) => {
      const names = serverNames(input.names);
      return mcpCall('MCP pull failed', async () => ({
        results: await context.machines.pull(input.id, names),
      }));
    }),

  machineSend: m.machineSend
    .use(withStore)
    .use(withMachines)
    .use(machineAct)
    .handler(({ context, input }) => {
      const names = serverNames(input.names);
      const targets = installTargets(input.targets);
      return mcpCall('MCP send failed', async () => ({
        results: await context.machines.send(input.id, names, targets, {
          ...(input.overwrite === true ? { overwrite: true } : {}),
        }),
      }));
    }),

  status: m.status.use(withProxy).handler(({ context }) =>
    mcpCall('MCP status failed', () =>
      mcpStatus(context.store, context.live, context.organizationId, async () => {
        const backend = globalThis.__AGENTBOX_HUB_BACKEND;
        if (!backend) return [];
        // Running boxes only, as the caller's organization sees them: a paused
        // box is synced by the hub when it resumes, a stopped one at its start,
        // so neither needs a person.
        const { boxes } = await readState({ tenant: context.tenant });
        return backend.mcpBoxesBehind(
          boxes.filter((b) => b.status === 'running' || b.status === 'error').map((b) => b.id),
        );
      }),
    ),
  ),

  requestsReport: m.requestsReport.use(withStore).handler(({ context, input }) =>
    mcpCall('MCP request report failed', async () => {
      const res = await reportMcpRequests(context.store, {
        project: input.project,
        ...(input.label ? { label: input.label } : {}),
        ...(context.organizationId ? { organizationId: context.organizationId } : {}),
        requests: input.requests,
      });
      syncRequestApprovals();
      return res;
    }),
  ),

  requests: m.requests.use(withStore).handler(({ context, input }) =>
    mcpCall('MCP requests read failed', async () => ({
      requests: await listMcpRequests(context.store, {
        ...(input.state ? { state: input.state } : {}),
        ...(input.project ? { project: input.project } : {}),
        organizationId: context.organizationId,
      }),
    })),
  ),

  requestAnswer: m.requestAnswer.use(withStore).handler(({ context, input }) =>
    mcpCall('MCP request answer failed', async () => {
      const res = await answerMcpRequest(context.store, input.params.id, {
        approve: input.body.approve,
        ...(input.body.remember !== undefined ? { remember: input.body.remember } : {}),
        answeredBy: context.userId ?? null,
        organizationId: context.organizationId,
        mayAnswer: mayAnswerFor(context),
      });
      syncRequestApprovals();
      return { ...res, canSetSecrets: isRoleHigherOrEqual(context.role, 'admin') };
    }),
  ),
});
