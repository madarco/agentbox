/**
 * Project requests (docs/mcp-servers-plan.md, Phase 4): the MCP servers a
 * repo's own files ask for (`.mcp.json`, claude's per-project servers,
 * `agentbox.yaml mcp:`). A request is never a grant: it reaches the library
 * and a box only after a person says yes. Pure; the CLI parses with it before
 * anything leaves the PC and the hub parses again before it stores anything.
 */
import { createHash } from 'node:crypto';
import {
  BOX_MCP_RUNNERS,
  canonicalMcpJson,
  credentialIn,
  looksLikeMcpSecretValue,
  looksLikeSecretKey,
  MCP_SECRET_KEY_RE,
  mcpPlainSecretProblem,
  mcpSecretRefs,
  mcpServerNameProblem,
  normalizeMcpRunner,
  parseMcpServerInput,
  type McpPlacement,
  type McpServerDef,
  type McpServerInput,
  type McpValue,
} from './server-def.js';

/** Where a request was read. */
export type McpRequestOrigin = 'agentbox.yaml' | '.mcp.json' | 'claude-project';
export const MCP_REQUEST_ORIGINS: readonly McpRequestOrigin[] = [
  'agentbox.yaml',
  '.mcp.json',
  'claude-project',
];

/** A parsed request: a server definition to store, or a library server to bind. */
export type McpRequestBody = { kind: 'define'; def: McpServerInput } | { kind: 'bind' };

export interface McpRequest {
  name: string;
  origin: McpRequestOrigin;
  body: McpRequestBody;
}

export type McpRequestState = 'pending' | 'approved' | 'declined';

type Result<T> = { ok: true; value: T } | { ok: false; error: string };

function isRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

/** Library name for a name a config spells: lowercase, `-` for anything else, at most 64. */
export function mcpLibraryName(hostName: string): string {
  return (
    hostName
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, '-')
      // `__` separates a server from its tool in the aggregated names.
      .replace(/_{2,}/g, '_')
      .replace(/^[-_]+/, '')
      .slice(0, 64)
  );
}

const VAR_REF = /\$\{[A-Za-z_][A-Za-z0-9_]*(?::-[^}]*)?\}|\$[A-Za-z_][A-Za-z0-9_]*/;
const HOST_ONLY_ROOTS = [
  '/Applications/',
  '/Users/',
  '/home/',
  '/opt/homebrew/',
  '/Library/',
  '/System/',
  '/private/',
];
const BOX_COMMANDS = new Set([...BOX_MCP_RUNNERS, 'docker', 'bash', 'sh', 'git']);
const LOCAL_HOSTS = new Set([
  'localhost',
  '127.0.0.1',
  '::1',
  '[::1]',
  '0.0.0.0',
  'host.docker.internal',
]);

/**
 * Placement for a requested server, by the seed scan's rule: a url is `hub`,
 * a localhost url `pc`; a stdio server the box can run is `box`, one that
 * needs this PC (an absolute path, a runner the image lacks) `pc`.
 */
export function requestMcpPlacement(
  def: Pick<McpServerInput, 'transport' | 'command' | 'url' | 'args'>,
): McpPlacement {
  if (def.transport !== 'stdio') {
    try {
      return LOCAL_HOSTS.has(new URL(def.url ?? '').hostname) ? 'pc' : 'hub';
    } catch {
      return 'pc';
    }
  }
  // A repo's own server under `/workspace/...` is in the box; a PC path is not.
  const onPc = (p: string) => p.startsWith('~') || HOST_ONLY_ROOTS.some((r) => p.startsWith(r));
  if ((def.args ?? []).some((a) => onPc(a) || onPc(a.slice(a.indexOf('=') + 1)))) return 'pc';
  const command = normalizeMcpRunner(def.command ?? '');
  return BOX_COMMANDS.has(command) ? 'box' : 'pc';
}

function strings(v: unknown, what: string): Result<string[]> {
  if (v === undefined) return { ok: true, value: [] };
  if (!Array.isArray(v) || !v.every((s) => typeof s === 'string')) {
    return { ok: false, error: `${what} must be a list of strings` };
  }
  return { ok: true, value: [...(v as string[])] };
}

