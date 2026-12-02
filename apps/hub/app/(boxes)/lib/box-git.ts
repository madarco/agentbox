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
  boxPrimaryRepoPath,
  boxGitCheckout,
  boxGitCurrentBranch,
  boxGitNewBranch,
  boxGitPull,
  boxGitPush,
  boxGitPushHost,
  mutateState,
  scratchBranchName,
  type BoxGitDeps,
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
    return { ok: false, error: errMsg(err) };
  }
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
async function sanctionBranch(box: BoxRecord, branch: string): Promise<void> {
  try {
    await mutateState((state) => {
      const b = state.boxes.find((x) => x.id === box.id);
      if (!b) return state;
      // The host's checkout/branch acts on the PRIMARY repo, which is the
      // first clone when `/workspace` itself is not a repo.
      const primary = primaryGitWorktree(b.gitWorktrees);
      if (primary) primary.sanctionedBranch = branch;
      if (b.cloud) b.cloud.sanctionedBranch = branch;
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
    const primary = primaryGitWorktree(box.gitWorktrees);
    const worktrees = (box.gitWorktrees ?? []).map((w) =>
      w === primary ? { ...w, sanctionedBranch: branch } : w,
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
  'gitCheckout' | 'gitNewBranch' | 'gitPush' | 'gitPull' | 'gitPushHost' | 'getGit'
> {
  return {
    // checkout/branch additionally sanction the resulting branch so a later
    // in-box push to it isn't prompted (best-effort; see sanctionBranch).
    gitCheckout: (id, branch, args) =>
      gitOp(
        id,
        async (box, provider) => {
          const r = await boxGitCheckout(provider, box, branch, args);
          // Only a real switch: a checkout with args restores paths, and a SHA,
          // tag or remote ref leaves HEAD detached on no branch to push.
          if (r.exitCode === 0 && !args?.length) {
            const head = await boxGitCurrentBranch(provider, box);
            if (head) await sanctionBranch(box, head);
          }
          return r;
        },
        hydrate,
      ),
    gitNewBranch: (id, input) =>
      gitOp(
        id,
        async (box, provider) => {
          const r = await boxGitNewBranch(provider, box, input.name, input.from);
          if (r.exitCode === 0) await sanctionBranch(box, scratchBranchName(input.name));
          return r;
        },
        hydrate,
      ),
    gitPush: (id, input = {}) =>
      gitOp(id, (box, provider) => boxGitPush(provider, box, input, hubGitDeps(id)), hydrate),
    gitPull: (id, input = {}) =>
      gitOp(id, (box, provider) => boxGitPull(provider, box, input, hubGitDeps(id)), hydrate),
    gitPushHost: (id, input = {}) =>
      gitOp(id, (box, provider) => boxGitPushHost(provider, box, input, hubGitDeps(id)), hydrate),
    async getGit(id): Promise<GitInfo> {
      try {
        const rp = await resolveBoxProvider(id, hydrate);
        if (!rp) return { ok: false, error: `box ${id} not found` };
        const r = await rp.provider.exec(rp.box, ['git', 'status', '--porcelain=v2', '--branch'], {
          cwd: boxPrimaryRepoPath(rp.box),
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
