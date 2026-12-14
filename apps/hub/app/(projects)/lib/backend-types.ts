// The projects domain's backend types: the project registry, the checkouts
// registry and the project checkpoint store. `HubBackend`
// (lib/boxes/backend-types.ts) extends both interfaces, so callers still see
// one object. Pure types, like the file they came from.
import type { TenantFilter, TenantScope } from '@agentbox/core';
import type { CheckoutFilter, CheckoutRecord, CheckoutReport } from '@agentbox/relay';
import type { ActionResult } from '../../../lib/boxes/backend-types';

// Result of registering or creating a project: the registry id (hash of the
// canonical root) and that root, so a client can select the project without a
// second `GET /projects`.
export type ProjectResult = { ok: true; id: string; path: string } | { ok: false; error: string };

// `POST /projects` create shape: make `<parent>/<name>` and register it.
export interface CreateProjectInput {
  parent: string;
  name: string;
  // `git init` + a `.gitignore` (`.agentbox/`) + an initial commit on `main`, so
  // an in-container worktree has a HEAD to branch from. Off = an empty folder.
  git: boolean;
}

// Branch listing for a project's create-box base-branch picker: the current
// HEAD (the default base) plus local + remote branch names.
export type BranchList =
  | { ok: true; current: string | null; branches: string[] }
  | { ok: false; error: string };

// One checkpoint row for the listing (docker or a cloud backend). `provider` is
// 'docker' or the backend name; `isDefault` is resolved server-side against the
// project's effective config so the CLI need not re-resolve it.
export interface CheckpointItemView {
  name: string;
  provider: string;
  kind: string;
  sourceBoxName: string;
  createdAt: string;
  isDefault: boolean;
}

// A project's checkpoints, grouped for the `-g` (all-projects) listing. `label`
// is the display name (project basename, or the store segment when the project
// config was GC'd); `projectRoot` is absent for an orphan segment.
export interface CheckpointProjectView {
  segment: string;
  projectRoot?: string;
  label: string;
  // Set for the checkpoints of boxes a hub worker built from a repo: the repo
  // (`host/path`) and the project's folder inside it (docs/hub-checkpoints-plan.md).
  repo?: string;
  subdir?: string;
  // A group with neither a project config nor a repo (an old worker clone's
  // path): removable only by `segment`.
  unmatched?: boolean;
  items: CheckpointItemView[];
}

export interface CheckpointListing {
  projects: CheckpointProjectView[];
}

// Result of deleting a checkpoint from every store that had it. `removed` lists
// the providers it was deleted from; `clearedKeys` / `warnedKeys` are the default-
// checkpoint config pointers this delete swept (cleared in the project layer, or
// warned when the dangling pointer lives in a layer we can't auto-edit).
export type CheckpointRemoveResult =
  | {
      ok: true;
      removed: string[];
      clearedKeys: string[];
      warnedKeys: string[];
      // Providers whose hub repo default named the removed checkpoint (cleared).
      clearedHubDefaults?: string[];
    }
  | { ok: false; error: string };

// Result of setting / clearing the hub's default checkpoint for a repo + provider.
export type CheckpointDefaultResult =
  | {
      ok: true;
      provider: string;
      ref: string | null;
      repo: string;
      subdir?: string;
      previous?: string;
    }
  | { ok: false; error: string };

/** The project registry and the project checkpoint store (`projects-backend.ts`). */
export interface ProjectsBackend {
  // List a project's branches (local + remote) + its current HEAD, for the
  // create-box base-branch picker. Resolves the project by id server-side.
  listBranches(projectId: string, tenant: TenantFilter): Promise<BranchList>;
  // Register a folder (absolute path) as a project so it can host boxes.
  addProject(absPath: string): Promise<ProjectResult>;
  // Create `<parent>/<name>` (empty, or a fresh git repo) and register it.
  // Refuses an existing target and a parent that sits inside another project.
  createProject(input: CreateProjectInput): Promise<ProjectResult>;
  // Unregister a project by id (hash). Refuses if the project still has boxes or
  // in-flight create jobs — only an empty project can be removed.
  removeProject(projectId: string): Promise<ActionResult>;

