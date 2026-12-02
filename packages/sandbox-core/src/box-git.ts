/**
 * Provider-agnostic box git + service-control helpers, shared by the host CLI
 * (`agentbox git …` / `agentbox services …`) and the hub backend so the argv and
 * RPC-param contracts never drift between the two frontends.
 *
 * Credentialed git RPCs (push / pull-fetch) carry a one-time host-initiated
 * token; minting is a relay concern, so the caller injects it via
 * `deps.hostInitiatedArgs`. Keeping the mint out of this module is deliberate:
 * `@agentbox/relay` depends on `@agentbox/sandbox-core`, so this package must not
 * reach back to relay/ctl (that would be a dependency cycle).
 *
 * The predicted `GitRpcParams` built here MUST match, byte-for-byte, what the
 * in-box `agentbox-ctl git` sends, or the relay's params-hash binding rejects
 * the minted token. This mirrors `buildParams` in `packages/ctl/src/commands/git.ts`.
 */
import type { BoxRecord, ExecResult, GitRpcParams, Provider } from '@agentbox/core';
import { isScratchBranch, primaryGitWorktree, SCRATCH_BRANCH_PREFIX } from '@agentbox/core';

/** The box workspace is always mounted here; ctl mirrors `process.cwd()` into `params.path`. */
export const BOX_WORKSPACE = '/workspace';

/**
 * Mint a `--host-initiated-token <tok>` argv fragment bound to a git RPC's
 * `(method, params)`. Returns `[]` when no token could be minted — the call
 * still proceeds through the relay's normal prompt path (and `agentbox/*`
 * scratch pushes auto-allow with no prompt regardless).
 */
export type HostInitiatedArgs = (method: string, params: GitRpcParams) => Promise<string[]>;

export interface BoxGitDeps {
  hostInitiatedArgs?: HostInitiatedArgs;
}

/**
 * Where the box's primary repo is: `/workspace`, or the first clone's folder
 * when `/workspace` is a folder of clones and not a repo itself. Local git ops
 * (status, checkout, branch) run there.
 */
export function boxPrimaryRepoPath(box: Pick<BoxRecord, 'gitWorktrees'>): string {
  return primaryGitWorktree(box.gitWorktrees)?.containerPath ?? BOX_WORKSPACE;
}

/**
 * Run in `repoPath` (one repo of a multi-repo box), else the primary repo. A
 * per-repo call is only ever made for a box with several repos, so a
 * single-repo box keeps the exact cwd and params it always had.
 */
function run(
  provider: Provider,
  box: BoxRecord,
  argv: string[],
  repoPath?: string,
): Promise<ExecResult> {
  return provider.exec(box, argv, { cwd: repoPath ?? boxPrimaryRepoPath(box) });
}

/** Normalize a user-supplied name to an `agentbox/<name>` scratch branch (idempotent). */
export function scratchBranchName(name: string): string {
  const trimmed = name.trim();
  return isScratchBranch(trimmed) ? trimmed : `${SCRATCH_BRANCH_PREFIX}${trimmed}`;
}

/** `git checkout <branch>` — switch the box's worktree. No relay: local to the worktree. */
export function boxGitCheckout(
  provider: Provider,
  box: BoxRecord,
  branch: string,
  extraArgs: string[] = [],
  repoPath?: string,
): Promise<ExecResult> {
  return run(provider, box, ['git', 'checkout', branch, ...extraArgs], repoPath);
}

/**
 * Does the repo have `branch`, locally or as `<remote>/<branch>`? What a
 * multi-repo `pull <branch>` asks before switching a repo.
 */
export async function boxGitHasBranch(
  provider: Provider,
  box: BoxRecord,
  branch: string,
  repoPath?: string,
  remote = 'origin',
): Promise<boolean> {
  for (const ref of [`refs/heads/${branch}`, `refs/remotes/${remote}/${branch}`]) {
    const r = await run(
      provider,
      box,
      ['git', 'rev-parse', '--verify', '--quiet', ref],
      repoPath,
    ).catch(() => undefined);
    if (r?.exitCode === 0) return true;
  }
  return false;
}

