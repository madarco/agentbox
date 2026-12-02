// The projects domain's part of the host backend: the project registry
// (register, create, unregister, branches) and the project checkpoint store
// (list, delete, the hub's per-repo default). Moved out of lib/hub-backend.ts;
// `createHubBackend` spreads it into the one backend object.
import { stat } from 'node:fs/promises';
import path from 'node:path';
import {
  findProjectRoot,
  hashProjectPath,
  listProjectsConfigured,
  loadEffectiveConfig,
  registerProject,
  resolveDefaultCheckpoint,
  unregisterProject,
  unsetConfigValue,
  type ProviderKind,
} from '@agentbox/config';
import type { Provider, TenantFilter } from '@agentbox/core';
import { loadQueue } from '@agentbox/relay';
import {
  listAllCloudCheckpoints,
  listCloudCheckpoints,
  resolveCloudCheckpoint,
  type CloudCheckpointInfo,
} from '@agentbox/sandbox-cloud';
import {
  listAllCheckpoints,
  listBoxes,
  listCheckpoints,
  removeCheckpoint as removeDockerCheckpoint,
  type CheckpointInfo,
  type ListedBox,
} from '@agentbox/sandbox-docker';
import type { ActionResult } from '../../../lib/boxes/backend-types';
import type {
  BranchList,
  CheckpointDefaultResult,
  CheckpointItemView,
  CheckpointListing,
  CheckpointProjectView,
  CheckpointRemoveResult,
  CreateProjectInput,
  ProjectResult,
  ProjectsBackend,
} from './backend-types';
import type { createRepoCheckpoints } from './checkpoints';
import { createProjectDir } from './create-project';
import { botRestoreBackend } from './bot-restore';
import { browseDirHost } from './browse-dir';

const errMsg = (err: unknown): string => (err instanceof Error ? err.message : String(err));

export interface ProjectsBackendDeps {
  /** A project id to its folder on this hub (`project-list.ts`). */
  resolveProjectPath(projectId: string, tenant: TenantFilter): Promise<string | null>;
  /** A repo's branches and current HEAD. */
  branchListHost(repo: string): Promise<BranchList>;
  localFolderOf(b: ListedBox): string | undefined;
  /** Shared with box checkpoint capture, which files a worker-built box's checkpoint by repo. */
  repoCheckpoints: ReturnType<typeof createRepoCheckpoints>;
  allCloudBackends(): Promise<string[]>;
  cloudProviderForBackend(backend: string): Promise<Provider | null>;
}

