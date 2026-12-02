import { existsSync } from 'node:fs';
import { posix } from 'node:path';
import type { BoxRegistration, BoxWorktree } from './types.js';

/**
 * Resolve `containerPath` (a path inside the box) to the registered worktree
 * whose `hostMainRepo` + `branch` the relay should act on: an exact
 * `containerPath`, else the longest registered prefix. A path under no
 * registered worktree resolves to `null`; there is no fallback to
 * `/workspace`, which is how an unregistered repo used to push the root branch.
 * Pure, shared by the node relay (server.ts) and the hosted-plane handler
 * (core/handler.ts).
 */
export function resolveWorktree(reg: BoxRegistration, containerPath: string): BoxWorktree | null {
  const trees = reg.worktrees ?? [];
  const exact = trees.find((w) => w.containerPath === containerPath);
  if (exact) return exact;
  const prefixMatches = trees
    .filter((w) => containerPath.startsWith(w.containerPath + '/'))
    .sort((a, b) => b.containerPath.length - a.containerPath.length);
  return prefixMatches[0] ?? null;
}

/**
 * The box's primary repo: the `/workspace` entry. `null` for a box with no
 * repo there.
 */
export function primaryWorktree(reg: BoxRegistration): BoxWorktree | null {
  return (reg.worktrees ?? []).find((w) => w.containerPath === '/workspace') ?? null;
}

/**
 * For RPCs that need the box's PROJECT rather than a repo to push (gh, host
 * tools): the worktree at `containerPath`, else the primary. `gh issue list`
 * from `/tmp` is fine; it is the project's grants and host cwd that matter.
 */
export function resolveProjectWorktree(
  reg: BoxRegistration,
  containerPath: string,
): BoxWorktree | null {
  return resolveWorktree(reg, containerPath) ?? primaryWorktree(reg);
}

/** The "no worktree" error every host-side git RPC has always answered. */
export function noWorktreeMessage(boxId: string, containerPath: string): string {
  return `no worktree registered for box ${boxId} matching ${containerPath}`;
}

/**
 * The refusal for a repo the box was not created with (a clone two levels
 * down, a `git init` in the box). Shared by the docker relay and the cloud
 * executor so the box reads the same sentence on every provider.
 */
export function repoNotInBoxMessage(
  toplevel: string,
  boxName: string,
  repos: readonly string[],
): string {
  const list = repos.length > 0 ? repos.join(', ') : 'none';
  return (
    `${toplevel} is a git repo that is not part of box ${boxName} (its repos: ${list}), ` +
    `so the host will not push, fetch or pull it.`
  );
}

export type GitTarget = { ok: true; worktree: BoxWorktree } | { ok: false; error: string };

/**
 * Which registered worktree a git push / fetch / pull / lease acts on.
 *
 * `toplevel` is the box's own `git rev-parse --show-toplevel` for `path`
 * (see `GitRpcParams.toplevel`):
 * - non-empty: it must be a registered `containerPath` AND the entry `path`
 *   resolves to. Anything else is refused. Requiring both means `toplevel` can
 *   only refuse, never choose: the target is decided by `path`, which a
 *   host-initiated token is bound to.
 * - `''`: `path` is not in a repo at all (`$HOME`), so the box means its
 *   primary, as it always has.
 * - absent (a ctl older than this field): `path` alone, with no fallback.
 */
export function resolveGitTarget(
  reg: BoxRegistration,
  params: { path?: string; toplevel?: string } | undefined,
): GitTarget {
  const path = params?.path ?? '/workspace';
  const byPath = resolveWorktree(reg, path);
  const toplevel = params?.toplevel;
  if (toplevel === undefined) {
    return byPath
      ? { ok: true, worktree: byPath }
      : { ok: false, error: noWorktreeMessage(reg.boxId, path) };
  }
  if (toplevel === '') {
    const tree = byPath ?? primaryWorktree(reg);
    return tree
      ? { ok: true, worktree: tree }
      : { ok: false, error: noWorktreeMessage(reg.boxId, path) };
  }
  const top = posix.normalize(toplevel).replace(/(.)\/+$/, '$1');
  const trees = reg.worktrees ?? [];
  const match = trees.find((w) => w.containerPath === top);
  if (!match || match !== byPath) {
    return {
      ok: false,
      error: repoNotInBoxMessage(
        top,
        reg.name,
        trees.map((w) => w.containerPath),
      ),
    };
  }
  return { ok: true, worktree: match };
}

/**
 * The one refusal that can be decided before any approval gate: the box named
 * a repo (`toplevel`) that is not one of its own. Anything less certain is
 * left to the caller's old path (a lease asks; a push reaches the executor's
 * "no worktree" error).
 */
export function foreignRepoRefusal(
  reg: BoxRegistration,
  params: { path?: string; toplevel?: string } | undefined,
): string | null {
  if (!params?.toplevel) return null;
  // Only a registration that lists every repo can say a repo is not one of
  // them: a cloud registration lists `/workspace` alone (its executor checks
  // nested repos itself), and an adopted box may list none.
  if (reg.kind === 'cloud' || (reg.worktrees ?? []).length === 0) return null;
  const target = resolveGitTarget(reg, params);
  return target.ok ? null : target.error;
}

/**
 * Reject host-side git RPCs against a worktree with no usable host repo. A box
 * created by the control-box worker registers its `hostMainRepo` as the
 * create-time seed clone — a temp dir deleted after create — so `git -C <that>`
 * would fail cryptically. Returns an actionable error string for such a
 * worktree, or `null` when the host repo exists. Pure aside from the fs check,
 * so it is unit-testable with a real/fake directory.
 */
export function hostRepoUnavailableReason(
  worktree: BoxWorktree,
  boxId: string,
  op: string,
): string | null {
  if (worktree.hostMainRepo.length > 0 && existsSync(worktree.hostMainRepo)) return null;
  return (
    `host-side ${op} is unavailable for box ${boxId}: its host repo ` +
    `(${worktree.hostMainRepo || '<unset>'}) does not exist on this host. ` +
    `Boxes created by the control-box worker have no host working copy — ` +
    `push from inside the box (leased) or adopt the box on this host first.`
  );
}
