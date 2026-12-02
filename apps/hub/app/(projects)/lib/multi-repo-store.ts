// Multi-repo projects (docs/plans/multi-repo-plan.md §3.5): a project that holds
// several repos and owns no repo of its own. On a PC it is a container folder of
// clones; on the hub it is this record, with a generated id, linked to each PC's
// folder by the `hosts` map. Repo projects (a folder hash or a repo key) are not
// stored here and never migrate.
//
// One JSON file per record under `<dir>/<id>.json`, written atomically under a
// per-record lock. Creating by `(machineId, folder)` takes a store-wide lock so
// two links of the same folder cannot mint two records; the two locks are never
// held together (see `link`).
import { randomBytes } from 'node:crypto';
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import path from 'node:path';
import { organizationOf, type TenantFilter, type TenantScope } from '@agentbox/core';
import { repoMatchKey } from '@agentbox/relay';
import { STATE_DIR } from '@agentbox/sandbox-core';
import { isMultiRepoProjectId, newMultiRepoProjectId } from './multi-repo-id';

export { isMultiRepoProjectId, MULTI_REPO_ID_PREFIX, newMultiRepoProjectId } from './multi-repo-id';

/** Where the hub keeps the records. */
export const MULTI_REPO_PROJECTS_DIR = path.join(STATE_DIR, 'hub', 'projects');

/**
 * A hold is one read and one write (milliseconds); the stale time is far longer
 * than any hold, so only a crashed holder's lock is ever broken. Reads take no
 * lock, so a wait here never slows the dashboard poll.
 */
const LOCK: StrictLockOptions = { staleMs: 30_000, acquireTimeoutMs: 10_000 };

export interface StrictLockOptions {
  /** Age at which a lock is presumed left by a crashed holder and broken. */
  staleMs: number;
  /** How long to wait before giving up (with an error, never proceeding unlocked). */
  acquireTimeoutMs: number;
}

/**
 * `fn` under an exclusive lock on `${file}.lock`. Unlike `withFileLock`, it
 * never runs `fn` without the lock (a timeout throws), and it removes the lock
 * file only while it still holds ITS token: a holder whose lock was broken as
 * stale cannot delete the next holder's.
 */
export async function withStrictLock<T>(
  file: string,
  fn: () => Promise<T>,
  opts: StrictLockOptions = LOCK,
): Promise<T> {
  const lockPath = `${file}.lock`;
  await mkdir(path.dirname(lockPath), { recursive: true });
  const token = `${String(process.pid)}:${randomBytes(8).toString('hex')}`;
  const deadline = Date.now() + opts.acquireTimeoutMs;
  for (;;) {
    try {
      await writeFile(lockPath, token, { flag: 'wx', mode: 0o600 });
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    }
    const st = await stat(lockPath).catch(() => null);
    if (st && Date.now() - st.mtimeMs > opts.staleMs) {
      // Break it only if it is still the same stale file: two breakers must not
      // remove each other's fresh lock.
      const seen = await readFile(lockPath, 'utf8').catch(() => null);
      const again = await stat(lockPath).catch(() => null);
      if (seen !== null && again && again.mtimeMs === st.mtimeMs) {
        await rm(lockPath, { force: true });
      }
      continue;
    }
    if (Date.now() >= deadline) {
      throw new Error(`timed out waiting for ${path.basename(lockPath)}; retry`);
    }
    await delay(25);
  }
  try {
    return await fn();
  } finally {
    const mine = await readFile(lockPath, 'utf8').catch(() => null);
    if (mine === token) await rm(lockPath, { force: true }).catch(() => {});
  }
}

export const MAX_PROJECT_REPOS = 32;
const MAX_URL = 2048;
const MAX_NAME = 100;
/** One folder under `/workspace`: no slash, no leading dot (plan §3.2). */
const REPO_PATH_RE = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,99}$/;

export interface ProjectRepo {
  /** Credential-free git URL. */
  url: string;
  /** Its folder under `/workspace`, one segment. */
  path: string;
  primary?: true;
}

export interface ProjectHost {
  /** Absolute container folder on that machine. */
  folder: string;
  /** Hostname, display only. */
  label?: string;
  seenAt: string;
}

