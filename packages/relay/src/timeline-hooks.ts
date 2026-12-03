// Timeline writers for work that happens outside the hub's own routes: RPCs a
// box sends the relay (`git.push`, the `gh` shim) and create jobs a queue worker
// finishes. Each runs after the real work has answered, so every one swallows
// its own failures — a log miss must never change an RPC result or a job status.
import { loadEffectiveConfig, thisMachine } from '@agentbox/config';
import { readState } from '@agentbox/sandbox-core';
import {
  activityLedger,
  activityPlacement,
  canonicalActivityProvider,
  jobDurationMs,
  recordActivity,
} from './activity/ledger.js';
import { ghRunContext, ghVerbArgv, resolveGhTarget, runHostGh } from './gh.js';
import type { QueueJob } from './queue.js';
import { managerIdForTarget } from './workspaces/manager.js';
import {
  boxPushStat,
  pushLineStat,
  pushLinesOnly,
  type PushLineStat,
  type PushStatInput,
} from './workspaces/push-stat.js';
import { readTasks } from './workspaces/task-store.js';
import { GH_PR_JSON_FIELDS, parsePrUrl, prTimelineEvents } from './workspaces/timeline-pr.js';
import type { GhPrJson } from './workspaces/timeline-pr.js';
import type { BoxWorkspaceKey } from './workspaces/workspace-store.js';
import { timelineSink } from './workspaces/timeline-sink.js';

export interface BoxTimelineContext {
  boxId: string;
  boxName?: string;
  /** Host path of the box's project: it picks the workspace. */
  hostPath: string;
  /** The branch the box pushes (its host-sanctioned branch). */
  branch?: string;
  originUrl?: string;
}

/**
 * How a box picks its workspace: its repo first, then the host folder. The relay
 * runs on the machine holding `hostPath`, so its own hostname is that folder's.
 */
function boxWorkspaceKey(ctx: BoxTimelineContext): BoxWorkspaceKey {
  return {
    ...(ctx.originUrl ? { originUrl: ctx.originUrl } : {}),
    host: thisMachine(),
    ...(ctx.hostPath ? { projectRoot: ctx.hostPath } : {}),
  };
}

async function boxTaskIds(wsId: string, boxId: string): Promise<string[]> {
  const tasks = await readTasks(wsId).catch(() => []);
  return tasks.filter((t) => t.boxId === boxId).map((t) => t.id);
}

/** How the relay classified a push, after checking its host-initiated token. */
export interface GitPushOrigin {
  /** A token the relay minted and just consumed, not merely a `hostInitiated` param. */
  hostInitiated: boolean;
  hostOnly: boolean;
}

/**
 * The +/- lines of a push: off the host repo when this machine has one, else
 * from inside the box. A control box only ever has the second.
 */
function pushDiff(
  boxId: string,
  stat: PushStatInput | undefined,
  before: string | undefined,
): Promise<PushLineStat | undefined> {
  if (stat) return pushLineStat(stat);
  const inBox = boxPushStat();
  if (!inBox) return Promise.resolve(undefined);
  return inBox(boxId, before ? { before } : {}).catch(() => undefined);
}

/** Extras a caller that is not the push executor itself has to supply. */
export interface BoxGitPushOptions {
  /** Dedupe key; a notification the box may retry needs one, an RPC does not. */
  key?: string;
  /** The pushed ref's tip before the push, as the BOX knows it. */
  boxBefore?: string;
  /** Git printed no ref update: the push moved nothing, so there is no diff to read. */
  unmoved?: boolean;
}

/**
 * A push the box itself asked for. A host-initiated one came from the hub's git
 * route (or the CLI through it), which records it with the real caller. A
 * host-only landing publishes nothing: it reaches the ledger, flagged, and not
 * the workspace timeline. The hub's route marks its landings with a token too,
 * so each push or landing has exactly one writer.
 */
