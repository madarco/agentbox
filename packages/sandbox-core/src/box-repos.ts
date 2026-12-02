/**
 * The repos of a box, as the host's git commands name and target them
 * (docs/plans/multi-repo-plan.md §5). A box with one repo (or none recorded,
 * which every cloud box is until it records its list) is single-repo, and every
 * caller keeps its old code path for it: the multi-repo defaults, headers and
 * per-repo cwd apply only when the record lists two or more repos.
 */
import type { BoxRecord, ExecResult, GitWorktreeRecord } from '@agentbox/core';
import { primaryGitWorktree } from '@agentbox/core';

const BOX_WORKSPACE = '/workspace';

export interface BoxRepo {
  /** `.` for a repo at `/workspace`, else its folder under it (`web`). */
  name: string;
  containerPath: string;
  primary: boolean;
  /** Absent only for the synthetic primary of a box that records no repos. */
  worktree?: GitWorktreeRecord;
}

/** A refused repo choice (unknown or ambiguous name, a missing `--repo`). Exit 64, a usage error. */
export class BoxRepoError extends Error {
  readonly exitCode = 64;
  constructor(message: string) {
    super(message);
    this.name = 'BoxRepoError';
  }
}

export function isMultiRepoBox(box: Pick<BoxRecord, 'gitWorktrees'>): boolean {
  return (box.gitWorktrees?.length ?? 0) > 1;
}

function folderName(w: Pick<GitWorktreeRecord, 'relPathFromWorkspace' | 'containerPath'>): string {
  const rel = w.relPathFromWorkspace?.replace(/^\/+|\/+$/g, '');
  if (rel) return rel;
  if (w.containerPath === BOX_WORKSPACE || !w.containerPath) return '.';
  return w.containerPath.replace(/^\/workspace\/?/, '') || '.';
}

/** The box's repos in recorded order; a box that records none has one: `/workspace`. */
export function boxRepos(box: Pick<BoxRecord, 'gitWorktrees'>): BoxRepo[] {
  const list = box.gitWorktrees ?? [];
  if (list.length === 0) return [{ name: '.', containerPath: BOX_WORKSPACE, primary: true }];
  const primary = primaryGitWorktree(list);
  return list.map((w) => ({
    name: folderName(w),
    containerPath: w.containerPath,
    primary: w === primary,
    worktree: w,
  }));
}

/**
 * `owner/name` and `name` of a repo's origin, from its `repoKey`
 * (`github.com/owner/name`) or its `originUrl`. Lowercase, empty when unknown.
 */