export interface MultiRepoProjectRecord {
  version: 1;
  id: string;
  name: string;
  repos: ProjectRepo[];
  /** The project's own agentbox.yaml, raw (plan §4.4). Validated on save, never parsed here. */
  config?: string;
  configUpdatedAt?: string;
  /** Keyed by `getMachineId()`. */
  hosts: Record<string, ProjectHost>;
  organizationId: string;
  teamId: string | null;
  createdAt: string;
  updatedAt: string;
}

/** A repo entry as a client sends it, before {@link normalizeRepos}. */
export interface ProjectRepoInput {
  url: string;
  path?: string;
  primary?: boolean;
}

type Checked<T> = { ok: true; value: T } | { ok: false; error: string };

/**
 * Refuse a URL the hub must not store: one carrying a credential (any userinfo
 * on http(s), a password anywhere), and a local path or `file:` URL, which means
 * nothing on another machine.
 */
export function checkRepoUrl(raw: string): Checked<string> {
  const url = raw.trim();
  if (!url) return { ok: false, error: 'a repo URL is required' };
  if (url.length > MAX_URL) return { ok: false, error: 'repo URL is too long' };
  if (/\s/.test(url)) return { ok: false, error: `not a git URL: ${url}` };
  if (url.startsWith('/') || url.startsWith('.') || /^file:/i.test(url)) {
    return { ok: false, error: `a local path is not a repo URL: ${url}` };
  }
  const scheme = /^([a-z][a-z0-9+.-]*):\/\/([^/]*)/i.exec(url);
  if (scheme) {
    const proto = scheme[1]!.toLowerCase();
    const auth = scheme[2]!;
    const at = auth.lastIndexOf('@');
    if (at !== -1) {
      const userinfo = auth.slice(0, at);
      if (proto === 'http' || proto === 'https' || userinfo.includes(':')) {
        return { ok: false, error: 'remove the credentials from the repo URL' };
      }
    }
  } else if (!/^(?:[^@/\s]+@)?[^/:\s]+:.+$/.test(url)) {
    return { ok: false, error: `not a git URL: ${url}` };
  }
  if (!repoMatchKey(url)) return { ok: false, error: `not a git URL: ${url}` };
  return { ok: true, value: url };
}

/** The folder a repo lands in by default: its name, without `.git`. */
export function defaultRepoPath(url: string): string {
  const tail = url.replace(/\/+$/, '').split(/[/:]/).pop() ?? '';
  return tail.replace(/\.git$/i, '');
}

/**
 * Validate a repo list: one to {@link MAX_PROJECT_REPOS} entries, credential-free
 * URLs, one repo per URL and per folder, exactly one primary (the flagged one,
 * else the first).
 */
export function normalizeRepos(input: readonly ProjectRepoInput[]): Checked<ProjectRepo[]> {
  if (input.length === 0) return { ok: false, error: 'a project needs at least one repo' };
  if (input.length > MAX_PROJECT_REPOS) {
    return { ok: false, error: `at most ${String(MAX_PROJECT_REPOS)} repos per project` };
  }
  if (input.filter((r) => r.primary).length > 1) {
    return { ok: false, error: 'only one repo can be the primary' };
  }
  const out: ProjectRepo[] = [];
  const keys = new Set<string>();
  const paths = new Set<string>();
  for (const r of input) {
    const url = checkRepoUrl(r.url);
    if (!url.ok) return url;
    const key = repoMatchKey(url.value)!;
    if (keys.has(key)) return { ok: false, error: `${url.value} is listed twice` };
    keys.add(key);
    const p = (r.path?.trim() || defaultRepoPath(url.value)).trim();
    if (!REPO_PATH_RE.test(p)) {
      return {
        ok: false,
        error: `folder "${p}" must be one folder name (letters, digits, . _ -; no leading dot, no slashes)`,
      };
    }
    if (paths.has(p)) return { ok: false, error: `two repos use the folder "${p}"` };
    paths.add(p);
    out.push({ url: url.value, path: p, ...(r.primary ? { primary: true as const } : {}) });
  }
  if (!out.some((r) => r.primary)) out[0] = { ...out[0]!, primary: true };
  return { ok: true, value: out };
}

