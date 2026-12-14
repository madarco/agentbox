// The workspaces domain's backend surface: workspaces, tasks, the timeline and
// manager sessions. `HubBackend` (lib/boxes/backend-types.ts) extends these, so
// callers still see one object.
import type { TenantScope } from '@agentbox/core';
import type { ActionResult } from '@/lib/boxes/backend-types';
import type { ManagerView, WorkspaceView } from '@/lib/boxes/types';
import type {
  AddWorkspaceInput,
  BoxTaskSummary,
  HostSession,
  ManagerBoxTarget,
  ManagerHeartbeat,
  ManagerRegistration,
  ManagerStatus,
  TimelineEvent,
  TimelineEventInput,
  TimelineEventType,
  TimelineNoteKind,
  TimelinePr,
  TimelineStamp,
  WorkspaceProjectInput,
  WorkTask,
  WorkTaskExternalRef,
  WorkTaskStatus,
} from '@agentbox/relay';

/**
 * A host agent session as the CLI names it (`X-AgentBox-Session`), plus the turn
 * that caller read from its own transcript (`X-AgentBox-Session-Turn`).
 *
 * The turn is client-asserted and only usable for a manager whose transcript is
 * NOT on this hub: where the hub can read it, it does, and ignores this.
 */
export interface TimelineSessionRef {
  agent: string;
  sessionId: string;
  turn?: number;
  prompt?: string;
}

/** Who made a mutation (for the timeline), and the note explaining it, if any. */
export interface TimelineMeta {
  stamp?: TimelineStamp;
  /**
   * The caller's `X-AgentBox-Session`, not yet resolved: set instead of `stamp`
   * when the route does not know the workspace, which the backend resolves it in.
   */
  session?: TimelineSessionRef;
  note?: string;
  /** The signed-in person who made the request, as the gate stamped it. */
  actorUserId?: string;
}

/**
 * Where a row sits when the timeline is drawn as a branch graph. Added at read
 * time over the whole log, so a lane keeps its id and fork on every page.
 */
export interface TimelineLane {
  /** `trunk`, `box:<boxId>`, or `branch:<head>` for a pull request no box is known to own. */
  id: string;
  kind: 'trunk' | 'box' | 'branch';
  /** On the lane's oldest row: the lane it forked from. */
  from?: string;
  /** `pr.merged`: the lane it merged into. The row itself stays on its own lane. */
  into?: string;
  /** The lane's branch, on its first row and on every row where it changes. */
  branch?: string;
  /** On the lane's newest item and on its live rows: the lane goes on past that row. */
  open?: boolean;
}

/** A timeline row: an event, or a `plan` that several `task.created` events collapsed into. */
export interface TimelineItem extends Omit<TimelineEvent, 'type'> {
  type: TimelineEventType | 'plan';
  /** `plan`: how many tasks it created. */
  count?: number;
  /** `pr.merged`: a message about this PR was sent to the manager before it merged. */
  approvedByYou?: boolean;
  /** `actorUserId`'s name; added at read time where the hub knows the person. */
  author?: { id: string; name: string };
  /** The branch on the web (`…/tree/<branch>`); added at read time, only when its GitHub repo is known. */
  branchUrl?: string;
  lane?: TimelineLane;
}

/** A row that is true now, built at read time and never stored. */
export interface TimelineLiveItem {
  id: string;
  type: 'task.in_progress' | 'pr.ready';
  at: string;
  boxId?: string;
  boxName?: string;
  agent?: string;
  branch?: string;
  /** As on {@link TimelineItem}. */
  branchUrl?: string;
  managerId?: string;
  task?: { id: string; title: string };
  taskIds?: string[];
  /** `task.in_progress` on a running box: its uncommitted diff. */
  filesChanged?: number;
  additions?: number;
  deletions?: number;
  pr?: TimelinePr;
  /** `pr.ready`: waiting for someone to approve the merge. */
  awaiting?: boolean;
  /** `pr.ready`: a message about it was already sent to the manager. */
  approved?: boolean;
  /** As on {@link TimelineItem}; always `open`. */
  lane?: TimelineLane;
}

export interface TimelineSummary {
  since: string;
  merged: number;
  additions: number;
  deletions: number;
  tasksDone: number;
  /** Ready PRs nobody approved yet, plus pending approvals on the workspace's boxes. */
  awaiting: number;
}

export interface TimelineResponse {
  items: TimelineItem[];
  live: TimelineLiveItem[];
  summary?: TimelineSummary;
  github: 'ok' | 'syncing' | 'unavailable';
}

