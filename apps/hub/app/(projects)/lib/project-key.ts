// Which project card a box groups under — the pure half, so the rules are
// testable without a hub, a Store, or a filesystem.
//
// A control box builds every box from a per-job clone under
// `$TMPDIR/agentbox-hub-worker-<jobId>` and deletes it as soon as the create
// returns. That path is recorded in two places (the box's `projectRoot` and its
// registration's `worktrees[].hostMainRepo`), and taking either at face value
// produces a project card named after a directory that no longer exists —
// with no origin, no `agentbox.yaml` and no seed. Worse, the card is then a
// projection of that one box, so destroying the box makes the "project"
// disappear. The repo is the durable identity; use it.
import { hashProjectPath, type ProjectNameSource } from '@agentbox/config';
import { repoProjectKey } from '@agentbox/relay';
import { BOX_WORKSPACE, deriveRepoLabel, isHubWorkerClone } from '@agentbox/sandbox-core';
import path from 'node:path';
import { isLabProjectDir } from '../../../lib/bench-lab-project';
import { isMultiRepoProjectId } from './multi-repo-id';

// These three moved to @agentbox/sandbox-core so `apps/cli` can recognize a
// hub-worker clone too (it must not print that dead path in `agentbox ls`).
// Re-exported here because this module is where the hub's own callers look.
export { HUB_WORKER_CLONE_PREFIX, deriveRepoLabel, isHubWorkerClone } from '@agentbox/sandbox-core';

/** The registration fields this needs — a structural subset of `BoxRegistration`. */
export interface ProjectKeyRegistration {
  name: string;
  originUrl?: string | null;
  projectSlug?: string | null;
  backend?: string;
  worktrees?: { hostMainRepo?: string }[];
  /** The multi-repo project a hub built the box for (`BoxRegistration.projectId`). */
  projectId?: string | null;
}

/**
 * The host folder a registration names. A worker's throwaway clone is not one,
 * nor is the `/workspace` a PC sends when it resumes a cloud box it adopted with
 * no local checkout: that is the path inside the box. Older CLIs also stamped
 * it as `originFolder`, so that proves nothing, and a cloud box really made from a
 * folder called `/workspace` groups by its repo too.
 */
function registrationFolder(reg: ProjectKeyRegistration): string | undefined {
  const folder = reg.worktrees?.[0]?.hostMainRepo;
  if (!folder?.startsWith('/') || isHubWorkerClone(folder)) return undefined;
  const inBox =
    folder === BOX_WORKSPACE && reg.originUrl && reg.backend && reg.backend !== 'docker';
  return inBox ? undefined : folder;
}

/**
 * The synthetic project a registered box groups under. The box row and this
 * project MUST share the id, or the dashboard counts the box but renders it
 * under no project card (it groups strictly by `projectId`).
 *
 * Keyed by the box's HOST FOLDER when it has a real one — the same key
 * `agentbox ls` uses locally (`hashProjectPath(projectRoot)`), so a PC box
 * groups by its folder rather than its repo: two folders sharing a git origin
 * stay separate (matching the local model), and the id matches the box's own
 * local project, so adopting it on the PC lands it in the same card.
 *
 * A control box's per-job clone is NOT such a folder, so it falls through to the
 * repo. That identity outlives every box built from it, which is the point: the
 * card stops vanishing when its last box is destroyed.
 *
 * A multi-repo project (docs/plans/multi-repo-plan.md §3.5): a box a hub built
 * for one carries its id (the create job stamps it), which wins. A PC's box is
 * joined AFTER this, by its origin folder (`multi-repo-join.ts`): one repo may
 * belong to several projects, so the repo fallback here never names one.
 */
export function registrationProjectKey(reg: ProjectKeyRegistration): { id: string; repo: string } {
  if (reg.projectId && isMultiRepoProjectId(reg.projectId)) {
    const repo = reg.originUrl ? deriveRepoLabel(reg.originUrl) : (reg.projectSlug ?? reg.name);
    return { id: reg.projectId, repo };
  }
  const hostFolder = registrationFolder(reg);
  if (hostFolder) {
    return { id: hashProjectPath(hostFolder), repo: path.basename(hostFolder) };
  }
  // The ORIGIN first, through the one repo-key helper a workspace record uses:
  // the two must agree, or a registered box's project id is absent from its own
  // workspace's `projectIds` and every join through it misses. The slug keys a
  // registration that carries no origin; the label comes from the readable one.
  // Keying on the basename alone would collide two owners' `app` repos.
  const byRepo = reg.originUrl ? repoProjectKey(reg.originUrl) : undefined;
  const repo = reg.originUrl ? deriveRepoLabel(reg.originUrl) : (reg.projectSlug ?? reg.name);
  return { id: byRepo ?? hashProjectPath(reg.projectSlug ?? reg.name), repo };
}

/** The folder a project is named after: the lab's is called after its parent, not `project`. */
export function namingFolder(folder: string | undefined): string | undefined {
  return folder && isLabProjectDir(folder) ? path.dirname(folder) : folder;
}

/** What names the project {@link registrationProjectKey} keys. */
export function registrationNameSource(reg: ProjectKeyRegistration): ProjectNameSource {
  return {
    id: registrationProjectKey(reg).id,
    folder: namingFolder(registrationFolder(reg)),
    originUrl: reg.originUrl,
    fallback: reg.projectSlug ?? reg.name,
  };
}

/** Is this box a lab benchmark's, whose folder is not listed as a project? */
export function isLabRegistration(reg: ProjectKeyRegistration): boolean {
  return isLabProjectDir(reg.worktrees?.[0]?.hostMainRepo ?? '');
}
