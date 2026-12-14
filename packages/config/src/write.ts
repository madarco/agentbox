import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import {
  configPathFor,
  findProjectRoot,
  hashProjectPath,
  PROJECTS_DIR,
  projectConfigFile,
  projectMetaFile,
} from './paths.js';
import { coerceFromString, parseUserConfig, isRemovedKey, unknownKeyError } from './parse.js';
import { parseProviderSpec } from './provider-spec.js';
import { withFileLock } from './file-lock.js';
import { type ConfigScope, lookupKey, type UserConfig, UserConfigError } from './types.js';
import { readdir } from 'node:fs/promises';

interface WriteResult {
  path: string;
  /** The value we coerced and stored, after string→typed conversion. */
  coerced: unknown;
  /**
   * Every leaf actually written, in order. Usually just the requested key —
   * `box.provider: docker:hub` is the exception, splitting into two (see
   * {@link providerSpecLeaves}). Callers that report what they did should print
   * these rather than the key they asked for.
   */
  written: readonly { key: string; value: unknown }[];
}

interface SetOptions {
  /**
   * When true (the CLI `set` path), accept a string and coerce. When false
   * (programmatic), accept any typed value and write it through after a
   * round-trip parse for validation.
   */
  raw?: boolean;
}

/**
 * The leaves a `set` actually writes. `box.provider: docker:hub` is sugar for a
 * PAIR — the provider name plus the engine — so it expands to two keys and the
 * stored `box.provider` stays a bare `ProviderKind`. The parser desugars the
 * same way on read (`desugarProviderSpec`), so a hand-edited file and a file we
 * wrote behave identically; this just keeps files we write already-canonical.
 */
function providerSpecLeaves(
  key: string,
  value: unknown,
): readonly { key: string; value: unknown }[] {
  if (key !== 'box.provider' || typeof value !== 'string') return [{ key, value }];
  const spec = parseProviderSpec(value);
  if (spec.remoteHost === undefined) return [{ key, value }];
  return [
    { key: 'box.provider', value: spec.name },
    { key: 'box.remoteDockerHost', value: spec.remoteHost },
  ];
}

/**
 * Set one dotted key in a `config.yaml` **body**, preserving everything else,
 * and return the new body. Pure — no filesystem — so a caller holding a config
 * file that isn't on this machine can merge into it.
 *
 * That is the reason this exists separately from {@link setConfigValue}: the
 * hetzner control-plane deploy has to write `claude.install` into the VPS's
 * config, which the hub *also* writes itself (`box.remoteDockerHost`). Uploading
 * a freshly-generated file would silently drop the hub's own keys on every
 * redeploy, so the deploy reads the remote body, merges here, and uploads.
 *
 * Validates the merged document the same way `setConfigValue` does; an unknown
 * key or a body whose top level isn't a mapping throws `UserConfigError`.
 */
export function mergeConfigYaml(body: string, key: string, value: unknown): string {
  if (!lookupKey(key)) {
    throw unknownKeyError(key);
  }
  const doc = parseDocBody(body, '<config.yaml>');
  for (const leaf of providerSpecLeaves(key, value)) setLeaf(doc, leaf.key, leaf.value);
  stampSchema(doc);
  const merged = stringifyYaml(doc);
  parseUserConfig(merged, '<config.yaml>');
  return merged;
}

/**
 * Write a single key into the chosen scope's config file. Creates parent
 * dirs and (for project scope) the meta.json sidecar. Atomic via tmp-rename.
 *
 * The read-modify-write runs under a cross-process file lock: unrelated
 * agentbox processes write the same global `config.yaml` concurrently (two
 * parallel image bakes each pin their own `box.image<Provider>` from a separate
 * detached worker), and without the lock the later writer's read would predate
 * the earlier one's write and silently drop its key.
 */
/**
 * Record the write time of a key that declares a `stampKey`. Global scope only:
 * the stamped keys are global-only, so a stamp in a project file would be read
 * by nobody and warn on every command.
 */
function stampWrite(doc: Partial<UserConfig>, scope: ConfigScope, key: string): void {
  if (scope !== 'global') return;
  const stamp = lookupKey(key)?.stampKey;
  if (stamp) setLeaf(doc, stamp, new Date().toISOString());
}

