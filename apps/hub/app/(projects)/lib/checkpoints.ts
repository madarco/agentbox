// Cloud checkpoints for boxes a hub WORKER built from a repo URL
// (docs/hub-checkpoints-plan.md).
//
// The cloud checkpoint store keys a manifest by a string it only hashes: an
// absolute project root everywhere else, and here a REPO scope, because a
// worker builds every box from a throwaway clone whose path is never seen again.
// This slice owns that repo scope: how it is spelled, which repo + subfolder it
// stands for, the hub's per-repo default checkpoint, the worker's lookup (no
// silent fallback), listing/removal by repo, and adopting the path-keyed
// manifests older worker boxes left behind.
//
// The scope is computed HERE, from an origin the hub registered (the job's
// repoUrl, a box record's originUrl) or a repo a client names for a listing.
// Never from anything a box reports.
import { mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { normalizeProjectSubdir, stripRepoUrlCredentials } from '@agentbox/config';
import { repoMatchKey, repoProjectKey } from '@agentbox/relay';
import {
  CLOUD_CHECKPOINTS_ROOT,
  REPO_CHECKPOINT_SCOPE_PREFIX,
  cloudCheckpointSegment,
  isRepoCheckpointScope,
  listCloudCheckpoints,
  resolveCloudCheckpoint,
  type CloudCheckpointInfo,
} from '@agentbox/sandbox-cloud';
import { isEphemeralWorkerClone } from '@agentbox/sandbox-core';
import { organizationOf, type TenantFilter } from '@agentbox/core';

/** What a repo scope stands for, for labels and the defaults file. */
export interface RepoScopeInfo {
  scope: string;
  /** `repoMatchKey` of the origin (`github.com/acme/widgets`); a project scope's name. */
  repo: string;
  /** The project's folder inside the repo; absent for the repo root. */
  subdir?: string;
  /** The organization a project's or repo set's scope belongs to. */
  organizationId?: string;
}

/**
 * The repo scope for `originUrl` (+ the project's folder inside it), or
 * undefined when the origin has no repo identity (no remote, unparseable).
 *
 * `repo:<repoProjectKey>/<repo name>[/<subdir>]`. The key is sha1-16 of the
 * normalized `host/path`, so every spelling of one repo (https, scp, ssh://,
 * with or without `.git`) is one scope and two hosts never collide; the name is
 * only there so the store's mnemonic (`basename`) reads as the project.
 * Throws on a subdir that is not a clean relative path.
 */
export function repoScopeInfo(
  originUrl: string | undefined,
  subdir?: string,
): RepoScopeInfo | undefined {
  const repo = repoMatchKey(originUrl);
  const key = repoProjectKey(originUrl ?? '');
  if (!repo || !key) return undefined;
  const sub = subdir === undefined ? '' : normalizeProjectSubdir(subdir);
  if (sub === null) throw new Error(`not a folder inside the repo: ${subdir ?? ''}`);
  const name = repo.slice(repo.lastIndexOf('/') + 1) || 'repo';
  const scope = `${REPO_CHECKPOINT_SCOPE_PREFIX}${key}/${name}${sub ? `/${sub}` : ''}`;
  return { scope, repo, ...(sub ? { subdir: sub } : {}) };
}

/** The scope prefix of a multi-repo project's checkpoints (multi-repo plan §3.5). */
export const PROJECT_CHECKPOINT_SCOPE_PREFIX = 'project:';

/** The scope prefix of a one-off set of repos with no project (`repos` alone on a create). */
export const REPO_SET_CHECKPOINT_SCOPE_PREFIX = 'repos:';

/** One repo of a several-repo box, as its checkpoint scope sees it. */
export interface ScopeRepo {
  url: string;
  /** Its folder under `/workspace`. */
  path: string;
}

/**
 * A repo set's identity: every repo (any spelling of its URL) AT its folder,
 * in any order. The folder is part of it: a snapshot restored into another
 * layout would put each repo's warm state in the wrong folder.
 */
function repoSetKey(repos: readonly ScopeRepo[]): { hash: string; names: string } | undefined {
  const keys = repos.map((r) => repoMatchKey(r.url));
  if (keys.length === 0 || keys.some((k) => !k)) return undefined;
  const entries = [...new Set(repos.map((r, i) => `${keys[i]!}=${r.path}`))].sort();
  const hash = createHash('sha1').update(entries.join('\n')).digest('hex').slice(0, 16);
  const names = [...repos]
    .map((r) => r.path)
    .sort()
    .join('+');
  return { hash, names };
}

/**
 * The checkpoint scope of a multi-repo project's box: `project:<id>/<set>`.
 * Its boxes hold several repos, so no one repo's scope is theirs. The set
 * (repos and folders) is part of the key, so the project's default follows its
 * current repo list: after an edit, a checkpoint of the old list is never
 * restored into the new one. `subset` (decided when the job was queued) only
 * changes the label.
 */
export function projectScopeInfo(
  rec: { id: string; name: string; organizationId?: string },
  repos: readonly ScopeRepo[],
  subset = false,
): RepoScopeInfo | undefined {
  const set = repoSetKey(repos);
  if (!set) return undefined;
  return {
    scope: `${PROJECT_CHECKPOINT_SCOPE_PREFIX}${rec.id}/${set.hash}`,
    repo: subset ? `${rec.name} (${set.names})` : rec.name,
    ...(rec.organizationId ? { organizationId: rec.organizationId } : {}),
  };
}

/**
 * The checkpoint scope of a box built from a one-off set of repos: the set.
 * Never a member repo's scope: its `/workspace` is a folder of clones, which a
 * single-repo box's checkpoint is not.
 */
export function repoSetScopeInfo(
  repos: readonly ScopeRepo[],
  organizationId?: string,
): RepoScopeInfo | undefined {
  const set = repoSetKey(repos);
  if (!set) return undefined;
  return {
    scope: `${REPO_SET_CHECKPOINT_SCOPE_PREFIX}${set.hash}`,
    repo: set.names,
    ...(organizationId ? { organizationId } : {}),
  };
}

/**
 * Whether `tenant` may see a scope. A project's or a repo set's belongs to the
 * organization whose job built it; a repo's scope is shared, as the repo's
 * own checkpoints always were.
 */
export function scopeVisibleTo(
  entry: { organizationId?: string },
  tenant: TenantFilter | undefined,
): boolean {
  const org = tenant ? organizationOf(tenant) : null;
  return !org || !entry.organizationId || entry.organizationId === org;
}

/** A scope the hub files a worker box's checkpoints under: a repo, a project or a repo set. */
export function isHubCheckpointScope(scope: string): boolean {
  return (
    isRepoCheckpointScope(scope) ||
    scope.startsWith(PROJECT_CHECKPOINT_SCOPE_PREFIX) ||
    scope.startsWith(REPO_SET_CHECKPOINT_SCOPE_PREFIX)
  );
}

export function repoCheckpointScope(
  originUrl: string | undefined,
  subdir?: string,
): string | undefined {
  return repoScopeInfo(originUrl, subdir)?.scope;
}

export function repoScopeLabel(info: { repo: string; subdir?: string }): string {
  return info.subdir ? `${info.repo} (${info.subdir})` : info.repo;
}

/** The box fields the scope is read from: all hub-side, registered at create. */
export interface ScopedBox {
  id?: string;
  projectRoot?: string;
  checkpointScope?: string;
  originUrl?: string;
}

/**
 * The checkpoint scope of a box this hub holds: the scope recorded at create,
 * else (a worker box created before scopes) its registered origin's repo scope,
 * else its project root. Only a box whose project root IS a worker clone gets a
 * derived repo scope, so every other box keeps its path key byte for byte.
 */
export function boxCheckpointScope(box: ScopedBox): string | undefined {
  if (box.checkpointScope) return box.checkpointScope;
  if (box.projectRoot && isEphemeralWorkerClone(box.projectRoot) && box.originUrl) {
    const derived = repoCheckpointScope(box.originUrl);
    if (derived) return derived;
  }
  return box.projectRoot;
}

// ── the repo registry: scope → repo/subdir + the hub's per-repo defaults ──

interface RepoRegistryEntry {
  repo: string;
  subdir?: string;
  organizationId?: string;
  /** provider → checkpoint name. */
  defaults?: Record<string, string>;
}
interface RepoRegistry {
  version: 1;
  scopes: Record<string, RepoRegistryEntry>;
}

/** Overridable for tests; the hub's own state dir otherwise. */
export function checkpointReposFile(): string {
  return (
    process.env.AGENTBOX_HUB_CHECKPOINT_REPOS_FILE ??
    path.join(homedir(), '.agentbox', 'hub', 'checkpoint-repos.json')
  );
}

async function readRegistry(): Promise<RepoRegistry> {
  try {
    const raw = JSON.parse(await readFile(checkpointReposFile(), 'utf8')) as Partial<RepoRegistry>;
    if (raw && raw.version === 1 && raw.scopes && typeof raw.scopes === 'object') {
      return { version: 1, scopes: raw.scopes };
    }
  } catch {
    // missing or unreadable: an empty registry (the store dirs stay the truth)
  }
  return { version: 1, scopes: {} };
}

// One writer at a time inside this process; the hub is the only writer.
let writeChain: Promise<unknown> = Promise.resolve();
async function updateRegistry<T>(fn: (r: RepoRegistry) => T): Promise<T> {
  const run = writeChain.then(async () => {
    const reg = await readRegistry();
    const out = fn(reg);
    const file = checkpointReposFile();
    await mkdir(path.dirname(file), { recursive: true });
    const tmp = `${file}.${String(process.pid)}.tmp`;
    await writeFile(tmp, JSON.stringify(reg, null, 2) + '\n', 'utf8');
    await rename(tmp, file);
    return out;
  });
  writeChain = run.catch(() => undefined);
  return run;
}

/** Record what a scope stands for, so listings can label it. Idempotent. */
export async function rememberRepoScope(info: RepoScopeInfo): Promise<void> {
  const known = (await readRegistry()).scopes[info.scope];
  if (
    known &&
    known.repo === info.repo &&
    known.subdir === info.subdir &&
    known.organizationId === info.organizationId
  )
    return;
  await updateRegistry((r) => {
    const prev = r.scopes[info.scope];
    r.scopes[info.scope] = {
      repo: info.repo,
      ...(info.subdir ? { subdir: info.subdir } : {}),
      // The first organization to file a scope owns it.
      ...((prev?.organizationId ?? info.organizationId)
        ? { organizationId: prev?.organizationId ?? info.organizationId }
        : {}),
      ...(prev?.defaults ? { defaults: prev.defaults } : {}),
    };
  });
}

/** Every repo scope this hub knows, with its label fields and defaults. */
export async function knownRepoScopes(): Promise<
  (RepoScopeInfo & { defaults: Record<string, string> })[]
> {
  const reg = await readRegistry();
  return Object.entries(reg.scopes).map(([scope, e]) => ({
    scope,
    repo: e.repo,
    ...(e.subdir ? { subdir: e.subdir } : {}),
    ...(e.organizationId ? { organizationId: e.organizationId } : {}),
    defaults: e.defaults ?? {},
  }));
}

export async function hubRepoDefault(scope: string, provider: string): Promise<string | undefined> {
  return (await readRegistry()).scopes[scope]?.defaults?.[provider];
}

/** Set (`ref`) or clear (`null`) the hub's default checkpoint for a repo scope + provider. */
export async function setHubRepoDefault(
  info: RepoScopeInfo,
  provider: string,
  ref: string | null,
): Promise<{ previous?: string }> {
  return updateRegistry((r) => {
    const entry: RepoRegistryEntry = r.scopes[info.scope] ?? {
      repo: info.repo,
      ...(info.subdir ? { subdir: info.subdir } : {}),
      ...(info.organizationId ? { organizationId: info.organizationId } : {}),
    };
    const defaults = { ...(entry.defaults ?? {}) };
    const previous = defaults[provider];
    if (ref === null) delete defaults[provider];
    else defaults[provider] = ref;
    r.scopes[info.scope] = {
      repo: entry.repo,
      ...(entry.subdir ? { subdir: entry.subdir } : {}),
      ...(entry.organizationId ? { organizationId: entry.organizationId } : {}),
      ...(Object.keys(defaults).length > 0 ? { defaults } : {}),
    };
    return previous !== undefined ? { previous } : {};
  });
}

/** Clear the hub defaults of `scope` that name `ref` (in `providers`). Returns the providers cleared. */
export async function clearHubDefaultsFor(
  scope: string,
  ref: string,
  providers: readonly string[],
): Promise<string[]> {
  const current = (await readRegistry()).scopes[scope]?.defaults ?? {};
  const hits = providers.filter((p) => current[p] === ref);
  if (hits.length === 0) return [];
  await updateRegistry((r) => {
    const e = r.scopes[scope];
    if (!e?.defaults) return;
    for (const p of hits) if (e.defaults[p] === ref) delete e.defaults[p];
    if (Object.keys(e.defaults).length === 0) delete e.defaults;
  });
  return hits;
}

// ── adoption of path-keyed manifests made by older worker boxes ──

export interface AdoptDeps {
  /** The hub's record for a box id, or null when it is not registered here. */
  findBox(id: string): Promise<ScopedBox | null>;
  /** Backends whose store dirs to scan. */
  backends: readonly string[];
  /** A manifest that could not be moved (left in place, retried next pass). */
  onError?: (line: string) => void;
}

/**
 * Move each path-keyed manifest whose source box is still registered here and
 * was built by a worker (its project root is a worker clone, its origin is
 * registered) under that box's repo scope. The manifest is moved, never edited
 * beyond its location: it keeps its `snapshotName`, and the provider snapshot is
 * never touched. Idempotent. Returns how many manifests moved.
 */
export async function adoptWorkerCheckpoints(deps: AdoptDeps): Promise<number> {
  let moved = 0;
  const boxCache = new Map<string, ScopedBox | null>();
  for (const backend of deps.backends) {
    const backendRoot = path.join(CLOUD_CHECKPOINTS_ROOT, backend);
    let segments: string[];
    try {
      segments = (await readdir(backendRoot, { withFileTypes: true }))
        .filter((e) => e.isDirectory())
        .map((e) => e.name);
    } catch {
      continue;
    }
    for (const segment of segments) {
      let names: string[];
      try {
        names = (await readdir(path.join(backendRoot, segment), { withFileTypes: true }))
          .filter((e) => e.isDirectory())
          .map((e) => e.name);
      } catch {
        continue;
      }
      for (const name of names) {
        try {
          moved += await adoptOne(path.join(backendRoot, segment, name), {
            backendRoot,
            segment,
            name,
            boxCache,
            findBox: deps.findBox,
          });
        } catch (err) {
          // One stuck manifest (a concurrent pass already moved it, a target dir
          // with no manifest) must not stop the rest; it is retried next pass.
          deps.onError?.(
            `checkpoint adoption: ${path.join(segment, name)}: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
    }
  }
  return moved;
}

async function adoptOne(
  dir: string,
  ctx: {
    backendRoot: string;
    segment: string;
    name: string;
    boxCache: Map<string, ScopedBox | null>;
    findBox: AdoptDeps['findBox'];
  },
): Promise<number> {
  const { backendRoot, segment, name, boxCache } = ctx;
  const manifest = await readManifestAt(dir);
  if (!manifest?.sourceBoxId) return 0;
  let box = boxCache.get(manifest.sourceBoxId);
  if (box === undefined) {
    box = await ctx.findBox(manifest.sourceBoxId).catch(() => null);
    boxCache.set(manifest.sourceBoxId, box);
  }
  if (!box?.projectRoot || !isEphemeralWorkerClone(box.projectRoot) || !box.originUrl) return 0;
  // Only the manifest filed under THIS box's clone path; anything else in
  // that segment is somebody else's.
  if (cloudCheckpointSegment(box.projectRoot) !== segment) return 0;
  const scope = boxCheckpointScope(box);
  if (!scope || !isRepoCheckpointScope(scope)) return 0;
  const info = repoInfoFromScope(scope, box.originUrl);
  const target = path.join(backendRoot, cloudCheckpointSegment(scope), name);
  const existing = await readManifestAt(target);
  if (existing) {
    // Already adopted (a crash between rename and cleanup, or a re-run):
    // the same snapshot twice is a duplicate; a different one is a real
    // name clash and both stay listed.
    if (existing.snapshotName === manifest.snapshotName) {
      await rm(dir, { recursive: true, force: true });
      return 1;
    }
    return 0;
  }
  await mkdir(path.dirname(target), { recursive: true });
  await rename(dir, target);
  if (info) await rememberRepoScope(info);
  return 1;
}

export function repoInfoFromScope(scope: string, originUrl: string): RepoScopeInfo | undefined {
  const base = repoScopeInfo(originUrl);
  if (!base) return undefined;
  if (scope === base.scope) return base;
  // A recorded scope with a subfolder: the part after `<key>/<name>/`.
  const rest = scope.slice(base.scope.length + 1);
  return scope.startsWith(`${base.scope}/`) && rest
    ? { scope, repo: base.repo, subdir: rest }
    : undefined;
}

async function readManifestAt(
  dir: string,
): Promise<{ snapshotName?: string; sourceBoxId?: string } | null> {
  try {
    const m = JSON.parse(await readFile(path.join(dir, 'manifest.json'), 'utf8')) as {
      schema?: number;
      snapshotName?: string;
      sourceBoxId?: string;
    };
    return m.schema === 1 || m.schema === 2 ? m : null;
  } catch {
    return null;
  }
}

// ── the worker's lookup: no silent fallback ──

/**
 * A checkpoint name as a store path segment: no separator, no `.`/`..`. A ref
 * read off a create request is joined under a scope's dir, so anything else
 * could reach another repo's manifests.
 */
export function isCheckpointName(v: string): boolean {
  return v.length > 0 && v.length <= 200 && !/[/\\\0]/.test(v) && v !== '.' && v !== '..';
}

export type WorkerCheckpointResolution =
  | {
      ok: true;
      /** The checkpoint to create from; undefined = the base image. */
      ref?: string;
      /** An explicit ask: the provider must refuse rather than fall back. */
      required: boolean;
      /** Where `ref` came from, for the job log. */
      source?: 'flag' | 'default' | 'hub-default';
      warnings: string[];
    }
  | { ok: false; error: string };

/**
 * Pick the checkpoint a worker create starts from, BEFORE the provider is
 * loaded. Order: the requested `snapshot` (the PC's flag, else its configured
 * default), then this hub's default for the repo + provider, then the base.
 * An explicit ref that is not found fails the create, naming what exists; a
 * default that is not found builds from the base with a warning.
 */
export async function resolveWorkerCheckpoint(args: {
  info: RepoScopeInfo;
  provider: string;
  snapshot?: string;
  /** Absent (an older client) = `default`: it cannot say the ref was explicit. */
  snapshotSource?: 'flag' | 'default';
  adopt?: AdoptDeps;
}): Promise<WorkerCheckpointResolution> {
  const { info, provider } = args;
  if (args.adopt) await adoptWorkerCheckpoints(args.adopt).catch(() => 0);
  const where = `${provider} in ${repoScopeLabel(info)}`;
  const exists = async (ref: string): Promise<boolean> =>
    (await resolveCloudCheckpoint(info.scope, provider, ref)) !== null;
  const available = async (): Promise<string> => {
    const names = (await listCloudCheckpoints(info.scope, provider)).map((c) => c.name);
    return names.length > 0
      ? `available: ${names.join(', ')}`
      : `no ${provider} checkpoints exist for it`;
  };
  const requested = args.snapshot?.trim();
  const warnings: string[] = [];
  if (requested && !isCheckpointName(requested)) {
    return { ok: false, error: `not a checkpoint name: ${requested}` };
  }
  if (requested) {
    const explicit = args.snapshotSource === 'flag';
    if (await exists(requested)) {
      return {
        ok: true,
        ref: requested,
        required: explicit,
        source: explicit ? 'flag' : 'default',
        warnings: [],
      };
    }
    if (explicit) {
      return {
        ok: false,
        error: `checkpoint '${requested}' not found for ${where}; ${await available()} (see \`agentbox checkpoint ls\`)`,
      };
    }
    // A configured default this hub does not have (often the PC's cross-provider
    // `box.defaultCheckpoint`, captured for docker) falls through to the hub's
    // own default for the repo before the base image.
    warnings.push(
      `default checkpoint '${requested}' not found for ${where} (${await available()})`,
    );
  }
  const hubDefault = await hubRepoDefault(info.scope, provider);
  if (hubDefault && isCheckpointName(hubDefault)) {
    if (await exists(hubDefault)) {
      if (warnings.length > 0) warnings[0] += `; using the hub's default '${hubDefault}'`;
      return { ok: true, ref: hubDefault, required: false, source: 'hub-default', warnings };
    }
    warnings.push(`the hub's default checkpoint '${hubDefault}' not found for ${where}`);
  }
  if (warnings.length > 0) warnings[warnings.length - 1] += '; this box starts from the base image';
  return { ok: true, required: false, warnings };
}

// ── listing helpers ──

export interface RepoCheckpointRow {
  backend: string;
  info: CloudCheckpointInfo;
  isDefault: boolean;
}

/** Every cloud checkpoint of one repo scope, defaults marked from the hub registry. */
export async function listRepoCheckpoints(
  scope: string,
  backends: readonly string[],
): Promise<RepoCheckpointRow[]> {
  const defaults = (await readRegistry()).scopes[scope]?.defaults ?? {};
  const out: RepoCheckpointRow[] = [];
  for (const backend of backends) {
    for (const info of await listCloudCheckpoints(scope, backend)) {
      out.push({ backend, info, isDefault: defaults[backend] === info.name });
    }
  }
  return out;
}

/** Map a store segment back to the repo scope it holds, for the global listing. */
export async function repoScopesBySegment(): Promise<
  Map<string, RepoScopeInfo & { defaults: Record<string, string> }>
> {
  const out = new Map<string, RepoScopeInfo & { defaults: Record<string, string> }>();
  for (const s of await knownRepoScopes()) out.set(cloudCheckpointSegment(s.scope), s);
  return out;
}

// ── the hub backend's repo-keyed checkpoint operations ──

/** What the operations below need from the hub; nothing else reaches in. */
export interface RepoCheckpointDeps {
  /** This hub's own box records (never hydrated). */
  listBoxes(): Promise<ScopedBox[]>;
  /** Every cloud backend with a checkpoint store (built-ins + on-disk dirs). */
  backends(): Promise<string[]>;
  /** A backend's `provider.checkpoint.remove`, or null when its provider is not bundled. */
  checkpointRemover(
    backend: string,
  ): Promise<((scope: string, ref: string) => Promise<void>) | null>;
  /** Best-effort delete of a provider snapshot by name (the segment form has no scope). */
  deleteSnapshot(backend: string, snapshotName: string): Promise<void>;
  /** Hashes of the projects with a config on this machine. */
  projectHashes(): Promise<string[]>;
  warn(line: string): void;
}

/** One listing row; mirrors `CheckpointItemView` (boxes/backend-types). */
export interface RepoCheckpointItem {
  name: string;
  provider: string;
  kind: string;
  sourceBoxName: string;
  createdAt: string;
  isDefault: boolean;
}

export type RepoRemoveResult =
  | {
      ok: true;
      removed: string[];
      clearedKeys: string[];
      warnedKeys: string[];
      clearedHubDefaults: string[];
    }
  | { ok: false; error: string };

export type RepoDefaultResult =
  | {
      ok: true;
      provider: string;
      ref: string | null;
      repo: string;
      subdir?: string;
      previous?: string;
    }
  | { ok: false; error: string };

const SEGMENT_RE = /^[0-9a-f]{16}-[a-z0-9_]{1,32}$/;

/** A repo URL as it may appear in a message: never with its credentials. */
function shownRepo(url: string): string {
  return stripRepoUrlCredentials(url);
}

export function createRepoCheckpoints(deps: RepoCheckpointDeps) {
  async function adoptDeps(): Promise<AdoptDeps> {
    const boxes = await deps.listBoxes();
    const byId = new Map(boxes.filter((b) => b.id).map((b) => [b.id as string, b]));
    return {
      findBox: (id) => Promise.resolve(byId.get(id) ?? null),
      backends: await deps.backends(),
      onError: deps.warn,
    };
  }

  /** Re-file old path-keyed manifests of worker boxes (best-effort, idempotent). */
  async function adopt(): Promise<void> {
    await adoptWorkerCheckpoints(await adoptDeps()).catch(() => 0);
  }

  /**
   * The repo scope a worker-built box's checkpoints live under, or undefined for
   * any other box (which keeps its path key). Remembered in the registry so the
   * listings can label it.
   */
  async function workerBoxScope(box: ScopedBox): Promise<RepoScopeInfo | undefined> {
    const scope = boxCheckpointScope(box);
    if (!scope || !isHubCheckpointScope(scope)) return undefined;
    const fromOrigin =
      box.originUrl && isRepoCheckpointScope(scope)
        ? repoInfoFromScope(scope, box.originUrl)
        : undefined;
    if (fromOrigin) {
      await rememberRepoScope(fromOrigin).catch(() => {});
      return fromOrigin;
    }
    // No registered origin to label it from: the registry's label, else the scope
    // alone (never remembered, so nothing invents a repo name).
    const known = (await knownRepoScopes()).find((s) => s.scope === scope);
    return known
      ? {
          scope,
          repo: known.repo,
          ...(known.subdir ? { subdir: known.subdir } : {}),
          ...(known.organizationId ? { organizationId: known.organizationId } : {}),
        }
      : { scope, repo: scope };
  }

  /** One repo's (+ subfolder's) cloud checkpoints, as a listing group. Throws on a non-repo URL. */
  async function list(
    repoUrl: string,
    subdir: string | undefined,
  ): Promise<{
    segment: string;
    label: string;
    repo: string;
    subdir?: string;
    items: RepoCheckpointItem[];
  }> {
    await adopt();
    const info = repoScopeInfo(repoUrl, subdir);
    if (!info) throw new Error(`not a repo URL: ${shownRepo(repoUrl)}`);
    const rows = await listRepoCheckpoints(info.scope, await deps.backends());
    return {
      segment: cloudCheckpointSegment(info.scope),
      label: repoScopeLabel(info),
      repo: info.repo,
      ...(info.subdir ? { subdir: info.subdir } : {}),
      items: rows.map((r) => itemOf(r.info, r.backend, r.isDefault)),
    };
  }

  /**
   * A multi-repo project's cloud checkpoints: one group per repo set its boxes
   * were built from (`project:<id>/<set>`), as the registry remembered them at
   * create. Another organization's project lists nothing.
   */
  async function listProject(
    projectId: string,
    tenant?: TenantFilter,
  ): Promise<{ segment: string; label: string; repo: string; items: RepoCheckpointItem[] }[]> {
    await adopt();
    const prefix = `${PROJECT_CHECKPOINT_SCOPE_PREFIX}${projectId}/`;
    const backends = await deps.backends();
    const groups = [];
    for (const s of await knownRepoScopes()) {
      if (!s.scope.startsWith(prefix) || !scopeVisibleTo(s, tenant)) continue;
      const rows = await listRepoCheckpoints(s.scope, backends);
      groups.push({
        segment: cloudCheckpointSegment(s.scope),
        label: repoScopeLabel(s),
        repo: s.repo,
        items: rows.map((r) => itemOf(r.info, r.backend, r.isDefault)),
      });
    }
    return groups.sort((a, b) => a.label.localeCompare(b.label));
  }

  /**
   * Delete one cloud checkpoint of a repo scope, or of a bare store segment (a
   * path-keyed group nobody can name any more), then clear the hub defaults that
   * pointed at it. Deletes the provider snapshot best-effort, like every
   * provider's `checkpoint.remove`.
   */
  async function remove(
    where: { repo: string; subdir?: string } | { segment: string },
    ref: string,
    provider?: string,
    /** The caller's organization: another one's project or repo-set scope is not found. */
    tenant?: TenantFilter,
  ): Promise<RepoRemoveResult> {
    await adopt();
    let scope: string | undefined;
    if ('repo' in where) {
      const info = repoScopeInfo(where.repo, where.subdir);
      if (!info) return { ok: false, error: `not a repo URL: ${shownRepo(where.repo)}` };
      scope = info.scope;
    } else {
      if (!SEGMENT_RE.test(where.segment)) {
        return { ok: false, error: `not a checkpoint store segment: ${where.segment}` };
      }
      // A multi-repo project's (or a repo set's) store has no URL to name it
      // by: its segment is the way in, removed through its scope so the
      // defaults that name the checkpoint are cleared too.
      const known = (await repoScopesBySegment()).get(where.segment);
      if (known && !scopeVisibleTo(known, tenant)) {
        return { ok: false, error: `checkpoint not found: ${ref}` };
      }
      if (known && !isRepoCheckpointScope(known.scope)) scope = known.scope;
      // Only an unmatched group: a project's or a repo's checkpoints go through
      // their own form, which also clears the defaults that name them.
      else if (
        (await deps.projectHashes()).some((h) => where.segment.startsWith(`${h}-`)) ||
        (await repoScopesBySegment()).has(where.segment)
      ) {
        return {
          ok: false,
          error: `segment ${where.segment} belongs to a project or repo; remove by project or repo instead`,
        };
      }
    }
    const removed: string[] = [];
    const failedBackends: string[] = [];
    for (const backend of await deps.backends()) {
      if (provider && provider !== backend) continue;
      try {
        if (scope !== undefined) {
          if (!(await resolveCloudCheckpoint(scope, backend, ref))) continue;
          const removeVia = await deps.checkpointRemover(backend);
          if (!removeVia) {
            failedBackends.push(backend);
            continue;
          }
          await removeVia(scope, ref);
        } else {
          const segment = (where as { segment: string }).segment;
          const dir = path.join(CLOUD_CHECKPOINTS_ROOT, backend, segment, ref);
          const manifest = await readManifestAt(dir);
          if (!manifest) continue;
          if (manifest.snapshotName) {
            await deps.deleteSnapshot(backend, manifest.snapshotName).catch(() => {});
          }
          await rm(dir, { recursive: true, force: true });
        }
        removed.push(backend);
      } catch {
        failedBackends.push(backend);
      }
    }
    if (removed.length === 0) {
      return failedBackends.length > 0
        ? {
            ok: false,
            error: `failed to remove checkpoint ${ref} from: ${failedBackends.join(', ')}`,
          }
        : { ok: false, error: `checkpoint not found: ${ref}` };
    }
    const clearedHubDefaults =
      scope !== undefined ? await clearHubDefaultsFor(scope, ref, removed) : [];
    return { ok: true, removed, clearedKeys: [], warnedKeys: [], clearedHubDefaults };
  }

  /** Set (`ref`) or clear (`null`) the hub's default for a repo (+ folder) and provider. */
  async function setDefault(opts: {
    repo: string;
    subdir?: string;
    provider: string;
    ref: string | null;
  }): Promise<RepoDefaultResult> {
    await adopt();
    const info = repoScopeInfo(opts.repo, opts.subdir);
    if (!info) return { ok: false, error: `not a repo URL: ${shownRepo(opts.repo)}` };
    if (opts.ref !== null && !(await resolveCloudCheckpoint(info.scope, opts.provider, opts.ref))) {
      return {
        ok: false,
        error: `checkpoint not found: ${opts.ref} (${opts.provider}, ${repoScopeLabel(info)})`,
      };
    }
    const { previous } = await setHubRepoDefault(info, opts.provider, opts.ref);
    return {
      ok: true,
      provider: opts.provider,
      ref: opts.ref,
      repo: info.repo,
      ...(info.subdir ? { subdir: info.subdir } : {}),
      ...(previous !== undefined ? { previous } : {}),
    };
  }

  /**
   * Capture a WORKER-built box under its repo scope through `create` (the
   * provider's `checkpoint.create`), and with `setDefault` make it this hub's
   * default for the repo + provider: the project config of a deleted clone is
   * never read again. Undefined for any other box, which the caller captures as
   * before.
   */
  async function captureWorkerBox<B extends ScopedBox>(
    box: B,
    provider: string,
    setDefault: boolean,
    create: (box: B & { checkpointScope: string }) => Promise<{ ref: string }>,
  ): Promise<{ ref: string; defaultStore?: 'hub'; repo: string; subdir?: string } | undefined> {
    const repo = await workerBoxScope(box);
    if (!repo) return undefined;
    const { ref } = await create({ ...box, checkpointScope: repo.scope });
    if (setDefault) await setHubRepoDefault(repo, provider, ref);
    return {
      ref,
      ...(setDefault ? { defaultStore: 'hub' as const } : {}),
      repo: repo.repo,
      ...(repo.subdir ? { subdir: repo.subdir } : {}),
    };
  }

  /**
   * For the global listing: the repo group a store segment holds (labelled by the
   * repo, defaults from the hub), or undefined when it is not a repo's segment.
   */
  async function repoGroups(tenant?: TenantFilter): Promise<
    (
      segment: string,
      cloud: { backend: string; items: CloudCheckpointInfo[] }[],
    ) =>
      | {
          segment: string;
          label: string;
          repo: string;
          subdir?: string;
          items: RepoCheckpointItem[];
        }
      | 'hidden'
      | undefined
  > {
    const bySegment = await repoScopesBySegment();
    return (segment, cloud) => {
      const repo = bySegment.get(segment);
      if (!repo) return undefined;
      // Another organization's project or repo set: not listed at all.
      if (!scopeVisibleTo(repo, tenant)) return 'hidden';
      const items: RepoCheckpointItem[] = [];
      for (const { backend, items: infos } of cloud) {
        for (const c of infos) items.push(itemOf(c, backend, repo.defaults[backend] === c.name));
      }
      return {
        segment,
        label: repoScopeLabel(repo),
        repo: repo.repo,
        ...(repo.subdir ? { subdir: repo.subdir } : {}),
        items,
      };
    };
  }

  return {
    adopt,
    workerBoxScope,
    list,
    listProject,
    remove,
    setDefault,
    captureWorkerBox,
    repoGroups,
  };
}

function itemOf(c: CloudCheckpointInfo, backend: string, isDefault: boolean): RepoCheckpointItem {
  return {
    name: c.name,
    provider: backend,
    kind: 'snapshot',
    sourceBoxName: c.manifest.sourceBoxName,
    createdAt: c.manifest.createdAt,
    isDefault,
  };
}