export interface TimelineQuery {
  before?: string;
  since?: string;
  limit?: number;
  /** `false`: report the GitHub sync's last status without starting one (a frequent, cheap read). */
  sync?: boolean;
  /**
   * Only one manager session's rows: the ones it stamped, and the ones on a box it owns.
   * An id no manager in the workspace has yields an empty timeline, not an error.
   */
  managerId?: string;
}

export type ManagerNoteResult = { ok: true; event: TimelineEvent } | { ok: false; error: string };

/** How a message reached the manager: its hub tmux session, its terminal's pane, or a resume. */
export type ManagerMessageDelivery = 'session' | 'pane' | 'resumed';

export type ManagerMessageResult =
  | {
      ok: true;
      delivered: ManagerMessageDelivery;
      manager: ManagerView;
      event: TimelineEvent | null;
    }
  | {
      ok: false;
      error: string;
      code?: 'manager_unreachable';
      /** The machine the manager runs on: where the client retries. */
      details?: { host: string; machineId?: string };
    };

/**
 * A manager op refused because this hub is not the machine the manager runs on.
 * `details.host` is where it does run — its own hostname, for a client whose
 * local hub holds the process while a control box holds the record.
 */
export interface ManagerWrongHost {
  ok: false;
  error: string;
  code: 'wrong_host';
  details: { host: string; machineId?: string; hosts?: string[]; machineIds?: (string | null)[] };
}

/** The timeline domain slice (`timeline.ts`). */
/**
 * The result of appending one forwarded event: the event when it landed, nothing
 * when its `key` was already in the log (a retried report lands once).
 */
export type TimelineRecordResult =
  | { ok: true; event?: TimelineEvent }
  | { ok: false; error: string };

export interface TimelineBackend {
  /** `null` = unknown workspace. */
  getTimeline(wsId: string, q?: TimelineQuery): Promise<TimelineResponse | null>;
  /**
   * Append one event a hub that does NOT hold the store produced (a PC's docker
   * box, its queue worker). `null` = unknown workspace. The caller is
   * authenticated by the same `/api/v1` Bearer as every other route.
   */
  recordTimelineEvent(
    wsId: string,
    input: TimelineEventInput,
  ): Promise<TimelineRecordResult | null>;
  /**
   * Title and line counts of every PR any workspace timeline has seen, keyed
   * `owner/name#number` lowercased. The activity ledger keeps only a PR's repo and number,
   * so the usage page's "Recently merged" names a PR from here.
   */
  prDetails(): Promise<Map<string, PrDetail>>;
}

export interface PrDetail {
  title: string;
  additions?: number;
  deletions?: number;
}

export type WorkspaceResult = { ok: true; workspace: WorkspaceView } | { ok: false; error: string };
/** `invalid`: the request itself is wrong (400), not the resource's state (409). */
export type TaskResult =
  | { ok: true; task: WorkTask }
  | { ok: false; error: string; invalid?: true };
export type TasksResult = { ok: true; tasks: WorkTask[] } | { ok: false; error: string };
export type ManagerResult =
  | {
      ok: true;
      manager: ManagerView;
      /** Said with a stop that left the agent's session running (Claude's background daemon). */
      notice?: string;
    }
  | { ok: false; error: string }
  | ManagerWrongHost;
export type DetectManagerResult =
  | { ok: true; manager: ManagerView; workspace: WorkspaceView; created: boolean }
  | { ok: false; error: string; invalid?: true };

/** What `listResumableHostSessions` answers: the picker's rows, plus whether this agent has any. */
export interface ManagerSessionsResult {
  agent: string;
  /** False when this agent's on-disk session format is not one we can resume. */
  supported: boolean;
  sessions: HostSession[];
}

/**
 * The sessions listing, or a refusal — an agent's sessions are files in the
 * folder, so only the machine that has the folder can list them.
 */
export type ManagerSessionsAnswer =
  | { ok: true; sessions: ManagerSessionsResult }
  | { ok: false; error: string }
  | ManagerWrongHost;

export interface TaskFilter {
  projectId?: string;
  boxId?: string;
  status?: WorkTaskStatus;
  managerId?: string;
  assigneeUserId?: string;
}

export interface AddTaskInput {
  title: string;
  description?: string;
  projectId?: string;
  dependsOn?: string[];
  createdBy?: WorkTask['createdBy'];
  externalRef?: WorkTaskExternalRef;
  boxId?: string;
  boxJobId?: string;
  managerId?: string;
  assigneeUserId?: string;
  authorUserId?: string;
}

export interface UpdateTaskInput {
  title?: string;
  description?: string;
  status?: WorkTaskStatus;
  /** `null` clears the project scope; `undefined` leaves it as it was. */
  projectId?: string | null;
  dependsOn?: string[];
  externalRef?: WorkTaskExternalRef;
  /** `null` clears the manager; `undefined` leaves it as it was. */
  managerId?: string | null;
  /** `null` clears the assignee; `undefined` leaves it as it was. */
  assigneeUserId?: string | null;
}

