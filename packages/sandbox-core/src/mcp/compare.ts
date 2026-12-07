/**
 * The hub library beside one PC's MCP servers (docs/mcp-servers-plan.md,
 * Phase 1b): one comparison for the `agentbox mcp` TUI and the hub's
 * Settings > MCP servers page, so both agree on every row.
 *
 * Compared without secret values. A definition's shape is what a box would
 * run, with secret *references*; a secret value enters only as a digest the
 * hub asked for with a fresh nonce (`HMAC(nonce, sha256(value))`), good for one
 * comparison and useless against guesses afterwards.
 */
import { createHash, createHmac } from 'node:crypto';
import { canonicalMcpJson, type McpServerInput, type McpValue } from '@agentbox/core';
import { scanPcMcpServers, type McpScanOptions } from './scan.js';

export type McpCompareStatus = 'same' | 'differs' | 'local-only' | 'hub-only';
export type McpShapeField = 'transport' | 'command' | 'args' | 'url' | 'env' | 'headers';

/** The fields of a definition that decide what runs. */
export interface McpShapeDef {
  transport: string;
  command?: string;
  args?: string[];
  url?: string;
  env?: Record<string, McpValue>;
  headers?: Record<string, McpValue>;
}

const PLAIN_FIELDS = ['transport', 'command', 'args', 'url'] as const;

function plainFields(def: McpShapeDef): Record<(typeof PLAIN_FIELDS)[number], string> {
  return {
    transport: canonicalMcpJson(def.transport),
    command: canonicalMcpJson(def.command ?? ''),
    args: canonicalMcpJson(def.args ?? []),
    url: canonicalMcpJson(def.url ?? ''),
  };
}

/**
 * What a box would run, without where it came from or the hub's choices about
 * it (placement, pin, tool policy, enabled, timeout): those are never the PC's.
 * env and headers enter as their keys and literal values; a secret as `*`,
 * whatever its custody key is called (the PC names it after the variable).
 */
export function mcpShape(def: McpShapeDef): string {
  const values = (m: Record<string, McpValue> | undefined) =>
    Object.fromEntries(
      Object.entries(m ?? {}).map(([k, v]) => [k, 'literal' in v ? v.literal : '*']),
    );
  return canonicalMcpJson({
    ...plainFields(def),
    env: values(def.env),
    headers: values(def.headers),
  });
}

export function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

/** One value's digest for one comparison: the hub computes it over custody's sha256. */
export function mcpSecretDigest(nonce: string, valueSha256: string): string {
  return createHmac('sha256', nonce).update(valueSha256).digest('hex');
}

/** The digest key of an env or header value: `env.NAME` / `headers.Name`. */
export function mcpValueDigestKey(field: 'env' | 'headers', key: string): string {
  return `${field}.${key}`;
}

/** A nonce is at least 16 and at most 128 url-safe characters. */
export const MCP_COMPARE_NONCE_RE = /^[A-Za-z0-9_-]{16,128}$/;

export interface McpCompareSide {
  name: string;
  def: McpShapeDef;
  /**
   * `env.KEY` / `headers.Key` -> the {@link mcpSecretDigest} of the resolved
   * value (literal or secret). Values are compared only when both sides bring
   * digests; otherwise only literals are.
   */
  digests?: Record<string, string>;
}

export interface McpCompareRow<P extends McpCompareSide, H extends McpCompareSide> {
  name: string;
  status: McpCompareStatus;
  /** `differs` only: the fields that differ. */
  differs?: McpShapeField[];
  pc?: P;
  hub?: H;
}

function valuesDiffer(field: 'env' | 'headers', pc: McpCompareSide, hub: McpCompareSide): boolean {
  const a = pc.def[field] ?? {};
  const b = hub.def[field] ?? {};
  const ka = Object.keys(a).sort();
  const kb = Object.keys(b).sort();
  if (ka.join('\0') !== kb.join('\0')) return true;
  for (const k of ka) {
    const dk = mcpValueDigestKey(field, k);
    if (pc.digests && hub.digests) {
      if (pc.digests[dk] === undefined || pc.digests[dk] !== hub.digests[dk]) return true;
      continue;
    }
    const va = a[k]!;
    const vb = b[k]!;
    // A literal on one side and a secret on the other is a different definition.
    if ('literal' in va !== 'literal' in vb) return true;
    if ('literal' in va && 'literal' in vb && va.literal !== vb.literal) return true;
  }
  return false;
}

