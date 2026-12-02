// Measuring a push the hub's own git routes run: shared by the workspace
// timeline and the activity ledger, which both wrap those routes.
import { stat } from 'node:fs/promises';
import { sameMachineRef } from '@agentbox/config';
import {
  parsePushedTips,
  pushedRef,
  pushLineStat,
  type PushedTips,
  type PushLineStat,
} from '@agentbox/relay';
import { BoxRepoError, resolveBoxRepo } from '@agentbox/sandbox-core';
import {
  hubMachine,
  type BackendDeps,
  type TimelineBoxFact,
  type TimelineRepoFact,
} from '../../../lib/backend-deps';

/** How a push route addresses the host ref it moves. */
export interface PushTarget {
  remote?: string;
  hostOnly?: boolean;
  /** `push-host --as`: the local branch it lands on. */
  as?: string;
}

/** What one push route moved. */
export interface PushMeasure {
  /** Git printed no ref update: nothing was pushed or landed. */
  unmoved: boolean;
  tips?: PushedTips;
  diff?: PushLineStat;
}

/** A folder on THIS machine, still there. A fact with no host names one here (Phase 1's rule). */
async function hostRepoHere(deps: BackendDeps, fact: TimelineBoxFact): Promise<boolean> {
  if (fact.host && !sameMachineRef(fact.host, hubMachine(deps))) return false;
  if (!fact.projectRoot) return false;
  return (await stat(fact.projectRoot).catch(() => null)) !== null;
}

/** The branch a push route moves: the box's, or a host-only landing's `--as`. */
export function pushedBranch(fact: TimelineBoxFact, push: PushTarget): string | undefined {
  return push.hostOnly && push.as ? push.as : fact.branches[0];
}

async function measure(
  deps: BackendDeps,
  fact: TimelineBoxFact,
  push: PushTarget,
  output: string,
): Promise<PushMeasure> {
  const branch = pushedBranch(fact, push);
  const tips = branch ? parsePushedTips(output, branch) : undefined;
  if (!branch || !tips) return { unmoved: true };
  const before = tips.before ? { before: tips.before } : {};
  // The host repo when this hub holds it, else the box itself: the only reader a
  // control box has, since its record points at the create job's deleted clone.
  // A repo other than the primary is measured from its own checkout only: the
  // box-side fallback reads the primary repo.
  const here = await hostRepoHere(deps, fact);
  if (!here && fact.repo !== undefined) return { unmoved: false, tips };
  const diff = here
    ? await pushLineStat({
        repo: fact.projectRoot,
        ref: pushedRef(branch, push),
        branch,
        ...before,
      })
    : await deps.boxPushStat?.(fact.id, before);
  return { unmoved: false, tips, ...(diff ? { diff } : {}) };
}

const measured = new WeakMap<object, Promise<PushMeasure>>();

/**
 * What a successful push route moved, from the ref update git printed (the
 * remote's own old and new tip), so nothing is read before the push. Measured
 * once per result: the timeline and the ledger wrap the same route and both
 * ask with the same result object.
 */
export function measurePushResult(
  deps: BackendDeps,
  fact: TimelineBoxFact,
  push: PushTarget,
  res: { stdout?: string; stderr?: string },
): Promise<PushMeasure> {
  let m = measured.get(res);
  if (!m) {
    m = measure(deps, fact, push, `${res.stderr ?? ''}\n${res.stdout ?? ''}`).catch(
      (): PushMeasure => ({ unmoved: false }),
    );
    measured.set(res, m);
  }
  return m;
}

/** The repo `ref` names among a fact's repos (folder, origin name, `.`); undefined when none. */
export function factRepo(fact: TimelineBoxFact, ref: string): TimelineRepoFact | undefined {
  const repos = fact.repos;
  if (!repos) return undefined;
  const gitWorktrees = repos.map((r) => ({
    kind: r.primary ? ('root' as const) : ('nested' as const),
    hostMainRepo: r.hostRepo ?? '',
    containerPath: r.containerPath,
    gitWorktreePath: r.containerPath,
    branch: r.branch,
    relPathFromWorkspace: r.name === '.' ? '' : r.name,
    ...(r.originUrl ? { originUrl: r.originUrl } : {}),
    ...(r.repoKey ? { repoKey: r.repoKey } : {}),
  }));
  try {
    const hit = resolveBoxRepo({ gitWorktrees }, ref);
    return repos.find((r) => r.containerPath === hit.containerPath);
  } catch (err) {
    if (err instanceof BoxRepoError) return undefined;
    throw err;
  }
}

/**
 * The fact a row about `repo` is written with: the primary's is the box's own;
 * another repo's carries its branch, origin and checkout, plus `repo`.
 */
export function narrowFactToRepo(fact: TimelineBoxFact, repo: TimelineRepoFact): TimelineBoxFact {
  if (repo.primary) return fact;
  const rest: TimelineBoxFact = { ...fact };
  delete rest.originUrl;
  return {
    ...rest,
    branches: repo.branch ? [repo.branch] : [],
    ...(repo.originUrl ? { originUrl: repo.originUrl } : {}),
    projectRoot: repo.hostRepo ?? '',
    repo: repo.name,
  };
}

/**
 * Does a branch op with `ref` act on the primary repo alone? A box with one
 * repo: always. A box with several: only when `ref` names the primary (no
 * `ref` means every repo, and a row credited to the primary would be wrong).
 */
export function actsOnPrimaryOnly(
  fact: TimelineBoxFact | undefined,
  ref: string | undefined,
): boolean {
  if (!fact?.repos) return true;
  return ref !== undefined && factRepo(fact, ref)?.primary === true;
}

/** One `==> name (path) <==` block of a multi-repo op's output. */
function splitRepoBlocks(stdout: string): { name: string; body: string }[] {
  const out: { name: string; body: string }[] = [];
  for (const block of stdout.split(/^==> /m)) {
    const nl = block.indexOf('\n');
    if (nl < 0 || !block.includes(' <==')) continue;
    const head = block.slice(0, nl);
    const name = head.replace(/ \(.*$/, '');
    out.push({ name, body: block.slice(nl + 1) });
  }
  return out;
}

/** The body a repo the op skipped prints (`combineRepoRuns`' `skipped` line). */
const SKIPPED = /^(nothing to push|no branch .* here: not switched, not pulled)$/;

/**
 * A push as one row per repo it moved, each with that repo's fact and output.
 * A box with one repo, or a push of its primary: the push itself, unchanged.
 * A push of another repo: that repo. A push of several: each block that pushed.
 */
export function pushLegs<R extends { stdout?: string; stderr?: string }>(
  fact: TimelineBoxFact,
  ref: string | undefined,
  res: R,
): { fact: TimelineBoxFact; res: { stdout?: string; stderr?: string } }[] {
  if (!fact.repos) return [{ fact, res }];
  if (ref !== undefined) {
    const repo = factRepo(fact, ref);
    return repo ? [{ fact: narrowFactToRepo(fact, repo), res }] : [];
  }
  const legs: { fact: TimelineBoxFact; res: { stdout?: string; stderr?: string } }[] = [];
  for (const block of splitRepoBlocks(res.stdout ?? '')) {
    if (SKIPPED.test(block.body.trim())) continue;
    const repo = fact.repos.find((r) => r.name === block.name);
    if (repo) legs.push({ fact: narrowFactToRepo(fact, repo), res: { stdout: block.body } });
  }
  return legs;
}
