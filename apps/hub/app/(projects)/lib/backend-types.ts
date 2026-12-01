// The projects domain's backend types: the project registry, the checkouts
// registry and the project checkpoint store. `HubBackend`
// (lib/boxes/backend-types.ts) extends both interfaces, so callers still see
// one object. Pure types, like the file they came from.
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
  listBranches(projectId: string): Promise<BranchList>;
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
  listCheckpoints(opts: {
    project?: string;
    repo?: string;
    subdir?: string;
    global?: boolean;
  }): Promise<CheckpointListing>;
  // Delete a checkpoint from every store that has it (or just `provider`'s store),
  // clearing any dangling default-checkpoint config pointer. Exactly one of
  // `project`, `repo` (+ `subdir`) or `segment` (an unmatched `-g` group).
  removeCheckpoint(opts: {
    project?: string;
    repo?: string;
    subdir?: string;
    segment?: string;
    ref: string;
    provider?: string;
  }): Promise<CheckpointRemoveResult>;
  // Set (`ref`) or clear (`null`) this hub's default checkpoint for a repo
  // (+ folder) and provider: what a worker create from that repo starts from
  // when the requester sends no snapshot.
  setCheckpointDefault(opts: {
    repo: string;
    subdir?: string;
    provider: string;
    ref: string | null;
  }): Promise<CheckpointDefaultResult>;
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
