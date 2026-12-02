// Git on a box's branch, through the shared provider-agnostic helpers.
import {
  primaryGitWorktree,
  registrationFromRecord,
  type BoxRecord,
  type ExecResult,
  type Provider,
} from '@agentbox/core';
import { hashRpcParams } from '@agentbox/relay';
import {
  aheadOfRemoteArgv,
  boxPrimaryRepoPath,
  BoxRepoError,
  boxRepoTargets,
  combineRepoRuns,
  joinOutput,
  needsRepoError,
  probeSaysAhead,
  resolveBoxRepo,
  boxGitHasBranch,
  boxGitCheckout,
  boxGitCurrentBranch,
  boxGitNewBranch,
  boxGitPull,
  boxGitPush,
  boxGitPushHost,
  mutateState,
  scratchBranchName,
  type BoxGitDeps,
  type BoxRepo,
  type RepoRun,
} from '@agentbox/sandbox-core';
import { mintHostInitiatedToken, registerBoxWithRelay } from '@agentbox/sandbox-docker';
import type { BoxOpResult, GitInfo, HubBackend } from '../../../lib/boxes/backend-types';
import { errMsg, resolveBoxProvider, type BoxBackendDeps, type HydrateFn } from './box-access';

/** Generous TTL matching the host CLI: a slow push over a flaky uplink can take ~60s. */
const GIT_TOKEN_TTL_MS = 120_000;

/**
 * BoxGitDeps for the shared helpers: mint a one-time host-initiated token bound
 * to the RPC's (method, params) hash so the relay skips its confirm prompt. The
 * mint endpoint is loopback-only and the hub server *is* the relay process, so
 * this reaches it in-process. Null (relay unreachable) falls back to the prompt
 * path; `agentbox/*` scratch pushes auto-allow regardless.
 */
function hubGitDeps(boxId: string): BoxGitDeps {
  return {
    hostInitiatedArgs: async (method, params) => {
      const token = await mintHostInitiatedToken(
        boxId,
        method,
        hashRpcParams(params),
        GIT_TOKEN_TTL_MS,
      );
      return token ? ['--host-initiated-token', token] : [];
    },
  };
}

/** Run a box-git helper and map its exec result to a BoxOpResult. */
async function gitOp(
  id: string,
  fn: (box: BoxRecord, provider: Provider) => Promise<ExecResult>,
  hydrate?: HydrateFn,
): Promise<BoxOpResult> {
  try {
    const rp = await resolveBoxProvider(id, hydrate);
    if (!rp) return { ok: false, error: `box ${id} not found`, refused: true };
    const r = await fn(rp.box, rp.provider);
    if (r.exitCode !== 0) {
      // Carry the box command's own exit code so a client can surface a faithful
      // exit — e.g. 64 from `git push --host-only` when the box's host has no
      // working copy — instead of the /api/v1 code→exit table's coarse mapping.
      return {
        ok: false,
        error: (r.stderr || r.stdout || `command exited ${String(r.exitCode)}`).trim(),
        exitCode: r.exitCode,
      };
    }
    return { ok: true, stdout: r.stdout, stderr: r.stderr };
  } catch (err) {
    if (err instanceof BoxRepoError) {
      return { ok: false, error: err.message, exitCode: err.exitCode, invalid: true };
    }
    return { ok: false, error: errMsg(err) };
  }
}

async function aheadOfRemote(
  provider: Provider,
  box: BoxRecord,
  repo: BoxRepo,
  remote: string | undefined,
): Promise<boolean> {
  const r = await provider
    .exec(box, aheadOfRemoteArgv(remote), { cwd: repo.containerPath })
    .catch(() => undefined);
  return probeSaysAhead(r);
}

/**
 * Push every repo of a multi-repo box that has commits its remote lacks; the
 * rest are named. Shared by `push` and `push-host`.
 */
async function pushEachAhead(
  provider: Provider,
  box: BoxRecord,
  repos: readonly BoxRepo[],
  remote: string | undefined,
  push: (repo: BoxRepo) => Promise<ExecResult>,
  everyRepo = false,
): Promise<ExecResult> {
  const runs: RepoRun[] = [];
  for (const repo of repos) {
    // A forced push (or one with extra flags) may move a branch back: "nothing
    // new" is not "nothing to push", so every repo goes.
    if (!everyRepo && !(await aheadOfRemote(provider, box, repo, remote))) {
      runs.push({ repo, skipped: 'nothing to push' });
      continue;
    }
    runs.push({ repo, result: await push(repo) });
  }
  return combineRepoRuns(runs);
}

