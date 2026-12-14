// Repo projects registered by URL: a project a hub knows only as a repo, with no
// folder on its disk and no box yet. `agentbox hub project push` registers one
// beside the seed it uploads, so a control box lists the project (and can create
// from it) before its first box. Its id is the repo key every other repo
// project of that repo already gets (`repoProjectKey`, the id a registered box
// of the repo groups under); a card of the same repo listed another way (a PC
// folder's box) replaces it in the listing.
//
// One JSON file for every organization's records, each carrying its own
// `organizationId`; written atomically under a strict lock.
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { organizationOf, type TenantFilter, type TenantScope } from '@agentbox/core';
import { repoProjectKey } from '@agentbox/relay';
import { STATE_DIR } from '@agentbox/sandbox-core';
import { deriveRepoLabel } from './project-key';
import { checkRepoUrl, withStrictLock } from './multi-repo-store';

const SLUG_RE = /^[A-Za-z0-9._-]{1,200}$/;

export const REPO_PROJECTS_FILE = path.join(STATE_DIR, 'hub', 'repo-projects.json');

export interface RepoProjectRecord {
  /** `repoProjectKey(originUrl)`. Unique per organization. */
  id: string;
  /** Credential-free git URL, as the registering PC expanded it. */
  originUrl: string;
  name: string;
  /** The custody slug its seed was pushed under, when not the repo key's (`--project`). */
  projectSlug?: string;
  organizationId: string;
  teamId: string | null;
  createdAt: string;
  updatedAt: string;
}

interface RepoProjectsFile {
  version: 1;
  projects: RepoProjectRecord[];
}

type Checked<T> = { ok: true; value: T } | { ok: false; error: string };

export interface RepoProjectStore {
  /** `tenant`'s records (every organization's with ALL_ORGANIZATIONS or none). */
  list(tenant?: TenantFilter): Promise<RepoProjectRecord[]>;
  get(id: string, tenant: TenantFilter): Promise<RepoProjectRecord | null>;
  /**
   * Idempotent: the same repo in the same organization returns its record
   * (`created: false`), refreshing `originUrl` when a PC sends another spelling.
   */
  register(input: {
    originUrl: string;
    projectSlug?: string;
    tenant: TenantScope;
  }): Promise<Checked<{ record: RepoProjectRecord; created: boolean }>>;
  remove(id: string, tenant: TenantScope): Promise<boolean>;
}

export function createRepoProjectStore(
  opts: { file?: string; now?: () => Date } = {},
): RepoProjectStore {
  const file = opts.file ?? REPO_PROJECTS_FILE;
  const now = () => (opts.now ? opts.now() : new Date()).toISOString();

  /** Absent file: none. Unreadable file: throws, so a write never replaces it with less. */
  async function readAll(): Promise<RepoProjectRecord[]> {
    let raw: string;
    try {
      raw = await readFile(file, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw err;
    }
    const parsed = JSON.parse(raw) as RepoProjectsFile;
    if (parsed?.version !== 1 || !Array.isArray(parsed.projects)) {
      throw new Error(`${file} is not a repo-projects file`);
    }
    return parsed.projects;
  }

  async function writeAll(projects: RepoProjectRecord[]): Promise<void> {
    await mkdir(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp.${String(process.pid)}.${Date.now().toString(36)}`;
    const body: RepoProjectsFile = { version: 1, projects };
    await writeFile(tmp, JSON.stringify(body, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
    await rename(tmp, file);
  }

  const inOrg = (filter: TenantFilter | undefined) => {
    const org = filter ? organizationOf(filter) : null;
    return (r: RepoProjectRecord) => org === null || r.organizationId === org;
  };

  return {
    async list(tenant) {
      return (await readAll()).filter(inOrg(tenant));
    },

    async get(id, tenant) {
      return (await readAll()).find((r) => r.id === id && inOrg(tenant)(r)) ?? null;
    },

    async register({ originUrl, projectSlug, tenant }) {
      const url = checkRepoUrl(originUrl);
      if (!url.ok) return url;
      if (projectSlug !== undefined && !SLUG_RE.test(projectSlug)) {
        return { ok: false, error: `slug "${projectSlug}" must be letters, digits, . _ -` };
      }
      const id = repoProjectKey(url.value);
      if (!id) return { ok: false, error: `not a git URL: ${url.value}` };
      return withStrictLock(file, async () => {
        const all = await readAll();
        const i = all.findIndex((r) => r.id === id && r.organizationId === tenant.organizationId);
        if (i !== -1) {
          const cur = all[i]!;
          if (cur.originUrl === url.value && cur.projectSlug === projectSlug) {
            return { ok: true, value: { record: cur, created: false } };
          }
          const record: RepoProjectRecord = { ...cur, originUrl: url.value, updatedAt: now() };
          if (projectSlug) record.projectSlug = projectSlug;
          else delete record.projectSlug;
          all[i] = record;
          await writeAll(all);
          return { ok: true, value: { record, created: false } };
        }
        const at = now();
        const record: RepoProjectRecord = {
          id,
          originUrl: url.value,
          name: deriveRepoLabel(url.value),
          ...(projectSlug ? { projectSlug } : {}),
          organizationId: tenant.organizationId,
          teamId: tenant.teamId,
          createdAt: at,
          updatedAt: at,
        };
        await writeAll([...all, record]);
        return { ok: true, value: { record, created: true } };
      });
    },

    async remove(id, tenant) {
      return withStrictLock(file, async () => {
        const all = await readAll();
        const keep = all.filter(
          (r) => !(r.id === id && r.organizationId === tenant.organizationId),
        );
        if (keep.length === all.length) return false;
        await writeAll(keep);
        return true;
      });
    },
  };
}