export function originRepoNames(w: Pick<GitWorktreeRecord, 'repoKey' | 'originUrl'> | undefined): {
  full?: string;
  name?: string;
} {
  const raw = w?.repoKey ?? w?.originUrl;
  if (!raw) return {};
  const path = raw
    .trim()
    .replace(/[?#].*$/, '')
    .replace(/\/+$/, '')
    .replace(/\.git$/i, '')
    .replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]+\//i, '')
    .replace(/^[^@/]+@[^:/]+:/, '');
  const segs = path.split(/[/:]/).filter(Boolean);
  if (segs.length === 0) return {};
  const name = segs[segs.length - 1]!.toLowerCase();
  const full = segs.length >= 2 ? `${segs[segs.length - 2]!}/${name}`.toLowerCase() : undefined;
  return { ...(full ? { full } : {}), name };
}

/** The names a user may type for the box's repos, for an error message. */
export function boxRepoNames(box: Pick<BoxRecord, 'gitWorktrees'>): string[] {
  return boxRepos(box).map((r) => r.name);
}

/**
 * The repo `ref` names: `.` (the primary), a folder, or the origin's repo name
 * (`web`, `acme/web`) when exactly one repo has it. The folder wins over an
 * origin name, so a folder can always be named.
 */
export function resolveBoxRepo(box: Pick<BoxRecord, 'gitWorktrees'>, ref: string): BoxRepo {
  const repos = boxRepos(box);
  const want =
    ref
      .trim()
      .replace(/^\.\/+/, '')
      .replace(/\/+$/, '') || '.';
  if (want === '.') return repos.find((r) => r.primary)!;
  const byFolder = repos.filter((r) => r.name === want);
  if (byFolder.length === 1) return byFolder[0]!;
  const lower = want.toLowerCase();
  const byOrigin = repos.filter((r) => {
    const n = originRepoNames(r.worktree);
    return n.name === lower || n.full === lower;
  });
  if (byOrigin.length === 1) return byOrigin[0]!;
  const names = repos.map((r) => r.name).join(', ');
  if (byOrigin.length > 1) {
    throw new BoxRepoError(
      `repo "${ref}" matches several repos of this box (${names}); name its folder`,
    );
  }
  throw new BoxRepoError(`this box has no repo "${ref}" (repos: ${names})`);
}

/**
 * The repos an op acts on (§5). `one`: the named repo. `all`: every repo of a
 * box with several, when none is named. `legacy`: a box with one repo and no
 * name (or `.`): the caller runs its old code path, so its argv, cwd and params
 * hash do not move by a byte.
 */
export type BoxRepoTargets = { legacy: true } | { one: BoxRepo } | { all: BoxRepo[] };

export function boxRepoTargets(
  box: Pick<BoxRecord, 'gitWorktrees'>,
  repo: string | undefined,
): BoxRepoTargets {
  const multi = isMultiRepoBox(box);
  if (repo !== undefined) {
    const one = resolveBoxRepo(box, repo);
    // A single repo named explicitly keeps the old path only where that path
    // already runs in it (`/workspace`); a lone clone at /workspace/web is `one`.
    return !multi && one.primary && one.containerPath === BOX_WORKSPACE
      ? { legacy: true }
      : { one };
  }
  return multi ? { all: boxRepos(box) } : { legacy: true };
}

/** The refusal for an op a box with several repos cannot run without a name. */
export function needsRepoError(box: Pick<BoxRecord, 'gitWorktrees'>, what: string): BoxRepoError {
  return new BoxRepoError(
    `this box has several repos (${boxRepoNames(box).join(', ')}): ${what} needs --repo <name>`,
  );
}

/** The block header a multi-repo command prints before each repo's output. */
export function repoHeader(repo: Pick<BoxRepo, 'name' | 'containerPath'>): string {
  return `==> ${repo.name} (${repo.containerPath}) <==`;
}

/**
 * Two captured outputs as one text, each ending on its own line: exec results
 * come with their final newline stripped, so a plain concat glues them.
 */
export function joinOutput(...parts: string[]): string {
  return parts
    .filter((p) => p.length > 0)
    .map((p) => (p.endsWith('\n') ? p : `${p}\n`))
    .join('');
}

/** One repo's leg of a multi-repo command: its result, or why it was skipped. */
export interface RepoRun {
  repo: Pick<BoxRepo, 'name' | 'containerPath'>;
  result?: ExecResult;
  skipped?: string;
}

/**
 * The legs of a multi-repo command as ONE exec result. Everything goes to
 * stdout, block by block: git writes most of a push to stderr, and a client
 * that prints stdout then stderr would otherwise show every header first. The
 * exit code is the first failing leg's; the other legs still ran.
 */
export function combineRepoRuns(runs: readonly RepoRun[]): ExecResult {
  const blocks: string[] = [];
  let exitCode = 0;
  for (const run of runs) {
    let body = '';
    if (run.result) {
      body = joinOutput(run.result.stdout, run.result.stderr);
      if (run.result.exitCode !== 0) {
        if (exitCode === 0) exitCode = run.result.exitCode;
        if (!body.trim()) body = `exited ${String(run.result.exitCode)}\n`;
      }
    } else if (run.skipped) {
      body = `${run.skipped}\n`;
    }
    if (body && !body.endsWith('\n')) body += '\n';
    blocks.push(`${repoHeader(run.repo)}\n${body}`);
  }
  return { exitCode, stdout: blocks.join('\n'), stderr: '' };
}

/** `git rev-list --count HEAD --not --remotes=<remote>`: commits no remote-tracking ref of `remote` has. */
export function aheadOfRemoteArgv(remote = 'origin'): string[] {
  return ['git', 'rev-list', '--count', 'HEAD', '--not', `--remotes=${remote}`];
}

function sq(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

/**
 * Shell script printing how many commits HEAD has over the PR base: `base`
 * (`--base` of `gh pr create`), else the remote's default branch. Prints
 * `unknown` when no base ref resolves.
 */
export function aheadOfBaseScript(base?: string, remote = 'origin'): string {
  const candidates = base
    ? [`refs/remotes/${remote}/${base}`, base]
    : [
        `refs/remotes/${remote}/HEAD`,
        `refs/remotes/${remote}/main`,
        `refs/remotes/${remote}/master`,
      ];
  return [
    `b=''`,
    `for r in ${candidates.map(sq).join(' ')}; do`,
    `  if git rev-parse --verify --quiet "$r^{commit}" >/dev/null 2>&1; then b="$r"; break; fi`,
    `done`,
    `if [ -z "$b" ]; then echo unknown; exit 0; fi`,
    `git rev-list --count "$b..HEAD"`,
  ].join('\n');
}

/**
 * Is a probe's answer "has commits"? A failed or unreadable probe counts as
 * yes: the command then runs and reports its own error, instead of the repo
 * being silently skipped.
 */
export function probeSaysAhead(r: ExecResult | undefined): boolean {
  if (!r || r.exitCode !== 0) return true;
  const n = Number.parseInt(r.stdout.trim(), 10);
  return Number.isNaN(n) ? true : n > 0;
}
