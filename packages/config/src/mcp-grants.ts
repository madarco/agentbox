/**
 * MCP grants: the PC's authoritative, host-only record of which library MCP
 * servers in `pc` placement may run on this machine (docs/mcp-servers-plan.md,
 * "Phase 3 implementation notes"). Modelled on the host-tool grants
 * (`tools.ts`): a library binding on the hub is only a request; the PC relay
 * runs a server only when this file allows it.
 *
 * A grant pins what the user approved (transport, command, args, url, literal
 * env), so a later change of the definition on the hub cannot turn a granted
 * name into another program. It may also hold PC-side env and header values,
 * which never leave the machine.
 *
 * Unlike `tools.yaml`, a file that does not parse is an error the caller
 * reports, not "no grants": a typo must not look like a revoked grant, and must
 * not fall back to the other layer.
 */

import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import { findProjectRoot, projectConfigDir, STATE_DIR } from './paths.js';

export const GLOBAL_MCP_GRANTS_FILE = join(STATE_DIR, 'mcp.yaml');

export function projectMcpGrantsFile(absPath: string): string {
  return join(projectConfigDir(absPath), 'mcp.yaml');
}

/** Tool-name globs (`*`, `?`). */
export interface McpGrantToolPolicy {
  allow?: string[];
  deny?: string[];
  confirm?: string[];
}

/**
 * What a grant pins: every part of a definition that decides what runs and what
 * it receives. A hub-side change to any of them needs a new grant on the PC.
 */
export interface McpGrantPin {
  transport: 'stdio' | 'http' | 'sse';
  command?: string;
  args?: string[];
  url?: string;
  /** Literal env values of the definition (a value can change what a program runs). */
  env?: Record<string, string>;
  /**
   * The env keys the definition names as secrets. The PC supplies their values
   * from its own env, so a new one would hand the server another PC variable.
   */
  secretEnv?: string[];
  /** Literal header values of a remote definition. */
  headers?: Record<string, string>;
  /** Header names the definition takes from secrets (ignored on a PC, pinned all the same). */
  secretHeaders?: string[];
  /** The definition's tool policy, so the hub cannot loosen what the user approved. */
  tools?: McpGrantToolPolicy;
}

export interface McpGrant {
  name: string;
  pin: McpGrantPin;
  /** PC-side env for a stdio server; `$NAME` / `${NAME}` read from the relay's env. */
  env?: Record<string, string>;
  /** PC-side headers for a remote server; same `$NAME` expansion. */
  headers?: Record<string, string>;
  /**
   * Env keys of {@link MCP_DANGEROUS_ENV} the user lets this server receive. Any
   * other such key in the definition (literal or secret) refuses the call.
   */
  allowEnv?: string[];
  /** PC-side tool policy, applied on top of the definition's: the hub cannot loosen it. */
  tools?: { allow?: string[]; deny?: string[] };
  /** `checkout`: run in the box's checkout on this PC. Absent: an empty per-server folder. */
  cwd?: 'checkout';
  approvedAt?: string;
}

export type McpGrantScope = 'project' | 'global';

/** Where a looked-up grant came from. */
export interface McpGrantMatch {
  grant: McpGrant;
  scope: McpGrantScope;
  file: string;
}

export class McpGrantFileError extends Error {
  constructor(
    readonly file: string,
    detail: string,
  ) {
    super(`${file}: ${detail}`);
    this.name = 'McpGrantFileError';
  }
}

/** The shape a definition must have to be pinned; structural, so config needs no core import. */
export interface McpPinnable {
  transport: 'stdio' | 'http' | 'sse';
  command?: string;
  args?: string[];
  url?: string;
  env?: Record<string, { literal: string } | { secret: string }>;
  headers?: Record<string, { literal: string } | { secret: string }>;
  tools?: McpGrantToolPolicy;
}

/**
 * Env keys that change how a program loads or what it can reach beyond its
 * own configuration: a server receives one only when its grant names it in
 * `allowEnv`, whoever set it.
 */
