/**
 * The MCP library in custody (docs/mcp-servers-plan.md, "Data model"):
 *
 *   mcp/servers/<name>.json        the definition, no secret values
 *   mcp/secrets/<name>/<KEY>       one file per secret value
 *   mcp/oauth/<name>.json          hub-held OAuth tokens (hub placement, Phase 2)
 *   mcp/.bindings.json             bindings (skill-bindings.ts, kind 'mcp')
 *   mcp/.seeded                    the first seed from a PC happened
 *
 * Pure over a structural slice of the custody store, so the hub's library
 * routes and the relay's `mcp.servers` / `mcp.env` read one implementation.
 * A secret value is read only by {@link resolveMcpValues}; everything else
 * reports `{key, set, updatedAt}`.
 */
import { randomBytes } from 'node:crypto';
import {
  MCP_BINDINGS_PATH,
  readBindings,
  withBindingsLock,
  withoutSkill,
} from '../skill-bindings.js';
import {
  computeMcpVersion,
  mcpSecretRefs,
  mcpPlainSecretProblem,
  mcpServerNameProblem,
  MCP_SECRET_KEY_RE,
  parseMcpServerInput,
  type McpServerDef,
  type McpServerInput,
  type McpSecretStatus,
} from './server-def.js';

export const MCP_SCOPE = 'mcp';
export const MCP_SERVERS_PREFIX = 'mcp/servers/';
export const MCP_SECRETS_PREFIX = 'mcp/secrets/';
export const MCP_OAUTH_PREFIX = 'mcp/oauth/';
export const MCP_SEEDED_MARKER = 'mcp/.seeded';
/** The hub-local HMAC key behind each server's `version` (never served). */
export const MCP_VERSION_KEY_PATH = 'mcp/.version-key';

export function mcpServerPath(name: string): string {
  return `${MCP_SERVERS_PREFIX}${name}.json`;
}
export function mcpSecretPath(name: string, key: string): string {
  return `${MCP_SECRETS_PREFIX}${name}/${key}`;
}
export function mcpOauthPath(name: string): string {
  return `${MCP_OAUTH_PREFIX}${name}.json`;
}

/** The custody slice the library needs (`FsCustodyStore` satisfies it). */
export interface McpLibraryStore {
  get(path: string): Promise<{ data: Buffer } | null>;
  put(path: string, data: Buffer): Promise<unknown>;
  list(prefix?: string): Promise<{ path: string; sha256: string; updatedAt: string }[]>;
  delete(path: string): Promise<boolean>;
}

export type McpLibraryErrorCode = 'invalid_request' | 'not_found' | 'conflict';

export class McpLibraryError extends Error {
  constructor(
    readonly code: McpLibraryErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'McpLibraryError';
  }
}

/** A library entry as every reader sees it: the definition and its secrets' status. */
export interface McpServerRecord {
  def: McpServerDef;
  secrets: McpSecretStatus[];
}

export interface McpListing {
  /** False until the first seed from a PC (or the first server added by hand). */
  seeded: boolean;
  servers: McpServerRecord[];
}

// One writer per server name at a time in this process (read-modify-write of
// the definition and its version). On globalThis: Next may load this twice.
const g = globalThis as { __AGENTBOX_MCP_LIBRARY_LOCKS?: Map<string, Promise<unknown>> };

function withLock<T>(name: string, fn: () => Promise<T>): Promise<T> {
  const locks = (g.__AGENTBOX_MCP_LIBRARY_LOCKS ??= new Map());
  const prev = locks.get(name) ?? Promise.resolve();
  const run = prev.then(fn, fn);
  const tail = run.catch(() => undefined);
  locks.set(name, tail);
  void tail.then(() => {
    if (locks.get(name) === tail) locks.delete(name);
  });
  return run;
}

function checkName(name: string): void {
  const problem = mcpServerNameProblem(name);
  if (problem) throw new McpLibraryError('invalid_request', problem);
}

/** Stored secrets of one server: key -> {sha256, updatedAt}. */
async function secretEntries(
  store: McpLibraryStore,
  name: string,
): Promise<Map<string, { sha256: string; updatedAt: string }>> {
  // Custody lists by whole segments: the prefix carries no trailing slash.
  const dir = `${MCP_SECRETS_PREFIX}${name}`;
  const prefix = `${dir}/`;
  const out = new Map<string, { sha256: string; updatedAt: string }>();
  for (const e of await store.list(dir)) {
    if (!e.path.startsWith(prefix)) continue;
    const key = e.path.slice(prefix.length);
    if (key.length > 0 && !key.includes('/'))
      out.set(key, { sha256: e.sha256, updatedAt: e.updatedAt });
  }
  return out;
}

