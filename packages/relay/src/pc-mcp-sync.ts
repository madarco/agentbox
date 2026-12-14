/**
 * `pcmcp.*`: the PC side of the hub's Settings > MCP servers page
 * (docs/mcp-servers-plan.md, Phase 1b). The hub asks a PC for its MCP server
 * inventory (names, shapes, key names, digests), for one server with its
 * values ("Pull to Hub"), and to write a hub server into the agent configs the
 * user ticked ("Send to <machine>"). Not `pc-mcp.ts`: that is `pc` placement,
 * running servers for boxes.
 *
 * Executed on the PC that holds the configs: in-process when it is the hub's
 * own machine, otherwise drained through host-reach routing like `pcskills.*`.
 * Export and install ask the PC's owner first (`confirm`); the inventory is
 * metadata only and does not. Every params object is checked field by field:
 * an unknown field is refused, so a newer hub can not slip in an option an
 * older PC would ignore.
 */
import { mcpSecretRefs, parseMcpServerInput, type McpServerInput } from '@agentbox/core';
import {
  isMcpInstallTarget,
  MCP_COMPARE_NONCE_RE,
  pcMcpInventory,
  prepareMcpInstall,
  readPcMcpServer,
  type McpInstallOutcome,
  type McpInstallTarget,
  type PcMcpInventory,
} from '@agentbox/sandbox-core';
import { join } from 'node:path';
import { GLOBAL_MCP_GRANTS_FILE, readMcpGrantsFile, type McpGrantPin } from '@agentbox/config';
import type { HostActionResult } from './types.js';

export const PC_MCP_SYNC_METHODS = ['pcmcp.inventory', 'pcmcp.export', 'pcmcp.install'] as const;
export type PcMcpSyncMethod = (typeof PC_MCP_SYNC_METHODS)[number];

export function isPcMcpSyncMethod(method: string): method is PcMcpSyncMethod {
  return (PC_MCP_SYNC_METHODS as readonly string[]).includes(method);
}

/** One server read off the PC for the hub's library. `secrets` holds values. */
export interface PcMcpExport {
  name: string;
  def: McpServerInput;
  secrets: Record<string, string>;
  agents: string[];
  file: string;
}

/**
 * The inventory as the hub gets it: the scan plus this PC's global `pc`
 * placement grants (name and pin; a pin holds no secret value), so the page
 * can say whether a `pc` server is granted here. Project grants are per
 * checkout and are not listed.
 */
export interface PcMcpSyncInventory extends PcMcpInventory {
  grants: { name: string; pin: McpGrantPin }[];
  /** The global grants file did not parse: the grants are unknown. */
  grantsError?: string;
}

export interface PcMcpInstallResult {
  name: string;
  targets: McpInstallOutcome[];
}

export interface PcMcpSyncDeps {
  /** The PC's home dir (tests). */
  home?: string;
  /** This machine's id, recorded as the pulled definition's source. */
  hostId?: string;
  /** The env `${VAR}` references expand from (tests). */
  env?: NodeJS.ProcessEnv;
  /** Ask the PC's owner; absent: no confirm (the hub's own machine). */
  confirm?: (prompt: { message: string; detail?: string; command: string }) => Promise<boolean>;
  log?: (line: string) => void;
}

const ok = (data: unknown): HostActionResult => ({
  exitCode: 0,
  stdout: JSON.stringify(data),
  stderr: '',
});
const fail = (code: number, msg: string): HostActionResult => ({
  exitCode: code,
  stdout: '',
  stderr: `${msg}\n`,
});

const ALLOWED: Record<PcMcpSyncMethod, readonly string[]> = {
  'pcmcp.inventory': ['nonce'],
  'pcmcp.export': ['name'],
  'pcmcp.install': ['name', 'def', 'secrets', 'targets', 'overwrite'],
};

function isRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

const NAME_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