/**
 * Record `branch` as the box's host-sanctioned branch after a host-driven
 * checkout/branch. The relay auto-approves an in-box push only to a scratch
 * branch or this value, so a host branch switch must update it — otherwise the
 * agent would be prompted to push the branch the host just put it on. Persists
 * to state.json (docker root worktree + cloud field) and re-registers docker
 * boxes so the running relay's in-memory registry picks up the new value. This
 * hub server IS the relay process, so `registerBoxWithRelay`'s loopback
 * admin-post reaches it in-process (same path as `mintHostInitiatedToken`).
 *
 * Best-effort: a failure here only means the next push to that branch prompts —
 * it never blocks the branch switch. Moved here from the CLI's `git.ts` so both
 * frontends sanction identically, in both local and remote-hub modes.
 */
async function sanctionBranch(box: BoxRecord, branch: string, repo?: BoxRepo): Promise<void> {
  // Without a repo the host acted on the PRIMARY repo, which is the first clone
  // when `/workspace` itself is not a repo. The cloud scalar is the primary's.
  const isTarget = <T extends { kind: 'root' | 'nested'; containerPath: string }>(
    w: T,
    list: readonly T[] | undefined,
  ): boolean => (repo ? w.containerPath === repo.containerPath : w === primaryGitWorktree(list));
  const isPrimary = !repo || repo.primary;
  // The list as just written: a multi-repo op sanctions repo after repo, and a
  // registration built from the record read before the op would undo the
  // repos sanctioned before this one.
  let written: BoxRecord['gitWorktrees'];
  try {
    await mutateState((state) => {
      const b = state.boxes.find((x) => x.id === box.id);
      if (!b) return state;
      const target = b.gitWorktrees?.find((w) => isTarget(w, b.gitWorktrees));
      if (target) target.sanctionedBranch = branch;
      if (b.cloud && isPrimary) b.cloud.sanctionedBranch = branch;
      written = b.gitWorktrees?.map((w) => ({ ...w }));
      return state;
    });
  } catch {
    return; // couldn't persist → leave the gate as-is
  }
  // Docker's push gate reads the in-memory registry, so re-register to refresh
  // the root worktree's sanctionedBranch. Cloud's gate reads state.json per RPC,
  // so the persist above is enough — no cloud re-register needed.
  const isDocker = box.provider === 'docker' || box.provider === undefined;
  if (isDocker && box.relayToken) {
    const worktrees =
      written ??
      (box.gitWorktrees ?? []).map((w) =>
        isTarget(w, box.gitWorktrees) ? { ...w, sanctionedBranch: branch } : w,
      );
    try {
      await registerBoxWithRelay({
        boxId: box.id,
        token: box.relayToken,
        name: box.name,
        containerName: box.container,
        createdAt: box.createdAt,
        projectIndex: box.projectIndex,
        worktrees,
        autoApproveHostActions: box.autoApproveHostActions,
        autoApproveSafeHostActions: box.autoApproveSafeHostActions,
        // A register REPLACES the registration: every field the record holds
        // (agents, repo, skills -- a `--no-skills` box must not widen to the
        // whole library -- accounts) goes with it.
        ...registrationFromRecord(box),
      });
    } catch (err) {
      // Persisted to state.json, but the running relay still holds the old
      // sanctioned branch until it re-registers (next restart/rehydrate reads
      // state.json). Best-effort — the branch switch itself already succeeded —
      // but log it: silent staleness would leave the push gate following the
      // wrong branch with no signal (the CLI used to warn on stderr here).
      console.warn(
        `[hub] sanction ${branch} for ${box.name}: persisted, but the relay did not pick it up ` +
          `(${errMsg(err)}); pushes to ${branch} stay gated until \`agentbox relay restart\`.`,
      );
    }
  }
}

