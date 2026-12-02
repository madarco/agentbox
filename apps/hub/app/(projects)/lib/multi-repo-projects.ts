// The multi-repo projects slice: the record store behind `/projects/multi-repo`,
// `/projects/{id}/repos` and `/projects/{id}/config` (docs/plans/multi-repo-plan.md
// §3.5, §4.4). Spread into the one backend by `lib/hub-backend.ts`.
import { listProjectsConfigured, tryGetMachineId } from '@agentbox/config';
import type { TenantScope } from '@agentbox/core';
import type { BackendDeps } from '../../../lib/backend-deps';
import type {
  MultiRepoProjectView,
  MultiRepoProjectsBackend,
  MultiRepoResult,
} from './backend-types';
import {
  checkProjectName,
  createMultiRepoStore,
  normalizeRepos,
  type MultiRepoProjectRecord,
  type MultiRepoStore,
  type ProjectRepo,
} from './multi-repo-store';
import { checkProjectConfig, overlayKeys, reposOfConfig } from './project-config';

export function multiRepoView(rec: MultiRepoProjectRecord): MultiRepoProjectView {
  return {
    id: rec.id,
    name: rec.name,
    repos: rec.repos,
    hosts: rec.hosts,
    ...(rec.configUpdatedAt ? { configUpdatedAt: rec.configUpdatedAt } : {}),
    createdAt: rec.createdAt,
    updatedAt: rec.updatedAt,
  };
}

function sameRepos(a: readonly ProjectRepo[], b: readonly ProjectRepo[]): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

const unknown = (id: string) =>
  ({ ok: false, code: 'not_found', error: `unknown project ${id}` }) as const;

export function createMultiRepoProjectsBackend(
  deps: Pick<BackendDeps, 'notify'>,
  store: MultiRepoStore = createMultiRepoStore(),
): MultiRepoProjectsBackend {
  return {
    async listMultiRepoProjects(tenant: TenantScope) {
      return (await store.list(tenant)).map(multiRepoView);
    },

    async getMultiRepoProject(id, tenant) {
      const rec = await store.get(id, tenant);
      return rec ? multiRepoView(rec) : null;
    },

    async createMultiRepoProject(input, tenant) {
      const name = checkProjectName(input.name);
      if (!name.ok) return { ok: false, code: 'invalid_request', error: name.error };
      const repos = normalizeRepos(input.repos);
      if (!repos.ok) return { ok: false, code: 'invalid_request', error: repos.error };
      if (input.host) {
        const { record, created } = await store.link({
          ...input.host,
          tenant,
          make: () => ({ name: name.value, repos: repos.value }),
        });
        if (created) deps.notify();
        return { ok: true, project: multiRepoView(record), created };
      }
      const record = await store.create({ name: name.value, repos: repos.value, tenant });
      deps.notify();
      return { ok: true, project: multiRepoView(record), created: true };
    },

    async setMultiRepoProjectRepos(id, input, tenant) {
      const repos = normalizeRepos(input);
      if (!repos.ok) return { ok: false, code: 'invalid_request', error: repos.error };
      const rec = await store.update(id, tenant, (r) => ({ ...r, repos: repos.value }));
      if (!rec) return unknown(id);
      deps.notify();
      return { ok: true, project: multiRepoView(rec) };
    },

    async removeMultiRepoProject(id, tenant) {
      const gone = await store.remove(id, tenant);
      if (gone) deps.notify();
      return gone;
    },

    async multiRepoProjectOfFolderId(folderId, tenant) {
      const me = tryGetMachineId();
      if (!me) return null;
      const entry = (await listProjectsConfigured().catch(() => [])).find(
        (e) => e.hash === folderId,
      );
      if (!entry) return null;
      const rec = (await store.list(tenant)).find(
        (r) => r.hosts[me]?.folder === entry.originalPath,
      );
      return rec ? { id: rec.id, name: rec.name } : null;
    },

    async getProjectConfig(id, tenant) {
      const rec = await store.get(id, tenant);
      if (!rec) return null;
      return {
        config: rec.config ?? null,
        ...(rec.configUpdatedAt ? { updatedAt: rec.configUpdatedAt } : {}),
      };
    },

    async setProjectConfig(id, text, tenant) {
      // Blank clears: an editor emptied down to whitespace means "no file".
      const clear = text.trim() === '';
      const check = clear
        ? { ok: true as const, warnings: [] }
        : checkProjectConfig(text, overlayKeys());
      if (!check.ok) return { ok: false, code: 'invalid_request', error: check.error };
      // The record is the source of the list (§4.4): a file naming other repos updates it.
      let repos: ProjectRepo[] | undefined;
      if (!clear) {
        const listed = reposOfConfig(text);
        if (!listed.ok) return { ok: false, code: 'invalid_request', error: listed.error };
        if (listed.repos) {
          const norm = normalizeRepos(listed.repos);
          if (!norm.ok) {
            return { ok: false, code: 'invalid_request', error: `repos: ${norm.error}` };
          }
          repos = norm.value;
        }
      }
      let changedRepos = false;
      const rec = await store.update(id, tenant, (r) => {
        const next: MultiRepoProjectRecord = { ...r };
        delete next.config;
        delete next.configUpdatedAt;
        if (repos && !sameRepos(repos, r.repos)) {
          next.repos = repos;
          changedRepos = true;
        }
        return clear ? next : { ...next, config: text, configUpdatedAt: store.now() };
      });
      if (!rec) return unknown(id);
      deps.notify();
      const res: MultiRepoResult<{
        config: string | null;
        updatedAt?: string;
        warnings: string[];
        repos?: ProjectRepo[];
      }> = {
        ok: true,
        config: rec.config ?? null,
        ...(rec.configUpdatedAt ? { updatedAt: rec.configUpdatedAt } : {}),
        warnings: check.warnings,
        ...(changedRepos ? { repos: rec.repos } : {}),
      };
      return res;
    },
  };
}
