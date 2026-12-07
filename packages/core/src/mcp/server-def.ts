/**
 * An MCP server in the hub's library (docs/mcp-servers-plan.md): the definition
 * holds no secret value, only references to keys stored next to it in custody
 * (`mcp/secrets/<name>/<KEY>`). Pure: validation, canonical form, version.
 */
import { createHash, createHmac } from 'node:crypto';

export type McpTransport = 'stdio' | 'http' | 'sse';
export type McpPlacement = 'box' | 'hub' | 'pc';

export const MCP_TRANSPORTS: readonly McpTransport[] = ['stdio', 'http', 'sse'];
export const MCP_PLACEMENTS: readonly McpPlacement[] = ['box', 'hub', 'pc'];

/** A value in `env` / `headers`: inline, or the key of a stored secret of this server. */
export type McpValue = { literal: string } | { secret: string };

/** Tool-name globs, applied host-side (hub and pc placement). */
export interface McpToolPolicy {
  allow?: string[];
  deny?: string[];
  confirm?: string[];
}

export type McpServerSource =
  | { kind: 'pc-scan'; hostId: string; file: string }
  | { kind: 'manual' }
  | { kind: 'project'; repoKey: string };

export interface McpServerDef {
  /** Unique per owner; the entry key in every agent's config. */
  name: string;
  transport: McpTransport;
  command?: string;
  args?: string[];
  url?: string;
  env?: Record<string, McpValue>;
  headers?: Record<string, McpValue>;
  placement: McpPlacement;
  /** pc placement: which enrolled PC runs it (default: the box's origin PC). */
  pcHostId?: string;
  tools?: McpToolPolicy;
  /** Off = in the library but delivered to no box. Absent = on. */
  enabled?: boolean;
  /**
   * hub and pc placement: how long one proxied message may take, in ms
   * ({@link mcpForwardTimeoutMs}). Absent = {@link MCP_DEFAULT_FORWARD_TIMEOUT_MS}.
   */
  timeoutMs?: number;
  /** The agents whose PC config it came from (information only). */
  agents?: string[];
  source: McpServerSource;
  /** sha256 of the canonical definition plus each secret's sha256. */
  version: string;
  userId?: string | null;
  teamId?: string | null;
}

/** What a writer sends: everything but the computed `version`. */
export type McpServerInput = Omit<McpServerDef, 'version'>;

/** One stored secret, as every read reports it: never the value. */
export interface McpSecretStatus {
  key: string;
  set: boolean;
  updatedAt?: string;
}

/**
 * A config key in claude, codex (a bare TOML key) and opencode alike. Lowercase
 * only, like skill names: the name is a custody path segment, and on a
 * case-insensitive disk (a macOS hub) `Linear` and `linear` are one file.
 */
export const MCP_SERVER_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
/** An env var or an HTTP header name; also one custody path segment. */
export const MCP_SECRET_KEY_RE = /^[A-Za-z_][A-Za-z0-9_-]{0,127}$/;

const MAX_ARGS = 64;
const MAX_VALUE = 8192;
const MAX_ENTRIES = 64;
const MAX_GLOBS = 128;

/** Entry names ctl writes itself: the hub's own server and the aggregating entry. */
/** A proxied (hub or pc) message's default time limit. */
export const MCP_DEFAULT_FORWARD_TIMEOUT_MS = 5 * 60_000;
export const MCP_MIN_FORWARD_TIMEOUT_MS = 1_000;
/**
 * The longest a server may set. A cloud box's RPC is parked on the host-action
 * queue, which expires a call after 15 min (`DEFAULT_HOST_ACTION_MAX_AGE_MS`).
 */
export const MCP_MAX_FORWARD_TIMEOUT_MS = 14 * 60_000;
/**
 * What the box's side adds on top of {@link mcpForwardTimeoutMs}: the relay
 * answers a timeout itself, and that answer still has to travel back.
 */
export const MCP_FORWARD_MARGIN_MS = 30_000;

/** How long the relay waits on a proxied server for one message. */
export function mcpForwardTimeoutMs(def: Pick<McpServerDef, 'timeoutMs'>): number {
  const t = def.timeoutMs;
  if (typeof t !== 'number' || !Number.isFinite(t)) return MCP_DEFAULT_FORWARD_TIMEOUT_MS;
  return Math.min(MCP_MAX_FORWARD_TIMEOUT_MS, Math.max(MCP_MIN_FORWARD_TIMEOUT_MS, Math.round(t)));
}

const RESERVED_NAMES = new Set(['agentbox', 'servers']);

export function mcpServerNameProblem(name: unknown): string | null {
  if (typeof name !== 'string' || !MCP_SERVER_NAME_RE.test(name)) {
    return 'name must be 1-64 lowercase letters, digits, "-" or "_", starting with a letter or digit';
  }
  if (RESERVED_NAMES.has(name)) return `'${name}' is reserved for AgentBox's own entries`;
  return null;
}