  // List a project's checkpoints (docker + every cloud backend), or all projects'
  // when `global`. `project` is an absolute project root on the hub's machine.
  // `repo` (+ `subdir`) lists the cloud checkpoints of the boxes this hub's worker
  // built from that repo instead (docs/hub-checkpoints-plan.md).
  listCheckpoints(
    opts: {
      project?: string;
      repo?: string;
      subdir?: string;
      /** A multi-repo project: its boxes' checkpoints, one group per repo set. */
      projectId?: string;
      global?: boolean;
    },
    tenant?: TenantFilter,
  ): Promise<CheckpointListing>;
  // Delete a checkpoint from every store that has it (or just `provider`'s store),
  // clearing any dangling default-checkpoint config pointer. Exactly one of
  // `project`, `repo` (+ `subdir`) or `segment` (an unmatched `-g` group).
  removeCheckpoint(
    opts: {
      project?: string;
      repo?: string;
      subdir?: string;
      segment?: string;
      ref: string;
      provider?: string;
    },
    tenant?: TenantFilter,
  ): Promise<CheckpointRemoveResult>;
  // Set (`ref`) or clear (`null`) this hub's default checkpoint for a repo
  // (+ folder) and provider: what a worker create from that repo starts from
  // when the requester sends no snapshot.
  setCheckpointDefault(opts: {
    repo: string;
    subdir?: string;
    provider: string;
    ref: string | null;
  }): Promise<CheckpointDefaultResult>;
  // List a directory on the hub host for the folder picker. `dir` defaults to the
  // user's home; entries are the immediate subdirectories. Outside the home only
  // with `outsideHome`.
  browseDir(dir: string | undefined, scope: { outsideHome: boolean }): Promise<BrowseDirResult>;
  // Every bot a project holds a backup of, each with its stamps newest first and
  // its manifest folded in — the restore picker's source. Read-only.
  listBots(projectId: string, tenant: TenantFilter): Promise<BotsResult>;
  // Stage a restore: resolve the bundle, refuse when it would produce two live
  // gateways on one identity, and copy the workspace half into the live dir the
  // new box will run on. Returns what `create` needs; the STATE half rides
  // `CreateBoxOpts.restore` and is applied by the worker once the box is up.
  prepareRestore(
    projectId: string,
    input: RestoreProjectInput,
    tenant: TenantFilter,
  ): Promise<PrepareRestoreResult>;
}

/** The checkouts registry (`checkouts.ts`). */
export interface CheckoutBackend {
  listCheckouts(filter?: CheckoutFilter): Promise<CheckoutRecord[]>;
  /** Apply one machine's report (idempotent; only its own rows are touched). */
  reportCheckouts(
    report: CheckoutReport,
  ): Promise<{ ok: true; checkouts: CheckoutRecord[] } | { ok: false; error: string }>;
  /** Record folders on THIS hub's own disk (project registration). Best-effort. */
  recordLocalCheckouts(folders: readonly string[]): Promise<void>;
}

// One subdirectory in the server-side folder browser. `isProject` flags a folder
// that already looks like a project root (has a .git or agentbox.yaml) so the UI
// can hint which folders are ready to host a box.
export interface DirEntry {
  name: string;
  path: string;
  isProject: boolean;
}

// Listing of one directory on the hub host: the resolved absolute path, its
// parent (null when there is none the caller may list), and its immediate subdirectories.
export type BrowseDirResult =
  | { ok: true; path: string; parent: string | null; entries: DirEntry[] }
  | { ok: false; error: string; forbidden?: true };

export type BotsResult =
  | {
      ok: true;
      bots: Array<{
        bot: string;
        /** The stamp `latest` resolves to, when the link is there and intact. */
        latest?: string;
        backups: Array<{
          stamp: string;
          agent?: string;
          /**
           * False when the bundle carries only a workspace. A picker must show
           * this: restoring one gives a working box with a FRESH identity, which
           * is not what "restore this bot" promises.
           */
          state: boolean;
          boxName?: string;
          provider?: string;
        }>;
      }>;
    }
  | { ok: false; error: string };

