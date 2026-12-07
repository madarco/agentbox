/**
 * At every cloud create: drop from the box's copies of OpenCode's config (the
 * synced config dir under its data dir) the MCP servers this PC's own
 * OpenCode config defines (docs/mcp-servers-plan.md, Phase 1). A base baked
 * before boxes stopped receiving them carries them, keys included. Only the
 * PC's names go, so a server added inside a box (or on a shared volume, in any
 * box) stays; a PC config that does not parse fails closed (every non-ctl one).
 */
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  AGENTBOX_MCP_ENTRIES,
  stripJsonComments,
  type CloudBackend,
  type CloudHandle,
} from '@agentbox/core';
import { rewriteBoxFile } from '@agentbox/sandbox-cloud';
import { OPENCODE_CONFIG_NAMES } from './mcp-strip.js';

const CTL = new Set(AGENTBOX_MCP_ENTRIES.map((e) => e.name));
const BOX_CONFIG_DIR = '/home/vscode/.local/share/opencode/config';

function isRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

/** The PC's OpenCode MCP server names; null when a config file does not parse. */
export async function hostOpencodeMcpNames(
  hostHome: string = homedir(),
): Promise<Set<string> | null> {
  const names = new Set<string>();
  for (const f of OPENCODE_CONFIG_NAMES) {
    const text = await readFile(join(hostHome, '.config', 'opencode', f), 'utf8').catch(() => null);
    if (text === null) continue;
    try {
      const mcp = (JSON.parse(stripJsonComments(text)) as Record<string, unknown>).mcp;
      if (isRecord(mcp)) for (const n of Object.keys(mcp)) names.add(n);
    } catch {
      return null;
    }
  }
  return names;
}

/** The box file without the PC's servers (all non-ctl ones when `names` is null), or null. */
export function dropHostOpencodeMcp(text: string, names: Set<string> | null): string | null {
  let cfg: unknown;
  try {
    cfg = JSON.parse(stripJsonComments(text));
  } catch {
    return null;
  }
  if (!isRecord(cfg) || !isRecord(cfg.mcp)) return null;
  let changed = false;
  for (const name of Object.keys(cfg.mcp)) {
    if (CTL.has(name)) continue;
    if (names === null || names.has(name)) {
      delete cfg.mcp[name];
      changed = true;
    }
  }
  return changed ? `${JSON.stringify(cfg, null, 2)}\n` : null;
}

export async function scrubOpencodeMcpAtCreate(
  backend: CloudBackend,
  handle: CloudHandle,
  opts: { onLog?: (line: string) => void; hostHome?: string } = {},
): Promise<void> {
  const names = await hostOpencodeMcpNames(opts.hostHome);
  if (names !== null && names.size === 0) return;
  for (const f of OPENCODE_CONFIG_NAMES) {
    const r = await rewriteBoxFile(backend, handle, `${BOX_CONFIG_DIR}/${f}`, (t) =>
      dropHostOpencodeMcp(t, names),
    );
    if (r === 'rewritten')
      opts.onLog?.(`opencode: removed this PC's MCP servers from the box's ${f}`);
  }
}