function stringMap(v: unknown, what: string): Result<Record<string, string>> {
  if (v === undefined) return { ok: true, value: {} };
  if (!isRecord(v)) return { ok: false, error: `${what} must be a mapping` };
  const out: Record<string, string> = {};
  for (const [k, val] of Object.entries(v)) {
    if (typeof val === 'string') out[k] = val;
    else if (typeof val === 'number' || typeof val === 'boolean') out[k] = String(val);
    else return { ok: false, error: `${what}.${k} must be a string` };
  }
  return { ok: true, value: out };
}

/**
 * Whether a request's env or header value must not travel: a `${VAR}`
 * reference, or a value the Phase 1 seed would store as a secret (a secret-named
 * key, a value shaped like a token or credential). Such a value becomes a
 * `{secret: KEY}` reference and is dropped: the request names the key, a
 * person sets its value in the library.
 */
export function mcpRequestValueIsSecret(
  key: string,
  value: string,
  what: 'env' | 'headers',
): boolean {
  return (
    VAR_REF.test(value) ||
    looksLikeSecretKey(key) ||
    looksLikeMcpSecretValue(value) ||
    credentialIn(value) !== null ||
    (what === 'headers' && /^(authorization|cookie|proxy-authorization)$/i.test(key))
  );
}

/** Control characters out: a name or command a repo wrote must not drive the terminal. */
export function printableMcpText(text: string): string {
  return text.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, '?');
}

/**
 * Each value becomes a literal or, when it must not travel
 * ({@link mcpRequestValueIsSecret}), a secret reference named after its key.
 */
function requestValues(
  values: Record<string, string>,
  what: 'env' | 'headers',
): Result<Record<string, McpValue> | undefined> {
  const keys = Object.keys(values);
  if (keys.length === 0) return { ok: true, value: undefined };
  const out: Record<string, McpValue> = {};
  for (const key of keys) {
    if (!MCP_SECRET_KEY_RE.test(key))
      return { ok: false, error: `${what} key '${key}' is not valid` };
    const value = values[key]!;
    out[key] = mcpRequestValueIsSecret(key, value, what) ? { secret: key } : { literal: value };
  }
  return { ok: true, value: out };
}

const ENTRY_KEYS = new Set(['type', 'command', 'args', 'env', 'url', 'headers', 'name']);

/**
 * One entry in claude's `.mcp.json` shape (`{command, args, env}` or `{type?,
 * url, headers}`) as a request of `repoKey`. A value from anyone's environment
 * is kept as a reference; a credential written into the file refuses the
 * entry, so the value goes nowhere.
 */
export function parseMcpRequestEntry(
  hostName: string,
  raw: unknown,
  repoKey: string,
): Result<McpServerInput> {
  const name = mcpLibraryName(hostName);
  const nameProblem = mcpServerNameProblem(name);
  if (nameProblem) return { ok: false, error: nameProblem };
  if (name === 'agentbox' || name === 'servers') {
    return { ok: false, error: `'${name}' is AgentBox's own entry, not a library server` };
  }
  if (!isRecord(raw)) return { ok: false, error: 'not an MCP server entry' };
  const unknown = Object.keys(raw).find((k) => !ENTRY_KEYS.has(k));
  if (unknown) return { ok: false, error: `'${unknown}' is not a known field` };
  const type = raw.type;
  let def: Record<string, unknown>;
  if (raw.url !== undefined) {
    if (typeof raw.url !== 'string') return { ok: false, error: 'url must be a string' };
    if (type !== undefined && !['http', 'sse', 'streamable-http'].includes(type as string)) {
      return { ok: false, error: `type '${String(type)}' does not take a url` };
    }
    if (VAR_REF.test(raw.url)) {
      return { ok: false, error: 'its url reads ${VAR}; a value there is plain to every box' };
    }
    const headers = stringMap(raw.headers, 'headers');
    if (!headers.ok) return headers;
    const h = requestValues(headers.value, 'headers');
    if (!h.ok) return h;
    def = {
      name,
      transport: type === 'sse' ? 'sse' : 'http',
      url: raw.url,
      ...(h.value ? { headers: h.value } : {}),
    };
  } else {
    if (type !== undefined && type !== 'stdio') {
      return { ok: false, error: `type '${String(type)}' needs a url` };
    }
    if (typeof raw.command !== 'string' || raw.command.trim() === '') {
      return { ok: false, error: 'an entry needs a command or a url' };
    }
    const args = strings(raw.args, 'args');
    if (!args.ok) return args;
    if ([raw.command, ...args.value].some((v) => VAR_REF.test(v))) {
      return {
        ok: false,
        error: 'its command or args read ${VAR}; a value there is plain to every box',
      };
    }
    const env = stringMap(raw.env, 'env');
    if (!env.ok) return env;
    const e = requestValues(env.value, 'env');
    if (!e.ok) return e;
    def = {
      name,
      transport: 'stdio',
      command: normalizeMcpRunner(raw.command),
      ...(args.value.length > 0 ? { args: args.value } : {}),
      ...(e.value ? { env: e.value } : {}),
    };
  }
  def.placement = requestMcpPlacement(def as Pick<McpServerInput, 'transport'>);
  def.source = { kind: 'project', repoKey };
  // The library's own check, credential rules included.
  const parsed = parseMcpServerInput(def);
  if (!parsed.ok) {
    return {
      ok: false,
      error: `${parsed.error}; write \${VAR} instead and set the value in the hub library`,
    };
  }
  return parsed;
}

