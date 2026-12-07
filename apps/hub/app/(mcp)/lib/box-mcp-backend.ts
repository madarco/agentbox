// The box side of the MCP library (docs/mcp-servers-plan.md, Phase 5): what each
// box holds against what its bindings give it now (`Box.mcpServers`,
// `GET /boxes/{id}/mcp`, `mcp-status.boxes`) and the sync that brings a box
// level. A backend slice, because the box's set is resolved with the relay's own
// resolver (`resolveBoxMcp` over the box's registration), which the Next route
// chunks cannot import.
//
// The sync is `agentbox-ctl mcp sync` over `Provider.exec`, as the skills sync
// runs `agentbox-ctl skills sync`: docker exec on docker, the SDK or SSH on every
// cloud provider. The box then pulls over its own relay channel, which rewrites
// the served record. A box that is not running is never woken.
import {
  bindingsAt,
  listMcpServers,
  readBindings,
  type McpLibraryStore,
  type McpServerDef,
  type TenantFilter,
} from '@agentbox/core';
import type {
  BoxMcpServer,
  BoxMcpStateView,
  BoxMcpStatusView,
  BoxMcpSyncView,
} from '@agentbox/hub-api';
import { resolveBoxMcp, skillContextForRegistration, type BoxRegistration } from '@agentbox/relay';
import {
  BOX_MCP_RECORD_RE,
  behindNames,
  boxMcpRows,
  heldServers,
  parseServedRecord,
  type ServedRecord,
} from './box-mcp';

export const MCP_SYNC_TIMEOUT_MS = 120_000;

export interface BoxMcpBackend {
  /** Each box's held servers (`Box.mcpServers`), keyed by box id. */
  boxMcpServers(): Promise<Map<string, BoxMcpServer[]>>;
  /** `GET /boxes/{id}/mcp`. The caller has checked the box is the caller's organization's. */
  boxMcpStatus(boxId: string): Promise<BoxMcpStatusView>;
  /** `POST /boxes/{id}/mcp/sync`. Never throws. */
  syncMcpBox(boxId: string): Promise<BoxMcpSyncView>;
  /** `mcp-status.boxes`: live boxes of `filter`'s organization whose next sync changes them. */
  mcpBoxesBehind(filter: TenantFilter): Promise<{ boxId: string; behind: string[] }[]>;
}

export interface BoxMcpBackendDeps {
  store(): McpLibraryStore | null;
  /** The box's registration on this hub's relay (any organization). */
  registration(boxId: string): Promise<BoxRegistration | undefined>;
  /** Ids of every box this hub can reach. */
  boxIds(): Promise<string[]>;
  inOrganization(boxId: string, filter: TenantFilter): Promise<boolean>;
  probeState(boxId: string): Promise<string>;
  exec(
    boxId: string,
    argv: string[],
  ): Promise<{ exitCode: number | null; stdout: string; stderr: string }>;
  /** The box's newest proxied call per server (the hub's audit ring). */
  lastCalls(boxId: string): Map<string, NonNullable<BoxMcpStateView['lastCall']>>;
  log(line: string): void;
  timeoutMs?: number;
}

interface Library {
  seeded: boolean;
  byName: Map<string, McpServerDef>;
  /** What `resolveBoxMcp` would read itself; read once for many boxes. */
  preloaded: NonNullable<Parameters<typeof resolveBoxMcp>[3]>;
}

