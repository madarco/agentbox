// The library MCP servers each box was served (`boxes/<id>/mcp.json`, written by
// the relay's `mcp.servers` when the box's ctl reads its set), with `behind`
// against the library's current versions. Feeds `Box.mcpServers`.
import { listMcpServers, type McpLibraryStore, type McpPlacement } from '@agentbox/core';
import type { BoxMcpServer } from '@agentbox/hub-api';

interface Record_ {
  servers?: Record<string, { version?: unknown; placement?: unknown }>;
}

const PLACEMENTS = new Set<McpPlacement>(['box', 'hub', 'pc']);

/** boxId -> its served servers. One listing read plus one read per box with a record. */
export async function readBoxMcpServers(
  store: McpLibraryStore | null | undefined,
): Promise<Map<string, BoxMcpServer[]>> {
  const out = new Map<string, BoxMcpServer[]>();
  if (!store) return out;
  const records = (await store.list('boxes')).filter((e) =>
    /^boxes\/[^/]+\/mcp\.json$/.test(e.path),
  );
  if (records.length === 0) return out;
  const current = new Map(
    (await listMcpServers(store)).servers.map((r) => [r.def.name, r.def.version] as const),
  );
  for (const e of records) {
    const boxId = e.path.split('/')[1]!;
    const found = await store.get(e.path).catch(() => null);
    if (!found) continue;
    let rec: Record_;
    try {
      rec = JSON.parse(found.data.toString('utf8')) as Record_;
    } catch {
      continue;
    }
    const servers: BoxMcpServer[] = [];
    for (const [name, s] of Object.entries(rec.servers ?? {})) {
      const placement = PLACEMENTS.has(s.placement as McpPlacement)
        ? (s.placement as McpPlacement)
        : 'box';
      const now = current.get(name);
      servers.push({
        name,
        placement,
        ...(now !== undefined && now !== s.version ? { behind: true } : {}),
      });
    }
    out.set(
      boxId,
      servers.sort((a, b) => a.name.localeCompare(b.name)),
    );
  }
  return out;
}
