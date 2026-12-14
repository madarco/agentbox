import type { BoxRecord, ExecResult } from '@agentbox/core';
import { hashRpcParams } from '@agentbox/relay';
import {
  BoxRepoError,
  boxPrimaryRepoPath,
  boxRepoTargets,
  isMultiRepoBox,
  needsRepoError,
  probeSaysAhead,
  repoHeader,
  type BoxRepo,
} from '@agentbox/sandbox-core';
import { mintHostInitiatedToken } from '@agentbox/sandbox-docker';
import { Command } from 'commander';
import { resolveBoxOrExit } from '../box-ref.js';
import { HubApiError, type HubApiOpResult } from '../control-plane/hub-api-client.js';
import { reportBoxNotOnAnyHub, reportHubError, withOwningHub } from '../control-plane/with-hub.js';
import { providerForBox } from '../provider/registry.js';
import { handleLifecycleError } from './_errors.js';
import {
  aheadOfBaseCall,
  fetchCall,
  pickPrCreateRepos,
  prCall,
  prHeadFor,
  WORKSPACE,
  withToken,
  type BoxCall,
  type GhPrOp,
  type PredictedGhPrParams,
  type PredictedGitParams,
} from './_git-repos.js';

/**
 * `agentbox git <subcommand> <box>` — host-side proxy for git/PR operations
 * against a specific box.
 *
 * The branch-mutating ops (`push`, `pull`, `checkout`, `branch`,
 * `push --host-only`) go through the public `/api/v1` of the hub that OWNS the
 * box (`POST /boxes/:id/git/:op` via {@link onOwningHub}), so a box this machine
 * runs beside a control box (a vz VM, a local docker box) reaches this machine's
 * hub and a control box's box reaches the control box — the hub owns the
 * host-initiated-token mint + branch sanctioning that used to live here. The
 * box command's own exit code is carried faithfully through the error envelope
 * (`error.details.exitCode`), so e.g. `push --host-only` against a box whose
 * host has no working copy still surfaces the server's exit 64.
 *
 * `fetch`, `status`, and the `pr` group stay INLINE: no `/api/v1` route exists
 * for them yet, so they resolve the box + provider directly and run the
 * matching `agentbox-ctl git` / `agentbox-ctl gh pr` (or raw `git`) in the
 * box's /workspace. Their credentialed RPCs (fetch, gh pr) carry a one-time
 * scoped token minted by the host via `mintHostInitiatedToken`; the relay
 * validates it and skips its confirm prompt on match. A simple "host-initiated"
 * boolean would be forgeable by the box agent (the agent sees the argv); the
 * one-time token isn't (the mint endpoint is loopback-only). If the relay can't
 * mint (older relay / not running), the call still proceeds — it just goes
 * through the normal prompt path on the wrapper side.
 */

/** Generous TTL: a slow push over a flaky uplink can easily take 60s. */
const TOKEN_TTL_MS = 120_000;

const REPO_OPTION_HELP =
  'one repo of a box with several: its folder under /workspace, its origin repo name, or . for the primary';

async function runInBox(box: BoxRecord, argv: string[], cwd = WORKSPACE): Promise<ExecResult> {
  const provider = await providerForBox(box);
  return provider.exec(box, argv, { cwd });
}

/**
 * `ownLines`: end each stream on a newline, for a per-repo block (exec output
 * comes with its final newline stripped, so the next header would glue on).
 * Off for the single-repo path, whose bytes stay as they were.
 */
async function runAndStream(
  box: BoxRecord,
  argv: string[],
  cwd = WORKSPACE,
  ownLines = false,
): Promise<number> {
  const r = await runInBox(box, argv, cwd);
  const out = (s: string) => (ownLines && !s.endsWith('\n') ? `${s}\n` : s);
  if (r.stdout) process.stdout.write(out(r.stdout));
  if (r.stderr) process.stderr.write(out(r.stderr));
  return r.exitCode;
}

/** Write a hub git-op result's captured stdout/stderr to the terminal. */
function streamOp(r: HubApiOpResult): void {
  if (r.stdout) process.stdout.write(r.stdout);
  if (r.stderr) process.stderr.write(r.stderr);
}

