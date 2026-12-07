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
  | {
      kind: 'project';
      repoKey: string;
      /** The organization whose yes added it: only its own requests may replace it. */
      organizationId?: string;
      /** An admin changed what it runs since: it is no longer the project's to replace. */
      edited?: boolean;
    };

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

/**
 * How long an approval for a proxied tool call may wait: the forward timeout
 * less the call's own time (the smaller of 60 s and half the timeout), so a
 * late yes does not leave the call to be cut off. Shared by `hub` and `pc`.
 */
export function mcpApprovalBudgetMs(forwardMs: number): number {
  return forwardMs - Math.min(60_000, Math.floor(forwardMs / 2));
}

const RESERVED_NAMES = new Set(['agentbox', 'servers']);

export function mcpServerNameProblem(name: unknown): string | null {
  if (typeof name !== 'string' || !MCP_SERVER_NAME_RE.test(name)) {
    return 'name must be 1-64 lowercase letters, digits, "-" or "_", starting with a letter or digit';
  }
  if (RESERVED_NAMES.has(name)) return `'${name}' is reserved for AgentBox's own entries`;
  // The aggregator names a tool `<server>__<tool>` and splits on the first `__`.
  if (name.includes('__')) return 'name must not contain "__"';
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

function entropy(s: string): number {
  const counts = new Map<string, number>();
  for (const ch of s) counts.set(ch, (counts.get(ch) ?? 0) + 1);
  let h = 0;
  for (const c of counts.values()) {
    const p = c / s.length;
    h -= p * Math.log2(p);
  }
  return h;
}

const TOKEN_PREFIX_RE =
  /^(?:sk-|sk_|pk_|rk_|ghp_|gho_|ghs_|ghu_|github_pat_|xox[abprs]-|lin_api_|ntn_|secret_|AKIA|ASIA|glpat-|npm_|Bearer\s|Basic\s)/;

/** Whether a value looks like a credential even under an innocent key. */
export function looksLikeMcpSecretValue(value: string): boolean {
  if (/^\$\{?\w+\}?$/.test(value)) return false; // an env reference, not a value
  if (TOKEN_PREFIX_RE.test(value)) return true;
  return value.length >= 20 && !/[\s/]/.test(value) && entropy(value) >= 3.8;
}

/**
 * Credential shapes that are unambiguous wherever they appear in a string:
 * known token prefixes (with a length that rules out prose), an
 * `Authorization:` header, a `Bearer` / `Basic` scheme, and a url's userinfo
 * password. No entropy guess: a project ref, a UUID or a version tag is not a
 * credential, and the rules must say why something is.
 */
const CREDENTIAL_PATTERNS: readonly [RegExp, string][] = [
  // No separator required before it: `xghp_...` (pasted after a prefix) still is one.
  [/gh[pousr]_[A-Za-z0-9]{20,}/, 'a GitHub token'],
  [/github_pat_[A-Za-z0-9_]{20,}/, 'a GitHub token'],
  [/(?:^|[^A-Za-z0-9])sk-(?:proj-|ant-)?[A-Za-z0-9_-]{16,}/, 'an API key (sk-)'],
  [/(?:^|[^A-Za-z0-9])[sr]k_(?:live|test)_[A-Za-z0-9]{10,}/, 'a Stripe key'],
  [/(?:^|[^A-Za-z0-9])xox[abprs]-[A-Za-z0-9-]{10,}/, 'a Slack token'],
  [/(?:^|[^A-Za-z0-9])glpat-[A-Za-z0-9_-]{16,}/, 'a GitLab token'],
  [/(?:^|[^A-Za-z0-9])lin_api_[A-Za-z0-9]{16,}/, 'a Linear key'],
  [/(?:^|[^A-Za-z0-9])ntn_[A-Za-z0-9]{16,}/, 'a Notion token'],
  [/(?:^|[^A-Za-z0-9])npm_[A-Za-z0-9]{20,}/, 'an npm token'],
  [/(?:^|[^A-Z0-9])(?:AKIA|ASIA)[0-9A-Z]{16}(?![0-9A-Z])/, 'an AWS access key'],
  [/authorization\s*:/i, 'an Authorization header'],
  [/(?:^|[\s"'])(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{4,}/, 'a Bearer or Basic credential'],
  [/[a-z][a-z0-9+.-]*:\/\/[^/\s:@]+:[^@\s/]+@/i, 'a password in a url'],
];

/** What credential a string visibly holds, or null. */
export function credentialIn(value: string): string | null {
  for (const [re, what] of CREDENTIAL_PATTERNS) if (re.test(value)) return what;
  return null;
}

/**
 * Whether a name (a flag, an env var, a query parameter) names a secret, by
 * whole words: `token`, `secret`, `password`, `passwd`, `apikey`,
 * `credential(s)`, or the pairs api+key, access+key, private+key, client+secret,
 * auth+token. `--keyword`, `--session-timeout`, `--no-auth` and
 * `--project-ref` do not.
 */
export function namesASecret(name: string): boolean {
  const words = name
    .replace(/^-+/, '')
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  // `--token-file`, `TOKEN_PATH`, `--secret-env`: it names where a secret is,
  // not the secret.
  if (['file', 'path', 'env', 'var', 'dir'].includes(words[words.length - 1] ?? '')) return false;
  const single = new Set([
    'token',
    'secret',
    'password',
    'passwd',
    'apikey',
    'credential',
    'credentials',
    'pat',
  ]);
  if (words.some((w) => single.has(w))) return true;
  const pairs = new Set(['api key', 'access key', 'private key', 'client secret', 'auth token']);
  return words.some((w, i) => i > 0 && pairs.has(`${words[i - 1]!} ${w}`));
}

const ENV_REF = /^\$\{?\w+\}?$/;

/**
 * Why a definition's plain fields would carry a credential, or null. The rule:
 * no secret value is ever in a plain field (`command`, `args`, `url`, a
 * literal env value or header), because those are listed to every member,
 * served to every bound box and visible in `ps`. Secrets go in `env` /
 * `headers` as `{secret}` references only.
 */
export function mcpPlainSecretProblem(
  def: Pick<McpServerInput, 'command' | 'args' | 'url' | 'env' | 'headers'>,
): string | null {
  if (def.command) {
    const c = credentialIn(def.command);
    if (c) return `command holds ${c}`;
  }
  const args = def.args ?? [];
  for (const [i, a] of args.entries()) {
    const at = `args[${String(i)}]`;
    const c = credentialIn(a);
    if (c) return `${at} holds ${c}`;
    // `--token=abc`, `--api-key=x`, and docker's `-e API_KEY=x`: a value
    // after a secret-named key. A bare `-e GITHUB_TOKEN` is a name, not a value.
    const eq = a.indexOf('=');
    if (eq > 0) {
      const key = a.slice(0, eq);
      const value = a.slice(eq + 1);
      if (value && !ENV_REF.test(value) && namesASecret(key)) {
        return `${at} sets ${key.replace(/^-+/, '')} to a value: a credential`;
      }
    }
    // A header passed as an argument (`-H "X-Api-Key: abc"`).
    const header = /^([A-Za-z][A-Za-z0-9-]*)\s*:\s*\S/.exec(a);
    if (header && namesASecret(header[1]!)) {
      return `${at} is a ${header[1]!} header: a credential`;
    }
    const prev = i > 0 ? args[i - 1]! : '';
    if (
      prev.startsWith('-') &&
      !prev.includes('=') &&
      namesASecret(prev) &&
      a &&
      !a.startsWith('-')
    ) {
      return `${at} follows ${prev}, so it reads as a credential`;
    }
  }
  if (def.url) {
    const c = credentialIn(def.url);
    if (c) return `url holds ${c}`;
    try {
      for (const [k, v] of new URL(def.url).searchParams) {
        // `?key=` is how many APIs take theirs.
        if (v && (namesASecret(k) || /^key$/i.test(k))) {
          return `url query parameter '${k}' looks like a credential`;
        }
      }
    } catch {
      // parseUrl reports a bad url
    }
  }
  for (const [what, map] of [
    ['env', def.env],
    ['headers', def.headers],
  ] as const) {
    for (const [k, v] of Object.entries(map ?? {})) {
      if (!('literal' in v) || v.literal === '') continue;
      const c = credentialIn(v.literal);
      if (c || namesASecret(k) || (what === 'headers' && /^authorization$/i.test(k))) {
        return `${what}.${k} is a plain value that reads as a credential: store it as a secret`;
      }
    }
  }
  return null;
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
    return {
      ok: true,
      value: {
        kind: 'project',
        repoKey: raw.repoKey,
        ...(typeof raw.organizationId === 'string' ? { organizationId: raw.organizationId } : {}),
        ...(raw.edited === true ? { edited: true } : {}),
      },
    };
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
export function parseMcpServerInput(
  raw: unknown,
  opts: {
    /**
     * Skip the plain-field credential check: a definition stored before the
     * check, read back or patched in fields that cannot add a credential.
     */
    allowPlainSecrets?: boolean;
  } = {},
): Result<McpServerInput> {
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
  const leak = opts.allowPlainSecrets ? null : mcpPlainSecretProblem(out);
  if (leak) return { ok: false, error: leak };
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

/**
 * Runners a box image has on its PATH (Phase 0: `uv` / `uvx` are not baked in,
 * so they are not here). A scan may carry an absolute host path to one of them
 * (`~/.nvm/versions/node/v22/bin/npx`); the box runs it by name.
 */
export const BOX_MCP_RUNNERS: readonly string[] = [
  'npx',
  'node',
  'npm',
  'pnpm',
  'python3',
  'python',
];

/** The command a box runs: an absolute path to a known runner becomes its basename. */
export function normalizeMcpRunner(command: string): string {
  if (!command.includes('/')) return command;
  const base = command.slice(command.lastIndexOf('/') + 1);
  return BOX_MCP_RUNNERS.includes(base) ? base : command;
}