export function checkProjectName(raw: string): Checked<string> {
  const name = raw.trim();
  if (!name) return { ok: false, error: 'name is required' };
  if (name.length > MAX_NAME) return { ok: false, error: 'name is too long' };
  if (/[\u0000-\u001f]/.test(name)) return { ok: false, error: 'name has control characters' };
  return { ok: true, value: name };
}

/** The repo a project's single-value fields (`Project.repo`, `originUrl`) name. */
export function primaryRepo(rec: Pick<MultiRepoProjectRecord, 'repos'>): ProjectRepo | undefined {
  return rec.repos.find((r) => r.primary) ?? rec.repos[0];
}

/** A repo list as a set: the same repos, whatever their order, folders or primary. */
function repoSetKey(repos: readonly ProjectRepo[]): string {
  return repos
    .map((r) => repoMatchKey(r.url) ?? r.url)
    .sort()
    .join('\n');
}

function sameTenant(rec: MultiRepoProjectRecord, tenant: TenantScope): boolean {
  return rec.organizationId === tenant.organizationId;
}

export interface MultiRepoStore {
  /** Every record of `tenant`'s organization (all of them with no tenant: the hub's own machinery). */
  list(tenant?: TenantFilter): Promise<MultiRepoProjectRecord[]>;
  /** `null` for an unknown id or another organization's record. */
  get(id: string, tenant?: TenantFilter): Promise<MultiRepoProjectRecord | null>;
  create(input: {
    name: string;
    repos: ProjectRepo[];
    tenant: TenantScope;
    host?: { machineId: string; folder: string; label?: string };
  }): Promise<MultiRepoProjectRecord>;
  /** The record mapping `(machineId, folder)` in `tenant`, else one made from `make()`. */
  link(input: {
    machineId: string;
    folder: string;
    label?: string;
    tenant: TenantScope;
    make: () => { name: string; repos: ProjectRepo[] };
  }): Promise<{ record: MultiRepoProjectRecord; created: boolean }>;
  update(
    id: string,
    tenant: TenantScope,
    fn: (rec: MultiRepoProjectRecord) => MultiRepoProjectRecord,
  ): Promise<MultiRepoProjectRecord | null>;
  remove(id: string, tenant: TenantScope): Promise<boolean>;
  /** The store's clock, ISO (a seam for tests). */
  now(): string;
}