/**
 * The branch the box's worktree is on; undefined when HEAD is detached (a
 * checkout of a SHA, a tag or a remote ref) or the exec fails.
 */
export async function boxGitCurrentBranch(
  provider: Provider,
  box: BoxRecord,
  repoPath?: string,
): Promise<string | undefined> {
  const r = await run(
    provider,
    box,
    ['git', 'symbolic-ref', '--quiet', '--short', 'HEAD'],
    repoPath,
  ).catch(() => undefined);
  return r?.exitCode === 0 ? r.stdout.trim() || undefined : undefined;
}

/**
 * `git checkout -b agentbox/<name> [from]` — create AND switch onto a fresh
 * scratch branch (from HEAD by default, or the given base ref). Local to the
 * worktree; for docker the branch lands in the bind-mounted host `.git/`
 * immediately, for cloud it stays in-box until pushed to the host.
 */
export function boxGitNewBranch(
  provider: Provider,
  box: BoxRecord,
  name: string,
  from?: string,
  repoPath?: string,
): Promise<ExecResult> {
  const argv = ['git', 'checkout', '-b', scratchBranchName(name)];
  if (from && from.trim()) argv.push(from.trim());
  return run(provider, box, argv, repoPath);
}

/**
 * Build the `{ path, remote?, args? }` ctl sends for a git.push / git.fetch RPC.
 * `path` is ctl's cwd: the repo's own path for a per-repo call.
 */
export function gitRpcParams(
  remote: string | undefined,
  extraArgs: string[],
  repoPath?: string,
): GitRpcParams {
  const params: GitRpcParams = { path: repoPath ?? BOX_WORKSPACE };
  if (remote) params.remote = remote;
  if (extraArgs.length > 0) params.args = extraArgs;
  return params;
}

/** `agentbox-ctl git push` — push the box's branch to the remote via the host relay. */
export async function boxGitPush(
  provider: Provider,
  box: BoxRecord,
  opts: { remote?: string; force?: boolean; args?: string[]; repoPath?: string },
  deps: BoxGitDeps = {},
): Promise<ExecResult> {
  // `--force` is a real remote-push flag; ctl normalizes it back onto the args
  // tail, so it must be part of the predicted params hash (force last, matching
  // the host CLI).
  const extraArgs = [...(opts.args ?? []), ...(opts.force ? ['--force'] : [])];
  // ctl hashes the dir it runs in, so the token is bound to that same dir.
  const cwd = opts.repoPath ?? boxPrimaryRepoPath(box);
  const params = gitRpcParams(opts.remote, extraArgs, cwd);
  const tokenArgs = deps.hostInitiatedArgs ? await deps.hostInitiatedArgs('git.push', params) : [];
  const argv = ['agentbox-ctl', 'git', 'push', ...tokenArgs];
  if (opts.remote) argv.push('--remote', opts.remote);
  argv.push(...extraArgs);
  return run(provider, box, argv, cwd);
}

/**
 * `agentbox-ctl git pull` — fetch via the relay then merge in /workspace. Only
 * `git.fetch` crosses the relay (the merge is local, no creds), so the token is
 * scoped to `git.fetch`. `--ff-only` is consumed by ctl (not forwarded to the
 * relay) so it stays out of the predicted params hash.
 */
export async function boxGitPull(
  provider: Provider,
  box: BoxRecord,
  opts: { remote?: string; ffOnly?: boolean; args?: string[]; repoPath?: string },
  deps: BoxGitDeps = {},
): Promise<ExecResult> {
  const extraArgs = opts.args ?? [];
  const cwd = opts.repoPath ?? boxPrimaryRepoPath(box);
  const params = gitRpcParams(opts.remote, extraArgs, cwd);
  const tokenArgs = deps.hostInitiatedArgs ? await deps.hostInitiatedArgs('git.fetch', params) : [];
  const argv = ['agentbox-ctl', 'git', 'pull', ...tokenArgs];
  if (opts.remote) argv.push('--remote', opts.remote);
  if (opts.ffOnly) argv.push('--ff-only');
  argv.push(...extraArgs);
  return run(provider, box, argv, cwd);
}

