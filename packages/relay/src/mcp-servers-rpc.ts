/**
 * The box's share of the MCP library (docs/mcp-servers-plan.md, Phase 1):
 *
 * - `mcp.servers {}`: the servers the box's bindings and create flags resolve
 *   to, as definitions (secret KEYS, never values). ctl's aggregating server
 *   (`agentbox-ctl mcp servers`) reads it at start and on every sync.
 * - `mcp.env {name}`: the resolved env and headers of ONE `box`-placement
 *   server in that set. The only path a secret value takes into a box; it goes
 *   to `agentbox-ctl mcp run <name>`, which writes it to a 0600 tmpfs file and
 *   execs the server with it.
 *
 * The selection comes from the box's REGISTRATION (set by the host at create),
 * never from the box's own params; a name outside the resolved set is refused.
 */
import {
  hasWorkspaceBindings,
  listMcpServers,
  MCP_SERVER_NAME_RE,
  readBindings,
  resolveMcpValues,
  resolveSkillNames,
  type McpLibraryStore,
  type McpPlacement,
  type McpServerDef,
  type McpTransport,
  type McpValue,
  type SkillBindingContext,
  type SkillBindingsDoc,
  type SkillSelection,
} from '@agentbox/core';
import type { CustodyStore } from './custody/store.js';
import type { HostActionResult } from './types.js';
import type { BoxSkillContext } from './skills-rpc.js';

/** One server as a box receives it: what to run, with secret references only. */
export interface BoxMcpServer {
  name: string;
  placement: McpPlacement;
  transport: McpTransport;
  version: string;
  command?: string;
  args?: string[];
  url?: string;
  env?: Record<string, McpValue>;
  headers?: Record<string, McpValue>;
  /** How long the relay waits on a hub / pc server per message (absent = the default). */
  timeoutMs?: number;
}

export interface McpServersResult {
  /** False on a relay with no custody or a library never seeded: nothing to run. */
  library: boolean;
  servers: BoxMcpServer[];
}

export interface McpEnvResult {
  name: string;
  version: string;
  env: Record<string, string>;
  headers: Record<string, string>;
  /** Referenced secret keys that have no stored value. */
  missing: string[];
}

/** `--mcp`, `--skip-mcp`, `--no-mcp` from a registration body (untrusted wire input). */
export function parseMcpSelection(raw: unknown): SkillSelection | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const r = raw as Record<string, unknown>;
  const names = (v: unknown): string[] | undefined =>
    Array.isArray(v)
      ? v.filter((n): n is string => typeof n === 'string' && MCP_SERVER_NAME_RE.test(n))
      : undefined;
  const out: SkillSelection = {};
  if (r.none === true) out.none = true;
  const include = names(r.include);
  if (include) out.include = include;
  const exclude = names(r.exclude);
  if (exclude) out.exclude = exclude;
  return Object.keys(out).length > 0 ? out : undefined;
}

function forBox(def: McpServerDef): BoxMcpServer {
  // A hub / pc server is reached by name through the relay: the box needs
  // nothing else about it, not even its url or env key names.
  if (def.placement !== 'box') {
    return {
      name: def.name,
      placement: def.placement,
      transport: def.transport,
      version: def.version,
      ...(def.timeoutMs !== undefined ? { timeoutMs: def.timeoutMs } : {}),
    };
  }
  return {
    name: def.name,
    placement: def.placement,
    transport: def.transport,
    version: def.version,
    ...(def.command !== undefined ? { command: def.command } : {}),
    ...(def.args ? { args: def.args } : {}),
    ...(def.url !== undefined ? { url: def.url } : {}),
    ...(def.env ? { env: def.env } : {}),
    ...(def.headers ? { headers: def.headers } : {}),
    ...(def.timeoutMs !== undefined ? { timeoutMs: def.timeoutMs } : {}),
  };
}

type McpLibraryListing = Awaited<ReturnType<typeof listMcpServers>>;

