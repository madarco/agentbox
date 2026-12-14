/**
 * At every cloud create: drop from the box's `~/.codex/config.toml` the MCP
 * servers this PC's own `config.toml` defines (docs/mcp-servers-plan.md,
 * Phase 1). A base baked before boxes stopped receiving the host's servers
 * carries them, keys included; the box gets its servers from the hub library.
 *
 * Only the PC's server names go: a server added inside a box (on Daytona's
 * per-org volume, inside any box of the org) is never touched, nor ctl's own.
 * A PC config that does not parse fails closed: every non-ctl server goes.
 */
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { parse, stringify } from 'smol-toml';
import { AGENTBOX_MCP_ENTRIES, type CloudBackend, type CloudHandle } from '@agentbox/core';
import { rewriteBoxFile } from '@agentbox/sandbox-cloud';

const CTL = new Set(AGENTBOX_MCP_ENTRIES.map((e) => e.name));
export const BOX_CODEX_CONFIG = '/home/vscode/.codex/config.toml';

function isRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

/** The PC's codex MCP server names; null when its config does not parse. */
export async function hostCodexMcpNames(hostHome: string = homedir()): Promise<Set<string> | null> {
  const text = await readFile(join(hostHome, '.codex', 'config.toml'), 'utf8').catch(() => null);
  if (text === null) return new Set();
  try {
    const servers = (parse(text) as Record<string, unknown>)['mcp_servers'];
    return new Set(isRecord(servers) ? Object.keys(servers) : []);
  } catch {
    return null;
  }
}

/** The box's text without the PC's servers (all non-ctl ones when `names` is null), or null. */
export function dropHostCodexMcp(text: string, names: Set<string> | null): string | null {
  let cfg: Record<string, unknown>;
  try {
    cfg = parse(text) as Record<string, unknown>;
  } catch {
    return null; // codex cannot read it either; never rewrite what does not parse
  }
  const servers = cfg['mcp_servers'];
  if (!isRecord(servers)) return null;
  let changed = false;
  for (const name of Object.keys(servers)) {
    if (CTL.has(name)) continue;
    if (names === null || names.has(name)) {
      delete servers[name];
      changed = true;
    }
  }
  return changed ? stringify(cfg) : null;
}

export async function scrubCodexMcpAtCreate(
  backend: CloudBackend,
  handle: CloudHandle,
  opts: { onLog?: (line: string) => void; hostHome?: string } = {},
): Promise<void> {
  const names = await hostCodexMcpNames(opts.hostHome);
  if (names !== null && names.size === 0) return;
  const r = await rewriteBoxFile(backend, handle, BOX_CODEX_CONFIG, (t) =>
    dropHostCodexMcp(t, names),
  );
  if (r === 'rewritten')
    opts.onLog?.("codex: removed this PC's MCP servers from the box's config.toml");
  if (r === 'failed') opts.onLog?.('codex: could not check the box config.toml for MCP servers');
}