/** The params ctl sends for `git push --host-only` (its `buildParams`). */
export function hostOnlyRpcParams(opts: {
  as?: string;
  force?: boolean;
  args?: string[];
  repoPath?: string;
}): GitRpcParams {
  const params: GitRpcParams = { path: opts.repoPath ?? BOX_WORKSPACE, hostOnly: true };
  if (opts.as) params.as = opts.as;
  if (opts.force) params.force = true;
  if (opts.args?.length) params.args = [...opts.args];
  return params;
}

/**
 * `agentbox-ctl git push --host-only` — land the box's branch in the host's
 * *local* repo, publishing nothing. The relay does not gate it (its gate guards
 * remote pushes); the token only tells it the host drove this landing, so it is
 * recorded once, by the caller.
 */
export async function boxGitPushHost(
  provider: Provider,
  box: BoxRecord,
  opts: { as?: string; force?: boolean; args?: string[]; repoPath?: string } = {},
  deps: BoxGitDeps = {},
): Promise<ExecResult> {
  const cwd = opts.repoPath ?? boxPrimaryRepoPath(box);
  const tokenArgs = deps.hostInitiatedArgs
    ? await deps.hostInitiatedArgs('git.push', hostOnlyRpcParams({ ...opts, repoPath: cwd }))
    : [];
  const argv = ['agentbox-ctl', 'git', 'push', '--host-only', ...tokenArgs];
  if (opts.as) argv.push('--as', opts.as);
  if (opts.force) argv.push('--force');
  argv.push(...(opts.args ?? []));
  return run(provider, box, argv, cwd);
}

// ── service control (in-box supervisor) ──
// The argv is single-sourced here; parsing the `--json` StatusReply stays in the
// callers (they can import `@agentbox/ctl`; this module can't — cycle, see above).

/** `agentbox-ctl status --json` — dump the live task/service/port snapshot. */
export function servicesStatusArgv(): string[] {
  return ['agentbox-ctl', 'status', '--json'];
}

/** Run the live status pull and return the raw exec result (caller parses stdout). */
export function boxServicesStatusRaw(provider: Provider, box: BoxRecord): Promise<ExecResult> {
  return run(provider, box, servicesStatusArgv());
}

/** `agentbox-ctl restart <name>` — restart one supervised service. */
export function restartServiceArgv(name: string): string[] {
  return ['agentbox-ctl', 'restart', name];
}

/**
 * `agentbox-ctl logs <service> --tail <n> [--follow]` — the in-box service-log
 * tail. Single-sourced here so the non-follow exec (hub `boxLogSnapshot`) and the
 * follow-mode attach argv agree on the exact command the CLI used to shell inline.
 */
export function boxLogsArgv(service: string, opts: { tail: number; follow?: boolean }): string[] {
  const argv = ['agentbox-ctl', 'logs', service, '--tail', String(opts.tail)];
  if (opts.follow) argv.push('--follow');
  return argv;
}

/** Run a non-follow service-log tail and return the raw exec result. */
export function boxLogsRaw(
  provider: Provider,
  box: BoxRecord,
  service: string,
  tail: number,
): Promise<ExecResult> {
  return run(provider, box, boxLogsArgv(service, { tail, follow: false }));
}

/** Restart a single supervised service by name. */
export function boxRestartService(
  provider: Provider,
  box: BoxRecord,
  name: string,
): Promise<ExecResult> {
  return run(provider, box, restartServiceArgv(name));
}

/**
 * Restart every named service in sequence (host-side loop — no in-box wire op,
 * so it works on already-baked boxes). Returns each service's exec result so the
 * caller can report partial failures. Sequential (not parallel) to keep the box
 * from thrashing when services depend on one another.
 */
export async function boxRestartServices(
  provider: Provider,
  box: BoxRecord,
  names: string[],
): Promise<{ name: string; result: ExecResult }[]> {
  const out: { name: string; result: ExecResult }[] = [];
  for (const name of names) {
    out.push({ name, result: await boxRestartService(provider, box, name) });
  }
  return out;
}