export async function recordBoxGitPush(
  ctx: BoxTimelineContext,
  origin: GitPushOrigin,
  result: { exitCode: number },
  /** Where to read the push's +/- lines on the host; the box answers without it. */
  stat?: PushStatInput,
  opts: BoxGitPushOptions = {},
): Promise<void> {
  if (result.exitCode !== 0 || origin.hostInitiated) return;
  try {
    // The ledger takes every box's push, a host-only landing included (flagged,
    // as the hub's route flags its own); the timeline only a published push of
    // a box in a workspace.
    const ws = origin.hostOnly
      ? null
      : await timelineSink()
          .workspaceFor(boxWorkspaceKey(ctx))
          .catch(() => null);
    if (!ws && !activityLedger()) return;
    const diff = opts.unmoved ? undefined : await pushDiff(ctx.boxId, stat, opts.boxBefore);
    await recordActivity({
      type: 'git.push',
      actor: 'box',
      boxId: ctx.boxId,
      ...(opts.key ? { id: opts.key } : {}),
      ...(ctx.boxName ? { boxName: ctx.boxName } : {}),
      ...(ctx.branch ? { branch: ctx.branch } : {}),
      ...(ctx.originUrl ? { repoUrl: ctx.originUrl } : {}),
      ...(ws ? { workspaceId: ws.id } : {}),
      ...(origin.hostOnly ? { hostOnly: true } : {}),
      ...(diff ?? {}),
    });
    if (!ws) return;
    const [taskIds, managerId] = await Promise.all([
      boxTaskIds(ws.id, ctx.boxId),
      managerIdForTarget({ boxId: ctx.boxId }, { workspaceId: ws.id }),
    ]);
    await timelineSink().record(ws.id, {
      type: 'git.push',
      actor: 'box',
      boxId: ctx.boxId,
      ...(opts.key ? { key: opts.key } : {}),
      ...(ctx.boxName ? { boxName: ctx.boxName } : {}),
      ...(ctx.branch ? { branch: ctx.branch } : {}),
      ...(managerId ? { managerId } : {}),
      ...(taskIds.length ? { taskIds } : {}),
      ...(pushLinesOnly(diff) ?? {}),
    });
  } catch {
    /* best-effort */
  }
}

/** What a box reports after a push this host did not run. */
export interface BoxPushNotice {
  branch?: string;
  before?: string;
  after?: string;
  /** The push ran for the hub's git route (ctl held its token). */
  hostInitiated?: boolean;
}

const PUSHED_SHA_RE = /^[0-9a-f]{7,64}$/u;
const PUSHED_BRANCH_RE = /^[\w][\w./+-]{0,200}$/u;

/**
 * A push the box made with its OWN credentials — a leased control-plane token,
 * or `git.pushMode=direct` — reported after the fact so the workspace timeline
 * still gets its row. Nothing here pushes, publishes or unlocks anything: the
 * box already did the work, and the host-repo guard that governs a relayed push
 * is untouched. The key is the resulting tip, so a retried report logs once.
 */
export async function recordBoxPushed(
  ctx: BoxTimelineContext,
  notice: BoxPushNotice,
): Promise<void> {
  const after = notice.after?.trim().toLowerCase();
  if (!after || !PUSHED_SHA_RE.test(after)) return;
  // The hub's git route drove this push and records it itself. Only a box can
  // claim it, and a box that lies only hides its own push, which it could do by
  // not reporting at all.
  if (notice.hostInitiated === true) return;
  const before = notice.before?.trim().toLowerCase();
  const branch = notice.branch?.trim();
  await recordBoxGitPush(
    {
      ...ctx,
      ...(branch && PUSHED_BRANCH_RE.test(branch) ? { branch } : {}),
    },
    { hostInitiated: false, hostOnly: false },
    { exitCode: 0 },
    undefined,
    {
      key: `push:${ctx.boxId}:${after}`,
      ...(before && PUSHED_SHA_RE.test(before) ? { boxBefore: before } : {}),
    },
  );
}

/** Flags of `gh pr merge` that consume the next argv element. */
const MERGE_VALUE_FLAGS = new Set([
  '-b',
  '--body',
  '-F',
  '--body-file',
  '-t',
  '--subject',
  '-A',
  '--author-email',
  '--match-head-commit',
  '-R',
  '--repo',
]);

/** The PR a `gh pr merge` names (number, URL or branch), if it names one. */
export function prMergeTarget(rest: readonly string[]): string | undefined {
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i] ?? '';
    if (MERGE_VALUE_FLAGS.has(arg)) {
      i++;
      continue;
    }
    if (!arg.startsWith('-')) return arg;
  }
  return undefined;
}

