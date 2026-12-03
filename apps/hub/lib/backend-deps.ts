import type { TenantScope } from '@agentbox/core';
import type { ManagerCarrier, ManagerExec, PushLineStat, SpawnPtyHost } from '@agentbox/relay';
// The seams a domain backend slice (`app/(<domain>)/lib`) is built from: a narrow
// object instead of the relay handle, so a slice is unit-tested without a relay
// and reviewed without reading the box/provider code it does not touch.
import type { HostArg, QueueJob, ReconcileContext } from '@agentbox/relay';
import { hostname as osHostname } from 'node:os';
import { tryGetMachineId, type MachineRef } from '@agentbox/config';

/** What the timeline needs to know about one box, read from the host's records. */
export interface TimelineBoxFact {
  id: string;
  name: string;
  /** The box's create-time branch and its host-sanctioned one, deduplicated. */
  branches: string[];
  /** Persisted runtime state (`running`, `paused`, ...); absent when unknown. */
  state?: string;
  agent?: string;
  /** `docker` when the record names none. */
  provider?: string;
  /** The subscription the agent runs on (`agent/account`), when the box has an agent. */
  account?: string;
  projectRoot: string;
  projectId: string;
  /**
   * The box repo's `origin`, when this hub can name it. The only workspace key
   * that survives a box with no checkout here (a cloud box, or one another
   * machine created), so the timeline joins on it before the folder.
   */
  originUrl?: string;
  /** The machine `projectRoot` is on — this hub's own machine for a local record. */
  host?: HostArg;
  /**
   * The box's repos, ONLY when it has two or more (multi-repo-plan §5). A git
   * row names one repo: `branches`, `originUrl` and `projectRoot` above are the
   * primary's, and a row about another repo uses that repo's (see
   * `narrowFactToRepo`).
   */
  repos?: TimelineRepoFact[];
  /** Set on a fact narrowed to a repo other than the primary: that repo's name. */
  repo?: string;
}

/** One repo of a box with several, as a timeline or activity row names it. */
export interface TimelineRepoFact {
  /** `.` for the repo at /workspace, else its folder: what `repo` on a git route takes. */
  name: string;
  containerPath: string;
  primary: boolean;
  /** Its host-sanctioned branch, else its create-time one. */
  branch: string;
  originUrl?: string;
  repoKey?: string;
  /** Its checkout on the machine that created the box. */
  hostRepo?: string;
}

export interface DiffStat {
  filesChanged: number;
  additions: number;
  deletions: number;
}

export type GhExec = (
  args: string[],
  /**
   * `repoUrl`: the repo the call acts for, as the hub recorded it. Picks that
   * owner's GitHub account when the hub has one (docs/hub-git-accounts-plan.md).
   */
  opts?: { cwd?: string; repoUrl?: string },
) => Promise<{ exitCode: number; stdout: string; stderr: string }>;