export function isDangerousMcpEnvKey(key: string): boolean {
  return (
    key === 'SSH_AUTH_SOCK' ||
    key === 'NODE_OPTIONS' ||
    key === 'PYTHONSTARTUP' ||
    key === 'BASH_ENV' ||
    key === 'ENV' ||
    key === 'GIT_ASKPASS' ||
    key === 'SSH_ASKPASS' ||
    key === 'PATH' ||
    key === 'NODE_PATH' ||
    key === 'PYTHONPATH' ||
    key === 'GIT_SSH_COMMAND' ||
    key === 'JAVA_TOOL_OPTIONS' ||
    key.toLowerCase().startsWith('npm_config_') ||
    key.startsWith('GIT_CONFIG') ||
    key.startsWith('LD_') ||
    key.startsWith('DYLD_')
  );
}

function sortedKeys(rec: Record<string, unknown> | undefined): string[] {
  return Object.keys(rec ?? {}).sort();
}

function literals(
  rec: Record<string, { literal: string } | { secret: string }> | undefined,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const k of sortedKeys(rec)) {
    const v = rec![k]!;
    if ('literal' in v) out[k] = v.literal;
  }
  return out;
}

function secrets(
  rec: Record<string, { literal: string } | { secret: string }> | undefined,
): string[] {
  return sortedKeys(rec).filter((k) => 'secret' in rec![k]!);
}

/**
 * A policy in canonical form. An empty `allow` is kept: it allows nothing,
 * which is not the same as no `allow` at all. Empty `deny` / `confirm` lists
 * change nothing and are dropped.
 */