/** A `globalOnly` key is refused at project scope: nothing would read it there. */
function assertScopeAllowed(scope: ConfigScope, key: string): void {
  if (scope !== 'global' && lookupKey(key)?.globalOnly) {
    throw new UserConfigError(`${key} is read from the global config only: set it with --global`);
  }
}

export async function setConfigValue(
  scope: ConfigScope,
  key: string,
  value: unknown,
  cwd: string,
  opts: SetOptions = {},
): Promise<WriteResult> {
  if (!lookupKey(key)) {
    throw unknownKeyError(key);
  }
  assertScopeAllowed(scope, key);

  const coerced = opts.raw && typeof value === 'string' ? coerceFromString(key, value) : value;

  const written = providerSpecLeaves(key, coerced);

  const path = await configPathFor(scope, cwd);
  await withFileLock(path, async () => {
    const current = await readExistingDoc(path);
    // Both leaves land under ONE lock: a half-written pair would leave the
    // provider pointing at remote-docker with no engine to reach.
    for (const leaf of written) setLeaf(current, leaf.key, leaf.value);
    stampWrite(current, scope, key);
    stampSchema(current);
    // Re-parse to validate the merged document; any change that produces an
    // invalid file (shouldn't be possible here, but defence-in-depth) throws.
    parseUserConfig(stringifyYaml(current), path);
    await atomicWriteYaml(path, current);
  });

  if (scope === 'project') {
    const root = (await findProjectRoot(cwd)).root;
    await touchProjectMeta(root);
  }

  return { path, coerced, written };
}

/**
 * Set several keys in one scope under ONE lock and one write, so a reader never
 * sees a pair that was never set (the lab schedule and its hour). Each value is
 * as given (no string coercion); the merged file is validated before it lands.
 */
export async function setConfigValues(
  scope: ConfigScope,
  entries: ReadonlyArray<{ key: string; value: unknown }>,
  cwd: string,
): Promise<{ path: string }> {
  for (const e of entries) {
    if (!lookupKey(e.key)) throw unknownKeyError(e.key);
    assertScopeAllowed(scope, e.key);
  }
  const path = await configPathFor(scope, cwd);
  await withFileLock(path, async () => {
    const current = await readExistingDoc(path);
    for (const e of entries) {
      for (const leaf of providerSpecLeaves(e.key, e.value)) setLeaf(current, leaf.key, leaf.value);
      stampWrite(current, scope, e.key);
    }
    stampSchema(current);
    parseUserConfig(stringifyYaml(current), path);
    await atomicWriteYaml(path, current);
  });
  if (scope === 'project') await touchProjectMeta((await findProjectRoot(cwd)).root);
  return { path };
}

/**
 * Remove a key from the chosen scope's config file. Empty parent objects are
 * pruned so the file stays tidy. ENOENT is treated as success. Locked like
 * {@link setConfigValue} — same read-modify-write, same lost-update hazard.
 */
export async function unsetConfigValue(
  scope: ConfigScope,
  key: string,
  cwd: string,
): Promise<{ path: string; existed: boolean }> {
  // A removed key may still be unset: its warning tells the user to delete it.
  if (!lookupKey(key) && !isRemovedKey(key)) {
    throw unknownKeyError(key);
  }
  const path = await configPathFor(scope, cwd);
  const existed = await withFileLock(path, async () => {
    const current = await readExistingDoc(path);
    if (!unsetLeaf(current, key)) return false;
    stampWrite(current, scope, key);
    stampSchema(current);
    await atomicWriteYaml(path, current);
    return true;
  });
  if (!existed) return { path, existed: false };
  if (scope === 'project') {
    const root = (await findProjectRoot(cwd)).root;
    await touchProjectMeta(root);
  }
  return { path, existed: true };
}