export interface BackendDeps {
  /**
   * How the manager's tmux commands are run. Present only so a test can drive
   * the start path without spawning anything: a guard regression in
   * `startManager` would otherwise launch a real coding agent on whoever's
   * machine is running the suite. Production leaves it unset and the relay uses
   * execa.
   */
  managerExec?: ManagerExec;
  /**
   * How a manager's pty host is spawned. Same reason as `managerExec`: a test
   * must be able to drive the start path without launching a real agent.
   * Production leaves it unset and the relay spawns `dist/pty-host.js`.
   */
  spawnPtyHost?: SpawnPtyHost;
  /**
   * Which carrier a start uses. Unset means `auto`: the pty host when this
   * install can run it, tmux otherwise.
   */
  managerCarrier?: ManagerCarrier;
  /**
   * Fire the hub's live-update fan-out (`/api/events` emits `change`). Called
   * after every mutation so an open UI refetches instead of waiting for its
   * 15s heartbeat.
   */
  notify(): void;
  /**
   * Ids of boxes that exist right now: this machine's local records UNION the
   * Store's registrations. Read to VALIDATE an assignment (`--tasks` on a box
   * that is not there), never to invalidate one — a box on another machine
   * reporting to the same store is absent from this listing and still alive.
   */
  liveBoxIds(): Promise<Set<string>>;
  /** The local create queue, for resolving a task's pending create job. */
  jobs(): Promise<QueueJob[]>;
  /**
   * The hub's own hostname and pid probe. A manager's pid is only probed when it
   * was reported from this host; tests pin both so the status matrix does not
   * depend on the machine running the suite.
   */
  hostname?: () => string;
  /** The hub's own machine id (`getMachineId()`); pinned by tests like `hostname`. */
  machineId?: () => string;
  isPidAlive?: (pid: number) => boolean;
  /** `ps -o lstart=` of a pid; faked in tests like the pid probe. */
  processStartTime?: (pid: number) => Promise<string | undefined>;
  /** Every box this hub has a record for. Absent: the timeline names no boxes. */
  boxFacts?(): Promise<TimelineBoxFact[]>;
  /**
   * One box's persisted record, without listing the fleet. `withState` also
   * reads its runtime state (a docker inspect, or a cloud box's last state).
   */
  boxFact?(id: string, opts?: { withState?: boolean }): Promise<TimelineBoxFact | undefined>;
  /** The branch a project's host checkout is on (a create's default base); undefined on any failure. */
  projectBranch?(projectId: string): Promise<string | undefined>;
  /**
   * A project's folder on this hub. The workspace join needs it whenever the
   * store is elsewhere: a project id is a hash of THIS machine's path, and a
   * control box has never seen it.
   */
  projectRoot?(projectId: string): Promise<string | undefined>;
  /** The organization and team a box belongs to; undefined when nothing says (the default). */
  boxTenant?(id: string): Promise<TenantScope | undefined>;
  /**
   * Whose box it is (its registration, else this machine's record); undefined
   * when nothing names an owner. A task goes only to a box of its assignee.
   */
  boxOwner?(id: string): Promise<string | undefined>;
  /** A create job in the store (a control box's jobs are not in the local queue); null when unknown. */
  storeCreateJob?(id: string): Promise<{ ownerUserId?: string } | null>;
  /** Display names by user id, for messages; absent on a hub without users. */
  userNames?(ids: string[]): Promise<Map<string, string>>;
  /** `git diff --shortstat` in a running box; null when the exec fails. */
  boxDiffStat?(box: TimelineBoxFact): Promise<DiffStat | null>;
  /**
   * A push's +/- lines measured INSIDE the box, for a hub with no checkout of
   * the repo to read them from. Undefined on any failure — a row with no diff.
   */
  boxPushStat?(boxId: string, opts?: { before?: string }): Promise<PushLineStat | undefined>;
  /** A ref's full commit inside the box (`HEAD`, or an abbreviated sha git printed). */
  boxRefTip?(boxId: string, ref: string): Promise<string | undefined>;
  /** Box ids with a pending host-action approval. */
  pendingApprovalBoxIds?(): string[];
  /** How the GitHub sync runs `gh`; tests fake it, production spawns the host's gh. */
  ghExec?: GhExec;
}

/**
 * The job facts reconciliation needs — every queue manifest, so a call that
 * reconciles several workspaces reads them ONCE and hands the same snapshot
 * down. No box inventory: a pointer is dropped by an explicit destroy or prune
 * (`boxGone`), never by absence from this hub's listing.
 */
export async function reconcileContext(deps: BackendDeps): Promise<ReconcileContext> {
  const jobs = await deps.jobs();
  return {
    jobs: jobs.map((j) => ({
      id: j.id,
      status: j.status,
      ...(j.boxId ? { boxId: j.boxId } : {}),
    })),
  };
}

/**
 * The machine this hub runs on: its id, labelled with its hostname. Records name
 * a machine by id; the hostname only matches one written before ids existed.
 */
export function hubMachine(deps: Pick<BackendDeps, 'hostname' | 'machineId'>): MachineRef {
  const id = (deps.machineId ?? tryGetMachineId)();
  return { ...(id ? { id } : {}), label: (deps.hostname ?? osHostname)() };
}