/**
 * Mint a host-initiated token bound to the exact params hash + return the
 * `--host-initiated-token <tok>` argv fragment to splice into an
 * `agentbox-ctl` invocation. Empty fragment on mint failure — the call
 * still works, the relay just prompts instead of auto-approving.
 *
 * Why CLI arg (not env): envs propagate to children, so a `git push`
 * pre-push hook would inherit the token. Why bound to paramsHash: /proc/<pid>
 * /cmdline is world-readable, so a malicious in-box process could harvest
 * the token mid-flight and replay with mutated args (e.g. `--force`). The
 * paramsHash binding means a harvested token is only usable for the exact
 * params the host CLI committed to.
 */
async function hostInitiatedArgs(
  boxId: string,
  method: string,
  predictedParams: PredictedGitParams | PredictedGhPrParams,
): Promise<string[]> {
  const paramsHash = hashRpcParams(predictedParams);
  const token = await mintHostInitiatedToken(boxId, method, paramsHash, TOKEN_TTL_MS);
  return token ? ['--host-initiated-token', token] : [];
}

/** Run a planned box call with its token, streaming its output; its exit code. */
async function runCall<P extends PredictedGitParams | PredictedGhPrParams>(
  box: BoxRecord,
  call: BoxCall<P>,
  ownLines = false,
): Promise<number> {
  const tokenArgs = await hostInitiatedArgs(box.id, call.method, call.predicted);
  return runAndStream(box, withToken(call, tokenArgs), call.cwd, ownLines);
}

/**
 * Run `fn` once per repo with a header before each, streaming as it goes. The
 * exit code is the first failing repo's; the other repos still run.
 */
async function eachRepo(
  repos: readonly BoxRepo[],
  fn: (repo: BoxRepo) => Promise<number>,
): Promise<number> {
  let code = 0;
  for (const [i, repo] of repos.entries()) {
    process.stdout.write(`${i > 0 ? '\n' : ''}${repoHeader(repo)}\n`);
    const c = await fn(repo);
    if (c !== 0 && code === 0) code = c;
  }
  return code;
}

/** A repo-choice refusal is a usage error: say it and exit 64, like the relay's own. */
function handleGitError(err: unknown): never {
  if (err instanceof BoxRepoError) {
    process.stderr.write(`agentbox git: ${err.message}\n`);
    process.exit(err.exitCode);
  }
  return handleLifecycleError(err);
}

/** `repo` for a hub git-op body, only when set: a body without it is the one older hubs know. */
function repoField(repo: string | undefined): { repo?: string } {
  return repo !== undefined ? { repo } : {};
}

/**
 * Run a git op on the hub that owns `box` (see `withOwningHub`). A hub error is
 * already reported with its exit code; a box no hub knows exits 2.
 *
 * The hub maps a box command's "not found" (a branch or ref git could not find)
 * to `not_found` too. That is the op's own failure on the right hub, so it is
 * kept from `withOwningHub`'s retry, which would run the op again on a hub that
 * may hold an adopted copy of the box, and then call the box unknown.
 */
export async function onOwningHub(
  box: BoxRecord,
  op: Parameters<typeof withOwningHub>[1],
): Promise<void> {
  let opFailure: HubApiError | undefined;
  const outcome = await withOwningHub(box, async (client) => {
    try {
      await op(client);
    } catch (err) {
      if (
        err instanceof HubApiError &&
        err.code === 'not_found' &&
        err.message !== `box ${box.id} not found`
      ) {
        opFailure = err;
        return;
      }
      throw err;
    }
  });
  if (opFailure) reportHubError(opFailure, '');
  else if (outcome === 'not-found') reportBoxNotOnAnyHub(box);
}

async function exitWith(code: number): Promise<never> {
  process.exit(code);
}

// ---- subcommands -----------------------------------------------------------
//
// `--repo` and the defaults on a box with several repos follow
// docs/plans/multi-repo-plan.md §5. A box with one repo takes the exact code
// path it always did: same argv, same body, same output.

