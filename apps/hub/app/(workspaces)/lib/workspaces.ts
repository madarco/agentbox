// The workspace domain: workspaces and their tasks (managers are their own
// slice, `managers.ts`). Everything here reaches state through @agentbox/relay's
// workspace store; nothing here knows about providers, containers or git.
import { basename, isAbsolute } from 'node:path';
import { DEFAULT_TENANT_SCOPE, type TenantScope } from '@agentbox/core';
import {
  addTask,
  addWorkspace,
  assignTasks,
  detachBoxFromManagers,
  filterTasks,
  findManager,
  isControlBoxProcess,
  listWorkspaces,
  managerStatus,
  patchTask,
  readManagers,
  readReconciledTasks,
  readTasks,
  timelineSink,
  readWorkspace,
  removeTask,
  removeWorkspace,
  renameWorkspace,
  reorderTasks,
  setTaskDone,
  stampFields,
  taskSummaryForBox,
  toWorkspaceView,
  unassignTasks,
  workspaceProjectIds,
  type AddWorkspaceInput,
  type BoxTaskSummary,
  type ManagerProbe,
  type ReconcileContext,
  type TimelineEventInput,
  type TimelineNoteKind,
  type Workspace,
  type WorkTask,
} from '@agentbox/relay';
import { normalizeRepos, type MultiRepoStore } from '../../(projects)/lib/multi-repo-store';
import { inBackground } from '../../../lib/background';
import {
  hubMachine,
  reconcileContext as fleetContext,
  type BackendDeps,
} from '../../../lib/backend-deps';
import type {
  ActionResult,
  AddTaskInput,
  AssignTarget,
  TaskFilter,
  TaskResult,
  TasksResult,
  TimelineMeta,
  UpdateTaskInput,
  WorkspaceBackend,
  WorkspaceResult,
} from '../../../lib/boxes/backend-types';
import type { WorkspaceView } from '../../../lib/boxes/types';

/** A workspace scan as a client posts it: a container folder carries its repos. */
export type AddWorkspaceScanInput = Omit<AddWorkspaceInput, 'projects'> & {
  projects: (AddWorkspaceInput['projects'][number] & {
    repos?: { url: string; path?: string; primary?: boolean }[];
  })[];
};

function err(message: string): { ok: false; error: string } {
  return { ok: false, error: message };
}

function unknownWorkspace(id: string): { ok: false; error: string } {
  return err(`unknown workspace ${id}`);
}

export interface WorkspaceBackendOpts {
  /** Where a scanned container folder's multi-repo project is looked up or created. */
  multiRepoStore?: Pick<MultiRepoStore, 'link'>;
}

/**
 * Who made a change, for its timeline event: the stamp (human, manager) and the
 * signed-in person behind the request, the way a box carries `triggeredBy`.
 */
function metaFields(meta: TimelineMeta | undefined): ReturnType<typeof stampFields> & {
  actorUserId?: string;
} {
  return {
    ...stampFields(meta?.stamp),
    ...(meta?.actorUserId ? { actorUserId: meta.actorUserId } : {}),
  };
}