/**
 * A request as the hub receives it, checked again: the definition must be a
 * project server of `repoKey` with no credential in a plain field, and its
 * placement is the one {@link requestMcpPlacement} gives, whatever was sent.
 */
export function parseMcpRequestWire(
  raw: unknown,
  repoKey: string,
  organizationId?: string,
): Result<McpRequest> {
  if (!isRecord(raw)) return { ok: false, error: 'a request must be an object' };
  const nameProblem = mcpServerNameProblem(raw.name);
  if (nameProblem) return { ok: false, error: nameProblem };
  const name = raw.name as string;
  const origin = raw.origin;
  if (!MCP_REQUEST_ORIGINS.includes(origin as McpRequestOrigin)) {
    return { ok: false, error: `${name}: origin must be ${MCP_REQUEST_ORIGINS.join(' | ')}` };
  }
  if (raw.def === undefined) {
    return {
      ok: true,
      value: { name, origin: origin as McpRequestOrigin, body: { kind: 'bind' } },
    };
  }
  if (!isRecord(raw.def)) return { ok: false, error: `${name}: def must be an object` };
  // Only the fields a request may set; the rest (tools, enabled, pcHostId,
  // owner) are library decisions a repo does not make.
  const d = raw.def;
  const picked: Record<string, unknown> = {
    name,
    ...(d.transport !== undefined ? { transport: d.transport } : {}),
    ...(d.command !== undefined ? { command: d.command } : {}),
    ...(d.args !== undefined ? { args: d.args } : {}),
    ...(d.url !== undefined ? { url: d.url } : {}),
    ...(d.env !== undefined ? { env: d.env } : {}),
    ...(d.headers !== undefined ? { headers: d.headers } : {}),
    source: { kind: 'project', repoKey, ...(organizationId ? { organizationId } : {}) },
  };
  if (d.name !== undefined && d.name !== name) {
    return { ok: false, error: `${name}: def names '${String(d.name)}'` };
  }
  // The CLI already sent references only; a client that did not is not trusted
  // with the rule: a value that must not travel is dropped here as well.
  for (const what of ['env', 'headers'] as const) {
    const map = picked[what];
    if (!isRecord(map)) continue;
    const next: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(map)) {
      next[k] =
        isRecord(v) && typeof v.literal === 'string' && mcpRequestValueIsSecret(k, v.literal, what)
          ? { secret: k }
          : v;
    }
    picked[what] = next;
  }
  const first = parseMcpServerInput(picked);
  if (!first.ok) return { ok: false, error: `${name}: ${first.error}` };
  const def: McpServerInput = { ...first.value, placement: requestMcpPlacement(first.value) };
  const leak = mcpPlainSecretProblem(def);
  if (leak) return { ok: false, error: `${name}: ${leak}` };
  return {
    ok: true,
    value: { name, origin: origin as McpRequestOrigin, body: { kind: 'define', def } },
  };
}

/** What a request asks for, minus where it was read: equal requests ask for the same thing. */
export function mcpRequestFingerprint(req: Pick<McpRequest, 'name' | 'body'>): string {
  const what =
    req.body.kind === 'bind'
      ? { bind: req.name }
      : { define: { ...req.body.def, source: null, agents: null } };
  return createHash('sha256').update(canonicalMcpJson(what)).digest('hex');
}

