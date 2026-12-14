// The activity ledger (docs/usage-dashboard-plan.md, Phase 1): one row per box
// lifecycle step, push and PR state, for every box this hub owns, in a
// workspace or not. The usage dashboard counts box-hours, commits, lines and
// PRs off it; the workspace timeline stays the per-workspace story.
import type { TenantFilter, TenantScope } from '@agentbox/core';
import type { LifecycleErrorCategory, StepTiming } from '@agentbox/core';

export const ACTIVITY_TYPES = [
  'box.created',
  'box.ready',
  'box.failed',
  'box.started',
  'box.stopped',
  'box.paused',
  'box.resumed',
  'box.destroyed',
  /** A checkpoint captured from the box (Phase 1 of the benchmark plan). */
  'box.checkpointed',
  /** A start/stop/pause/resume/checkpoint/push that failed; `op` says which. */
  'box.op-failed',
  'git.push',
  'pr.opened',
  'pr.ready',
  'pr.merged',
  'pr.closed',
  /** A box moved to another owner; `fromUserId`, `toUserId`, and `actorUserId` who did it. */
  'box.assigned',
  /** A host-action approval answered; `actorUserId` is who answered. */
  'approval.answered',
] as const;

export type ActivityType = (typeof ACTIVITY_TYPES)[number];

/** The lifecycle ops a `box.op-failed` row names. */
export const ACTIVITY_OPS = ['start', 'stop', 'pause', 'resume', 'checkpoint', 'push'] as const;

export type ActivityOp = (typeof ACTIVITY_OPS)[number];

export function isActivityType(s: string): s is ActivityType {
  return (ACTIVITY_TYPES as readonly string[]).includes(s);
}

/** Who caused the row. `autopause` is the relay's idle loops; the rest match the timeline's actors. */
export type ActivityActor = 'human' | 'manager' | 'box' | 'hub' | 'github' | 'autopause';

export interface ActivityPr {
  /** `owner/name`. */
  repo: string;
  number: number;
  url?: string;
}

export interface ActivityEvent {
  /**
   * The dedupe key. A source event that has one (a create job, a PR state, a
   * box-reported push tip) reuses the workspace timeline's key, so the live
   * write, the timeline backfill and a retried report land as one row.
   */
  id: string;
  type: ActivityType;
  /** ISO-8601. */
  at: string;
  actor?: ActivityActor;
  /** The signed-in person whose request caused the row. Absent for the API key, the hub token, a box or the hub itself. */
  actorUserId?: string;
  /** `box.assigned`: the previous owner (absent: the box had none). */
  fromUserId?: string;
  /** `box.assigned`: the new owner. */
  toUserId?: string;
  boxId?: string;
  boxName?: string;
  provider?: string;
  agent?: string;
  /** `agent/account`, the subscription the box's agent runs on. */
  account?: string;
  repoUrl?: string;
  /** `repoKey(repoUrl)`: `host/owner/name`, the grouping key for a project. */
  projectKey?: string;
  workspaceId?: string;
  managerId?: string;
  /** The create job, which is all a `box.created` row knows the box by. */
  jobId?: string;
  branch?: string;
  /** `git.push`. */
  commits?: number;
  filesChanged?: number;
  additions?: number;
  deletions?: number;
  /** `git.push`: a host-only landing, which publishes nothing. */
  hostOnly?: boolean;
  pr?: ActivityPr;
  // ── performance (docs/sandbox-benchmark-plan.md, Phase 1): what Phases 4-6
  // chart. Nothing personal: placement, durations, steps and a category, never
  // the error text (that stays on the job). ──
  /** The VM size asked for (`--size` / `box.size<P>`). Absent on docker. */
  size?: string;
  /** The location asked for; docker boxes record `local`. */
  location?: string;
  /** Where the provider placed the box; docker boxes record `local`. */
  landedLocation?: string;
  /** `box.ready`/`box.failed`: job start to finish. Lifecycle rows: the op itself. */
  durationMs?: number;
  /** `box.ready`/`box.failed`: the create's per-step timings, in order. */
  steps?: StepTiming[];
  /** `box.failed`/`box.op-failed`. */
  errorCategory?: LifecycleErrorCategory;
  /** `box.op-failed`. */
  op?: ActivityOp;
  /** `backfill` rows came from a workspace timeline and carry less (no provider, no account). */
  source: 'live' | 'backfill';
}

export type ActivityInput = Omit<ActivityEvent, 'id' | 'at' | 'source' | 'projectKey'> & {
  id?: string;
  at?: string;
  /** Whose row it is, when the box (read from its context) does not say: a job's. */
  tenant?: TenantScope;
};

export interface ActivityQuery {
  /** Inclusive, epoch ms. */
  sinceMs?: number;
  /** Exclusive, epoch ms. */
  untilMs?: number;
  types?: readonly ActivityType[];
  boxId?: string;
  /** Default 1000, capped at 50 000. */
  limit?: number;
  /** `desc` takes the newest `limit` rows (still returned oldest first). Default `asc`. */
  order?: 'asc' | 'desc';
}

export const ACTIVITY_QUERY_MAX = 50_000;

export interface ActivityStore {
  readonly kind: 'sqlite' | 'postgres';
  /** Create the tables if absent and stamp `created_at` once. Idempotent. */
  migrate(): Promise<void>;
  /**
   * Insert the rows whose id is new; returns how many were. One transaction.
   * Rows are stamped with `scope` (default: the default organization).
   */
  append(events: readonly ActivityEvent[], scope?: TenantScope): Promise<number>;
  /** Oldest first, of `filter`'s organization (default: the default one). */
  list(query?: ActivityQuery, filter?: TenantFilter): Promise<ActivityEvent[]>;
  /**
   * Which of these ids the ledger already holds, in any organization: ids are
   * globally unique, so this answers what `append` would skip.
   */
  has(ids: readonly string[]): Promise<Set<string>>;
  /**
   * The newest box/push row of each (project, branch) with work since
   * `sinceMs` and no merge or close after that work: the branches whose PR is
   * still worth asking about. Newest first, at most `limit`.
   */
  openBranches(sinceMs: number, limit: number, filter?: TenantFilter): Promise<ActivityEvent[]>;
  /** Every organization with a row: what a sweep that writes rows back goes through. */
  organizations?(): Promise<string[]>;
  /** Hub-wide bookkeeping (creation time, backfill marks), not per organization. */
  getMeta(key: string): Promise<string | undefined>;
  setMeta(key: string, value: string): Promise<void>;
  close(): Promise<void>;
}