/** The box's resolved set, with each server's full definition (no values). */
export async function resolveBoxMcp(
  custody: McpLibraryStore | null | undefined,
  selection: SkillSelection | undefined,
  box: BoxSkillContext = {},
  /** The listing and bindings, when the caller resolves many boxes at once. */
  preloaded?: { listing: McpLibraryListing; bindings: SkillBindingsDoc },
): Promise<{ library: boolean; defs: McpServerDef[] }> {
  if (!custody) return { library: false, defs: [] };
  const listing = preloaded?.listing ?? (await listMcpServers(custody));
  if (!listing.seeded) return { library: false, defs: [] };
  // Off servers go nowhere; another person's own server is not this box's.
  const candidates = listing.servers
    .map((r) => r.def)
    .filter((d) => d.enabled !== false && (!d.userId || d.userId === box.ownerUserId));
  const bindings = preloaded?.bindings ?? (await readBindings(custody, { kind: 'mcp' }));
  const ctx: SkillBindingContext = {
    ...(box.boxId ? { boxId: box.boxId } : {}),
    ...(box.projectKey ? { projectKey: box.projectKey } : {}),
    // A server a project request added goes only where a binding puts it.
    defaultExcluded: new Set(
      candidates.filter((d) => d.source.kind === 'project').map((d) => d.name),
    ),
  };
  if (box.workspaceId && hasWorkspaceBindings(bindings)) {
    const ws = await box.workspaceId().catch(() => undefined);
    if (ws) ctx.workspaceId = ws;
  }
  const byName = new Map(candidates.map((d) => [d.name, d]));
  const names = resolveSkillNames([...byName.keys()].sort(), bindings, ctx, selection);
  return { library: true, defs: names.map((n) => byName.get(n)!).filter(Boolean) };
}

/** Where the relay records the set it last served a box: `{at, servers: {name: version}}`. */
export function boxMcpRecordPath(boxId: string): string {
  return `boxes/${boxId}/mcp.json`;
}

export interface BoxMcpRecord {
  at: string;
  servers: Record<string, { version: string; placement: McpPlacement }>;
}

const BOX_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;

async function recordServed(
  custody: CustodyStore,
  boxId: string,
  defs: McpServerDef[],
  now: Date,
): Promise<void> {
  if (!BOX_ID_RE.test(boxId) || boxId === '.' || boxId === '..') return;
  const servers: BoxMcpRecord['servers'] = {};
  for (const d of defs) servers[d.name] = { version: d.version, placement: d.placement };
  const path = boxMcpRecordPath(boxId);
  const prev = await custody.get(path).catch(() => null);
  if (prev) {
    try {
      const old = JSON.parse(prev.data.toString('utf8')) as BoxMcpRecord;
      if (JSON.stringify(old.servers) === JSON.stringify(servers)) return;
    } catch {
      // rewrite a corrupt record
    }
  }
  const body: BoxMcpRecord = { at: now.toISOString(), servers };
  await custody.put(path, Buffer.from(JSON.stringify(body), 'utf8'));
}

function ok(payload: unknown): HostActionResult {
  return { exitCode: 0, stdout: JSON.stringify(payload), stderr: '' };
}
function refuse(message: string): HostActionResult {
  return { exitCode: 1, stdout: '', stderr: `mcp: ${message}\n` };
}

export function isMcpLibraryMethod(method: string): boolean {
  return method === 'mcp.servers' || method === 'mcp.env';
}

/** Serve `mcp.servers` / `mcp.env` for one authenticated box. Never logs a value. */
export async function runMcpLibraryRpc(
  custody: CustodyStore | null | undefined,
  selection: SkillSelection | undefined,
  method: string,
  params: unknown,
  box: BoxSkillContext & { now?: Date } = {},
): Promise<HostActionResult> {
  try {
    if (method === 'mcp.servers') {
      const { library, defs } = await resolveBoxMcp(custody, selection, box);
      if (custody && library && box.boxId) {
        // Best-effort: losing the record only hides `behind`; never fail the pull.
        await recordServed(custody, box.boxId, defs, box.now ?? new Date()).catch(() => undefined);
      }
      const result: McpServersResult = { library, servers: defs.map(forBox) };
      return ok(result);
    }
    if (method === 'mcp.env') {
      const name = (params as { name?: unknown } | null)?.name;
      if (typeof name !== 'string' || !MCP_SERVER_NAME_RE.test(name)) return refuse('bad name');
      const { defs } = await resolveBoxMcp(custody, selection, box);
      const def = defs.find((d) => d.name === name);
      if (!def) return refuse(`'${name}' is not one of this box's MCP servers`);
      if (def.placement !== 'box') {
        return refuse(
          `'${name}' runs in ${def.placement} placement: its secrets never enter a box`,
        );
      }
      const values = await resolveMcpValues(custody!, def);
      const result: McpEnvResult = { name, version: def.version, ...values };
      return ok(result);
    }
    return refuse(`unknown method '${method}'`);
  } catch (err) {
    return refuse(err instanceof Error ? err.message : String(err));
  }
}
