// The repo projects slice: repos registered by URL behind `POST /projects/repo`
// (what `agentbox hub project push` calls). Spread into the one backend by
// `lib/hub-backend.ts`.
import type { BackendDeps } from '../../../lib/backend-deps';
import type { RepoProjectView, RepoProjectsBackend } from './backend-types';
import {
  createRepoProjectStore,
  type RepoProjectRecord,
  type RepoProjectStore,
} from './repo-project-store';

export function repoProjectView(rec: RepoProjectRecord): RepoProjectView {
  return {
    id: rec.id,
    name: rec.name,
    originUrl: rec.originUrl,
    ...(rec.projectSlug ? { slug: rec.projectSlug } : {}),
    createdAt: rec.createdAt,
    updatedAt: rec.updatedAt,
  };
}

export function createRepoProjectsBackend(
  deps: Pick<BackendDeps, 'notify'>,
  store: RepoProjectStore = createRepoProjectStore(),
): RepoProjectsBackend {
  return {
    async registerRepoProject({ repoUrl, slug }, tenant) {
      const res = await store.register({
        originUrl: repoUrl,
        ...(slug ? { projectSlug: slug } : {}),
        tenant,
      });
      if (!res.ok) return res;
      if (res.value.created) deps.notify();
      return { ok: true, project: repoProjectView(res.value.record), created: res.value.created };
    },

    async repoProjectExists(id, tenant) {
      return (await store.get(id, tenant)) !== null;
    },

    async removeRepoProject(id, tenant) {
      const removed = await store.remove(id, tenant);
      if (removed) deps.notify();
      return removed;
    },
  };
}