/**
 * Status of every key the definition references plus every key stored for it
 * (a stored key no longer referenced still shows, so it can be removed).
 */
function secretStatus(
  def: McpServerInput,
  stored: Map<string, { sha256: string; updatedAt: string }>,
): McpSecretStatus[] {
  const keys = new Set([...mcpSecretRefs(def), ...stored.keys()]);
  return [...keys].sort().map((key) => {
    const s = stored.get(key);
    return s ? { key, set: true, updatedAt: s.updatedAt } : { key, set: false };
  });
}

function sha256Map(stored: Map<string, { sha256: string }>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of stored) out[k] = v.sha256;
  return out;
}

function parseStored(name: string, data: Buffer): McpServerDef | null {
  let raw: unknown;
  try {
    raw = JSON.parse(data.toString('utf8'));
  } catch {
    return null;
  }
  // Read back whatever was stored, even a definition the stricter credential
  // check now refuses: it must stay listable, patchable and deletable.
  const parsed = parseMcpServerInput(raw, { allowPlainSecrets: true });
  if (!parsed.ok || parsed.value.name !== name) return null;
  const version = (raw as { version?: unknown }).version;
  return { ...parsed.value, version: typeof version === 'string' ? version : '' };
}

export async function readMcpServer(
  store: McpLibraryStore,
  name: string,
): Promise<McpServerRecord | null> {
  if (mcpServerNameProblem(name)) return null;
  const found = await store.get(mcpServerPath(name));
  if (!found) return null;
  const def = parseStored(name, found.data);
  if (!def) return null;
  return { def, secrets: secretStatus(def, await secretEntries(store, name)) };
}

export async function listMcpServers(store: McpLibraryStore): Promise<McpListing> {
  const entries = await store.list(MCP_SCOPE);
  const seeded = entries.some((e) => e.path === MCP_SEEDED_MARKER);
  const names = entries
    .map((e) => e.path)
    .filter((p) => p.startsWith(MCP_SERVERS_PREFIX) && p.endsWith('.json'))
    .map((p) => p.slice(MCP_SERVERS_PREFIX.length, -'.json'.length))
    .filter((n) => !n.includes('/'))
    .sort();
  const servers: McpServerRecord[] = [];
  for (const name of names) {
    const rec = await readMcpServer(store, name);
    if (rec) servers.push(rec);
  }
  return { seeded: seeded || servers.length > 0, servers };
}

let keyCreation: Promise<Buffer> | null = null;

/** The version key, created on first use. */
async function versionKey(store: McpLibraryStore): Promise<Buffer> {
  const found = await store.get(MCP_VERSION_KEY_PATH);
  if (found && found.data.length >= 32) return found.data;
  // One creation per process: two first writes must not mint two keys.
  keyCreation ??= (async () => {
    const again = await store.get(MCP_VERSION_KEY_PATH);
    if (again && again.data.length >= 32) return again.data;
    const key = randomBytes(32);
    await store.put(MCP_VERSION_KEY_PATH, key);
    return key;
  })().finally(() => {
    keyCreation = null;
  });
  return keyCreation;
}

async function writeDef(
  store: McpLibraryStore,
  input: McpServerInput,
  stored: Map<string, { sha256: string; updatedAt: string }>,
): Promise<McpServerRecord> {
  const def: McpServerDef = {
    ...input,
    version: computeMcpVersion(input, sha256Map(stored), await versionKey(store)),
  };
  await store.put(
    mcpServerPath(def.name),
    Buffer.from(`${JSON.stringify(def, null, 2)}\n`, 'utf8'),
  );
  return { def, secrets: secretStatus(def, stored) };
}

function checkSecretChanges(changes: Record<string, string | null>): void {
  for (const [key, value] of Object.entries(changes)) {
    if (!MCP_SECRET_KEY_RE.test(key)) {
      throw new McpLibraryError('invalid_request', `secret key '${key}' is not valid`);
    }
    if (value !== null && (typeof value !== 'string' || value.length === 0)) {
      throw new McpLibraryError(
        'invalid_request',
        `secret ${key}: a value must be a non-empty string, or null to remove it`,
      );
    }
  }
}