/** Parse `git status --porcelain=v2 --branch` into a live git summary. */
function parseGitStatus(out: string): GitInfo {
  let branch: string | undefined;
  let ahead = 0;
  let behind = 0;
  let dirty = false;
  for (const line of out.split('\n')) {
    if (line.startsWith('# branch.head ')) {
      branch = line.slice('# branch.head '.length).trim();
    } else if (line.startsWith('# branch.ab ')) {
      const m = line.match(/\+(\d+)\s+-(\d+)/);
      if (m) {
        ahead = Number(m[1]);
        behind = Number(m[2]);
      }
    } else if (line.length > 0 && !line.startsWith('#')) {
      dirty = true;
    }
  }
  // git reports '(detached)' for a detached HEAD — surface it as no branch.
  return { ok: true, branch: branch === '(detached)' ? undefined : branch, dirty, ahead, behind };
}

export function createBoxGitBackend({
  hydrate,
}: BoxBackendDeps): Pick<
  HubBackend,
  | 'gitCheckout'
  | 'gitNewBranch'
  | 'gitPush'
  | 'gitPull'
  | 'gitPushHost'
  | 'getGit'
  | 'listRepoBranches'
> {
  /** Check out `branch` in one repo and sanction it when HEAD lands on a branch. */
  async function checkoutIn(
    provider: Provider,
    box: BoxRecord,
    branch: string,
    args: string[] | undefined,
    repo?: BoxRepo,
  ): Promise<ExecResult> {
    const r = await boxGitCheckout(provider, box, branch, args, repo?.containerPath);
    // Only a real switch: a checkout with args restores paths, and a SHA,
    // tag or remote ref leaves HEAD detached on no branch to push.
    if (r.exitCode === 0 && !args?.length) {
      const head = await boxGitCurrentBranch(provider, box, repo?.containerPath);
      if (head) await sanctionBranch(box, head, repo);
    }
    return r;
  }

  return {
    // checkout/branch additionally sanction the resulting branch so a later
    // in-box push to it isn't prompted (best-effort; see sanctionBranch).
    gitCheckout: (id, branch, args, _meta, repo) =>
      gitOp(
        id,
        async (box, provider) => {
          const t = boxRepoTargets(box, repo);
          if ('all' in t) throw needsRepoError(box, 'checkout');
          return checkoutIn(provider, box, branch, args, 'one' in t ? t.one : undefined);
        },
        hydrate,
      ),
    gitNewBranch: (id, input) =>
      gitOp(
        id,
        async (box, provider) => {
          const newIn = async (repo?: BoxRepo): Promise<ExecResult> => {
            const r = await boxGitNewBranch(
              provider,
              box,
              input.name,
              input.from,
              repo?.containerPath,
            );
            if (r.exitCode === 0) await sanctionBranch(box, scratchBranchName(input.name), repo);
            return r;
          };
          const t = boxRepoTargets(box, input.repo);
          if ('legacy' in t) return newIn();
          if ('one' in t) return newIn(t.one);
          const runs: RepoRun[] = [];
          for (const repo of t.all) runs.push({ repo, result: await newIn(repo) });
          return combineRepoRuns(runs);
        },
        hydrate,
      ),
    gitPush: (id, input = {}) =>
      gitOp(
        id,
        (box, provider) => {
          const { repo: ref, ...opts } = input;
          const t = boxRepoTargets(box, ref);
          if ('legacy' in t) return boxGitPush(provider, box, opts, hubGitDeps(id));
          if ('one' in t) {
            const repoPath = t.one.containerPath;
            return boxGitPush(provider, box, { ...opts, repoPath }, hubGitDeps(id));
          }
          return pushEachAhead(
            provider,
            box,
            t.all,
            opts.remote,
            (repo) =>
              boxGitPush(provider, box, { ...opts, repoPath: repo.containerPath }, hubGitDeps(id)),
            Boolean(opts.force) || (opts.args?.length ?? 0) > 0,
          );
        },
        hydrate,
      ),
    gitPull: (id, input = {}) =>
      gitOp(
        id,
        async (box, provider) => {
          const { repo: ref, branch, ...opts } = input;
          const pullIn = (repo?: BoxRepo): Promise<ExecResult> =>
            boxGitPull(
              provider,
              box,
              repo ? { ...opts, repoPath: repo.containerPath } : opts,
              hubGitDeps(id),
            );
          const switchAndPull = async (repo?: BoxRepo): Promise<ExecResult> => {
            if (!branch) return pullIn(repo);
            const co = await checkoutIn(provider, box, branch, undefined, repo);
            if (co.exitCode !== 0) return co;
            const pulled = await pullIn(repo);
            return {
              exitCode: pulled.exitCode,
              stdout: joinOutput(co.stdout, pulled.stdout),
              stderr: joinOutput(co.stderr, pulled.stderr),
            };
          };
          const t = boxRepoTargets(box, ref);
          if ('legacy' in t) return switchAndPull();
          if ('one' in t) return switchAndPull(t.one);
          // With a branch, only the repos that have it switch; the rest are named.
          const runs: RepoRun[] = [];
          for (const repo of t.all) {
            if (
              branch &&
              !(await boxGitHasBranch(provider, box, branch, repo.containerPath, opts.remote))
            ) {
              runs.push({ repo, skipped: `no branch ${branch} here: not switched, not pulled` });
              continue;
            }
            runs.push({ repo, result: await switchAndPull(repo) });
          }
          const combined = combineRepoRuns(runs);
          // Every repo skipped: nothing was switched or pulled, which is a failure.
          if (branch && runs.every((r) => r.skipped !== undefined)) {
            return {
              ...combined,
              exitCode: 1,
              stdout: `no repo of this box has branch ${branch}\n\n${combined.stdout}`,
            };
          }
          return combined;
        },
        hydrate,
      ),
    gitPushHost: (id, input = {}) =>
      gitOp(
        id,
        (box, provider) => {
          const { repo: ref, ...opts } = input;
          const t = boxRepoTargets(box, ref);
          if ('legacy' in t) return boxGitPushHost(provider, box, opts, hubGitDeps(id));
          if ('one' in t) {
            const repoPath = t.one.containerPath;
            return boxGitPushHost(provider, box, { ...opts, repoPath }, hubGitDeps(id));
          }
          return pushEachAhead(
            provider,
            box,
            t.all,
            undefined,
            (repo) =>
              boxGitPushHost(
                provider,
                box,
                { ...opts, repoPath: repo.containerPath },
                hubGitDeps(id),
              ),
            // A landing is measured against the HOST repo, not the remote: a repo
            // already pushed may still need landing, so every repo goes (git says
            // `Everything up-to-date` for one that has nothing new).
            true,
          );
        },
        hydrate,
      ),
    async listRepoBranches(id, repo) {
      try {
        const rp = await resolveBoxProvider(id, hydrate);
        if (!rp) return { ok: false, error: `box ${id} not found` };
        const cwd = resolveBoxRepo(rp.box, repo).containerPath;
        const r = await rp.provider.exec(
          rp.box,
          ['git', 'for-each-ref', '--format=%(refname:short)', 'refs/heads', 'refs/remotes'],
          { cwd },
        );
        if (r.exitCode !== 0) {
          return { ok: false, error: (r.stderr || `git exited ${String(r.exitCode)}`).trim() };
        }
        const branches = [...new Set(r.stdout.split('\n').map((x) => x.trim()))].filter(
          (b) => b && !b.endsWith('/HEAD'),
        );
        const current = (await boxGitCurrentBranch(rp.provider, rp.box, cwd)) ?? null;
        return { ok: true, current, branches };
      } catch (err) {
        return { ok: false, error: errMsg(err) };
      }
    },
    async getGit(id, repo): Promise<GitInfo> {
      try {
        const rp = await resolveBoxProvider(id, hydrate);
        if (!rp) return { ok: false, error: `box ${id} not found` };
        const cwd =
          repo !== undefined
            ? resolveBoxRepo(rp.box, repo).containerPath
            : boxPrimaryRepoPath(rp.box);
        const r = await rp.provider.exec(rp.box, ['git', 'status', '--porcelain=v2', '--branch'], {
          cwd,
        });
        if (r.exitCode !== 0)
          return {
            ok: false,
            error: (r.stderr || `git status exited ${String(r.exitCode)}`).trim(),
          };
        return parseGitStatus(r.stdout);
      } catch (err) {
        return { ok: false, error: errMsg(err) };
      }
    },
  };
}