export function createProjectsBackend(deps: ProjectsBackendDeps): ProjectsBackend {
  const {
    resolveProjectPath,
    branchListHost,
    localFolderOf,
    repoCheckpoints,
    allCloudBackends,
    cloudProviderForBackend,
  } = deps;

  function dockerItemView(c: CheckpointInfo, def: string): CheckpointItemView {
    return {
      name: c.name,
      provider: 'docker',
      kind: c.manifest.type,
      sourceBoxName: c.manifest.sourceBoxName,
      createdAt: c.manifest.createdAt,
      isDefault: c.name === def,
    };
  }

  function cloudItemView(c: CloudCheckpointInfo, backend: string, def: string): CheckpointItemView {
    return {
      name: c.name,
      provider: backend,
      kind: 'snapshot',
      sourceBoxName: c.manifest.sourceBoxName,
      createdAt: c.manifest.createdAt,
      isDefault: c.name === def,
    };
  }

  /** One project's checkpoint rows (docker + every cloud backend), defaults marked. */
  async function listSingleProjectCheckpointItems(
    projectRoot: string,
  ): Promise<CheckpointItemView[]> {
    const cfg = await loadEffectiveConfig(projectRoot).catch(() => null);
    const items: CheckpointItemView[] = [];
    const defDocker = cfg ? resolveDefaultCheckpoint(cfg.effective, 'docker') : '';
    for (const c of await listCheckpoints(projectRoot)) items.push(dockerItemView(c, defDocker));
    for (const backend of await allCloudBackends()) {
      const def = cfg ? resolveDefaultCheckpoint(cfg.effective, backend as ProviderKind) : '';
      for (const c of await listCloudCheckpoints(projectRoot, backend)) {
        items.push(cloudItemView(c, backend, def));
      }
    }
    return items;
  }

  /**
   * Every project's checkpoints (docker + cloud), grouped by store segment. The
   * checkpoint dirs are the source of truth (a checkpoint can outlive its project's
   * config); `listProjectsConfigured` only supplies the human root for labeling +
   * per-project default resolution.
   */
  async function buildGlobalCheckpointListing(
    tenant?: TenantFilter,
  ): Promise<CheckpointProjectView[]> {
    const projects = await listProjectsConfigured();
    const rootByHash = new Map(projects.map((p) => [p.hash, p.originalPath]));

    const dockerGroups = await listAllCheckpoints();
    const cloudGroups = await Promise.all(
      (await allCloudBackends()).map(async (backend) => ({
        backend,
        groups: await listAllCloudCheckpoints(backend),
      })),
    );

    interface Merged {
      projectRoot?: string;
      docker: CheckpointInfo[];
      cloud: { backend: string; items: CloudCheckpointInfo[] }[];
    }
    const bySegment = new Map<string, Merged>();
    const ensure = (segment: string): Merged => {
      let m = bySegment.get(segment);
      if (!m) {
        m = { projectRoot: rootByHash.get(segment.slice(0, 16)), docker: [], cloud: [] };
        bySegment.set(segment, m);
      }
      return m;
    };
    for (const g of dockerGroups) ensure(g.segment).docker = g.items;
    for (const { backend, groups } of cloudGroups) {
      for (const g of groups) ensure(g.segment).cloud.push({ backend, items: g.items });
    }

    const repoGroupOf = await repoCheckpoints.repoGroups(tenant);
    const out: CheckpointProjectView[] = [];
    for (const [segment, m] of bySegment) {
      let defDocker = '';
      const defCloud = new Map<string, string>();
      const repoGroup = repoGroupOf(segment, m.cloud);
      if (repoGroup === 'hidden') continue;
      if (repoGroup) {
        out.push(repoGroup);
        continue;
      }
      if (m.projectRoot) {
        const cfg = await loadEffectiveConfig(m.projectRoot).catch(() => null);
        if (cfg) {
          defDocker = resolveDefaultCheckpoint(cfg.effective, 'docker');
          for (const { backend } of m.cloud) {
            defCloud.set(backend, resolveDefaultCheckpoint(cfg.effective, backend as ProviderKind));
          }
        }
      }
      const items: CheckpointItemView[] = [];
      for (const c of m.docker) items.push(dockerItemView(c, defDocker));
      for (const { backend, items: cItems } of m.cloud) {
        for (const c of cItems) items.push(cloudItemView(c, backend, defCloud.get(backend) ?? ''));
      }
      out.push({
        segment,
        projectRoot: m.projectRoot,
        label: m.projectRoot ? path.basename(m.projectRoot) : segment,
        // No project config and no repo: removable only by segment.
        ...(m.projectRoot ? {} : { unmatched: true }),
        items,
      });
    }
    out.sort((a, b) => a.label.localeCompare(b.label) || a.segment.localeCompare(b.segment));
    return out;
  }

  /**
   * Clear a now-deleted checkpoint's dangling default-checkpoint config pointers.
   * Sweeps the global + per-provider keys; clears whichever the PROJECT layer set to
   * `ref`, and warns for one set in a layer we can't auto-edit (global / yaml). The
   * exact sweep the CLI's `rmSub` did — moved server-side with the delete.
   */
  async function sweepDanglingDefaults(
    projectRoot: string,
    ref: string,
  ): Promise<{ clearedKeys: string[]; warnedKeys: string[] }> {
    const clearedKeys: string[] = [];
    const warnedKeys: string[] = [];
    const cfg = await loadEffectiveConfig(projectRoot).catch(() => null);
    if (!cfg) return { clearedKeys, warnedKeys };
    const projectBox = cfg.layers.project.values.box;
    const eff = cfg.effective.box;
    const defKeys = [
      ['box.defaultCheckpoint', projectBox?.defaultCheckpoint, eff.defaultCheckpoint],
      [
        'box.defaultCheckpointDocker',
        projectBox?.defaultCheckpointDocker,
        eff.defaultCheckpointDocker,
      ],
      [
        'box.defaultCheckpointDaytona',
        projectBox?.defaultCheckpointDaytona,
        eff.defaultCheckpointDaytona,
      ],
      [
        'box.defaultCheckpointHetzner',
        projectBox?.defaultCheckpointHetzner,
        eff.defaultCheckpointHetzner,
      ],
      [
        'box.defaultCheckpointVercel',
        projectBox?.defaultCheckpointVercel,
        eff.defaultCheckpointVercel,
      ],
      ['box.defaultCheckpointE2b', projectBox?.defaultCheckpointE2b, eff.defaultCheckpointE2b],
    ] as const;
    for (const [key, projectValue, effectiveValue] of defKeys) {
      if (projectValue === ref) {
        await unsetConfigValue('project', key, projectRoot).catch(() => {});
        clearedKeys.push(key);
      } else if (effectiveValue === ref) {
        warnedKeys.push(key);
      }
    }
    return { clearedKeys, warnedKeys };
  }

  /**
   * Delete a checkpoint from every store that has it (or just `provider`'s), then
   * clear any dangling default-checkpoint pointer. Docker is always a candidate
   * (removeDockerCheckpoint no-ops when absent); cloud backends are pre-resolved so
   * we only act on the ones that actually have `ref`. No confirm here — the CLI owns
   * the TTY confirm before calling.
   */
  async function removeCheckpointEverywhere(
    projectRoot: string,
    ref: string,
    provider?: string,
  ): Promise<CheckpointRemoveResult> {
    const wantDocker = !provider || provider === 'docker';
    const cloudHits: string[] = [];
    for (const backend of await allCloudBackends()) {
      if (provider && provider !== backend) continue;
      if (await resolveCloudCheckpoint(projectRoot, backend, ref)) cloudHits.push(backend);
    }

    const removed: string[] = [];
    const failedBackends: string[] = [];
    if (wantDocker && (await removeDockerCheckpoint(projectRoot, ref))) removed.push('docker');
    for (const backend of cloudHits) {
      try {
        const cp = await cloudProviderForBackend(backend);
        // `cloudHits` means the checkpoint IS on disk for this backend, so a missing
        // provider / checkpoint hook (e.g. a plugin backend not bundled in the hub)
        // is a genuine can't-remove — record it as failed, NOT removed. Reporting a
        // delete that didn't happen would leave the snapshot on disk while the CLI
        // says it's gone.
        if (!cp?.checkpoint) {
          failedBackends.push(backend);
          continue;
        }
        await cp.checkpoint.remove(projectRoot, ref);
        removed.push(backend);
      } catch {
        failedBackends.push(backend);
      }
    }

    if (removed.length === 0) {
      if (failedBackends.length > 0) {
        return {
          ok: false,
          error: `failed to remove checkpoint ${ref} from: ${failedBackends.join(', ')}`,
        };
      }
      return { ok: false, error: `checkpoint not found: ${ref}` };
    }
    const { clearedKeys, warnedKeys } = await sweepDanglingDefaults(projectRoot, ref);
    return { ok: true, removed, clearedKeys, warnedKeys };
  }

  return {
    ...botRestoreBackend,
    browseDir: (dir, scope) => browseDirHost(dir, { outsideHome: scope.outsideHome }),
    async listBranches(projectId, tenant): Promise<BranchList> {
      const repo = await resolveProjectPath(projectId, tenant);
      if (!repo) return { ok: false, error: `unknown project ${projectId}` };
      return branchListHost(repo);
    },
    async addProject(absPath: string): Promise<ProjectResult> {
      try {
        if (!absPath || !path.isAbsolute(absPath)) {
          return { ok: false, error: 'an absolute path is required' };
        }
        const st = await stat(absPath).catch(() => null);
        if (!st || !st.isDirectory()) return { ok: false, error: `not a directory: ${absPath}` };
        // Canonicalize to a project root (walks up to an agentbox.yaml if any),
        // matching how create resolves the workspace.
        const root = (await findProjectRoot(absPath)).root;
        await registerProject(root);
        return { ok: true, id: hashProjectPath(root), path: root };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
    async createProject(input: CreateProjectInput): Promise<ProjectResult> {
      // The folder work is the pure module's; only the registry write is here.
      const made = await createProjectDir(input);
      if (!made.ok) return made;
      try {
        await registerProject(made.root);
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
      return { ok: true, id: hashProjectPath(made.root), path: made.root };
    },
    async removeProject(projectId: string): Promise<ActionResult> {
      try {
        // Empty-only: refuse if any live box OR any create job that still SURFACES
        // as a box in getData() belongs to this project — otherwise DELETE would
        // unregister a project the dashboard still lists (and the UI hides Delete
        // for). Mirror getData()'s exact surfacing predicate: a job shows as a box
        // unless a live box already superseded it and its status is queued/running
        // ('creating') or failed ('error'). done/cancelled never surface.
        const [boxes, jobs] = await Promise.all([listBoxes(), loadQueue()]);
        const hasBox = boxes.some((b) => {
          const root = localFolderOf(b);
          return root !== undefined && hashProjectPath(root) === projectId;
        });
        const liveIds = new Set(boxes.map((b) => b.id));
        const hasJob = jobs.some(
          (j) =>
            j.kind !== 'prepare' && // a bake isn't a project box
            !(j.boxId && liveIds.has(j.boxId)) &&
            (j.status === 'queued' || j.status === 'running' || j.status === 'failed') &&
            hashProjectPath(j.createOpts.workspace) === projectId,
        );
        if (hasBox || hasJob) return { ok: false, error: 'project has boxes; delete them first' };
        // Idempotent: unregisterProject returns false when already gone — still ok,
        // the goal state is "not registered".
        await unregisterProject(projectId);
        return { ok: true };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    },

    // ── checkpoints (durable project assets) ──
    async listCheckpoints(opts, tenant): Promise<CheckpointListing> {
      if (opts.repo) return { projects: [await repoCheckpoints.list(opts.repo, opts.subdir)] };
      if (opts.projectId) {
        return { projects: await repoCheckpoints.listProject(opts.projectId, tenant) };
      }
      await repoCheckpoints.adopt();
      if (opts.global) return { projects: await buildGlobalCheckpointListing(tenant) };
      // The route requires `?project=` for the scoped listing (the hub's cwd is
      // not the user's project), so `project` is present here.
      const projectRoot = opts.project ?? (await findProjectRoot(process.cwd())).root;
      const items = await listSingleProjectCheckpointItems(projectRoot);
      return {
        projects: [
          {
            segment: hashProjectPath(projectRoot),
            projectRoot,
            label: path.basename(projectRoot),
            items,
          },
        ],
      };
    },
    async removeCheckpoint(opts, tenant): Promise<CheckpointRemoveResult> {
      try {
        if (opts.repo || opts.segment) {
          const where = opts.repo
            ? { repo: opts.repo, ...(opts.subdir ? { subdir: opts.subdir } : {}) }
            : { segment: opts.segment as string };
          return await repoCheckpoints.remove(where, opts.ref, opts.provider, tenant);
        }
        await repoCheckpoints.adopt();
        if (!opts.project) return { ok: false, error: 'project, repo or segment is required' };
        return await removeCheckpointEverywhere(opts.project, opts.ref, opts.provider);
      } catch (err) {
        return { ok: false, error: errMsg(err) };
      }
    },
    async setCheckpointDefault(opts): Promise<CheckpointDefaultResult> {
      try {
        return await repoCheckpoints.setDefault(opts);
      } catch (err) {
        return { ok: false, error: errMsg(err) };
      }
    },
  };
}