export interface ProjectEntry {
  /** SHA-1 (first 16 hex chars) of `originalPath` — the canonical key. */
  hash: string;
  /**
   * On-disk dir name under `PROJECTS_DIR`. Equal to the hash for legacy
   * pre-rename dirs; `<hash>-<mnemonic>` for new dirs. Used directly when we
   * need to `rm` the dir so the call works regardless of which shape happens
   * to be on disk.
   */
  dirName: string;
  originalPath: string;
  createdAt: string | null;
  lastSeenAt: string | null;
  configPath: string;
  hasConfigFile: boolean;
  /**
   * The repo this project's folder pointed at, recorded when it was last seen.
   * Outlives the folder on purpose: a control box builds boxes from throwaway
   * clones, so by the time it needs the origin to clone again, the directory it
   * would have read `git remote` from is gone.
   */
  originUrl?: string;
  /**
   * The provider the last box for this project was created with — a bare kind
   * or a `docker:<alias>` host spec, exactly as the user picked it. Advisory:
   * a pre-selection for a create picker, never a contract. The named provider
   * may not be configured (or may not exist) on the machine reading it, so
   * clamp it against the live provider list before use.
   */
  lastProvider?: string;
  /** The agent that box was created for. Advisory, same caveats as {@link lastProvider}. */
  lastAgent?: string;
  /** ISO timestamp of the last create recorded here. */
  lastUsedAt?: string;
}

/**
 * Enumerate per-project config dirs. The meta.json's recorded
 * `originalPath` is what we report — the hash on disk is opaque.
 */
export async function listProjectsConfigured(): Promise<ProjectEntry[]> {
  let entries: string[];
  try {
    entries = await readdir(PROJECTS_DIR);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw err;
  }
  const out: ProjectEntry[] = [];
  for (const dirName of entries) {
    // Dir shape is `<sha1-16>` (legacy) or `<sha1-16>-<mnemonic>` (current);
    // either way the leading 16 hex chars are the canonical key.
    const m = /^([0-9a-f]{16})(?:-.+)?$/.exec(dirName);
    if (!m) continue;
    const hash = m[1]!;
    const meta = await readMeta(dirName);
    if (!meta) continue;
    const cfgPath = projectConfigFile(meta.originalPath);
    const hasConfig = await fileExists(cfgPath);
    out.push({
      hash,
      dirName,
      originalPath: meta.originalPath,
      createdAt: meta.createdAt,
      lastSeenAt: meta.lastSeenAt,
      configPath: cfgPath,
      hasConfigFile: hasConfig,
      ...(meta.originUrl ? { originUrl: meta.originUrl } : {}),
      ...(meta.lastProvider ? { lastProvider: meta.lastProvider } : {}),
      ...(meta.lastAgent ? { lastAgent: meta.lastAgent } : {}),
      ...(meta.lastUsedAt ? { lastUsedAt: meta.lastUsedAt } : {}),
    });
  }
  out.sort((a, b) => a.originalPath.localeCompare(b.originalPath));
  return out;
}

export interface PruneOrphanProjectConfigsOptions {
  dryRun?: boolean;
  /** Absolute project roots of live boxes — kept even if the folder is gone. */
  protectedPaths?: string[];
}

export interface PruneOrphanProjectConfigsResult {
  removed: { hash: string; originalPath: string }[];
  dryRun: boolean;
}

/**
 * Delete `~/.agentbox/projects/<hash>/` dirs whose recorded `originalPath`
 * workspace folder no longer exists on disk. Conservative by construction:
 * only an ENOENT on `originalPath` counts as orphaned (a transient/permission
 * error is never treated as "deleted"), and any path in `protectedPaths` (the
 * project roots of still-live boxes) is left alone. Best-effort and
 * idempotent — a failed `rm` is swallowed.
 */
