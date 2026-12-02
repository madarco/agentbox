import { execa } from 'execa';
import { stripRepoUrlCredentials } from '@agentbox/config';
import type { BoxRecord, GitWorktreeRecord } from '@agentbox/core';
import { primaryGitWorktree } from '@agentbox/core';
import { expandRemoteUrlAtEdge, repoKeyAtEdge } from '@agentbox/sandbox-core';
import type { SeededRepo } from './sync/workspace-seed.js';

/**
 * A repo's `origin` as a cloud box registers it: alias-expanded (the hub that
 * pushes for it cannot read this machine's `~/.ssh/config`) and with no
 * credentials, plus its repo key as THIS machine sees it. Empty for a repo
 * with no `origin`.
 */
export async function cloudRepoIdentity(
  hostRepo: string,
): Promise<{ originUrl?: string; repoKey?: string }> {
  const r = await execa('git', ['-C', hostRepo, 'remote', 'get-url', 'origin'], {
    reject: false,
  }).catch(() => null);
  const raw = r && r.exitCode === 0 ? r.stdout.trim() : '';
  if (!raw) return {};
  const expanded = await expandRemoteUrlAtEdge(raw).catch(() => raw);
  const repoKey = await repoKeyAtEdge(raw).catch(() => undefined);
  return { originUrl: stripRepoUrlCredentials(expanded), ...(repoKey ? { repoKey } : {}) };
}

/**
 * The box record's list of the repos a cloud seed put in the box, each on
 * `branch` (a cloud box clones in place, so the worktree path IS the
 * container path).
 */
export async function cloudGitWorktrees(
  seeded: readonly SeededRepo[],
  branch: string,
  identity: (
    hostRepo: string,
  ) => Promise<{ originUrl?: string; repoKey?: string }> = cloudRepoIdentity,
): Promise<GitWorktreeRecord[]> {
  const out: GitWorktreeRecord[] = [];
  for (const r of seeded) {
    out.push({
      kind: r.kind,
      hostMainRepo: r.hostMainRepo,
      containerPath: r.containerPath,
      gitWorktreePath: r.containerPath,
      branch,
      sanctionedBranch: branch,
      relPathFromWorkspace: r.relPathFromWorkspace,
      listed: true,
      ...(await identity(r.hostMainRepo)),
    });
  }
  return out;
}

/**
 * The worktrees a cloud box registers: every recorded repo, the primary's
 * sanctioned branch read from the cloud scalar (what host `agentbox git
 * checkout` updates). `undefined` for a record with no list (a box created
 * before cloud records carried one, or an in-box clone): the caller sends what
 * it always did.
 */
export function cloudRegistrationWorktrees(
  box: Pick<BoxRecord, 'gitWorktrees' | 'cloud'>,
): GitWorktreeRecord[] | undefined {
  const list = box.gitWorktrees;
  if (!list || list.length === 0) return undefined;
  const primary = primaryGitWorktree(list);
  const sanctioned = box.cloud?.sanctionedBranch;
  return list.map((w) =>
    w === primary && sanctioned ? { ...w, sanctionedBranch: sanctioned } : w,
  );
}

/**
 * A folder of clones, with the repo at `primaryRel` moved first, so it is the
 * box's primary (`primaryGitWorktree` takes the root, else the first). A list
 * with a root repo, or no such folder, is returned as is.
 */
export function primaryRepoFirst<
  T extends { kind: 'root' | 'nested'; relPathFromWorkspace: string },
>(list: T[], primaryRel: string | undefined): T[] {
  if (!primaryRel || list.some((w) => w.kind === 'root')) return list;
  const i = list.findIndex((w) => w.relPathFromWorkspace === primaryRel);
  if (i <= 0) return list;
  return [list[i]!, ...list.slice(0, i), ...list.slice(i + 1)];
}