/**
 * Whether a key names a secret by convention: env vars and headers such as
 * `API_KEY`, `GITHUB_TOKEN`, `CLIENT_SECRET`, `Authorization`. The seed splits
 * these into custody even when the value itself does not look like one.
 */
export function looksLikeSecretKey(key: string): boolean {
  return /key|token|secret|passw(or)?d|credential|auth|cookie|session|private/i.test(key);
}

type Result<T> = { ok: true; value: T } | { ok: false; error: string };

function isRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function stringList(raw: unknown, what: string, max: number): Result<string[] | undefined> {
  if (raw === undefined) return { ok: true, value: undefined };
  if (!Array.isArray(raw) || raw.length > max || !raw.every((s) => typeof s === 'string')) {
    return { ok: false, error: `${what} must be a list of at most ${String(max)} strings` };
  }
  if (raw.some((s: string) => s.length > MAX_VALUE)) {
    return { ok: false, error: `${what} has a value over ${String(MAX_VALUE)} characters` };
  }
  return { ok: true, value: [...(raw as string[])] };
}

function valueMap(
  raw: unknown,
  what: 'env' | 'headers',
): Result<Record<string, McpValue> | undefined> {
  if (raw === undefined) return { ok: true, value: undefined };
  if (!isRecord(raw)) return { ok: false, error: `${what} must be an object` };
  const entries = Object.entries(raw);
  if (entries.length > MAX_ENTRIES) {
    return { ok: false, error: `${what} has more than ${String(MAX_ENTRIES)} entries` };
  }
  const out: Record<string, McpValue> = {};
  for (const [key, v] of entries) {
    if (!MCP_SECRET_KEY_RE.test(key))
      return { ok: false, error: `${what} key '${key}' is not valid` };
    if (isRecord(v) && typeof v.literal === 'string' && Object.keys(v).length === 1) {
      if (v.literal.length > MAX_VALUE) {
        return { ok: false, error: `${what}.${key} is over ${String(MAX_VALUE)} characters` };
      }
      out[key] = { literal: v.literal };
    } else if (isRecord(v) && typeof v.secret === 'string' && Object.keys(v).length === 1) {
      if (!MCP_SECRET_KEY_RE.test(v.secret)) {
        return { ok: false, error: `${what}.${key} names an invalid secret key '${v.secret}'` };
      }
      out[key] = { secret: v.secret };
    } else {
      return {
        ok: false,
        error: `${what}.${key} must be {literal: string} or {secret: string}`,
      };
    }
  }
  return { ok: true, value: out };
}

function parseSource(raw: unknown): Result<McpServerSource> {
  if (raw === undefined) return { ok: true, value: { kind: 'manual' } };
  if (!isRecord(raw)) return { ok: false, error: 'source must be an object' };
  if (raw.kind === 'manual') return { ok: true, value: { kind: 'manual' } };
  if (raw.kind === 'pc-scan' && typeof raw.hostId === 'string' && typeof raw.file === 'string') {
    return { ok: true, value: { kind: 'pc-scan', hostId: raw.hostId, file: raw.file } };
  }
  if (raw.kind === 'project' && typeof raw.repoKey === 'string') {
    return { ok: true, value: { kind: 'project', repoKey: raw.repoKey } };
  }
  return { ok: false, error: 'source must be manual, pc-scan {hostId, file} or project {repoKey}' };
}

function parseUrl(raw: unknown): Result<string> {
  if (typeof raw !== 'string' || raw.length > MAX_VALUE) {
    return { ok: false, error: 'an http or sse server needs a url' };
  }
  try {
    const u = new URL(raw);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') {
      return { ok: false, error: 'url must be http or https' };
    }
  } catch {
    return { ok: false, error: `url is not valid: ${raw}` };
  }
  return { ok: true, value: raw };
}

/**
 * Validate a definition a client sent (API body, seed upload). Unknown fields
 * are dropped; `version` is ignored, the library computes it.
 */