/** A box that exists, or the create job that will become one. */
export type AssignTarget = { boxId: string } | { boxJobId: string };

export interface StartManagerInput {
  /** An agent the hub's registry knows. There is no free-form command: the
   *  manager runs on the HUB'S machine, not inside a box. */
  agent: string;
  /** Resume this session. One an existing manager already holds resumes THAT manager. */
  sessionId?: string;
  /** With a `sessionId` whose hub-run manager is running: restart it instead of refusing. */
  restart?: boolean;
  /** The caller; stamped as the owner of a manager this start creates. */
  ownerUserId?: string;
}

/** What the CLI sends from inside a host agent session. */
export interface DetectManagerInput {
  /** The caller; stamped as the owner of a record this detect creates. */
  ownerUserId?: string;
  agent: string;
  sessionId: string;
  /** Absolute folder the session runs in, on the caller's machine. */
  cwd: string;
  pid?: number;
  /** Hostname of the caller's machine: its label. */
  host?: string;
  /** `getMachineId()` of the caller's machine; absent from a client that predates machine ids. */
  machineId?: string;
  /** `$AGENTBOX_MANAGER`: set inside a hub-run manager's own session. */
  managerId?: string;
  /** `$TMUX_PANE` of the session's terminal, so a message can be typed into it. */
  tmuxPane?: string;
  /**
   * The AgentBox tmux session (`agentbox-manager-*`) the caller runs in. The hub
   * checks it exists here and starts in `cwd`, then records the manager as run
   * from it.
   */
  tmuxSession?: string;
  /**
   * `$AGENTBOX_MANAGER_RUN`: the run id the caller's pty host minted. It is what
   * makes `managerId` believable for a pty manager — the env var alone is not,
   * since Claude's daemon leaks it into unrelated sessions.
   */
  runId?: string;
  /** A box (or create job) this session just made, attached in the same call. */
  boxId?: string;
  boxJobId?: string;
  /**
   * The caller's scan of `cwd`, used only when no workspace contains it and one
   * is created here. The folders are on the caller's machine, so the hub cannot
   * scan them itself.
   */
  projects?: WorkspaceProjectInput[];
  /** The caller's `$HOME`: the folder rules refuse a workspace at (or above) it. */
  home?: string;
}

export interface ManagerFilter {
  workspaceId?: string;
  status?: ManagerStatus;
}

/**
 * The manager domain slice (`managers.ts`): host agent sessions
 * that orchestrate boxes, many per workspace.
 */
export interface ManagerBackend {
  /** Register (or refresh) the session a CLI call came from, creating its workspace if none contains it. */
  detectManager(input: DetectManagerInput): Promise<DetectManagerResult>;
  /** Keep a hub-run session alive with no client attached, or stop doing so. */
  pinManager(id: string, pinned: boolean): Promise<ManagerResult>;
  listManagers(filter?: ManagerFilter): Promise<ManagerView[]>;
  getManager(id: string): Promise<ManagerView | null>;
  /** `null` = unknown workspace. */
  listWorkspaceManagers(wsId: string): Promise<ManagerView[] | null>;
  startManager(wsId: string, input: StartManagerInput, meta?: TimelineMeta): Promise<ManagerResult>;
  /**
   * Record a manager session another machine opened in tmux (its hub started the
   * process; this hub owns the workspace). One of the only two manager writes a
   * control box takes from another host — the other is `reportManager`.
   */
  registerManager(
    wsId: string,
    input: ManagerRegistration,
    meta?: TimelineMeta,
  ): Promise<ManagerResult>;
  /** Store what the machine a manager runs on reports about it. */
  reportManager(id: string, beat: ManagerHeartbeat): Promise<ManagerResult>;
  resumeManager(id: string, meta?: TimelineMeta): Promise<ManagerResult>;
  stopManager(id: string, meta?: TimelineMeta): Promise<ManagerResult>;
  /**
   * Open a claude manager's detached Claude background session in a hub tmux
   * session (`claude attach`). The record's kind and session are unchanged.
   */
  attachManager(id: string): Promise<ManagerResult>;
  /**
   * The timeline stamp for a session (the CLI's `X-AgentBox-Session`) or a
   * manager id: its manager, turn and that turn's prompt. With `wsId`, only a
   * manager of that workspace. Never writes.
   */
  timelineStamp(
    ref: TimelineSessionRef | { managerId: string },
    wsId?: string,
  ): Promise<TimelineStamp | undefined>;
  /**
   * Record a manager note, stamped with the manager's current turn — read from
   * the transcript here, or asserted by `meta` when the caller is that manager
   * on the machine that can read it.
   */
  addManagerNote(
    id: string,
    input: { text: string; kind?: TimelineNoteKind },
    meta?: TimelineMeta,
  ): Promise<ManagerNoteResult>;
  /** Type a message into the manager's session (resuming a stopped one with it). */
  sendManagerMessage(
    id: string,
    input: { text: string; prNumber?: number; repo?: string },
    meta?: TimelineMeta,
  ): Promise<ManagerMessageResult>;
  /** Forget a manager record. Refused while it runs, unless `force`. */
  removeManager(id: string, opts?: { force?: boolean }): Promise<ActionResult>;
  /**
   * Report every manager THIS machine runs to the hub that holds its record, so
   * a control box can show a live status for a session it cannot probe. A no-op
   * (0) when the records are on this disk. Driven by the hub daemon's heartbeat
   * loop and after every manager mutation.
   */
  reportManagers(): Promise<number>;
  listManagerSessions(wsId: string, agent?: string): Promise<ManagerSessionsAnswer | null>;
  /**
   * Record that a manager's create produced this box, or the job building one.
   * Best-effort from `create()`, and from the `attach-box` route the hub that
   * built the box posts when the record lives on another hub.
   */
  attachManagerBox(managerId: string, target: ManagerBoxTarget): Promise<ActionResult>;
  /** boxId | create-job id -> managerId, for `Box.managerId` in getData(). */
  managerByBox(): Promise<Map<string, string>>;
}