const pushCommand = new Command('push')
  .description("Push the box's branch via the host relay (host creds, no prompt)")
  .argument('<box>', 'box ref: project index, id, id prefix, name, or container')
  .argument(
    '[args...]',
    'extra flags forwarded to `agentbox-ctl git push` (e.g. --force-with-lease, --tags)',
  )
  .option('--remote <name>', 'remote name (default: origin)')
  .option(
    '--host-only',
    "land the branch in the host's local repo only; do NOT push to the remote (nothing is published online)",
  )
  .option(
    '--as <branch>',
    "with --host-only: destination branch name in the host repo (default: the box's branch name)",
  )
  .option(
    '--force',
    'with --host-only: allow a non-fast-forward overwrite of the destination branch',
  )
  .option('--repo <name>', `${REPO_OPTION_HELP} (default: every repo with commits to push)`)
  .allowExcessArguments(true)
  .allowUnknownOption(true)
  .action(
    async (
      boxRef: string,
      args: string[],
      opts: { remote?: string; hostOnly?: boolean; as?: string; force?: boolean; repo?: string },
    ) => {
      try {
        if (opts.hostOnly && opts.remote) {
          process.stderr.write(
            'agentbox git push: --host-only does not use a remote; drop --remote\n',
          );
          await exitWith(64);
        }
        const box = await resolveBoxOrExit(boxRef);
        await onOwningHub(box, async (client) => {
          // No `mode` pre-check for --host-only: a `hub expose`d machine reports
          // mode 'remote' yet IS the host with the checkout, so host-only
          // succeeds there. The real condition — does this box's host have a
          // working copy — is checked server-side, which returns exit 64 (carried
          // faithfully via the error envelope) when it genuinely doesn't.
          const r = opts.hostOnly
            ? await client.git(box.id, 'push-host', {
                as: opts.as,
                force: opts.force,
                args,
                ...repoField(opts.repo),
              })
            : await client.git(box.id, 'push', {
                remote: opts.remote,
                force: opts.force,
                args,
                ...repoField(opts.repo),
              });
          streamOp(r);
        });
      } catch (err) {
        handleGitError(err);
      }
    },
  );

const fetchCommand = new Command('fetch')
  .description('Fetch via the host relay (refs land in the shared .git)')
  .argument('<box>', 'box ref')
  .argument('[args...]', 'extra flags forwarded to `agentbox-ctl git fetch` (e.g. --prune)')
  .option('--remote <name>', 'remote name (default: origin)')
  .option('--repo <name>', `${REPO_OPTION_HELP} (default: every repo)`)
  .allowExcessArguments(true)
  .allowUnknownOption(true)
  .action(async (boxRef: string, args: string[], opts: { remote?: string; repo?: string }) => {
    try {
      const box = await resolveBoxOrExit(boxRef);
      // Fetch is read-only host-side and the relay doesn't prompt for it; we
      // still mint a token so future relay hardening that adds a prompt
      // doesn't break this command silently.
      const t = boxRepoTargets(box, opts.repo);
      const run = (repo: BoxRepo) =>
        runCall(box, fetchCall(opts.remote, args, repo.containerPath), true);
      if ('legacy' in t)
        await exitWith(await runCall(box, fetchCall(opts.remote, args, boxPrimaryRepoPath(box))));
      else if ('one' in t) await exitWith(await run(t.one));
      else await exitWith(await eachRepo(t.all, run));
    } catch (err) {
      handleGitError(err);
    }
  });

const pullCommand = new Command('pull')
  .description(
    'Fetch via the relay then merge in /workspace. With <branch>: first `git checkout <branch>` so the box switches base branch and pulls latest — useful for reusing a box on a new task.',
  )
  .argument('<box>', 'box ref')
  .argument('[branch]', 'optional branch to switch to before pulling (e.g. main)')
  .argument('[args...]', 'extra flags forwarded to `agentbox-ctl git pull`')
  .option('--remote <name>', 'remote name (default: origin)')
  .option('--ff-only', 'pass --ff-only to the in-box merge')
  .option(
    '--repo <name>',
    `${REPO_OPTION_HELP} (default: every repo; with <branch>, the repos that have it)`,
  )
  .allowExcessArguments(true)
  .allowUnknownOption(true)
  .action(
    async (
      boxRef: string,
      branch: string | undefined,
      args: string[],
      opts: { remote?: string; ffOnly?: boolean; repo?: string },
    ) => {
      try {
        const box = await resolveBoxOrExit(boxRef);
        await onOwningHub(box, async (client) => {
          if (branch && opts.repo === undefined && isMultiRepoBox(box)) {
            // One call: the hub switches only the repos that have <branch> and
            // names the rest, which two calls (checkout, pull) cannot express.
            streamOp(
              await client.git(box.id, 'pull', {
                branch,
                remote: opts.remote,
                ffOnly: opts.ffOnly,
                args,
              }),
            );
            return;
          }
          if (branch) {
            // The hub sanctions <branch> after a 0-exit checkout, so the
            // following pull/push don't prompt to touch the branch the host
            // just picked. A non-zero checkout throws → the pull is skipped.
            streamOp(await client.git(box.id, 'checkout', { branch, ...repoField(opts.repo) }));
          }
          streamOp(
            await client.git(box.id, 'pull', {
              remote: opts.remote,
              ffOnly: opts.ffOnly,
              args,
              ...repoField(opts.repo),
            }),
          );
        });
      } catch (err) {
        handleGitError(err);
      }
    },
  );