export function parseMcpServerInput(raw: unknown): Result<McpServerInput> {
  if (!isRecord(raw)) return { ok: false, error: 'a server definition must be an object' };
  const nameProblem = mcpServerNameProblem(raw.name);
  if (nameProblem) return { ok: false, error: nameProblem };
  const name = raw.name as string;
  const transport = raw.transport ?? (raw.url !== undefined ? 'http' : 'stdio');
  if (!MCP_TRANSPORTS.includes(transport as McpTransport)) {
    return { ok: false, error: `transport must be ${MCP_TRANSPORTS.join(' | ')}` };
  }
  const placement = raw.placement ?? 'box';
  if (!MCP_PLACEMENTS.includes(placement as McpPlacement)) {
    return { ok: false, error: `placement must be ${MCP_PLACEMENTS.join(' | ')}` };
  }
  const out: McpServerInput = {
    name,
    transport: transport as McpTransport,
    placement: placement as McpPlacement,
    source: { kind: 'manual' },
  };
  if (out.transport === 'stdio') {
    if (typeof raw.command !== 'string' || raw.command.trim() === '' || raw.command.length > 1024) {
      return { ok: false, error: 'a stdio server needs a command' };
    }
    out.command = raw.command;
    const args = stringList(raw.args, 'args', MAX_ARGS);
    if (!args.ok) return args;
    if (args.value) out.args = args.value;
    const env = valueMap(raw.env, 'env');
    if (!env.ok) return env;
    if (env.value) out.env = env.value;
    if (raw.url !== undefined) return { ok: false, error: 'a stdio server takes no url' };
    if (raw.headers !== undefined) return { ok: false, error: 'a stdio server takes no headers' };
  } else {
    const url = parseUrl(raw.url);
    if (!url.ok) return url;
    out.url = url.value;
    const headers = valueMap(raw.headers, 'headers');
    if (!headers.ok) return headers;
    if (headers.value) out.headers = headers.value;
    if (raw.command !== undefined)
      return { ok: false, error: `an ${out.transport} server takes no command` };
  }
  if (raw.pcHostId !== undefined) {
    if (typeof raw.pcHostId !== 'string' || raw.pcHostId.length > 128) {
      return { ok: false, error: 'pcHostId must be a device id' };
    }
    out.pcHostId = raw.pcHostId;
  }
  if (raw.tools !== undefined) {
    if (!isRecord(raw.tools))
      return { ok: false, error: 'tools must be {allow?, deny?, confirm?}' };
    const tools: McpToolPolicy = {};
    for (const k of ['allow', 'deny', 'confirm'] as const) {
      const list = stringList(raw.tools[k], `tools.${k}`, MAX_GLOBS);
      if (!list.ok) return list;
      if (list.value) tools[k] = list.value;
    }
    out.tools = tools;
  }
  if (raw.enabled !== undefined) {
    if (typeof raw.enabled !== 'boolean') return { ok: false, error: 'enabled must be a boolean' };
    out.enabled = raw.enabled;
  }
  if (raw.timeoutMs !== undefined) {
    const t = raw.timeoutMs;
    if (
      typeof t !== 'number' ||
      !Number.isInteger(t) ||
      t < MCP_MIN_FORWARD_TIMEOUT_MS ||
      t > MCP_MAX_FORWARD_TIMEOUT_MS
    ) {
      return {
        ok: false,
        error: `timeoutMs must be a whole number of ms from ${String(MCP_MIN_FORWARD_TIMEOUT_MS)} to ${String(MCP_MAX_FORWARD_TIMEOUT_MS)}`,
      };
    }
    out.timeoutMs = t;
  }
  const agents = stringList(raw.agents, 'agents', 16);
  if (!agents.ok) return agents;
  if (agents.value) out.agents = agents.value;
  const source = parseSource(raw.source);
  if (!source.ok) return source;
  out.source = source.value;
  if (raw.userId !== undefined) out.userId = typeof raw.userId === 'string' ? raw.userId : null;
  if (raw.teamId !== undefined) out.teamId = typeof raw.teamId === 'string' ? raw.teamId : null;
  return { ok: true, value: out };
}

/** Every secret key a definition references, sorted, once each. */
export function mcpSecretRefs(def: Pick<McpServerDef, 'env' | 'headers'>): string[] {
  const keys = new Set<string>();
  for (const map of [def.env, def.headers]) {
    for (const v of Object.values(map ?? {})) if ('secret' in v) keys.add(v.secret);
  }
  return [...keys].sort();
}

function canonical(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(canonical);
  if (isRecord(v)) {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(v).sort()) if (v[k] !== undefined) out[k] = canonical(v[k]);
    return out;
  }
  return v;
}

/** Key-order independent JSON, for hashing and comparing definitions. */
export function canonicalMcpJson(v: unknown): string {
  return JSON.stringify(canonical(v));
}

/**
 * The version: what a box would run changes exactly when this does. A secret
 * enters only as an HMAC of its sha256 under a key that never leaves the hub
 * (`mcp/.version-key`): the version is shown to members and boxes, and a bare
 * hash of a weak secret could be checked against guesses.
 */
export function computeMcpVersion(
  def: McpServerInput | McpServerDef,
  secretSha256: Readonly<Record<string, string>>,
  key: Buffer,
): string {
  const rest: Record<string, unknown> = { ...def };
  delete rest.version;
  const secrets: Record<string, string> = {};
  for (const k of mcpSecretRefs(def)) {
    const sha = secretSha256[k];
    secrets[k] = sha ? createHmac('sha256', key).update(sha).digest('hex') : '';
  }
  return createHash('sha256')
    .update(canonicalMcpJson({ def: rest, secrets }))
    .digest('hex')
    .slice(0, 16);
}