/**
 * One version of one request of one project in one organization: answers
 * name this, never a bare name.
 */
export function mcpRequestId(
  repoKey: string,
  name: string,
  fingerprint: string,
  organizationId = '',
): string {
  return createHash('sha256')
    .update(`${organizationId}\0${repoKey}\0${name}\0${fingerprint}`)
    .digest('hex')
    .slice(0, 24);
}

/** The custody file holding one organization's requests of one project. */
export function mcpRequestsPath(repoKey: string, organizationId = ''): string {
  return `mcp/requests/${createHash('sha256').update(`${organizationId}\0${repoKey}`).digest('hex').slice(0, 32)}.json`;
}

export const MCP_REQUESTS_DIR = 'mcp/requests';

/**
 * Whether a library server and a requested definition are one server: equal
 * in everything a box runs (transport, command, args, url, env, headers,
 * placement). Source, agents, owner, tool policy and the version differ freely.
 */
export function sameMcpServer(
  a: Pick<
    McpServerInput,
    'transport' | 'command' | 'args' | 'url' | 'env' | 'headers' | 'placement'
  >,
  b: Pick<
    McpServerInput,
    'transport' | 'command' | 'args' | 'url' | 'env' | 'headers' | 'placement'
  >,
): boolean {
  const pick = (d: typeof a) => ({
    transport: d.transport,
    command: d.command,
    args: d.args && d.args.length > 0 ? d.args : undefined,
    url: d.url,
    env: d.env && Object.keys(d.env).length > 0 ? d.env : undefined,
    headers: d.headers && Object.keys(d.headers).length > 0 ? d.headers : undefined,
    placement: d.placement,
  });
  return canonicalMcpJson(pick(a)) === canonicalMcpJson(pick(b));
}

/**
 * What a yes may do with a library that already has a server of that name:
 * `store` it (the name is free, or holds this project's own earlier version),
 * `reuse` it (the same server), or refuse. A request never changes a server
 * someone else put in the library, one an admin edited since, or one anything
 * else is bound to (`boundElsewhere`: another project, a workspace, a box, the
 * global scope), whose boxes would otherwise run the new command unasked.
 */
export function mcpRequestLibraryAction(
  repoKey: string,
  req: McpRequest,
  existing: McpServerDef | null,
  opts: { organizationId?: string; boundElsewhere?: string | null } = {},
): { action: 'store' | 'reuse' } | { action: 'refuse'; reason: string } {
  if (req.body.kind === 'bind') {
    return existing
      ? { action: 'reuse' }
      : { action: 'refuse', reason: `there is no MCP server '${req.name}' in the hub library` };
  }
  if (!existing) return { action: 'store' };
  if (sameMcpServer(existing, req.body.def)) return { action: 'reuse' };
  const src = existing.source;
  const ours =
    src.kind === 'project' &&
    src.repoKey === repoKey &&
    (src.organizationId ?? '') === (opts.organizationId ?? '');
  if (!ours) {
    return {
      action: 'refuse',
      reason: `the hub library already has another server called '${req.name}'; rename it in the project's file to request it`,
    };
  }
  if (src.edited) {
    return {
      action: 'refuse',
      reason: `an admin changed '${req.name}' in the hub library since it was approved; change it there, or rename it in the project's file`,
    };
  }
  if (opts.boundElsewhere) {
    return {
      action: 'refuse',
      reason: `'${req.name}' is also bound to ${opts.boundElsewhere}; changing it would change their boxes too. Rename it in the project's file, or unbind it there first`,
    };
  }
  return { action: 'store' };
}

/** Short, value-free lines for a prompt: transport, what runs, key names. */
export function describeMcpRequest(req: Pick<McpRequest, 'name' | 'body'>): string {
  if (req.body.kind === 'bind') return printableMcpText(`${req.name}  (the hub library's server)`);
  const def = req.body.def;
  let runs = [def.command ?? '', ...(def.args ?? [])].join(' ').trim();
  if (def.url) {
    try {
      runs = new URL(def.url).host;
    } catch {
      runs = '?';
    }
  }
  const keys = mcpSecretRefs(def);
  return printableMcpText(
    `${req.name}  ${def.transport}  ${runs}  (${def.placement})${keys.length > 0 ? `  keys: ${keys.join(', ')}` : ''}`,
  );
}