// Options for POST /projects/:id/restore.
export interface RestoreProjectInput {
  /** Which bot to bring back. Required. */
  bot: string;
  /** Which backup (default: whatever `latest` points at). */
  stamp?: string;
  /** Name for the new box (default: the bot name). */
  name?: string;
  /** Provider for the new box (default: the one the bundle was captured on). */
  provider?: string;
  /**
   * Dir for the restored workspace ON THE HUB'S MACHINE (default
   * `<project>/.agentbox/bots/<bot>/workspace`). MUST be absolute, for the same
   * reason clone's `into` must be: this process's cwd is wherever the hub daemon
   * was started, so a relative path has no defensible meaning.
   */
  into?: string;
  /**
   * Proceed even when the source box is still running, or the destination dir is
   * not empty. Both defaults refuse — the first because two live gateways cannot
   * share one identity, the second because a non-empty destination is usually an
   * earlier restore still in use.
   */
  force?: boolean;
  persistent?: boolean;
}

export type PrepareRestoreResult =
  | {
      ok: true;
      /** Registered project id for the staged dir — feed straight to create. */
      projectId: string;
      /** Absolute host dir the bundle's workspace was staged into. */
      workspace: string;
      /** Absolute bundle dir, so the worker can find the state half. */
      bundleDir: string;
      name: string;
      provider: string;
      bot: string;
      stamp: string;
      /** Files staged from the bundle's workspace half. */
      files: number;
      /** The agent whose identity this restores. */
      agent: string;
      persistent?: boolean;
    }
  | { ok: false; error: string };

/** A repo project registered by URL, as the API serves it. */
export interface RepoProjectView {
  id: string;
  name: string;
  originUrl: string;
  slug?: string;
  createdAt: string;
  updatedAt: string;
}

/** Repo projects registered by URL (`repo-projects.ts`), every call scoped to a tenant. */
export interface RepoProjectsBackend {
  /** Idempotent per (organization, repo). */
  registerRepoProject(
    input: { repoUrl: string; slug?: string },
    tenant: TenantScope,
  ): Promise<
    { ok: true; project: RepoProjectView; created: boolean } | { ok: false; error: string }
  >;
  repoProjectExists(id: string, tenant: TenantScope): Promise<boolean>;
  /** False when `tenant` has no such record. */
  removeRepoProject(id: string, tenant: TenantScope): Promise<boolean>;
}

/** A multi-repo project record as the API serves it (no tenant, no stored file). */
export interface MultiRepoProjectView {
  id: string;
  name: string;
  repos: { url: string; path: string; primary?: true }[];
  hosts: Record<string, { folder: string; label?: string; seenAt: string }>;
  configUpdatedAt?: string;
  createdAt: string;
  updatedAt: string;
}

export type MultiRepoResult<T> =
  | ({ ok: true } & T)
  | { ok: false; code: 'invalid_request' | 'not_found'; error: string };

/** Multi-repo projects (`multi-repo-projects.ts`), every call scoped to a tenant. */
export interface MultiRepoProjectsBackend {
  listMultiRepoProjects(tenant: TenantScope): Promise<MultiRepoProjectView[]>;
  getMultiRepoProject(id: string, tenant: TenantScope): Promise<MultiRepoProjectView | null>;
  /** Create, or with `host` find-or-create the record linked to that folder. */
  createMultiRepoProject(
    input: {
      name: string;
      repos: { url: string; path?: string; primary?: boolean }[];
      host?: { machineId: string; folder: string; label?: string };
    },
    tenant: TenantScope,
  ): Promise<MultiRepoResult<{ project: MultiRepoProjectView; created: boolean }>>;
  setMultiRepoProjectRepos(
    id: string,
    repos: { url: string; path?: string; primary?: boolean }[],
    tenant: TenantScope,
  ): Promise<MultiRepoResult<{ project: MultiRepoProjectView }>>;
  removeMultiRepoProject(id: string, tenant: TenantScope): Promise<boolean>;
  /**
   * The multi-repo project a folder project id (`hashProjectPath(folder)` on this
   * hub) is linked to: its card replaces the folder's, so the id itself is gone.
   */
  multiRepoProjectOfFolderId(
    folderId: string,
    tenant: TenantScope,
  ): Promise<{ id: string; name: string } | null>;
  /** `null` = unknown project (or another organization's). */
  getProjectConfig(
    id: string,
    tenant: TenantScope,
  ): Promise<{ config: string | null; updatedAt?: string } | null>;
  /** Validate and store; blank clears. A differing `repos:` replaces the project's list. */
  setProjectConfig(
    id: string,
    text: string,
    tenant: TenantScope,
  ): Promise<
    MultiRepoResult<{
      config: string | null;
      updatedAt?: string;
      warnings: string[];
      repos?: MultiRepoProjectView['repos'];
    }>
  >;
}
