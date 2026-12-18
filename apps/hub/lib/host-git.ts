// What the hub reads from a git checkout on its own disk. `execFile`, not execa:
// this runs on every state read.
import { execFile } from 'node:child_process';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { createStampedCache, fileStamp } from './stamped-cache';
import { expandRemoteUrlAtEdge } from '@agentbox/sandbox-core';
import type { BranchList } from './boxes/backend-types';

const execFileAsync = promisify(execFile);

/**
 * A host repo's current branch (`git rev-parse --abbrev-ref HEAD`). Returns null when
 * HEAD is detached (git prints the literal `HEAD`), the path isn't a repo, or git fails.
 * Uses node's built-in execFile to avoid pulling execa into the Next-adjacent module.
 */
export async function hostBranchOf(repo: string): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync('git', [
      '-C',
      repo,
      'rev-parse',
      '--abbrev-ref',
      'HEAD',
    ]);
    const branch = stdout.trim();
    return !branch || branch === 'HEAD' ? null : branch;
  } catch {
    return null;
  }
}

/**
 * The repo's `origin` remote URL, or null. Lets a locally-registered project
 * resolve its custody slug (`seedSlugsFor`) the same way a remote registration
 * does — so the seed/custody panel works uniformly regardless of source.
 *
 * Alias-expanded, like the CLI's workspace scan it is joined against. A hub on
 * the PC owns that ssh config; on a control box the expansion is a no-op
 * (it never runs `ssh -G`), so a hub-local aliased folder keeps its alias.
 */
export async function hostOriginOf(repo: string): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync('git', ['-C', repo, 'remote', 'get-url', 'origin']);
    const origin = stdout.trim();
    return origin ? await expandRemoteUrlAtEdge(origin) : null;
  } catch {
    return null;
  }
}

/**
 * The git dir (HEAD) and common dir (config) of the checkout holding `dir`: the
 * nearest `.git` up the tree, followed through a worktree's `gitdir:` file.
 */
async function gitDirsOf(dir: string): Promise<{ gitDir: string; commonDir: string } | null> {
  let cur = path.resolve(dir);
  for (let i = 0; i < 64; i++) {
    const dotGit = path.join(cur, '.git');
    const s = await stat(dotGit).catch(() => null);
    if (s?.isDirectory()) return { gitDir: dotGit, commonDir: dotGit };
    if (s?.isFile()) {
      const m = /^gitdir:\s*(.+)$/m.exec(await readFile(dotGit, 'utf8').catch(() => ''));
      if (!m) return null;
      const gitDir = path.resolve(cur, m[1]!.trim());
      const commonDir = await readFile(path.join(gitDir, 'commondir'), 'utf8').then(
        (c) => path.resolve(gitDir, c.trim()),
        () => gitDir,
      );
      return { gitDir, commonDir };
    }
    const parent = path.dirname(cur);
    if (parent === cur) return null;
    cur = parent;
  }
  return null;
}

/** Changes whenever the checkout switches branch (HEAD) or its remotes change (config). */
async function gitStamp(repo: string): Promise<string> {
  const dirs = await gitDirsOf(repo);
  if (!dirs) return 'no-git';
  const [head, config] = await Promise.all([
    fileStamp(path.join(dirs.gitDir, 'HEAD')),
    fileStamp(path.join(dirs.commonDir, 'config')),
  ]);
  return `${dirs.gitDir}|${head}|${config}`;
}

/** At most this old even with an unchanged repo: an ssh alias edit changes the expanded origin. */
const REPO_FACTS_MAX_AGE_MS = 60_000;
// A checkout with no branch read may be a git spawn that failed (EAGAIN with ~90
// at once), not a detached HEAD: read it again next time rather than keep it.
const repoFacts = createStampedCache<{ branch: string | null; origin: string | null }>(
  REPO_FACTS_MAX_AGE_MS,
  (facts) => facts.branch !== null,
);

/**
 * `hostBranchOf` and `hostOriginOf` for readers that run on every state read
 * (the project list, the box listing). Two git processes per project on every
 * client poll kept the hub at full CPU, so the answer is reused while the
 * repo's HEAD and config are unchanged.
 */
export async function hostRepoFacts(
  repo: string,
): Promise<{ branch: string | null; origin: string | null }> {
  const stamp = await gitStamp(repo);
  // No checkout here (a deleted or moved project folder): nothing for git to read.
  if (stamp === 'no-git') return { branch: null, origin: null };
  return repoFacts(repo, stamp, async () => {
    const [branch, origin] = await Promise.all([hostBranchOf(repo), hostOriginOf(repo)]);
    return { branch, origin };
  });
}

export const SHA_RE = /^[0-9a-f]{7,40}$/i;
/** Cap on-demand git network calls so a private-remote credential prompt can't hang the request. */
const GIT_NET_TIMEOUT_MS = 15_000;

/**
 * List a host repo's branches (local heads + remote-tracking) plus the current
 * HEAD, for the create-box base-branch picker. Best-effort `fetch --all` first
 * so remote tips are current; `origin/HEAD` (a symref) is dropped. All via node
 * execFile (no execa in this Next-adjacent module), mirroring `hostBranchOf`.
 */
export async function branchListHost(repo: string): Promise<BranchList> {
  try {
    await execFileAsync('git', ['-C', repo, 'fetch', '--quiet', '--all'], {
      timeout: GIT_NET_TIMEOUT_MS,
    }).catch(() => {});
    const { stdout } = await execFileAsync('git', [
      '-C',
      repo,
      'for-each-ref',
      '--format=%(refname:short)',
      'refs/heads',
      'refs/remotes',
    ]);
    const seen = new Set<string>();
    const branches: string[] = [];
    for (const raw of stdout.split('\n')) {
      const b = raw.trim();
      if (!b || b.endsWith('/HEAD')) continue;
      if (seen.has(b)) continue;
      seen.add(b);
      branches.push(b);
    }
    return { ok: true, current: await hostBranchOf(repo), branches };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Validate a `--from-branch` ref against the host repo before enqueuing a create
 * job — a typo shouldn't leave a half-built box. Mirrors `resolveFromBranch`
 * (apps/cli): fetch branch/tag names first (SHAs skip the fetch), then
 * `rev-parse --verify <ref>^{commit}`. Node execFile, not execa.
 */
export async function verifyFromBranch(
  repo: string,
  ref: string,
): Promise<{ ok: true } | { ok: false; error: string }> {
  if (!SHA_RE.test(ref)) {
    await execFileAsync('git', ['-C', repo, 'fetch', '--quiet', 'origin', ref], {
      timeout: GIT_NET_TIMEOUT_MS,
    }).catch(() => {});
  }
  const ok = await execFileAsync('git', ['-C', repo, 'rev-parse', '--verify', `${ref}^{commit}`])
    .then(() => true)
    .catch(() => false);
  return ok
    ? { ok: true }
    : { ok: false, error: `unknown base ref "${ref}" (not found in the project repo)` };
}
