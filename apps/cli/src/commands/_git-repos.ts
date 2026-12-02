/**
 * What `agentbox git` runs in a box, as data: the argv, the cwd and the params
 * ctl will send (which the host-initiated token is bound to). Pure, so the
 * single-repo shapes can be pinned byte for byte by tests while the multi-repo
 * paths (docs/plans/multi-repo-plan.md §5) are added next to them.
 */
import { injectPrCreateHead as injectHead } from '@agentbox/relay';
import { aheadOfBaseScript, type BoxRepo } from '@agentbox/sandbox-core';

export const WORKSPACE = '/workspace';

/** The `{ path, remote?, args? }` ctl sends for a git RPC from `path`. */
export interface PredictedGitParams {
  path: string;
  remote?: string;
  args?: string[];
}

/** The `{ path, args? }` ctl sends for the gh.exec RPC from `path`. */
export interface PredictedGhPrParams {
  path: string;
  args?: string[];
}

/** A command to run in the box. `cwd` is also ctl's `params.path`. */
export interface BoxCall<P> {
  cwd: string;
  /** argv before the host-initiated token is spliced in at `tokenAt`. */
  argv: string[];
  tokenAt: number;
  method: string;
  predicted: P;
}

/** Splice the minted token fragment into a call's argv. */
export function withToken<P>(call: BoxCall<P>, tokenArgs: string[]): string[] {
  return [...call.argv.slice(0, call.tokenAt), ...tokenArgs, ...call.argv.slice(call.tokenAt)];
}

/**
 * `agentbox-ctl git fetch` from `cwd` (the box's /workspace on a single-repo
 * box, the repo's own path otherwise).
 */
export function fetchCall(
  remote: string | undefined,
  args: string[],
  cwd: string = WORKSPACE,
): BoxCall<PredictedGitParams> {
  const predicted: PredictedGitParams = { path: cwd };
  if (remote) predicted.remote = remote;
  if (args.length > 0) predicted.args = args;
  const argv = ['agentbox-ctl', 'git', 'fetch'];
  const tail: string[] = [];
  if (remote) tail.push('--remote', remote);
  tail.push(...args);
  return { cwd, argv: [...argv, ...tail], tokenAt: argv.length, method: 'git.fetch', predicted };
}

export type GhPrOp =
  | 'create'
  | 'view'
  | 'list'
  | 'diff'
  | 'checks'
  | 'comment'
  | 'review'
  | 'merge'
  | 'checkout'
  | 'close'
  | 'reopen';

/**
 * `agentbox-ctl gh pr <op>` from `cwd`. `create` gets `--head <branch>` (the
 * repo's box branch) unless the user passed one, so the PR is for the box's
 * branch and not whatever the host checkout is on.
 */
export function prCall(
  op: GhPrOp,
  headBranch: string | undefined,
  args: string[],
  cwd: string = WORKSPACE,
): BoxCall<PredictedGhPrParams> {
  const ghArgs = injectHead(op, headBranch, args);
  // Hashed after injection, so the bound paramsHash matches what ctl sends.
  const predicted: PredictedGhPrParams = { path: cwd, args: ['pr', op, ...ghArgs] };
  const argv = ['agentbox-ctl', 'gh', 'pr', op];
  return { cwd, argv: [...argv, ...ghArgs], tokenAt: argv.length, method: 'gh.exec', predicted };
}

interface HeadWorktree {
  kind: string;
  branch: string;
  sanctionedBranch?: string;
}

/**
 * The `--head` a box's `pr create` is for: the repo's host-sanctioned branch
 * (what a host `checkout` or `branch` last put it on), else its create-time
 * branch. `worktree` is the repo a per-repo call targets; without it, the
 * primary (the root repo, else the first). None for a cloud box: the relay
 * injects each repo's sanctioned branch from the record, which a host `checkout`
 * keeps current, while the local copy of the record may be stale.
 */
export function prHeadFor(
  box: { gitWorktrees?: HeadWorktree[]; cloud?: unknown },
  worktree?: HeadWorktree,
): string | undefined {
  if (box.cloud) return undefined;
  const list = box.gitWorktrees ?? [];
  const w = worktree ?? list.find((x) => x.kind === 'root') ?? list[0];
  return w ? (w.sanctionedBranch ?? w.branch) : undefined;
}

/** `--base <b>` / `--base=<b>` / `-B <b>` from `gh pr create` args. */
export function prBaseOf(args: readonly string[]): string | undefined {
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === '--base' || a === '-B') return args[i + 1];
    if (a.startsWith('--base=')) return a.slice('--base='.length);
  }
  return undefined;
}

/** The in-box probe for "commits ahead of the PR base", run in the repo. */
export function aheadOfBaseCall(args: readonly string[]): string[] {
  return ['sh', '-c', aheadOfBaseScript(prBaseOf(args))];
}

/**
 * Which repos `pr create` opens a PR for on a box with several (§5): the one
 * with commits ahead; several need `--repo` or `--all`; none falls back to the
 * primary so gh reports why.
 */
export function pickPrCreateRepos(
  repos: readonly BoxRepo[],
  ahead: ReadonlySet<string>,
  all: boolean,
): { repos: BoxRepo[] } | { error: string } {
  const withCommits = repos.filter((r) => ahead.has(r.containerPath));
  if (all) {
    if (withCommits.length === 0) {
      return { error: 'no repo of this box has commits ahead of its base' };
    }
    return { repos: withCommits };
  }
  if (withCommits.length === 1) return { repos: withCommits };
  if (withCommits.length === 0) return { repos: repos.filter((r) => r.primary) };
  return {
    error:
      `several repos of this box have commits ahead of their base ` +
      `(${withCommits.map((r) => r.name).join(', ')}): pass --repo <name>, or --all for one PR each`,
  };
}