const checkoutCommand = new Command('checkout')
  .description("Change the box's working branch (runs `git checkout <branch>` in /workspace)")
  .argument('<box>', 'box ref')
  .argument('<branch>', 'branch to check out inside the box')
  .argument('[args...]', 'extra flags forwarded to `git checkout`')
  .option('--repo <name>', `${REPO_OPTION_HELP} (required on a box with several)`)
  .allowExcessArguments(true)
  .allowUnknownOption(true)
  .action(async (boxRef: string, branch: string, args: string[], opts: { repo?: string }) => {
    try {
      const box = await resolveBoxOrExit(boxRef);
      // Refused before the hub is asked, with the names to pick from (the hub
      // refuses it too, for the web UI and the tray).
      if (opts.repo === undefined && isMultiRepoBox(box)) throw needsRepoError(box, 'checkout');
      // The hub sanctions <branch> after a 0-exit checkout, so pushing this
      // branch skips the confirm prompt (an in-box agent's own checkout does not).
      await onOwningHub(box, async (client) => {
        streamOp(await client.git(box.id, 'checkout', { branch, args, ...repoField(opts.repo) }));
      });
    } catch (err) {
      handleGitError(err);
    }
  });

const branchCommand = new Command('branch')
  .description(
    'Create a new agentbox/* branch from HEAD (or a given base) and switch the box onto it',
  )
  .argument('<box>', 'box ref')
  .argument('<name>', "new branch name (an 'agentbox/' prefix is added when missing)")
  .option('--from <ref>', "base ref to fork from (default: the box's current HEAD)")
  .option('--repo <name>', `${REPO_OPTION_HELP} (default: every repo)`)
  .action(async (boxRef: string, name: string, opts: { from?: string; repo?: string }) => {
    try {
      const box = await resolveBoxOrExit(boxRef);
      // The hub records the new `agentbox/*` scratch branch as sanctioned (it's
      // already gate-exempt, but kept for consistency + a future prefix policy).
      await onOwningHub(box, async (client) => {
        streamOp(
          await client.git(box.id, 'branch', { name, from: opts.from, ...repoField(opts.repo) }),
        );
      });
    } catch (err) {
      handleGitError(err);
    }
  });

const statusCommand = new Command('status')
  .description("Run `git status` in the box's /workspace (read-only, no relay)")
  .argument('<box>', 'box ref')
  .argument('[args...]', 'extra flags forwarded to `git status`')
  .option('--repo <name>', `${REPO_OPTION_HELP} (default: every repo, one block each)`)
  .allowExcessArguments(true)
  .allowUnknownOption(true)
  .action(async (boxRef: string, args: string[], opts: { repo?: string }) => {
    try {
      const box = await resolveBoxOrExit(boxRef);
      const argv = ['git', 'status', ...args];
      const t = boxRepoTargets(box, opts.repo);
      if ('legacy' in t) await exitWith(await runAndStream(box, argv, boxPrimaryRepoPath(box)));
      else if ('one' in t) await exitWith(await runAndStream(box, argv, t.one.containerPath));
      else {
        await exitWith(
          await eachRepo(t.all, (repo) => runAndStream(box, argv, repo.containerPath, true)),
        );
      }
    } catch (err) {
      handleGitError(err);
    }
  });

// ---- pr group --------------------------------------------------------------
//
// Mirrors the in-box `agentbox-ctl gh pr <op>` surface 1:1. `create` is the
// default subcommand so `agentbox git pr <box>` is sugar for
// `agentbox git pr create <box>` — matches how users naturally describe it.

// The host CLI keeps a fixed, named set of `agentbox git pr <op>` commands
// for discoverability. The relay no longer enumerates gh ops (it forwards
// whatever the box sends and gates by policy), so the union lives here now.
const PR_OP_DESCRIPTIONS: Record<GhPrOp, string> = {
  create: "Open a PR for the box's branch (host `gh pr create`).",
  view: 'Show a PR (read-only).',
  list: 'List PRs (read-only).',
  diff: 'Show a PR diff (read-only).',
  checks: "Show a PR's CI check status (read-only).",
  comment: 'Comment on a PR.',
  review: 'Review a PR.',
  merge: 'Merge a PR (host `gh pr merge`).',
  checkout:
    "Check out a PR's branch on the host main repo (opt-in via AGENTBOX_GH_PR_CHECKOUT=allow; switches the HOST repo branch).",
  close: 'Close a PR.',
  reopen: 'Reopen a PR.',
};