/** The fields two sides differ in (values by digest when both carry them). */
export function mcpSideDiff(pc: McpCompareSide, hub: McpCompareSide): McpShapeField[] {
  const fa = plainFields(pc.def);
  const fb = plainFields(hub.def);
  const out: McpShapeField[] = PLAIN_FIELDS.filter((f) => fa[f] !== fb[f]);
  if (valuesDiffer('env', pc, hub)) out.push('env');
  if (valuesDiffer('headers', pc, hub)) out.push('headers');
  return out;
}

/** One row per name on either side, sorted by name. */
export function compareMcpServers<P extends McpCompareSide, H extends McpCompareSide>(
  pc: readonly P[],
  hub: readonly H[],
): McpCompareRow<P, H>[] {
  const rows = new Map<string, McpCompareRow<P, H>>();
  for (const p of pc) rows.set(p.name, { name: p.name, status: 'local-only', pc: p });
  for (const h of hub) {
    const row = rows.get(h.name);
    if (!row) {
      rows.set(h.name, { name: h.name, status: 'hub-only', hub: h });
      continue;
    }
    row.hub = h;
    const differs = mcpSideDiff(row.pc!, h);
    if (differs.length === 0) row.status = 'same';
    else {
      row.status = 'differs';
      row.differs = differs;
    }
  }
  return [...rows.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Digests of every env / header value of a definition, resolved through
 * `secrets` (keyed by secret name). A reference with no value gets none.
 */
export function valueDigests(
  nonce: string,
  def: McpShapeDef,
  secrets: Readonly<Record<string, string>>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const field of ['env', 'headers'] as const) {
    for (const [k, v] of Object.entries(def[field] ?? {})) {
      const value = 'literal' in v ? v.literal : secrets[v.secret];
      if (value !== undefined)
        out[mcpValueDigestKey(field, k)] = mcpSecretDigest(nonce, sha256Hex(value));
    }
  }
  return out;
}

/** One of this PC's servers, as the hub may see it: never a secret value. */
export interface PcMcpInventoryServer {
  name: string;
  hostName: string;
  /** The definition with secret references (no values). */
  def: McpServerInput;
  agents: string[];
  file: string;
  secretKeys: string[];
  digests?: Record<string, string>;
}

export interface PcMcpInventory {
  servers: PcMcpInventoryServer[];
  /** Entries the scan leaves out, with why (they can not be pulled as written). */
  skipped: { name: string; file: string; reason: string }[];
}

export interface PcMcpInventoryOptions extends Omit<McpScanOptions, 'projectDir'> {
  /** The hub's nonce for this comparison; absent: no digests. */
  nonce?: string;
}

/**
 * This PC's user-scope servers (project-scope ones are requests, Phase 4),
 * names, shapes, key names and, with a nonce, digests.
 */
export async function pcMcpInventory(opts: PcMcpInventoryOptions = {}): Promise<PcMcpInventory> {
  const { nonce, ...scanOpts } = opts;
  const scan = await scanPcMcpServers(scanOpts);
  const servers = scan.servers
    .filter((s) => s.scope === 'user')
    .map((s): PcMcpInventoryServer => {
      const secretKeys = Object.keys(s.secrets).sort();
      return {
        name: s.name,
        hostName: s.hostName,
        def: s.def,
        agents: [...s.agents],
        file: s.file,
        secretKeys,
        ...(nonce ? { digests: valueDigests(nonce, s.def, s.secrets) } : {}),
      };
    });
  const skipped = scan.skipped
    .filter((s) => s.scope !== 'project')
    .map(({ name, file, reason }) => ({ name, file, reason }));
  return { servers, skipped };
}