async function applySecrets(
  store: McpLibraryStore,
  name: string,
  changes: Record<string, string | null>,
): Promise<void> {
  for (const [key, value] of Object.entries(changes)) {
    if (value === null) await store.delete(mcpSecretPath(name, key));
    else await store.put(mcpSecretPath(name, key), Buffer.from(value, 'utf8'));
  }
}

/**
 * Create or replace a server (`PUT /mcp/servers/{name}`). `secrets` are stored
 * with it in the same call (the seed and the Add modal send both); a key set to
 * null is removed.
 */
export async function putMcpServer(
  store: McpLibraryStore,
  raw: unknown,
  opts: { secrets?: Record<string, string | null>; name?: string } = {},
): Promise<McpServerRecord> {
  const parsed = parseMcpServerInput(raw);
  if (!parsed.ok) throw new McpLibraryError('invalid_request', parsed.error);
  const input = parsed.value;
  if (opts.name !== undefined && opts.name !== input.name) {
    throw new McpLibraryError(
      'invalid_request',
      `the body names '${input.name}', the path '${opts.name}'`,
    );
  }
  if (opts.secrets) checkSecretChanges(opts.secrets);
  return withLock(input.name, async () => {
    if (opts.secrets) await applySecrets(store, input.name, opts.secrets);
    return writeDef(store, input, await secretEntries(store, input.name));
  });
}

/**
 * Fields a patch may only change on a definition with no plain credential:
 * those that can carry a value, and those that move the server somewhere else
 * (a flagged server is not handed to another place with its credential in it).
 */
const GATED_FIELDS = new Set(['command', 'args', 'url', 'env', 'headers', 'placement', 'pcHostId']);

/** The fields a PATCH may change; the name and source never move. */
const PATCHABLE = [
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
] as const;

/** Merge a partial definition (`PATCH`); a field set to null is removed. */
export async function patchMcpServer(
  store: McpLibraryStore,
  name: string,
  patch: Record<string, unknown>,
): Promise<McpServerRecord> {
  checkName(name);
  return withLock(name, async () => {
    const current = await readMcpServer(store, name);
    if (!current) throw new McpLibraryError('not_found', `no MCP server '${name}'`);
    const next: Record<string, unknown> = { ...current.def };
    delete next.version;
    for (const [k, v] of Object.entries(patch)) {
      if (!(PATCHABLE as readonly string[]).includes(k)) {
        throw new McpLibraryError(
          'invalid_request',
          `'${k}' cannot be changed (${PATCHABLE.join(', ')})`,
        );
      }
      if (v === null) delete next[k];
      else next[k] = v;
    }
    const parsed = parseMcpServerInput(next, { allowPlainSecrets: true });
    if (!parsed.ok) throw new McpLibraryError('invalid_request', parsed.error);
    // A patch that writes a field which can hold a value, or moves the server,
    // must leave no credential behind; one that only toggles `enabled` or the
    // tool policy always works, so a flagged server can be turned off.
    const touchesValues = Object.keys(patch).some((k) => GATED_FIELDS.has(k));
    const leak = touchesValues ? mcpPlainSecretProblem(parsed.value) : null;
    if (leak) throw new McpLibraryError('invalid_request', leak);
    return writeDef(store, parsed.value, await secretEntries(store, name));
  });
}

/**
 * Mark a project request's server as edited by an admin
 * (docs/mcp-servers-plan.md, Phase 4): a later request of that project can no
 * longer replace it. A no-op for any other source.
 */
export async function markMcpServerEdited(
  store: McpLibraryStore,
  name: string,
): Promise<McpServerRecord> {
  checkName(name);
  return withLock(name, async () => {
    const current = await readMcpServer(store, name);
    if (!current) throw new McpLibraryError('not_found', `no MCP server '${name}'`);
    if (current.def.source.kind !== 'project' || current.def.source.edited) return current;
    const input: McpServerInput = {
      ...current.def,
      source: { ...current.def.source, edited: true },
    };
    delete (input as Partial<McpServerDef>).version;
    return writeDef(store, input, await secretEntries(store, name));
  });
}