const GH_PR_OPS = Object.keys(PR_OP_DESCRIPTIONS) as GhPrOp[];

/**
 * `gh pr <op>` args with `--head` defaulted to the box's branch (see
 * {@link prHeadFor}), so a PR is for the box's branch and not whatever the host
 * checkout is on. Only for `create`, and never over a user's own `--head`.
 */
export function injectPrCreateHead(
  op: GhPrOp,
  box: Parameters<typeof prHeadFor>[0],
  args: string[],
  worktree?: Parameters<typeof prHeadFor>[1],
): string[] {
  return prCall(op, prHeadFor(box, worktree), args).predicted.args!.slice(2);
}

/** Which of `repos` have commits ahead of their PR base (probed in the box). */
async function reposAheadOfBase(
  box: BoxRecord,
  repos: readonly BoxRepo[],
  args: readonly string[],
): Promise<Set<string>> {
  const ahead = new Set<string>();
  for (const repo of repos) {
    const r = await runInBox(box, aheadOfBaseCall(args), repo.containerPath).catch(() => undefined);
    // `unknown` (no base ref) reads as ahead: better asked about than skipped.
    if (probeSaysAhead(r)) ahead.add(repo.containerPath);
  }
  return ahead;
}

function buildPrSubcommand(op: GhPrOp): Command {
  const cmd = new Command(op)
    .description(PR_OP_DESCRIPTIONS[op])
    .argument('<box>', 'box ref')
    .argument(
      '[args...]',
      'extra flags forwarded to `gh pr <op>` (e.g. --title, --body, --label, --draft, --json)',
    )
    .option(
      '--repo <name>',
      op === 'create'
        ? `${REPO_OPTION_HELP} (default: the one repo with commits ahead of its base)`
        : `${REPO_OPTION_HELP} (default: the primary)`,
    );
  if (op === 'create') {
    cmd.option('--all', 'on a box with several repos: one PR per repo with commits ahead');
  }
  return cmd
    .allowExcessArguments(true)
    .allowUnknownOption(true)
    .action(async (boxRef: string, args: string[], opts: { repo?: string; all?: boolean }) => {
      try {
        const box = await resolveBoxOrExit(boxRef);
        const forRepo = (repo: BoxRepo, ownLines = false) =>
          runCall(
            box,
            prCall(op, prHeadFor(box, repo.worktree), args, repo.containerPath),
            ownLines,
          );
        const t = boxRepoTargets(box, opts.repo);
        if ('legacy' in t) {
          await exitWith(
            await runCall(box, prCall(op, prHeadFor(box), args, boxPrimaryRepoPath(box))),
          );
          return;
        }
        if ('one' in t) {
          await exitWith(await forRepo(t.one));
          return;
        }
        const repos = t.all;
        if (op !== 'create') {
          await exitWith(await forRepo(repos.find((r) => r.primary) ?? repos[0]!));
        }
        const picked = pickPrCreateRepos(
          repos,
          await reposAheadOfBase(box, repos, args),
          opts.all === true,
        );
        if ('error' in picked) throw new BoxRepoError(picked.error);
        if (picked.repos.length === 1 && !opts.all) await exitWith(await forRepo(picked.repos[0]!));
        await exitWith(await eachRepo(picked.repos, (repo) => forRepo(repo, true)));
      } catch (err) {
        handleGitError(err);
      }
    });
}

const prCommand = new Command('pr').description(
  "PR operations against a box's branch via the host `gh` CLI",
);
for (const op of GH_PR_OPS) {
  const sub = buildPrSubcommand(op);
  prCommand.addCommand(sub, op === 'create' ? { isDefault: true } : undefined);
}

// ---- root ------------------------------------------------------------------

export const gitCommand = new Command('git')
  .description('Run git / gh pr operations against a box from the host')
  .addCommand(pushCommand)
  .addCommand(fetchCommand)
  .addCommand(pullCommand)
  .addCommand(checkoutCommand)
  .addCommand(branchCommand)
  .addCommand(statusCommand)
  .addCommand(prCommand);