/**
 * The workspace domain slice (`workspaces.ts`). Split out of the
 * monolithic backend so new domains land in their own file; `HubBackend`
 * extends it, so callers still see one object.
 */
export interface WorkspaceBackend {
  listWorkspaces(): Promise<WorkspaceView[]>;
  getWorkspace(id: string): Promise<WorkspaceView | null>;
  /**
   * Register (or refresh) a workspace from a scan the CLIENT ran: the folders
   * are on `input.host`, which need not be this hub's machine. Idempotent.
   */
  /**
   * A project carrying `repos` is a container folder: it is linked to its
   * multi-repo project (created on first use, in `tenant`) and listed under its id.
   */
  addWorkspace(
    input: Omit<AddWorkspaceInput, 'projects'> & {
      projects: (AddWorkspaceInput['projects'][number] & {
        repos?: { url: string; path?: string; primary?: boolean }[];
      })[];
    },
    tenant?: TenantScope,
  ): Promise<WorkspaceResult>;
  renameWorkspace(id: string, name: string): Promise<WorkspaceResult>;
  /** Unregister. The folder, its projects and their boxes are untouched. Refused while a manager runs, unless `force`. */
  removeWorkspace(id: string, opts?: { force?: boolean }): Promise<ActionResult>;

  /** `null` = unknown workspace (so a route can answer 404 rather than an empty list). */
  listTasks(wsId: string, filter?: TaskFilter): Promise<WorkTask[] | null>;
  listAllTasks(filter?: TaskFilter & { workspaceId?: string }): Promise<WorkTask[]>;
  getTask(wsId: string, taskId: string): Promise<WorkTask | null>;
  addTask(wsId: string, input: AddTaskInput, meta?: TimelineMeta): Promise<TaskResult>;
  updateTask(
    wsId: string,
    taskId: string,
    patch: UpdateTaskInput,
    meta?: TimelineMeta,
  ): Promise<TaskResult>;
  completeTask(wsId: string, taskId: string, meta?: TimelineMeta): Promise<TaskResult>;
  removeTask(wsId: string, taskId: string, meta?: TimelineMeta): Promise<ActionResult>;
  assignTasks(
    wsId: string,
    ids: string[],
    target: AssignTarget,
    meta?: TimelineMeta,
  ): Promise<TasksResult>;
  unassignTasks(wsId: string, ids: string[], meta?: TimelineMeta): Promise<TasksResult>;
  /**
   * The box is gone (destroyed, or pruned): every task on it goes back to the
   * backlog and every manager drops it.
   */
  boxGone(boxId: string): Promise<void>;
  /** `ids` must be an exact permutation of the workspace's tasks. */
  reorderTasks(wsId: string, ids: string[], meta?: TimelineMeta): Promise<TasksResult>;

  /** projectId -> workspaceId, for `Project.workspaceId` in getData(). */
  workspaceIdByProject(): Promise<Map<string, string>>;
  /** Task roll-ups for `Box.tasks`, keyed by box id and by pending create-job id. */
  taskSummaries(): Promise<{
    byBox: Map<string, BoxTaskSummary>;
    byJob: Map<string, BoxTaskSummary>;
  }>;
}