/** Set or remove secret values (`PUT /mcp/servers/{name}/secrets`). Write-only. */
export async function setMcpSecrets(
  store: McpLibraryStore,
  name: string,
  changes: Record<string, string | null>,
): Promise<McpServerRecord> {
  checkName(name);
  checkSecretChanges(changes);
  if (Object.keys(changes).length === 0) {
    throw new McpLibraryError('invalid_request', 'no secrets given');
  }
  return withLock(name, async () => {
    const current = await readMcpServer(store, name);
    if (!current) throw new McpLibraryError('not_found', `no MCP server '${name}'`);
    await applySecrets(store, name, changes);
    const input: McpServerInput = { ...current.def };
    delete (input as Partial<McpServerDef>).version;
    return writeDef(store, input, await secretEntries(store, name));
  });
}

/**
 * Remove a server, its secrets, its OAuth tokens and every binding naming it.
 * The bindings are read (strictly) before anything is deleted, so a corrupt
 * bindings file stops the delete instead of leaving half a server behind; and
 * they are rewritten under the one bindings lock the bindings routes use.
 */
export async function deleteMcpServer(store: McpLibraryStore, name: string): Promise<boolean> {
  checkName(name);
  return withLock(name, () =>
    withBindingsLock(async () => {
      const doc = await readBindings(store, { kind: 'mcp', strict: true });
      const existed = await store.delete(mcpServerPath(name));
      for (const key of (await secretEntries(store, name)).keys()) {
        await store.delete(mcpSecretPath(name, key));
      }
      await store.delete(mcpOauthPath(name));
      const next = withoutSkill(doc, name);
      if (JSON.stringify(next) !== JSON.stringify(doc)) {
        await store.put(MCP_BINDINGS_PATH, Buffer.from(JSON.stringify(next, null, 2), 'utf8'));
      }
      return existed;
    }),
  );
}

/** Mark the library seeded (the first upload from a PC, even an empty one). */
export async function markMcpSeeded(store: McpLibraryStore): Promise<void> {
  await store.put(MCP_SEEDED_MARKER, Buffer.from(`${new Date().toISOString()}\n`, 'utf8'));
}

export interface ResolvedMcpValues {
  env: Record<string, string>;
  headers: Record<string, string>;
  /** Secret keys referenced but not stored: the server would start without them. */
  missing: string[];
}

/**
 * The definition's env and headers with every secret reference replaced by its
 * value. The only reader of secret values: callers hand the result to exactly
 * one box process (`agentbox-ctl mcp run`) and never log it.
 */
export async function resolveMcpValues(
  store: McpLibraryStore,
  def: Pick<McpServerDef, 'name' | 'env' | 'headers'>,
): Promise<ResolvedMcpValues> {
  const cache = new Map<string, string | null>();
  const missing = new Set<string>();
  const valueOf = async (key: string): Promise<string | null> => {
    if (!cache.has(key)) {
      const found = await store.get(mcpSecretPath(def.name, key));
      cache.set(key, found ? found.data.toString('utf8') : null);
    }
    return cache.get(key) ?? null;
  };
  const resolve = async (map: McpServerDef['env']): Promise<Record<string, string>> => {
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(map ?? {})) {
      if ('literal' in v) out[k] = v.literal;
      else {
        const value = await valueOf(v.secret);
        if (value === null) missing.add(v.secret);
        else out[k] = value;
      }
    }
    return out;
  };
  const env = await resolve(def.env);
  const headers = await resolve(def.headers);
  return { env, headers, missing: [...missing].sort() };
}

export interface McpSeedResult {
  /** True when this call seeded the library; false when it was seeded already. */
  seeded: boolean;
  stored: string[];
  skipped: { name: string; reason: string }[];
}

/**
 * The first seed from a PC: store every server and mark the library seeded,
 * but only while it never was. After that a PC adds servers one by one, so a
 * server someone removed from the hub is never uploaded again by a create.
 */
export async function seedMcpLibrary(
  store: McpLibraryStore,
  entries: readonly { def: unknown; secrets?: Record<string, string | null> }[],
): Promise<McpSeedResult> {
  return withLock('.seed', async () => {
    if ((await listMcpServers(store)).seeded) return { seeded: false, stored: [], skipped: [] };
    const stored: string[] = [];
    const skipped: { name: string; reason: string }[] = [];
    for (const e of entries) {
      const name = String((e.def as { name?: unknown } | null)?.name ?? '?');
      try {
        const rec = await putMcpServer(store, e.def, e.secrets ? { secrets: e.secrets } : {});
        stored.push(rec.def.name);
      } catch (err) {
        skipped.push({ name, reason: err instanceof Error ? err.message : String(err) });
      }
    }
    await markMcpSeeded(store);
    return { seeded: true, stored, skipped };
  });
}