/** The definition fields the hub sends (its bookkeeping, `version` and owners, stays home). */
const DEF_FIELDS: readonly string[] = [
  'name',
  'transport',
  'command',
  'args',
  'url',
  'env',
  'headers',
  'placement',
  'pcHostId',
  'tools',
  'enabled',
  'timeoutMs',
  'agents',
  'source',
];

const shellWord = (w: string): string =>
  /^[A-Za-z0-9_@%+=:,./-]+$/.test(w) ? w : `'${w.replace(/'/g, `'\\''`)}'`;
const clip = (v: string, n = 80): string => (v.length > n ? `${v.slice(0, n)}…` : v);

/**
 * What an agent on this PC will run once the entry is written: the command
 * line or the url, and the values that are not secrets. The owner approves
 * this, not just a server name.
 */
export function installRunsLine(def: McpServerInput): string {
  const target =
    def.transport === 'stdio'
      ? `runs ${clip([def.command ?? '', ...(def.args ?? [])].map(shellWord).join(' '), 300)}`
      : `connects to ${clip(def.url ?? '', 300)}`;
  const literals = [...Object.entries(def.env ?? {}), ...Object.entries(def.headers ?? {})].flatMap(
    ([k, v]) => ('literal' in v ? [`${k}=${clip(v.literal)}`] : []),
  );
  return `${target}${literals.length > 0 ? ` · with ${literals.join(', ')}` : ''}${def.enabled === false ? ' · switched off' : ''}`;
}

/** Run one `pcmcp.*` action on this PC. Always resolves with a result. */
export async function executePcMcpSyncAction(
  method: PcMcpSyncMethod,
  params: unknown,
  deps: PcMcpSyncDeps = {},
): Promise<HostActionResult> {
  const p = params === undefined ? {} : params;
  if (!isRecord(p)) return fail(64, `${method}: params must be an object`);
  const unknown = Object.keys(p).filter((k) => !ALLOWED[method].includes(k));
  if (unknown.length > 0) return fail(64, `${method}: unknown field(s) ${unknown.join(', ')}`);
  const scan = {
    ...(deps.home ? { hostHome: deps.home } : {}),
    ...(deps.hostId ? { hostId: deps.hostId } : {}),
    ...(deps.env ? { env: deps.env } : {}),
  };
  try {
    if (method === 'pcmcp.inventory') {
      if (
        p.nonce !== undefined &&
        (typeof p.nonce !== 'string' || !MCP_COMPARE_NONCE_RE.test(p.nonce))
      ) {
        return fail(64, 'pcmcp.inventory: nonce must be 16 to 128 url-safe characters');
      }
      const inv: PcMcpInventory = await pcMcpInventory({
        ...scan,
        ...(typeof p.nonce === 'string' ? { nonce: p.nonce } : {}),
      });
      const file = deps.home ? join(deps.home, '.agentbox', 'mcp.yaml') : GLOBAL_MCP_GRANTS_FILE;
      let out: PcMcpSyncInventory;
      try {
        const grants = await readMcpGrantsFile(file);
        out = { ...inv, grants: grants.map((g) => ({ name: g.name, pin: g.pin })) };
      } catch (err) {
        // The detail names a path on this PC: it stays in this PC's log.
        deps.log?.(`pcmcp: ${err instanceof Error ? err.message : String(err)}`);
        out = {
          ...inv,
          grants: [],
          grantsError: 'the global MCP grants file on this machine is broken',
        };
      }
      return ok(out);
    }
    const name = p.name;
    if (typeof name !== 'string' || !NAME_RE.test(name)) {
      return fail(64, `${method}: a valid server name is required`);
    }
    if (method === 'pcmcp.export') {
      const found = await readPcMcpServer(name, scan);
      if (found.kind === 'missing')
        return fail(66, `no MCP server '${name}' in this machine's agent configs`);
      if (found.kind === 'refused') return fail(65, `${name}: ${found.reason}`);
      const s = found.server;
      const keys = Object.keys(s.secrets).sort();
      if (deps.confirm) {
        const yes = await deps.confirm({
          message: `Upload MCP server ${name} from this machine to the hub's library?`,
          detail: `${s.file} · ${s.agents.join(', ')}${keys.length > 0 ? ` · its ${keys.join(', ')} go${keys.length === 1 ? 'es' : ''} to the hub's custody` : ''}`,
          command: method,
        });
        if (!yes) return fail(77, `${name}: declined on this machine`);
      }
      const out: PcMcpExport = {
        name,
        def: s.def,
        secrets: s.secrets,
        agents: [...s.agents],
        file: s.file,
      };
      return ok(out);
    }
    // pcmcp.install
    if (!isRecord(p.def)) return fail(64, 'pcmcp.install: def must be an object');
    const unknownDef = Object.keys(p.def).filter((k) => !DEF_FIELDS.includes(k));
    if (unknownDef.length > 0) {
      return fail(64, `pcmcp.install: unknown def field(s) ${unknownDef.join(', ')}`);
    }
    const parsed = parseMcpServerInput(p.def);
    if (!parsed.ok) return fail(64, `pcmcp.install: ${parsed.error}`);
    const def = parsed.value;
    if (def.name !== name) return fail(64, 'pcmcp.install: def.name must be the server name');
    const secrets = p.secrets === undefined ? {} : p.secrets;
    if (!isRecord(secrets)) return fail(64, 'pcmcp.install: secrets must be an object');
    const refs = mcpSecretRefs(def);
    const given = Object.keys(secrets).sort();
    if (
      given.length !== refs.length ||
      given.some((k, i) => k !== refs[i] || typeof secrets[k] !== 'string' || secrets[k] === '')
    ) {
      return fail(64, `pcmcp.install: secrets must hold exactly ${refs.join(', ') || 'no key'}`);
    }
    if (
      !Array.isArray(p.targets) ||
      p.targets.length === 0 ||
      !p.targets.every(isMcpInstallTarget)
    ) {
      return fail(
        64,
        'pcmcp.install: targets must be a list of claude | codex | opencode | mcp.json',
      );
    }
    if (p.overwrite !== undefined && typeof p.overwrite !== 'boolean') {
      return fail(64, 'pcmcp.install: overwrite must be a boolean');
    }
    const resolve = (map: McpServerInput['env']): Record<string, string> =>
      Object.fromEntries(
        Object.entries(map ?? {}).map(([k, v]) => [
          k,
          'literal' in v ? v.literal : (secrets[v.secret] as string),
        ]),
      );
    const prepared = await prepareMcpInstall(
      { def, env: resolve(def.env), headers: resolve(def.headers) },
      p.targets as McpInstallTarget[],
      { ...(deps.home ? { home: deps.home } : {}), overwrite: p.overwrite === true },
    );
    const writes = prepared.plans.filter((x) => x.action === 'install' || x.action === 'replace');
    // Ask only when something is written: an identical entry or a refusal needs no yes.
    if (deps.confirm && writes.length > 0) {
      const yes = await deps.confirm({
        message: `Write MCP server ${name} from the hub into this machine's agent configs?`,
        detail: `${installRunsLine(def)}${refs.length > 0 ? ` · and its secret ${refs.join(', ')}` : ''} · ${writes
          .map(
            (x) =>
              `${x.file} (${x.action === 'replace' ? 'replaces its entry' : 'adds it'}${x.relaid ? '; the file is laid out again, content unchanged' : ''})`,
          )
          .join(', ')}`,
        command: method,
      });
      if (!yes) return fail(77, `${name}: declined on this machine`);
    }
    const targets = await prepared.apply();
    deps.log?.(`pcmcp: ${name} ${targets.map((t) => `${t.target}=${t.status}`).join(' ')}`);
    const out: PcMcpInstallResult = { name, targets };
    return ok(out);
  } catch (err) {
    return fail(1, `${method}: ${err instanceof Error ? err.message : String(err)}`);
  }
}