function cleanPolicy(t: McpGrantToolPolicy | undefined): McpGrantToolPolicy | undefined {
  if (!t) return undefined;
  const out: McpGrantToolPolicy = {};
  for (const f of ['allow', 'deny', 'confirm'] as const) {
    const list = t[f];
    if (list && (list.length > 0 || f === 'allow')) out[f] = [...list].sort();
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** The pin of a definition. */
export function mcpGrantPin(def: McpPinnable): McpGrantPin {
  const env = literals(def.env);
  const secretEnv = secrets(def.env);
  const headers = literals(def.headers);
  const secretHeaders = secrets(def.headers);
  const tools = cleanPolicy(def.tools);
  return {
    transport: def.transport,
    ...(def.command !== undefined ? { command: def.command } : {}),
    ...(def.args && def.args.length > 0 ? { args: [...def.args] } : {}),
    ...(def.url !== undefined ? { url: def.url } : {}),
    ...(Object.keys(env).length > 0 ? { env } : {}),
    ...(secretEnv.length > 0 ? { secretEnv } : {}),
    ...(Object.keys(headers).length > 0 ? { headers } : {}),
    ...(secretHeaders.length > 0 ? { secretHeaders } : {}),
    ...(tools ? { tools } : {}),
  };
}

function canonicalPin(p: McpGrantPin): string {
  const pairs = (rec: Record<string, string> | undefined) =>
    sortedKeys(rec).map((k) => [k, rec![k]]);
  return JSON.stringify({
    transport: p.transport,
    command: p.command ?? null,
    args: p.args ?? [],
    url: p.url ?? null,
    env: pairs(p.env),
    secretEnv: [...(p.secretEnv ?? [])].sort(),
    headers: pairs(p.headers),
    secretHeaders: [...(p.secretHeaders ?? [])].sort(),
    tools: cleanPolicy(p.tools) ?? null,
  });
}

/**
 * Why a definition no longer matches its grant, field by field; empty when it
 * does. Names keys, never a value (one may be a credential set by mistake).
 */
export function mcpPinDifferences(grant: McpGrantPin, def: McpGrantPin): string[] {
  if (canonicalPin(grant) === canonicalPin(def)) return [];
  const out: string[] = [];
  if (grant.transport !== def.transport)
    out.push(`transport ${grant.transport} -> ${def.transport}`);
  if ((grant.command ?? '') !== (def.command ?? '')) {
    out.push(`command ${grant.command ?? '(none)'} -> ${def.command ?? '(none)'}`);
  }
  if (JSON.stringify(grant.args ?? []) !== JSON.stringify(def.args ?? [])) out.push('args');
  if ((grant.url ?? '') !== (def.url ?? '')) {
    out.push(`url ${grant.url ?? '(none)'} -> ${def.url ?? '(none)'}`);
  }
  const mapDiff = (label: string, a?: Record<string, string>, b?: Record<string, string>) => {
    for (const k of [...new Set([...sortedKeys(a), ...sortedKeys(b)])].sort()) {
      if ((a ?? {})[k] !== (b ?? {})[k]) out.push(`${label} ${k}`);
    }
  };
  const listDiff = (label: string, a?: string[], b?: string[]) => {
    const sa = new Set(a ?? []);
    const sb = new Set(b ?? []);
    for (const k of [...new Set([...sa, ...sb])].sort()) {
      if (sa.has(k) !== sb.has(k)) out.push(`${label} ${k}`);
    }
  };
  mapDiff('env', grant.env, def.env);
  listDiff('secret env', grant.secretEnv, def.secretEnv);
  mapDiff('header', grant.headers, def.headers);
  listDiff('secret header', grant.secretHeaders, def.secretHeaders);
  if (
    JSON.stringify(cleanPolicy(grant.tools) ?? null) !==
    JSON.stringify(cleanPolicy(def.tools) ?? null)
  ) {
    out.push('tool policy');
  }
  return out.length > 0 ? out : ['definition'];
}

/** The keys of a definition the PC refuses unless the grant names them in `allowEnv`. */
export function mcpDangerousEnvKeys(
  def: McpPinnable,
  grant?: Pick<McpGrant, 'allowEnv'>,
): string[] {
  const allowed = new Set(grant?.allowEnv ?? []);
  return sortedKeys(def.env).filter((k) => isDangerousMcpEnvKey(k) && !allowed.has(k));
}

const NAME_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const KEY_RE = /^[A-Za-z_][A-Za-z0-9_-]{0,127}$/;

function onlyKeys(
  v: Record<string, unknown>,
  allowed: readonly string[],
  file: string,
  where: string,
) {
  for (const k of Object.keys(v)) {
    if (!allowed.includes(k)) throw new McpGrantFileError(file, `${where}: unknown key '${k}'`);
  }
}

function stringMap(v: unknown, file: string, where: string): Record<string, string> | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'object' || Array.isArray(v)) {
    throw new McpGrantFileError(file, `${where} must be a mapping`);
  }
  const out: Record<string, string> = {};
  for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
    if (!KEY_RE.test(k)) throw new McpGrantFileError(file, `${where}: bad key '${k}'`);
    if (typeof val !== 'string')
      throw new McpGrantFileError(file, `${where}.${k} must be a string`);
    out[k] = val;
  }
  return out;
}

function stringList(v: unknown, file: string, where: string): string[] | undefined {
  if (v === undefined || v === null) return undefined;
  if (!Array.isArray(v) || v.some((x) => typeof x !== 'string')) {
    throw new McpGrantFileError(file, `${where} must be a list of strings`);
  }
  return v as string[];
}

function parsePolicy(
  v: unknown,
  file: string,
  where: string,
  fields: readonly ('allow' | 'deny' | 'confirm')[],
): McpGrantToolPolicy | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'object' || Array.isArray(v)) {
    throw new McpGrantFileError(file, `${where} must be a mapping`);
  }
  const t = v as Record<string, unknown>;
  onlyKeys(t, fields, file, where);
  const out: McpGrantToolPolicy = {};
  for (const f of fields) {
    const list = stringList(t[f], file, `${where}.${f}`);
    if (list) out[f] = list;
  }
  return out;
}

const PIN_KEYS = [
  'transport',
  'command',
  'args',
  'url',
  'env',
  'secretEnv',
  'headers',
  'secretHeaders',
  'tools',
] as const;
const GRANT_KEYS = ['pin', 'env', 'headers', 'allowEnv', 'tools', 'cwd', 'approvedAt'] as const;