export function createWorkspaceBackend(
  deps: BackendDeps,
  opts: WorkspaceBackendOpts = {},
): WorkspaceBackend {
  const reconcileContext = (): Promise<ReconcileContext> => fleetContext(deps);

  /**
   * Each scanned container folder becomes its multi-repo project's entry, the
   * record found (or, the first time, created) by `(machine, folder)`. Without a
   * machine id, a store, or valid repos it stays a plain folder entry.
   */
  async function linkContainers(
    input: AddWorkspaceScanInput,
    tenant: TenantScope,
  ): Promise<AddWorkspaceInput> {
    const store = opts.multiRepoStore;
    const projects = await Promise.all(
      input.projects.map(async ({ repos, ...p }) => {
        if (!repos?.length || !store || !input.machineId) return p;
        const norm = normalizeRepos(repos);
        if (!norm.ok) return p;
        const name = p.name ?? basename(p.path);
        const { record, created } = await store.link({
          machineId: input.machineId,
          folder: p.path,
          label: input.host,
          tenant,
          make: () => ({ name, repos: norm.value }),
        });
        if (created) deps.notify();
        return { ...p, projectId: record.id };
      }),
    );
    return { ...input, projects };
  }
  const probe: ManagerProbe = {
    ...(deps.managerExec ? { exec: deps.managerExec } : {}),
    ...(deps.hostname ? { hostname: deps.hostname } : {}),
    ...(deps.machineId ? { machineId: deps.machineId } : {}),
    ...(deps.isPidAlive ? { isPidAlive: deps.isPidAlive } : {}),
    ...(deps.processStartTime ? { processStartTime: deps.processStartTime } : {}),
  };

  /** How many of a workspace's managers are running right now. */
  async function managerCounts(wsId: string): Promise<{ running: number; total: number }> {
    const managers = await readManagers(wsId);
    const statuses = await Promise.all(managers.map((m) => managerStatus(m, probe)));
    return { running: statuses.filter((s) => s === 'running').length, total: managers.length };
  }

  /**
   * A workspace's tasks with their assignments healed against reality. The
   * write-back is locked and change-gated inside the store — this is the poll
   * path, and racing a concurrent `addTask` would drop the new task.
   */
  async function tasksOf(wsId: string, ctx?: ReconcileContext): Promise<WorkTask[]> {
    return readReconciledTasks(wsId, ctx ?? (await reconcileContext()));
  }

  /** Workspace + the derived counts a list row shows. */
  async function viewOf(
    rec: Awaited<ReturnType<typeof readWorkspace>>,
    ctx?: ReconcileContext,
  ): Promise<WorkspaceView | null> {
    if (!rec) return null;
    const [tasks, managers] = await Promise.all([tasksOf(rec.id, ctx), managerCounts(rec.id)]);
    const base: Workspace = toWorkspaceView(rec, hubMachine(deps));
    return {
      ...base,
      taskCounts: {
        open: tasks.filter((t) => t.status !== 'done').length,
        done: tasks.filter((t) => t.status === 'done').length,
      },
      managers,
    };
  }

  /**
   * A task's manager must be one of its own workspace's: a manager from another
   * workspace would list tasks it can never see in its folder.
   */
  async function managerRefusal(wsId: string, managerId: string | null | undefined) {
    if (!managerId) return null;
    const rec = await findManager(managerId);
    if (!rec) return `unknown manager ${managerId}`;
    if (rec.workspaceId !== wsId) {
      return `manager ${managerId} belongs to workspace ${rec.workspaceId}, not ${wsId}`;
    }
    return null;
  }

  /**
   * Log a task event. Awaited before `notify()` so a client refetching on the
   * change event already sees it; best-effort inside the store, so a log failure
   * never fails the mutation that already happened.
   */
  async function record(wsId: string, input: TimelineEventInput): Promise<void> {
    await timelineSink().record(wsId, input);
  }

  /** The note a mutation carried, as its own event right after the mutation's. */
  async function recordNote(
    wsId: string,
    meta: TimelineMeta | undefined,
    taskIds: string[],
    kind: TimelineNoteKind = 'note',
  ): Promise<void> {
    if (!meta?.note) return;
    await record(wsId, {
      type: 'manager.note',
      ...metaFields(meta),
      text: meta.note,
      noteKind: kind,
      ...(taskIds.length ? { taskIds } : {}),
    });
  }

  async function taskBefore(wsId: string, taskId: string): Promise<WorkTask | undefined> {
    return (await readTasks(wsId).catch(() => [])).find((t) => t.id === taskId);
  }

  /** Unassign, log it, and fan out — shared by the route and by a box's destroy. */
  async function dropAssignment(
    wsId: string,
    ids: string[],
    meta?: TimelineMeta,
  ): Promise<WorkTask[]> {
    const tasks = await unassignTasks(wsId, ids);
    await record(wsId, {
      type: 'task.unassigned',
      ...metaFields(meta),
      taskIds: tasks.map((t) => t.id),
      ...(tasks.length === 1 ? { task: { id: tasks[0]!.id, title: tasks[0]!.title } } : {}),
    });
    deps.notify();
    return tasks;
  }

  /** Whose box (or create job) `target` is; undefined when nothing names an owner. */
  async function ownerOfTarget(target: AssignTarget): Promise<string | undefined> {
    if ('boxId' in target) return deps.boxOwner?.(target.boxId).catch(() => undefined);
    const job = (await deps.jobs()).find((j) => j.id === target.boxJobId);
    if (job?.createOpts.ownerUserId) return job.createOpts.ownerUserId;
    // A control box's create jobs live in the store, not the local queue.
    return (await deps.storeCreateJob?.(target.boxJobId).catch(() => null))?.ownerUserId;
  }

  /**
   * A task runs as its assignee, so it goes only to a box of theirs: a manager
   * dispatches its owner's tasks, never a teammate's. Tasks or boxes with no
   * person (a hub without users, rows older than owners) are not refused.
   */
  async function dispatchRefusal(
    target: AssignTarget,
    assignees: { id?: string; assigneeUserId?: string }[],
  ): Promise<string | null> {
    if (!assignees.some((t) => t.assigneeUserId)) return null;
    const owner = await ownerOfTarget(target);
    if (!owner) return null;
    const wrong = assignees.filter((t) => t.assigneeUserId && t.assigneeUserId !== owner);
    if (wrong.length === 0) return null;
    const names = await (deps.userNames?.([owner, wrong[0]!.assigneeUserId!]) ?? null)?.catch(
      () => null,
    );
    const name = (id: string) => names?.get(id) ?? id;
    const what = wrong.map((t) => t.id ?? 'the task').join(', ');
    return `${what} ${wrong.length === 1 ? 'is' : 'are'} on ${name(wrong[0]!.assigneeUserId!)}'s list, and this box is ${name(owner)}'s: a task goes only to a box of its assignee. Move the task to this box's owner first, or create a box for its assignee`;
  }

  /**
   * A box id must exist; a job id must be a create job that has not failed.
   *
   * On a CONTROL BOX an id this hub has never seen is not proof of a typo: a
   * box this machine's hub built beside a control box is built by the PC's own
   * hub and only its assignment travels here, so refusing what we cannot see would make the one
   * topology the store exists for impossible. Same call the reconcile makes —
   * an unknown box is not "gone" — so the two agree. A plain local hub owns
   * every box it is asked about and keeps the check.
   */
  async function validateTarget(target: AssignTarget): Promise<string | null> {
    const elsewhere = isControlBoxProcess();
    if ('boxId' in target) {
      const live = await deps.liveBoxIds();
      if (live.has(target.boxId) || elsewhere) return null;
      return `unknown box ${target.boxId}`;
    }
    const job = (await deps.jobs()).find((j) => j.id === target.boxJobId);
    if (!job) {
      if (elsewhere) return null;
      const stored = await deps.storeCreateJob?.(target.boxJobId).catch(() => null);
      return stored ? null : `unknown job ${target.boxJobId}`;
    }
    if (job.kind === 'prepare') return `job ${target.boxJobId} is an image bake, not a box create`;
    return null;
  }

  return {
    async listWorkspaces(): Promise<WorkspaceView[]> {
      const recs = await listWorkspaces();
      if (recs.length === 0) return [];
      const ctx = await reconcileContext();
      const views = await Promise.all(recs.map((r) => viewOf(r, ctx)));
      return views.filter((v): v is WorkspaceView => v !== null);
    },

    async getWorkspace(id: string): Promise<WorkspaceView | null> {
      return viewOf(await readWorkspace(id));
    },

    /**
     * The folders are on the CLIENT's machine, not necessarily this hub's: the
     * scan runs there and arrives as facts. Nothing here stats a path — a
     * control box holds no checkout of the repos it owns boxes for.
     */
    async addWorkspace(
      input: AddWorkspaceScanInput,
      tenant: TenantScope = DEFAULT_TENANT_SCOPE,
    ): Promise<WorkspaceResult> {
      if (!isAbsolute(input.root)) return err('an absolute path is required');
      const bad = input.projects.find((p) => !isAbsolute(p.path));
      if (bad) return err(`project paths must be absolute: ${bad.path}`);
      try {
        const rec = await addWorkspace(await linkContainers(input, tenant));
        deps.notify();
        const view = await viewOf(rec);
        return view ? { ok: true, workspace: view } : err('workspace was not written');
      } catch (e) {
        return err(e instanceof Error ? e.message : String(e));
      }
    },

    async renameWorkspace(id: string, name: string): Promise<WorkspaceResult> {
      const rec = await renameWorkspace(id, name);
      if (!rec) return unknownWorkspace(id);
      deps.notify();
      const view = await viewOf(rec);
      return view ? { ok: true, workspace: view } : unknownWorkspace(id);
    },

    async removeWorkspace(id: string, opts: { force?: boolean } = {}): Promise<ActionResult> {
      const rec = await readWorkspace(id);
      if (!rec) return unknownWorkspace(id);
      // A live manager is a running process in that folder: unregistering under
      // it would drop the only record pointing at that session and its boxes.
      if (!opts.force && (await managerCounts(id)).running > 0) {
        return err(
          'a manager of this workspace is running; stop it before removing the workspace (or force it)',
        );
      }
      await removeWorkspace(id);
      deps.notify();
      return { ok: true };
    },

    async listTasks(wsId: string, filter?: TaskFilter): Promise<WorkTask[] | null> {
      if (!(await readWorkspace(wsId))) return null;
      return filterTasks(await tasksOf(wsId), filter);
    },

    async listAllTasks(filter?: TaskFilter & { workspaceId?: string }): Promise<WorkTask[]> {
      const recs = await listWorkspaces();
      const wanted = filter?.workspaceId ? recs.filter((r) => r.id === filter.workspaceId) : recs;
      if (wanted.length === 0) return [];
      const ctx = await reconcileContext();
      const lists = await Promise.all(
        wanted.map(async (r) => filterTasks(await tasksOf(r.id, ctx), filter)),
      );
      return lists.flat();
    },

    async getTask(wsId: string, taskId: string): Promise<WorkTask | null> {
      return (await tasksOf(wsId)).find((t) => t.id === taskId) ?? null;
    },

    async addTask(wsId: string, input: AddTaskInput, meta?: TimelineMeta): Promise<TaskResult> {
      if (!(await readWorkspace(wsId))) return unknownWorkspace(wsId);
      const wrongManager = await managerRefusal(wsId, input.managerId);
      if (wrongManager) return { ok: false, error: wrongManager, invalid: true };
      if (input.boxId || input.boxJobId) {
        const target = input.boxId ? { boxId: input.boxId } : { boxJobId: input.boxJobId! };
        const bad = await validateTarget(target);
        if (bad) return err(bad);
        const wrong = await dispatchRefusal(target, [
          input.assigneeUserId ? { assigneeUserId: input.assigneeUserId } : {},
        ]);
        if (wrong) return err(wrong);
      }
      try {
        const task = await addTask(wsId, input);
        await record(wsId, {
          type: 'task.created',
          ...metaFields(meta),
          ...(!meta?.stamp?.managerId && task.managerId ? { managerId: task.managerId } : {}),
          task: { id: task.id, title: task.title, to: task.status },
          taskIds: [task.id],
          ...(task.projectId ? { projectId: task.projectId } : {}),
          ...(task.boxId ? { boxId: task.boxId } : {}),
        });
        await recordNote(wsId, meta, [task.id]);
        deps.notify();
        return { ok: true, task };
      } catch (e) {
        return err(e instanceof Error ? e.message : String(e));
      }
    },

    async updateTask(
      wsId: string,
      taskId: string,
      patch: UpdateTaskInput,
      meta?: TimelineMeta,
    ): Promise<TaskResult> {
      if (!(await readWorkspace(wsId))) return unknownWorkspace(wsId);
      const wrongManager = await managerRefusal(wsId, patch.managerId);
      if (wrongManager) return { ok: false, error: wrongManager, invalid: true };
      try {
        const prev = await taskBefore(wsId, taskId);
        // A task already in a box stays its box owner's: move it out first.
        if (prev && patch.assigneeUserId && (prev.boxId || prev.boxJobId)) {
          const wrong = await dispatchRefusal(
            prev.boxId ? { boxId: prev.boxId } : { boxJobId: prev.boxJobId! },
            [{ id: prev.id, assigneeUserId: patch.assigneeUserId }],
          );
          if (wrong) return err(wrong);
        }
        const task = await patchTask(wsId, taskId, patch);
        if (!task) return err(`unknown task ${taskId}`);
        if (prev && prev.status !== task.status) {
          await record(wsId, {
            type: 'task.status',
            ...metaFields(meta),
            task: { id: task.id, title: task.title, from: prev.status, to: task.status },
            taskIds: [task.id],
            ...(task.boxId ? { boxId: task.boxId } : {}),
          });
        }
        await recordNote(wsId, meta, [task.id]);
        deps.notify();
        return { ok: true, task };
      } catch (e) {
        return err(e instanceof Error ? e.message : String(e));
      }
    },

    async completeTask(wsId: string, taskId: string, meta?: TimelineMeta): Promise<TaskResult> {
      if (!(await readWorkspace(wsId))) return unknownWorkspace(wsId);
      const prev = await taskBefore(wsId, taskId);
      const task = await setTaskDone(wsId, taskId);
      if (!task) return err(`unknown task ${taskId}`);
      if (prev && prev.status !== 'done') {
        await record(wsId, {
          type: 'task.status',
          ...metaFields(meta),
          task: { id: task.id, title: task.title, from: prev.status, to: 'done' },
          taskIds: [task.id],
          ...(task.boxId ? { boxId: task.boxId } : {}),
        });
      }
      deps.notify();
      return { ok: true, task };
    },

    async removeTask(wsId: string, taskId: string, meta?: TimelineMeta): Promise<ActionResult> {
      if (!(await readWorkspace(wsId))) return unknownWorkspace(wsId);
      const prev = await taskBefore(wsId, taskId);
      if (!(await removeTask(wsId, taskId))) return err(`unknown task ${taskId}`);
      await record(wsId, {
        type: 'task.removed',
        ...metaFields(meta),
        task: { id: taskId, title: prev?.title ?? taskId, ...(prev ? { from: prev.status } : {}) },
        taskIds: [taskId],
      });
      deps.notify();
      return { ok: true };
    },

    async assignTasks(
      wsId: string,
      ids: string[],
      target: AssignTarget,
      meta?: TimelineMeta,
    ): Promise<TasksResult> {
      if (!(await readWorkspace(wsId))) return unknownWorkspace(wsId);
      const bad = await validateTarget(target);
      if (bad) return err(bad);
      const wanted = new Set(ids);
      const wrong = await dispatchRefusal(
        target,
        (await readTasks(wsId)).filter((t) => wanted.has(t.id)),
      );
      if (wrong) return err(wrong);
      try {
        const tasks = await assignTasks(wsId, ids, target);
        deps.notify();
        // Naming the box probes its state, so the event is written after the answer.
        inBackground(async () => {
          const box =
            'boxId' in target && deps.boxFact
              ? await deps.boxFact(target.boxId, { withState: true }).catch(() => undefined)
              : undefined;
          await record(wsId, {
            type: 'task.assigned',
            ...metaFields(meta),
            taskIds: tasks.map((t) => t.id),
            ...(tasks.length === 1 ? { task: { id: tasks[0]!.id, title: tasks[0]!.title } } : {}),
            ...('boxId' in target ? { boxId: target.boxId } : {}),
            ...(box ? { boxName: box.name } : {}),
            ...(box?.agent ? { agent: box.agent } : {}),
            ...(box?.branches[0] ? { branch: box.branches[0] } : {}),
            // "Gave more work to a running box" rather than "planned into a new one".
            boxRunning: box?.state === 'running',
          });
          await recordNote(wsId, meta, ids);
          deps.notify();
        });
        return { ok: true, tasks };
      } catch (e) {
        return err(e instanceof Error ? e.message : String(e));
      }
    },

    async unassignTasks(wsId: string, ids: string[], meta?: TimelineMeta): Promise<TasksResult> {
      if (!(await readWorkspace(wsId))) return unknownWorkspace(wsId);
      try {
        return { ok: true, tasks: await dropAssignment(wsId, ids, meta) };
      } catch (e) {
        return err(e instanceof Error ? e.message : String(e));
      }
    },

    /**
     * The box is gone: its tasks go back to the backlog and no manager still
     * claims it. Reconciliation cannot do this from a box listing any more — a
     * box absent from THIS hub's inventory may simply live on another machine —
     * so destroy and prune, the two events that KNOW, say it explicitly.
     */
    async boxGone(boxId: string): Promise<void> {
      for (const ws of await listWorkspaces()) {
        const ids = (await readTasks(ws.id).catch(() => []))
          .filter((t) => t.boxId === boxId)
          .map((t) => t.id);
        if (ids.length) await dropAssignment(ws.id, ids);
        await detachBoxFromManagers(ws.id, boxId).catch(() => {});
      }
    },

    async reorderTasks(wsId: string, ids: string[], meta?: TimelineMeta): Promise<TasksResult> {
      if (!(await readWorkspace(wsId))) return unknownWorkspace(wsId);
      try {
        const tasks = await reorderTasks(wsId, ids);
        // An order change alone is not news; the reason for it is.
        await recordNote(wsId, meta, ids, 'replan');
        deps.notify();
        return { ok: true, tasks };
      } catch (e) {
        return err(e instanceof Error ? e.message : String(e));
      }
    },

    // ── hooks getData() calls, so the dashboard read stays in one place ──

    async workspaceIdByProject(): Promise<Map<string, string>> {
      const out = new Map<string, string>();
      const host = hubMachine(deps);
      for (const ws of await listWorkspaces()) {
        for (const pid of workspaceProjectIds(ws, host)) out.set(pid, ws.id);
      }
      return out;
    },

    async taskSummaries(): Promise<{
      byBox: Map<string, BoxTaskSummary>;
      byJob: Map<string, BoxTaskSummary>;
    }> {
      const byBox = new Map<string, BoxTaskSummary>();
      const byJob = new Map<string, BoxTaskSummary>();
      const recs = await listWorkspaces();
      if (recs.length === 0) return { byBox, byJob };
      const ctx = await reconcileContext();
      for (const ws of recs) {
        const tasks = await tasksOf(ws.id, ctx);
        for (const boxId of new Set(
          tasks.map((t) => t.boxId).filter((b): b is string => Boolean(b)),
        )) {
          const summary = taskSummaryForBox(tasks, { boxId });
          if (summary) byBox.set(boxId, summary);
        }
        for (const jobId of new Set(
          tasks.map((t) => t.boxJobId).filter((b): b is string => Boolean(b)),
        )) {
          const summary = taskSummaryForBox(tasks, { boxJobId: jobId });
          if (summary) byJob.set(jobId, summary);
        }
      }
      return { byBox, byJob };
    },
  };
}