/** The repo a `gh pr merge` names with `-R`/`--repo`, if any. */
export function prMergeRepo(rest: readonly string[]): string | undefined {
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i] ?? '';
    if (arg === '-R' || arg === '--repo') return rest[i + 1] || undefined;
    if (arg.startsWith('--repo=')) return arg.slice('--repo='.length) || undefined;
    if (arg.startsWith('-R') && arg.length > 2) return arg.slice(2);
    if (MERGE_VALUE_FLAGS.has(arg)) i++;
  }
  return undefined;
}

/** The `gh pr view` that reads a PR back, scoped to the repo the original command named. */
export function prViewArgs(
  lead: readonly string[],
  target: string,
  repo: string | undefined,
): string[] {
  return [
    ...lead,
    'pr',
    'view',
    target,
    ...(repo ? ['--repo', repo] : []),
    '--json',
    GH_PR_JSON_FIELDS,
  ];
}

/**
 * After an exit-0 `gh pr create` or `gh pr merge` from a box: read the PR back
 * and log what its state implies. The dedupe keys are the GitHub sync's, so the
 * sync finding the same PR later adds nothing. Readiness is left to the sync,
 * which reads a fresh check rollup.
 */
export async function recordBoxGhResult(
  ctx: BoxTimelineContext,
  args: readonly string[],
  result: { exitCode: number; stdout: string },
): Promise<void> {
  if (result.exitCode !== 0) return;
  const verb = ghVerbArgv(args);
  if (verb[0] !== 'pr' || (verb[1] !== 'create' && verb[1] !== 'merge')) return;
  try {
    const ws = await timelineSink()
      .workspaceFor(boxWorkspaceKey(ctx))
      .catch(() => null);
    if (!ws && !activityLedger()) return;
    const target =
      verb[1] === 'create'
        ? parsePrUrl(result.stdout)?.url
        : (prMergeTarget(verb.slice(2)) ?? ctx.branch);
    if (!target) return;
    const lead = args.slice(0, args.length - verb.length);
    const ghTarget = await resolveGhTarget(ctx.originUrl);
    if (ghTarget.error) return;
    const repo = verb[1] === 'merge' ? prMergeRepo(verb.slice(2)) : undefined;
    const run = ghRunContext(ctx.hostPath, ctx.originUrl, prViewArgs(lead, target, repo));
    const view = await runHostGh(run.args, run.cwd, {
      host: ghTarget.host,
      timeoutMs: 20_000,
      accountFor: ctx.originUrl ?? '',
    });
    if (view.exitCode !== 0) return;
    const pr = JSON.parse(view.stdout) as GhPrJson;
    const parsed = parsePrUrl(pr.url);
    if (!parsed) return;
    const [taskIds, managerId] = ws
      ? await Promise.all([
          boxTaskIds(ws.id, ctx.boxId),
          managerIdForTarget({ boxId: ctx.boxId }, { workspaceId: ws.id }),
        ])
      : [[], undefined];
    const events = prTimelineEvents(pr, parsed.repo, {
      actor: 'box',
      boxId: ctx.boxId,
      ...(ctx.boxName ? { boxName: ctx.boxName } : {}),
      ...(managerId ? { managerId } : {}),
      ...(taskIds.length ? { taskIds } : {}),
    });
    for (const ev of events) {
      if (ev.type === 'pr.ready') continue;
      await recordActivity({
        ...(ev.key ? { id: ev.key } : {}),
        type: ev.type as 'pr.opened' | 'pr.merged' | 'pr.closed',
        actor: 'box',
        boxId: ctx.boxId,
        ...(ev.at ? { at: ev.at } : {}),
        ...(ctx.boxName ? { boxName: ctx.boxName } : {}),
        ...(ev.branch ? { branch: ev.branch } : {}),
        ...(ctx.originUrl ? { repoUrl: ctx.originUrl } : {}),
        ...(ws ? { workspaceId: ws.id } : {}),
        ...(ev.pr ? { pr: { repo: ev.pr.repo, number: ev.pr.number, url: ev.pr.url } } : {}),
      });
      if (ws) await timelineSink().record(ws.id, ev);
    }
  } catch {
    /* best-effort */
  }
}

/** The registry id for the wire alias a queue job carries. */
function jobAgent(job: QueueJob): string | undefined {
  if (job.noAgent) return undefined;
  return job.agent === 'claude-code' ? 'claude' : job.agent;
}