export function createBoxMcpBackend(deps: BoxMcpBackendDeps): BoxMcpBackend {
  async function library(store: McpLibraryStore): Promise<Library> {
    const listing = await listMcpServers(store);
    const bindings = await readBindings(store, { kind: 'mcp' });
    return {
      seeded: listing.seeded,
      byName: new Map(listing.servers.map((r) => [r.def.name, r.def])),
      preloaded: { listing, bindings },
    };
  }

  async function records(store: McpLibraryStore): Promise<Map<string, ServedRecord>> {
    const out = new Map<string, ServedRecord>();
    const entries = await store.list('boxes').catch(() => []);
    for (const e of entries) {
      const id = BOX_MCP_RECORD_RE.exec(e.path)?.[1];
      if (!id) continue;
      const found = await store.get(e.path).catch(() => null);
      const rec = found ? parseServedRecord(found.data) : null;
      if (rec) out.set(id, rec);
    }
    return out;
  }

  async function readRecord(store: McpLibraryStore, boxId: string): Promise<ServedRecord | null> {
    const found = await store.get(`boxes/${boxId}/mcp.json`).catch(() => null);
    return found ? parseServedRecord(found.data) : null;
  }

  /** The set the box gets at its next sync; null when this hub cannot resolve it. */
  async function wantedOf(
    store: McpLibraryStore,
    lib: Library,
    reg: BoxRegistration | undefined,
  ): Promise<McpServerDef[] | null> {
    if (!reg) return null;
    try {
      const { defs } = await resolveBoxMcp(
        store,
        reg.mcp,
        skillContextForRegistration(reg),
        lib.preloaded,
      );
      return defs;
    } catch (err) {
      deps.log(
        `mcp: resolving ${reg.boxId} failed: ${err instanceof Error ? err.message : String(err)}`,
      );
      return null;
    }
  }

  async function behindOf(
    store: McpLibraryStore,
    lib: Library,
    boxId: string,
    rec: ServedRecord,
  ): Promise<string[]> {
    const reg = await deps.registration(boxId).catch(() => undefined);
    return behindNames(rec, await wantedOf(store, lib, reg), lib.byName);
  }

  return {
    async boxMcpServers() {
      const out = new Map<string, BoxMcpServer[]>();
      const store = deps.store();
      if (!store) return out;
      const recs = await records(store);
      if (recs.size === 0) return out;
      // A destroyed box's record stays in custody: resolve only boxes that exist.
      const live = new Set(await deps.boxIds().catch(() => [] as string[]));
      const lib = await library(store);
      for (const [id, rec] of recs) {
        if (!live.has(id)) continue;
        const servers = heldServers(rec, await behindOf(store, lib, id, rec));
        if (servers.length > 0) out.set(id, servers);
      }
      return out;
    },

    async boxMcpStatus(boxId) {
      const store = deps.store();
      if (!store) return { boxId, library: false, servers: [] };
      const lib = await library(store);
      const rec = await readRecord(store, boxId);
      if (!lib.seeded && !rec) return { boxId, library: false, servers: [] };
      const reg = await deps.registration(boxId).catch(() => undefined);
      const wanted = await wantedOf(store, lib, reg);
      const owner = reg?.ownerUserId;
      const binding = bindingsAt(lib.preloaded.bindings, 'box', boxId);
      const calls = deps.lastCalls(boxId);
      return {
        boxId,
        library: lib.seeded,
        ...(rec?.at ? { recordedAt: rec.at } : {}),
        servers: boxMcpRows({
          rec,
          wanted,
          library: lib.byName,
          // Another person's own server is not this box's to show or turn on.
          visible: (d) => !d.userId || d.userId === owner,
          binding,
          lastCall: (name) => calls.get(name),
        }),
      };
    },

    async syncMcpBox(boxId) {
      let timer: NodeJS.Timeout | undefined;
      try {
        const state = await deps.probeState(boxId);
        if (state !== 'running') {
          return { boxId, status: 'not-running', detail: `${state}; syncs at its next start` };
        }
        const timeout = new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error('timed out')),
            deps.timeoutMs ?? MCP_SYNC_TIMEOUT_MS,
          );
        });
        const r = await Promise.race([
          deps.exec(boxId, ['agentbox-ctl', 'mcp', 'sync', '--json']),
          timeout,
        ]);
        if (r.exitCode !== 0) {
          const why = (r.stderr.trim().split('\n').pop() ?? '').slice(0, 300);
          deps.log(`mcp: sync of ${boxId} exited ${String(r.exitCode)}: ${why}`);
          return { boxId, status: 'failed', detail: why || `exit ${String(r.exitCode)}` };
        }
        return { boxId, status: 'synced', ...syncDetail(r.stdout) };
      } catch (err) {
        const why = err instanceof Error ? err.message : String(err);
        deps.log(`mcp: sync of ${boxId} failed: ${why}`);
        return { boxId, status: 'failed', detail: why };
      } finally {
        clearTimeout(timer);
      }
    },

    async mcpBoxesBehind(filter) {
      const store = deps.store();
      if (!store) return [];
      const live = new Set(await deps.boxIds().catch(() => [] as string[]));
      const recs = await records(store);
      const lib = await library(store);
      const out: { boxId: string; behind: string[] }[] = [];
      for (const id of [...recs.keys()].sort()) {
        if (!live.has(id)) continue;
        if (!(await deps.inOrganization(id, filter).catch(() => false))) continue;
        const behind = await behindOf(store, lib, id, recs.get(id)!);
        if (behind.length > 0) out.push({ boxId: id, behind });
      }
      return out;
    },
  };
}

/** ctl's `--json` line, as one sentence; the raw last line when it is not JSON. */
function syncDetail(stdout: string): { detail?: string } {
  const line = (stdout.trim().split('\n').pop() ?? '').slice(0, 2000);
  if (!line) return {};
  try {
    const j = JSON.parse(line) as {
      servers?: { name?: unknown; placement?: unknown }[];
      signalled?: unknown;
    };
    if (!Array.isArray(j.servers)) return { detail: line.slice(0, 300) };
    const names = j.servers
      .map((s) => (typeof s.name === 'string' ? s.name : null))
      .filter((n): n is string => n !== null);
    const sessions = typeof j.signalled === 'number' ? j.signalled : 0;
    return {
      detail: `${String(names.length)} server(s)${names.length ? `: ${names.join(', ')}` : ''}; ${String(sessions)} running agent session(s) refreshed`,
    };
  } catch {
    return { detail: line.slice(0, 300) };
  }
}