export async function pruneOrphanProjectConfigs(
  opts: PruneOrphanProjectConfigsOptions = {},
): Promise<PruneOrphanProjectConfigsResult> {
  const dryRun = opts.dryRun ?? false;
  const keep = new Set(opts.protectedPaths ?? []);
  const removed: { hash: string; originalPath: string }[] = [];
  for (const entry of await listProjectsConfigured()) {
    if (!isAbsolute(entry.originalPath) || keep.has(entry.originalPath)) continue;
    let missing = false;
    try {
      await stat(entry.originalPath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') missing = true;
    }
    if (!missing) continue;
    removed.push({ hash: entry.hash, originalPath: entry.originalPath });
    if (!dryRun) {
      try {
        // Remove by the on-disk dir name (originalPath is gone, so recomputing
        // the segment from it would be pointless; entry.dirName preserves
        // whichever shape — legacy `<hash>` or new `<hash>-<mnemonic>` —
        // happens to be on disk).
        await rm(join(PROJECTS_DIR, entry.dirName), { recursive: true, force: true });
      } catch {
        /* best-effort */
      }
    }
  }
  return { removed, dryRun };
}

/**
 * Sidecar counter for the periodic create-time sweep. Lives inside
 * `PROJECTS_DIR` but `listProjectsConfigured` only reads 16-hex-named dirs, so
 * a dotfile here is invisible to it.
 */
const PROJECT_GC_COUNTER_FILE = join(PROJECTS_DIR, '.gc.json');

/** Read `{creates}` (0 if missing/corrupt), increment, atomic-write, return new value. */
export async function bumpProjectGcCounter(): Promise<number> {
  let prior = 0;
  try {
    const parsed = JSON.parse(await readFile(PROJECT_GC_COUNTER_FILE, 'utf8')) as {
      creates?: unknown;
    };
    if (typeof parsed.creates === 'number' && Number.isFinite(parsed.creates)) {
      prior = parsed.creates;
    }
  } catch {
    /* missing or corrupt -> start from 0 */
  }
  const next = prior + 1;
  await mkdir(PROJECTS_DIR, { recursive: true });
  const tmp = `${PROJECT_GC_COUNTER_FILE}.tmp-${process.pid.toString()}-${Date.now().toString(36)}`;
  await writeFile(tmp, JSON.stringify({ creates: next }) + '\n', { encoding: 'utf8', mode: 0o644 });
  await rename(tmp, PROJECT_GC_COUNTER_FILE);
  return next;
}

async function readMeta(dirName: string): Promise<{
  originalPath: string;
  createdAt: string | null;
  lastSeenAt: string | null;
  originUrl: string | null;
  lastProvider: string | null;
  lastAgent: string | null;
  lastUsedAt: string | null;
} | null> {
  const metaPath = `${PROJECTS_DIR}/${dirName}/meta.json`;
  try {
    const text = await readFile(metaPath, 'utf8');
    const parsed = JSON.parse(text) as Record<string, unknown>;
    if (typeof parsed['originalPath'] !== 'string') return null;
    return {
      originalPath: parsed['originalPath'],
      createdAt: typeof parsed['createdAt'] === 'string' ? parsed['createdAt'] : null,
      lastSeenAt: typeof parsed['lastSeenAt'] === 'string' ? parsed['lastSeenAt'] : null,
      originUrl: typeof parsed['originUrl'] === 'string' ? parsed['originUrl'] : null,
      lastProvider: typeof parsed['lastProvider'] === 'string' ? parsed['lastProvider'] : null,
      lastAgent: typeof parsed['lastAgent'] === 'string' ? parsed['lastAgent'] : null,
      lastUsedAt: typeof parsed['lastUsedAt'] === 'string' ? parsed['lastUsedAt'] : null,
    };
  } catch {
    return null;
  }
}

async function fileExists(p: string): Promise<boolean> {
  try {
    const st = await stat(p);
    return st.isFile();
  } catch {
    return false;
  }
}

/**
 * Read the file as a RAW yaml mapping for round-tripping. Deliberately not
 * `parseUserConfig`: that drops keys it doesn't recognize, and this document is
 * written straight back to disk — so parsing here would silently DELETE any key
 * the current registry doesn't know (e.g. one written by a newer agentbox) on
 * the next `config set`. Validation of the merged doc still happens in
 * `setConfigValue`; the key being set is validated by `lookupKey`.
 */
/**
 * Parse a config-file body into a mutable doc. An empty/blank body is an empty
 * doc (that's how a first write starts), `label` only names the source in errors.
 */
function parseDocBody(text: string, label: string): Partial<UserConfig> {
  let doc: unknown;
  try {
    doc = parseYaml(text);
  } catch (err) {
    throw new UserConfigError(
      `${label}: yaml parse error: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (doc === null || doc === undefined) return {};
  if (typeof doc !== 'object' || Array.isArray(doc)) {
    throw new UserConfigError(`${label}: top-level must be a mapping`);
  }
  return doc as Partial<UserConfig>;
}

async function readExistingDoc(path: string): Promise<Partial<UserConfig>> {
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw err;
  }
  return parseDocBody(text, path);
}

/**
 * Stamp `schema: 1` on a doc that hasn't been stamped yet. Idempotent — a
 * doc already carrying any `schema` value is left alone. Future schema
 * bumps live here.
 */
const CURRENT_CONFIG_SCHEMA = 1;
function stampSchema(doc: Partial<UserConfig>): void {
  if (typeof doc.schema !== 'number') {
    doc.schema = CURRENT_CONFIG_SCHEMA;
  }
}

function setLeaf(doc: Partial<UserConfig>, key: string, value: unknown): void {
  const segs = key.split('.');
  let cur = doc as unknown as Record<string, unknown>;
  for (let i = 0; i < segs.length - 1; i++) {
    const seg = segs[i]!;
    const next = cur[seg];
    if (!next || typeof next !== 'object') {
      cur[seg] = {};
    }
    cur = cur[seg] as Record<string, unknown>;
  }
  cur[segs[segs.length - 1]!] = value;
}

function unsetLeaf(doc: Partial<UserConfig>, key: string): boolean {
  const segs = key.split('.');
  const path: Record<string, unknown>[] = [doc as unknown as Record<string, unknown>];
  for (let i = 0; i < segs.length - 1; i++) {
    const seg = segs[i]!;
    const next = path[path.length - 1]![seg];
    if (!next || typeof next !== 'object') return false;
    path.push(next as Record<string, unknown>);
  }
  const leafSeg = segs[segs.length - 1]!;
  const leafContainer = path[path.length - 1]!;
  if (!(leafSeg in leafContainer)) return false;
  delete leafContainer[leafSeg];
  // Prune empty parent objects from leaf-most up so the YAML stays tidy.
  for (let i = path.length - 1; i > 0; i--) {
    if (Object.keys(path[i]!).length > 0) break;
    delete path[i - 1]![segs[i - 1]!];
  }
  return true;
}

async function atomicWriteYaml(path: string, doc: Partial<UserConfig>): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  // YAML serialises empty objects as `{}` which is correct but ugly; if the
  // doc is empty we still want a usable placeholder file.
  const text =
    Object.keys(doc).length === 0 ? '# managed by agentbox config — empty\n' : stringifyYaml(doc);
  const tmp = `${path}.tmp-${process.pid.toString()}-${Date.now().toString(36)}`;
  await writeFile(tmp, text, { encoding: 'utf8', mode: 0o644 });
  await rename(tmp, path);
}

/**
 * Register a project (a folder on the PC) in the on-disk registry so it is
 * enumerable via {@link listProjectsConfigured} even before it has any config
 * value or any box. Idempotent: creates `~/.agentbox/projects/<hash>/meta.json`
 * on first call and refreshes `lastSeenAt` (preserving `createdAt`) after.
 *
 * `absPath` should be a canonical project root (e.g. `findProjectRoot(cwd).root`).
 * Callers that start from an arbitrary user path should canonicalize first.
 */
export async function registerProject(
  absPath: string,
  opts: { originUrl?: string } = {},
): Promise<void> {
  await touchProjectMeta(absPath, opts.originUrl);
}

/**
 * Remove a project from the on-disk registry by its {@link hashProjectPath}
 * hash — deletes `~/.agentbox/projects/<hash>-<mnemonic>/`, i.e. its `meta.json`
 * and any project-scoped `config.yaml` the user set for that folder. Does NOT
 * touch the workspace folder/files, its git repo, or checkpoints (a separate
 * `~/.agentbox/checkpoints/` tree). Idempotent: returns `false` when the hash
 * isn't registered (nothing to remove). Mirrors the delete
 * {@link pruneOrphanProjectConfigs} does (rm by the on-disk `dirName`).
 */
export async function unregisterProject(hash: string): Promise<boolean> {
  const entry = (await listProjectsConfigured()).find((e) => e.hash === hash);
  if (!entry) return false;
  await rm(join(PROJECTS_DIR, entry.dirName), { recursive: true, force: true });
  return true;
}

async function touchProjectMeta(absPath: string, originUrl?: string): Promise<void> {
  const metaPath = projectMetaFile(absPath);
  await mkdir(dirname(metaPath), { recursive: true });
  // Locked: the hub touches this on every dashboard poll while a create records
  // last-used fields into the same file, and an unlocked read-modify-write drops
  // whichever writer read first. Short stale/acquire windows because THIS file
  // is on that poll's hot path — the write is sub-millisecond, so a lock left by
  // a killed process must not hold `GET /api/v1/projects` for the default 15s.
  await withFileLock(
    metaPath,
    async () => {
      const prior = await readMetaFile(metaPath);
      const now = new Date().toISOString();
      // A caller that didn't read an origin (the folder may be gone) must not erase
      // the one recorded when it was there.
      const origin =
        originUrl ?? (typeof prior['originUrl'] === 'string' ? prior['originUrl'] : undefined);
      const createdAt = typeof prior['createdAt'] === 'string' ? prior['createdAt'] : now;
      // Spread `prior` first: every field this function does not own (the
      // last-used create defaults) has to survive a touch, and the hub touches
      // this file on every poll.
      await writeMetaFile(metaPath, {
        ...prior,
        originalPath: absPath,
        hash: hashProjectPath(absPath),
        createdAt,
        lastSeenAt: now,
        ...(origin ? { originUrl: origin } : {}),
      });
    },
    META_LOCK,
  );
}

/**
 * meta.json is written in sub-millisecond bursts but READ on the hub's dashboard
 * poll (`listProjects` re-registers every box root), so a lock orphaned by a
 * killed process must not stall that poll for the default 15s stale window.
 */
const META_LOCK = { staleMs: 2_000, acquireTimeoutMs: 5_000 };

/** Parse a meta.json into a plain bag; a missing or corrupt file reads as empty. */
async function readMetaFile(metaPath: string): Promise<Record<string, unknown>> {
  try {
    const parsed = JSON.parse(await readFile(metaPath, 'utf8')) as unknown;
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

async function writeMetaFile(metaPath: string, doc: Record<string, unknown>): Promise<void> {
  const tmp = `${metaPath}.tmp-${process.pid.toString()}-${Date.now().toString(36)}`;
  await writeFile(tmp, JSON.stringify(doc, null, 2) + '\n', { encoding: 'utf8', mode: 0o644 });
  await rename(tmp, metaPath);
}

/** What a create picked, for {@link recordProjectLastUsed}. */
export interface ProjectLastUsed {
  /** Provider SPEC as chosen — a bare kind, or a `docker:<alias>` host spec. */
  provider?: string;
  /**
   * Canonical agent id. Omit for an agentless create: "I once made a bare box"
   * says nothing about which agent to pre-select, so it must not erase what the
   * project's last real agent was.
   */
  agent?: string;
}

/**
 * Record the provider/agent a create just used for a project, so the hub's and
 * the tray's create pickers can pre-select them next time. Advisory UI memory —
 * it never feeds `loadEffectiveConfig`, so it cannot change what the CLI does.
 *
 * **Update-only**: returns `false` without writing anything when the project is
 * not already registered. That single rule is what keeps a hub worker's
 * throwaway clone (a control box builds every box in one) — or any other
 * arbitrary path a create resolves — from minting a project card.
 */
export async function recordProjectLastUsed(
  absPath: string,
  used: ProjectLastUsed,
): Promise<boolean> {
  const provider = used.provider?.trim();
  const agent = used.agent?.trim();
  if (!provider && !agent) return false;
  const metaPath = projectMetaFile(absPath);
  // Checked BEFORE the lock: `withFileLock` mkdirs the parent, which would
  // create the very project dir this must not create.
  if (!(await fileExists(metaPath))) return false;
  return withFileLock(
    metaPath,
    async () => {
      const prior = await readMetaFile(metaPath);
      if (typeof prior['originalPath'] !== 'string') return false;
      await writeMetaFile(metaPath, {
        ...prior,
        ...(provider ? { lastProvider: provider } : {}),
        ...(agent ? { lastAgent: agent } : {}),
        lastUsedAt: new Date().toISOString(),
      });
      return true;
    },
    META_LOCK,
  );
}

// Re-export for ergonomics; same path resolution as the loader uses.
export { configPathFor };
