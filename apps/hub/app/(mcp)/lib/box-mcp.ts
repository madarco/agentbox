// The library MCP servers on a box (docs/mcp-servers-plan.md, Phase 5): the set
// the relay last served it (`boxes/<id>/mcp.json`, written by `mcp.servers`)
// against the set its bindings give it now. Pure: the IO is in
// ./box-mcp-backend.ts.
import type { McpPlacement, McpServerDef } from '@agentbox/core';
import type { BoxMcpServer, BoxMcpStateView } from '@agentbox/hub-api';

export const BOX_MCP_RECORD_RE = /^boxes\/([^/]+)\/mcp\.json$/;

export interface ServedRecord {
  at: string;
  servers: Map<string, { version: string; placement: McpPlacement }>;
}

const PLACEMENTS = new Set<McpPlacement>(['box', 'hub', 'pc']);

/** A record as the relay wrote it; null when it does not parse. */
export function parseServedRecord(data: Buffer | string): ServedRecord | null {
  let raw: unknown;
  try {
    raw = JSON.parse(typeof data === 'string' ? data : data.toString('utf8'));
  } catch {
    return null;
  }
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as { at?: unknown; servers?: unknown };
  if (!r.servers || typeof r.servers !== 'object') return null;
  const servers: ServedRecord['servers'] = new Map();
  for (const [name, v] of Object.entries(r.servers as Record<string, unknown>)) {
    if (!v || typeof v !== 'object') continue;
    const s = v as { version?: unknown; placement?: unknown };
    servers.set(name, {
      version: typeof s.version === 'string' ? s.version : '',
      placement: PLACEMENTS.has(s.placement as McpPlacement)
        ? (s.placement as McpPlacement)
        : 'box',
    });
  }
  return { at: typeof r.at === 'string' ? r.at : '', servers };
}

/**
 * Whether a held server's next sync changes it. A `hub` / `pc` server is
 * reached by name through the relay, so only its placement matters to the
 * box; a `box` server runs from its definition, so its version does too.
 */
function changed(held: { version: string; placement: McpPlacement }, now: McpServerDef): boolean {
  if (held.placement !== now.placement) return true;
  return now.placement === 'box' && held.version !== now.version;
}

/**
 * Each server whose next sync changes it: held and no longer wanted, wanted and
 * not held, or held and changed. `wanted` null = the box's set cannot be
 * resolved here (no registration on this hub): fall back to comparing each
 * held server with the library's definition.
 */
export function behindNames(
  /** Null = the box never pulled from this hub: everything it would get is behind. */
  rec: ServedRecord | null,
  wanted: readonly McpServerDef[] | null,
  library: ReadonlyMap<string, McpServerDef>,
): string[] {
  const out = new Set<string>();
  const servers = rec?.servers ?? new Map<string, never>();
  if (wanted) {
    const want = new Map(wanted.map((d) => [d.name, d]));
    for (const [name, held] of servers) {
      const now = want.get(name);
      if (!now || changed(held, now)) out.add(name);
    }
    for (const name of want.keys()) if (!servers.has(name)) out.add(name);
  } else {
    for (const [name, held] of servers) {
      const now = library.get(name);
      // A server off in the library goes nowhere: the next sync removes it.
      if (!now || now.enabled === false || changed(held, now)) out.add(name);
    }
  }
  return [...out].sort();
}

/**
 * `Box.mcpServers`: what the box holds, each with `behind` when its next sync
 * changes or removes it. A server the box is about to gain is not listed here;
 * `mcp-status.boxes` names those.
 */
export function heldServers(rec: ServedRecord, behind: readonly string[]): BoxMcpServer[] {
  const late = new Set(behind);
  return [...rec.servers.entries()]
    .map(([name, s]) => ({
      name,
      placement: s.placement,
      ...(late.has(name) ? { behind: true } : {}),
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

export interface BoxMcpRowsInput {
  rec: ServedRecord | null;
  /** The resolved set now; null when it cannot be resolved here. */
  wanted: readonly McpServerDef[] | null;
  /** Every library server, by name. */
  library: ReadonlyMap<string, McpServerDef>;
  /** Whether a library server may reach this box at all (its owner's or a team one). */
  visible: (def: McpServerDef) => boolean;
  /** The box-scope bindings. */
  binding: Readonly<Record<string, 'include' | 'exclude'>>;
  lastCall: (name: string) => BoxMcpStateView['lastCall'] | undefined;
}

/** The rows of `GET /boxes/{id}/mcp`: held servers plus every library server the box may use. */
export function boxMcpRows(input: BoxMcpRowsInput): BoxMcpStateView[] {
  const { rec, wanted, library } = input;
  const late = new Set(behindNames(rec, wanted, library));
  const want = new Set((wanted ?? []).map((d) => d.name));
  const names = new Set<string>(rec ? rec.servers.keys() : []);
  for (const d of library.values()) if (input.visible(d)) names.add(d.name);
  const rows: BoxMcpStateView[] = [];
  for (const name of [...names].sort()) {
    const held = rec?.servers.get(name);
    const def = library.get(name);
    const placement = def?.placement ?? held?.placement ?? 'box';
    const call = input.lastCall(name);
    rows.push({
      name,
      placement,
      held: held !== undefined,
      wanted: wanted
        ? want.has(name)
        : held !== undefined && def !== undefined && def.enabled !== false,
      ...(held?.version ? { version: held.version } : {}),
      ...(def ? { current: def.version } : {}),
      behind: late.has(name),
      enabled: def ? def.enabled !== false : false,
      binding: input.binding[name] ?? null,
      ...(call ? { lastCall: call } : {}),
    });
  }
  return rows;
}