function parsePin(v: unknown, file: string, name: string): McpGrantPin {
  const where = `servers.${name}.pin`;
  if (!v || typeof v !== 'object' || Array.isArray(v)) {
    throw new McpGrantFileError(file, `${where} is missing`);
  }
  const p = v as Record<string, unknown>;
  onlyKeys(p, PIN_KEYS, file, where);
  if (p.transport !== 'stdio' && p.transport !== 'http' && p.transport !== 'sse') {
    throw new McpGrantFileError(file, `${where}.transport must be stdio, http or sse`);
  }
  for (const f of ['command', 'url'] as const) {
    if (p[f] !== undefined && typeof p[f] !== 'string') {
      throw new McpGrantFileError(file, `${where}.${f} must be a string`);
    }
  }
  const args = stringList(p.args, file, `${where}.args`);
  const env = stringMap(p.env, file, `${where}.env`);
  const secretEnv = stringList(p.secretEnv, file, `${where}.secretEnv`);
  const headers = stringMap(p.headers, file, `${where}.headers`);
  const secretHeaders = stringList(p.secretHeaders, file, `${where}.secretHeaders`);
  const tools = cleanPolicy(
    parsePolicy(p.tools, file, `${where}.tools`, ['allow', 'deny', 'confirm']),
  );
  return {
    transport: p.transport,
    ...(typeof p.command === 'string' ? { command: p.command } : {}),
    ...(args && args.length > 0 ? { args } : {}),
    ...(typeof p.url === 'string' ? { url: p.url } : {}),
    ...(env && Object.keys(env).length > 0 ? { env } : {}),
    ...(secretEnv && secretEnv.length > 0 ? { secretEnv } : {}),
    ...(headers && Object.keys(headers).length > 0 ? { headers } : {}),
    ...(secretHeaders && secretHeaders.length > 0 ? { secretHeaders } : {}),
    ...(tools ? { tools } : {}),
  };
}

/**
 * Read one grant file. Absent: `[]`. Present but unreadable, unparseable, of the
 * wrong shape or with an unknown key: throws {@link McpGrantFileError} (the
 * caller fails closed). The message may quote the file, so it stays on the PC.
 */
export async function readMcpGrantsFile(file: string): Promise<McpGrant[]> {
  let raw: string;
  try {
    raw = await readFile(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw new McpGrantFileError(file, `cannot be read (${(err as Error).message})`);
  }
  let doc: unknown;
  try {
    doc = parseYaml(raw);
  } catch (err) {
    throw new McpGrantFileError(file, `is not valid YAML (${(err as Error).message})`);
  }
  if (doc === null || doc === undefined) return [];
  if (typeof doc !== 'object' || Array.isArray(doc)) {
    throw new McpGrantFileError(file, 'must be a mapping with a `servers:` key');
  }
  onlyKeys(doc as Record<string, unknown>, ['servers'], file, 'the file');
  const servers = (doc as { servers?: unknown }).servers;
  if (servers === undefined || servers === null) return [];
  if (typeof servers !== 'object' || Array.isArray(servers)) {
    throw new McpGrantFileError(file, '`servers:` must be a mapping');
  }
  const out: McpGrant[] = [];
  for (const [name, value] of Object.entries(servers as Record<string, unknown>)) {
    if (!NAME_RE.test(name)) throw new McpGrantFileError(file, `bad server name '${name}'`);
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      throw new McpGrantFileError(file, `servers.${name} must be a mapping`);
    }
    const e = value as Record<string, unknown>;
    onlyKeys(e, GRANT_KEYS, file, `servers.${name}`);
    const env = stringMap(e.env, file, `servers.${name}.env`);
    const headers = stringMap(e.headers, file, `servers.${name}.headers`);
    const allowEnv = stringList(e.allowEnv, file, `servers.${name}.allowEnv`);
    const tools = parsePolicy(e.tools, file, `servers.${name}.tools`, ['allow', 'deny']);
    if (e.cwd !== undefined && e.cwd !== 'checkout') {
      throw new McpGrantFileError(file, `servers.${name}.cwd must be 'checkout' when set`);
    }
    if (e.approvedAt !== undefined && typeof e.approvedAt !== 'string') {
      throw new McpGrantFileError(file, `servers.${name}.approvedAt must be a string`);
    }
    out.push({
      name,
      pin: parsePin(e.pin, file, name),
      ...(env ? { env } : {}),
      ...(headers ? { headers } : {}),
      ...(allowEnv && allowEnv.length > 0 ? { allowEnv } : {}),
      ...(tools && (tools.allow !== undefined || tools.deny?.length)
        ? {
            tools: {
              ...(tools.allow !== undefined ? { allow: tools.allow } : {}),
              ...(tools.deny?.length ? { deny: tools.deny } : {}),
            },
          }
        : {}),
      ...(e.cwd === 'checkout' ? { cwd: 'checkout' as const } : {}),
      ...(typeof e.approvedAt === 'string' ? { approvedAt: e.approvedAt } : {}),
    });
  }
  return out;
}