export function createMultiRepoStore(
  opts: {
    dir?: string;
    newId?: () => string;
    now?: () => Date;
    /** Lock timings (a seam for tests). */
    lock?: StrictLockOptions;
  } = {},
): MultiRepoStore {
  const dir = opts.dir ?? MULTI_REPO_PROJECTS_DIR;
  const lockOpts = opts.lock ?? LOCK;
  const locked = <T>(file: string, fn: () => Promise<T>) => withStrictLock(file, fn, lockOpts);
  const newId = opts.newId ?? newMultiRepoProjectId;
  const now = () => (opts.now ? opts.now() : new Date()).toISOString();
  const fileOf = (id: string) => path.join(dir, `${id}.json`);
  const createLock = path.join(dir, '_create');

  async function read(id: string): Promise<MultiRepoProjectRecord | null> {
    if (!isMultiRepoProjectId(id)) return null;
    try {
      const rec = JSON.parse(await readFile(fileOf(id), 'utf8')) as MultiRepoProjectRecord;
      return rec?.version === 1 && rec.id === id && Array.isArray(rec.repos) ? rec : null;
    } catch {
      return null;
    }
  }

  async function write(rec: MultiRepoProjectRecord): Promise<void> {
    await mkdir(dir, { recursive: true });
    const final = fileOf(rec.id);
    const tmp = `${final}.tmp.${String(process.pid)}.${Date.now().toString(36)}`;
    await writeFile(tmp, JSON.stringify(rec, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
    await rename(tmp, final);
  }

  async function listAll(): Promise<MultiRepoProjectRecord[]> {
    let names: string[];
    try {
      names = await readdir(dir);
    } catch {
      return [];
    }
    const ids = names.filter((n) => n.endsWith('.json')).map((n) => n.slice(0, -'.json'.length));
    const recs = await Promise.all(ids.map(read));
    return recs
      .filter((r): r is MultiRepoProjectRecord => r !== null)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
  }

  function fresh(input: {
    name: string;
    repos: ProjectRepo[];
    tenant: TenantScope;
    host?: { machineId: string; folder: string; label?: string };
  }): MultiRepoProjectRecord {
    const at = now();
    return {
      version: 1,
      id: newId(),
      name: input.name,
      repos: input.repos,
      hosts: input.host
        ? {
            [input.host.machineId]: {
              folder: input.host.folder,
              ...(input.host.label ? { label: input.host.label } : {}),
              seenAt: at,
            },
          }
        : {},
      organizationId: input.tenant.organizationId,
      teamId: input.tenant.teamId,
      createdAt: at,
      updatedAt: at,
    };
  }

  return {
    now,
    async list(tenant) {
      const all = await listAll();
      const org = tenant ? organizationOf(tenant) : null;
      return org === null ? all : all.filter((r) => r.organizationId === org);
    },

    async get(id, tenant) {
      const rec = await read(id);
      const org = tenant ? organizationOf(tenant) : null;
      return rec && (org === null || rec.organizationId === org) ? rec : null;
    },

    async create(input) {
      return locked(createLock, async () => {
        const rec = fresh(input);
        await write(rec);
        return rec;
      });
    },

    // Decide under the store-wide lock (list, match, or mint and write a new
    // record), then touch an existing record under ITS lock only after the
    // store-wide one is released: holding one while waiting on the other is
    // what let a slow record lock outlive the create lock's stale time.
    async link(input) {
      const sameFolder = (r: MultiRepoProjectRecord) =>
        r.hosts[input.machineId]?.folder === input.folder;
      for (let attempt = 0; attempt < 3; attempt++) {
        const decision = await locked(
          createLock,
          async (): Promise<
            | { kind: 'created'; record: MultiRepoProjectRecord }
            | { kind: 'found' | 'twin'; id: string }
          > => {
            const all = (await listAll()).filter((r) => sameTenant(r, input.tenant));
            const found = all.find(sameFolder);
            if (found) return { kind: 'found', id: found.id };
            const made = input.make();
            // Another machine's copy of the same project: a record with the same
            // repos and no folder on this machine yet gains this folder, the way
            // a workspace merges a second checkout. Never one this machine
            // already maps elsewhere: that is a second working copy of its own.
            const want = repoSetKey(made.repos);
            const twin = all.find((r) => !r.hosts[input.machineId] && repoSetKey(r.repos) === want);
            if (twin) return { kind: 'twin', id: twin.id };
            const record = fresh({
              ...made,
              tenant: input.tenant,
              host: { machineId: input.machineId, folder: input.folder, label: input.label },
            });
            await write(record);
            return { kind: 'created', record };
          },
        );
        if (decision.kind === 'created') return { record: decision.record, created: true };
        const joined = await locked(fileOf(decision.id), async () => {
          const current = await read(decision.id);
          // Deleted since the decision: never revive it; decide again.
          if (!current) return null;
          const host = current.hosts[input.machineId];
          // This machine linked another folder to it meanwhile: decide again.
          if (host && host.folder !== input.folder) return null;
          const rec: MultiRepoProjectRecord = {
            ...current,
            hosts: {
              ...current.hosts,
              [input.machineId]: {
                folder: input.folder,
                ...(input.label
                  ? { label: input.label }
                  : host?.label
                    ? { label: host.label }
                    : {}),
                seenAt: now(),
              },
            },
            ...(host ? {} : { updatedAt: now() }),
          };
          await write(rec);
          return rec;
        });
        if (joined) return { record: joined, created: false };
      }
      throw new Error(`could not link ${input.folder}: the project records kept changing`);
    },

    async update(id, tenant, fn) {
      if (!isMultiRepoProjectId(id)) return null;
      return locked(fileOf(id), async () => {
        const current = await read(id);
        if (!current || !sameTenant(current, tenant)) return null;
        const next = { ...fn(current), id: current.id, updatedAt: now() };
        await write(next);
        return next;
      });
    },

    async remove(id, tenant) {
      if (!isMultiRepoProjectId(id)) return false;
      return locked(fileOf(id), async () => {
        const rec = await read(id);
        if (!rec || !sameTenant(rec, tenant)) return false;
        await rm(fileOf(id), { force: true });
        return true;
      });
    },
  };
}