/**
 * A create job reached a terminal status: `box.ready` or `box.failed` in the
 * workspace its folder belongs to. Called by the worker that finished it and by
 * the queue loop when a worker could not start or died; the job-scoped key keeps
 * a double report to one event.
 */
export async function recordCreateJobTimeline(job: QueueJob): Promise<void> {
  if (job.kind === 'prepare') return;
  if (job.status !== 'done' && job.status !== 'failed') return;
  try {
    const ws = await timelineSink()
      .workspaceFor({
        host: thisMachine(),
        projectRoot: job.createOpts.workspace,
        // A hub-routed create clones into a throwaway folder, so its job's
        // `workspace` names nothing a workspace maps; the repo is the only key
        // that joins it.
        ...(job.createOpts.repoUrl ? { originUrl: job.createOpts.repoUrl } : {}),
      })
      .catch(() => null);
    if (!ws && !activityLedger()) return;
    const box = job.boxId
      ? (await readState().catch(() => null))?.boxes.find((b) => b.id === job.boxId)
      : undefined;
    const ready = job.status === 'done';
    const agent = jobAgent(job);
    const name = box?.name ?? (job.boxName || job.createOpts.name);
    const branch = box?.gitWorktrees?.[0]?.branch ?? box?.cloud?.workspaceBranch;
    const durationMs = jobDurationMs(job);
    // An empty spec is the project's default: resolve it the way the queue
    // worker does (same machine, same `workspace` path, same config), so an
    // early failure (no box record yet) names the provider the worker used
    // instead of landing in `unknown`.
    const spec =
      job.providerName ||
      (box?.provider
        ? undefined
        : await loadEffectiveConfig(job.createOpts.workspace)
            .then((c) => c.effective.box.provider || 'docker')
            .catch(() => undefined));
    const provider =
      box?.provider ??
      (spec ? canonicalActivityProvider(spec, job.createOpts.remoteHost) : undefined);
    await recordActivity({
      id: `job:${job.id}:${ready ? 'ready' : 'failed'}`,
      type: ready ? 'box.ready' : 'box.failed',
      actor: 'hub',
      jobId: job.id,
      ...(job.createOpts.tenant ? { tenant: job.createOpts.tenant } : {}),
      ...(job.boxId ? { boxId: job.boxId } : {}),
      ...(name ? { boxName: name } : {}),
      ...(agent ? { agent } : {}),
      ...(branch ? { branch } : {}),
      // Unrecorded only when the project's config could not be read.
      ...(provider ? { provider } : {}),
      ...(job.createOpts.repoUrl ? { repoUrl: job.createOpts.repoUrl } : {}),
      ...(ws ? { workspaceId: ws.id } : {}),
      ...(provider
        ? activityPlacement(
            provider,
            { size: job.createOpts.size, location: job.createOpts.location },
            box,
          )
        : {}),
      ...(durationMs !== undefined ? { durationMs } : {}),
      ...(job.steps?.length ? { steps: job.steps } : {}),
      ...(!ready && job.errorCategory ? { errorCategory: job.errorCategory } : {}),
    });
    if (!ws) return;
    const [tasks, byJob, byBox] = await Promise.all([
      readTasks(ws.id).catch(() => []),
      managerIdForTarget({ boxJobId: job.id }, { workspaceId: ws.id }),
      job.boxId
        ? managerIdForTarget({ boxId: job.boxId }, { workspaceId: ws.id })
        : Promise.resolve(undefined),
    ]);
    const taskIds = tasks
      .filter((t) => t.boxJobId === job.id || (job.boxId !== undefined && t.boxId === job.boxId))
      .map((t) => t.id);
    const managerId = byJob ?? byBox;
    await timelineSink().record(ws.id, {
      type: ready ? 'box.ready' : 'box.failed',
      actor: 'hub',
      key: `job:${job.id}:${ready ? 'ready' : 'failed'}`,
      ...(job.boxId ? { boxId: job.boxId } : {}),
      ...(name ? { boxName: name } : {}),
      ...(agent ? { agent } : {}),
      ...(branch ? { branch } : {}),
      ...(job.createOpts.fromBranch ? { base: job.createOpts.fromBranch } : {}),
      ...(managerId ? { managerId } : {}),
      ...(taskIds.length ? { taskIds } : {}),
      ...(!ready && job.reason ? { text: job.reason.slice(0, 500) } : {}),
    });
  } catch {
    /* best-effort */
  }
}