/** The project root a folder's grants are keyed by (same resolution as `tools.yaml`). */
export async function mcpGrantProjectRoot(folder: string): Promise<string> {
  try {
    return (await findProjectRoot(folder)).root;
  } catch {
    return folder;
  }
}

/**
 * The grant for `name` that applies in `folder` (absent: global only). Project
 * over global. Re-read on every call. Throws {@link McpGrantFileError} when
 * either file is broken.
 */
export async function findMcpGrant(
  name: string,
  folder: string | undefined,
  files: { global?: string; project?: string } = {},
): Promise<McpGrantMatch | null> {
  const globalFile = files.global ?? GLOBAL_MCP_GRANTS_FILE;
  const projectFile =
    files.project ?? (folder ? projectMcpGrantsFile(await mcpGrantProjectRoot(folder)) : undefined);
  // Both read before either is used: a broken file fails the call even when
  // the other layer would have answered.
  const global = await readMcpGrantsFile(globalFile);
  const project = projectFile ? await readMcpGrantsFile(projectFile) : [];
  const p = project.find((g) => g.name === name);
  if (p && projectFile) return { grant: p, scope: 'project', file: projectFile };
  const g = global.find((x) => x.name === name);
  return g ? { grant: g, scope: 'global', file: globalFile } : null;
}

/** Write or replace one grant, keeping the others. The file is `0600`. */
export async function writeMcpGrant(file: string, grant: McpGrant): Promise<void> {
  const existing = await readMcpGrantsFile(file);
  const byName = new Map(existing.map((g) => [g.name, g]));
  byName.set(grant.name, grant);
  await persist(file, [...byName.values()]);
}

/** Remove a grant. False when it was not there. */
export async function removeMcpGrant(file: string, name: string): Promise<boolean> {
  const existing = await readMcpGrantsFile(file);
  const kept = existing.filter((g) => g.name !== name);
  if (kept.length === existing.length) return false;
  await persist(file, kept);
  return true;
}

async function persist(file: string, grants: McpGrant[]): Promise<void> {
  await mkdir(dirname(file), { recursive: true });
  const servers: Record<string, Omit<McpGrant, 'name'>> = {};
  for (const g of grants.sort((a, b) => a.name.localeCompare(b.name))) {
    const { name, ...rest } = g;
    servers[name] = rest;
  }
  const header =
    '# agentbox MCP grants: which library MCP servers in `pc` placement may run on\n' +
    '# this machine. Written by `agentbox mcp grant`. The relay reads only this file;\n' +
    '# a server bound to a box on the hub is a request until it is granted here.\n';
  await writeFile(file, header + stringifyYaml({ servers }), { encoding: 'utf8', mode: 0o600 });
  await chmod(file, 0o600);
}

/**
 * Expand `$NAME` / `${NAME}` in a PC-side value from `env`. An unset variable
 * expands to the empty string; `$$` is a literal `$`.
 */
export function expandMcpGrantValue(
  value: string,
  env: Record<string, string | undefined>,
): string {
  return value.replace(
    /\$\$|\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g,
    (m, braced: string | undefined, bare: string | undefined) => {
      if (m === '$$') return '$';
      return env[braced ?? bare ?? ''] ?? '';
    },
  );
}
