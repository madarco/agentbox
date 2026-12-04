// The workspaces, tasks, timeline and managers procedures. Served at
// /api/v1/{workspaces,managers,tasks}/* (app/(workspaces)/api/v1) and
// /api/rpc/{workspaces,managers,tasks}/*.
//
// The store is files under ~/.agentbox (workspaces, tasks.json, managers.json,
// timeline.jsonl): machine state, hub-wide, so nothing here reads the tenant.
import { apiError, MANAGER_AGENT_NAMES, setManagerAgents } from '@agentbox/hub-api';
import { SESSION_HEADER, SESSION_TURN_HEADER, timelineMeta } from '@/lib/timeline-actor';
import type { HubBackend, TaskFilter } from '@/lib/boxes/backend-types';
import { redactWorkspaceForRole, redactWorkspacesForRole } from '@/lib/box-redaction';
import { DEVICE_ID_HEADER } from '@/lib/peer';
import { hub, type HubRpcContext } from '@/lib/orpc';
import { withOwnerViews } from '../../(boxes)/lib/box-owner';
import { isRoleHigherOrEqual } from '@/lib/permissions';
import {
  assigneeForNewTask,
  resolveAssignee,
  withAuthors,
  withPeople,
  withPeopleOne,
} from './task-people';
import { taskAssigned } from './task-notify';
import { MANAGER_CARRIER_MISSING, PTY_CARRIER_MISSING, TMUX_MISSING } from './errors';

// The live registry when this hub has one (plugin agents included), minus the
// service agents, which have no session to attach to. Whether an agent is
// INSTALLED is not asked here: this hub need not be the machine that runs the
// session, and the backend asks it where it is true.
setManagerAgents(() => {
  const sys = globalThis.__AGENTBOX_HUB_SYSTEM;
  return sys
    ? sys
        .agents()
        .filter((a) => a.surface !== 'service')
        .map((a) => a.id)
    : MANAGER_AGENT_NAMES;
});

const UNAVAILABLE = 'hub backend unavailable (run the hub server)';

const backendOrNull = (): HubBackend | null => globalThis.__AGENTBOX_HUB_BACKEND ?? null;

/** Writes need the in-process host backend; the hosted path has none. */
const withBackend = hub.middleware(async ({ next }) => {
  const backend = backendOrNull();
  if (!backend) throw apiError('backend_unavailable', UNAVAILABLE);
  return next({ context: { backend } });
});

type RawInput = { params?: Record<string, unknown> } | undefined;

/**
 * Reads answer 404 for the thing they name when there is no backend, as the
 * hand-written routes did. The middleware sees the raw input (validation runs
 * after it), so the param is read defensively.
 */
function backendOr404(what: 'workspace' | 'task' | 'manager') {
  return hub.middleware(async ({ next }, input: unknown) => {
    const backend = backendOrNull();
    if (!backend) {
      const params = (input as RawInput)?.params ?? {};
      const id = what === 'task' ? params.taskId : params.id;
      throw apiError('not_found', `unknown ${what} ${String(id ?? '')}`);
    }
    return next({ context: { backend } });
  });
}

/** After the backend gate, before input validation: where `readJson` answered. */
const jsonBody = hub.middleware(async ({ context, next }) => {
  if (context.invalidJsonBody) {
    throw apiError('invalid_request', 'body is not valid JSON');
  }
  return next();
});

/**
 * A backend refusal. Genuine missing-resource errors are 404, everything else a
 * 409, matched as narrowly as `failFromAction` in lib/envelope.ts.
 */
function actionError(error: string, details?: unknown) {
  const notFound =
    /\b(not found|no such|does not exist)\b/i.test(error) ||
    /\bunknown (project|box|workspace|task|job|manager)\b/i.test(error) ||
    /no pending approval/i.test(error);
  return apiError(notFound ? 'not_found' : 'conflict', error, details);
}

/** A manager op's refusal: `wrong_host` keeps `details.host` so the client can retry there. */
function managerError(res: { error: string; code?: string; details?: unknown }) {
  if (res.code === 'wrong_host') return apiError('wrong_host', res.error, res.details);
  if (res.code === 'manager_unreachable') {
    return apiError('manager_unreachable', res.error, res.details);
  }
  return actionError(res.error);
}

/** A host that cannot run a manager session at all: an environment gap, not a bad request. */
function carrierError(res: { error: string; code?: string; details?: unknown }) {
  if (
    res.error === TMUX_MISSING ||
    res.error === MANAGER_CARRIER_MISSING ||
    res.error === PTY_CARRIER_MISSING
  ) {
    return apiError('backend_unavailable', res.error);
  }
  return managerError(res);
}

const isForce = (force: string | undefined): boolean => force === '1' || force === 'true';

const w = hub.workspaces;
const m = hub.managers;

/** Managers as the caller sees them: owners named, the caller's access added. */
const managerViews = <T extends { ownerUserId?: string; createdByUserId?: string }>(
  managers: readonly T[],
  context: HubRpcContext,
) => withOwnerViews(managers, context, { access: true });

const managerView = async <T extends { ownerUserId?: string; createdByUserId?: string }>(
  manager: T,
  context: HubRpcContext,
) => (await managerViews([manager], context))[0]!;

export const workspacesRouter = hub.workspaces.router({
  // Workspaces are host-machine state; the hosted path holds none, and an empty
  // list is the honest answer there rather than a 503.
  list: w.list.handler(async ({ context }) => {
    const backend = backendOrNull();
    const all = backend ? await backend.listWorkspaces() : [];
    return { workspaces: redactWorkspacesForRole(all, context.role) };
  }),

  add: w.add
    .use(withBackend)
    .use(jsonBody)
    .handler(async ({ context, input: { body } }) => {
      // A PC on its own device token links its own folders only (as `PUT /checkouts`):
      // another machine's container folders stay plain folder entries.
      const device = (context.headers.get(DEVICE_ID_HEADER) ?? '').trim();
      const mayLink = !device || device === body.machineId;
      const res = await context.backend.addWorkspace(
        {
          host: body.host,
          ...(body.machineId ? { machineId: body.machineId } : {}),
          root: body.root,
          projects: body.projects.map((p) => ({
            path: p.path,
            ...(p.name ? { name: p.name } : {}),
            ...(p.repoUrl ? { repoUrl: p.repoUrl } : {}),
            ...(p.repos && mayLink ? { repos: p.repos } : {}),
          })),
          ...(body.name ? { name: body.name } : {}),
          ...(body.id ? { id: body.id } : {}),
        },
        context.tenant,
      );
      if (!res.ok) throw actionError(res.error);
      return res.workspace;
    }),

  get: w.get.use(backendOr404('workspace')).handler(async ({ context, input: { params } }) => {
    const ws = await context.backend.getWorkspace(params.id);
    if (!ws) throw apiError('not_found', `unknown workspace ${params.id}`);
    return redactWorkspaceForRole(ws, context.role);
  }),

  // The folder, its projects and their boxes are untouched; only the record and its tasks go.
  remove: w.remove.use(withBackend).handler(async ({ context, input: { params, query } }) => {
    const res = await context.backend.removeWorkspace(params.id, { force: isForce(query.force) });
    if (!res.ok) throw actionError(res.error);
    return { ok: true as const };
  }),

  rename: w.rename
    .use(withBackend)
    .use(jsonBody)
    .handler(async ({ context, input: { params, body } }) => {
      const res = await context.backend.renameWorkspace(params.id, body.name);
      if (!res.ok) throw actionError(res.error);
      return res.workspace;
    }),

  // Assignments are healed against live boxes and create jobs on the way out.
  listTasks: w.listTasks
    .use(backendOr404('workspace'))
    .handler(async ({ context, input: { params, query } }) => {
      const filter: TaskFilter = {
        ...(query.status ? { status: query.status } : {}),
        ...(query.projectId ? { projectId: query.projectId } : {}),
        ...(query.boxId ? { boxId: query.boxId } : {}),
        ...(query.managerId ? { managerId: query.managerId } : {}),
        ...assigneeFilter(query.assigneeUserId, context.userId),
      };
      const tasks = await context.backend.listTasks(params.id, filter);
      if (tasks === null) throw apiError('not_found', `unknown workspace ${params.id}`);
      return { tasks: await withPeople(tasks) };
    }),

  addTask: w.addTask
    .use(withBackend)
    .use(jsonBody)
    .handler(async ({ context, input: { params, body } }) => {
      // Any member may put a task on someone's list; pointing it at a box or a
      // manager session acts on those, which stays an admin's.
      const admin = isRoleHigherOrEqual(context.role, 'admin');
      if (
        !admin &&
        (body.boxId || body.boxJobId || body.managerId || body.createdBy === 'manager')
      ) {
        throw apiError(
          'forbidden',
          'a member can add a task but not assign it to a box or a manager session; ask an admin',
        );
      }
      const assigneeUserId = await assigneeForNewTask(context, body);
      // Nor may a member's request speak for a manager session on the timeline.
      const metaSource = admin ? context : { headers: withoutSession(context.headers) };
      const res = await context.backend.addTask(
        params.id,
        {
          title: body.title,
          ...(body.description ? { description: body.description } : {}),
          ...(body.projectId ? { projectId: body.projectId } : {}),
          ...(body.dependsOn ? { dependsOn: body.dependsOn } : {}),
          ...(body.createdBy ? { createdBy: body.createdBy } : {}),
          ...(body.externalRef ? { externalRef: externalRef(body.externalRef) } : {}),
          ...(body.boxId ? { boxId: body.boxId } : {}),
          ...(body.boxJobId ? { boxJobId: body.boxJobId } : {}),
          ...(body.managerId ? { managerId: body.managerId } : {}),
          ...(assigneeUserId ? { assigneeUserId } : {}),
          ...(context.userId ? { authorUserId: context.userId } : {}),
        },
        await timelineMeta(metaSource, context.backend, { wsId: params.id, note: body.note }),
      );
      if (!res.ok) {
        throw res.invalid ? apiError('invalid_request', res.error) : actionError(res.error);
      }
      taskAssigned(res.task, context.userId);
      return withPeopleOne(res.task);
    }),

  // `ids` must be an exact permutation: this order IS the priority the manager reads.
  reorderTasks: w.reorderTasks
    .use(withBackend)
    .use(jsonBody)
    .handler(async ({ context, input: { params, body } }) => {
      const res = await context.backend.reorderTasks(
        params.id,
        body.ids,
        await timelineMeta(context, context.backend, { wsId: params.id, note: body.note }),
      );
      if (!res.ok) throw actionError(res.error);
      return { tasks: await withPeople(res.tasks) };
    }),

  assignTasks: w.assignTasks
    .use(withBackend)
    .use(jsonBody)
    .handler(async ({ context, input: { params, body } }) => {
      const res = await context.backend.assignTasks(
        params.id,
        body.ids,
        body.boxId ? { boxId: body.boxId } : { boxJobId: body.boxJobId! },
        await timelineMeta(context, context.backend, { wsId: params.id, note: body.note }),
      );
      if (!res.ok) throw actionError(res.error);
      return { tasks: await withPeople(res.tasks) };
    }),

  getTask: w.getTask.use(backendOr404('task')).handler(async ({ context, input: { params } }) => {
    const task = await context.backend.getTask(params.id, params.taskId);
    if (!task) throw apiError('not_found', `unknown task ${params.taskId}`);
    return withPeopleOne(task);
  }),

  updateTask: w.updateTask
    .use(withBackend)
    .use(jsonBody)
    .handler(async ({ context, input: { params, body } }) => {
      const assigneeUserId =
        body.assigneeUserId === null
          ? null
          : await resolveAssignee(context, {
              ...(body.assigneeUserId ? { assigneeUserId: body.assigneeUserId } : {}),
              ...(body.assigneeEmail ? { assigneeEmail: body.assigneeEmail } : {}),
            });
      const before =
        assigneeUserId !== undefined
          ? await context.backend.getTask(params.id, params.taskId)
          : null;
      const res = await context.backend.updateTask(
        params.id,
        params.taskId,
        {
          ...(body.title !== undefined ? { title: body.title } : {}),
          ...(body.description !== undefined ? { description: body.description } : {}),
          ...(body.status !== undefined ? { status: body.status } : {}),
          ...(body.projectId !== undefined ? { projectId: body.projectId } : {}),
          ...(body.dependsOn !== undefined ? { dependsOn: body.dependsOn } : {}),
          ...(body.externalRef ? { externalRef: externalRef(body.externalRef) } : {}),
          ...(body.managerId !== undefined ? { managerId: body.managerId } : {}),
          ...(assigneeUserId !== undefined ? { assigneeUserId } : {}),
        },
        await timelineMeta(context, context.backend, { wsId: params.id, note: body.note }),
      );
      if (!res.ok) {
        throw res.invalid ? apiError('invalid_request', res.error) : actionError(res.error);
      }
      if (assigneeUserId && before?.assigneeUserId !== assigneeUserId) {
        taskAssigned(res.task, context.userId);
      }
      return withPeopleOne(res.task);
    }),

  // Also drops the task from every other task's `dependsOn`.
  removeTask: w.removeTask.use(withBackend).handler(async ({ context, input: { params } }) => {
    const res = await context.backend.removeTask(
      params.id,
      params.taskId,
      await timelineMeta(context, context.backend, { wsId: params.id }),
    );
    if (!res.ok) throw actionError(res.error);
    return { ok: true as const };
  }),

  completeTask: w.completeTask.use(withBackend).handler(async ({ context, input: { params } }) => {
    const res = await context.backend.completeTask(
      params.id,
      params.taskId,
      await timelineMeta(context, context.backend, { wsId: params.id }),
    );
    if (!res.ok) throw actionError(res.error);
    return withPeopleOne(res.task);
  }),

  assignTask: w.assignTask
    .use(withBackend)
    .use(jsonBody)
    .handler(async ({ context, input: { params, body } }) => {
      const res = await context.backend.assignTasks(
        params.id,
        [params.taskId],
        body.boxId ? { boxId: body.boxId } : { boxJobId: body.boxJobId! },
        await timelineMeta(context, context.backend, { wsId: params.id, note: body.note }),
      );
      if (!res.ok) throw actionError(res.error);
      return withPeopleOne(res.tasks[0]!);
    }),

  // Finished work is left finished; only an in-progress task reverts to todo.
  unassignTask: w.unassignTask.use(withBackend).handler(async ({ context, input: { params } }) => {
    const res = await context.backend.unassignTasks(
      params.id,
      [params.taskId],
      await timelineMeta(context, context.backend, { wsId: params.id }),
    );
    if (!res.ok) throw actionError(res.error);
    return withPeopleOne(res.tasks[0]!);
  }),

  // A GitHub PR sync starts in the background when the last one is over a
  // minute old (never with `?sync=0`).
  timeline: w.timeline
    .use(backendOr404('workspace'))
    .handler(async ({ context, input: { params, query } }) => {
      const timeline = await context.backend.getTimeline(params.id, {
        ...(query.sync === false ? { sync: false } : {}),
        ...(query.managerId ? { managerId: query.managerId } : {}),
        ...(query.before ? { before: query.before } : {}),
        ...(query.since ? { since: query.since } : {}),
        ...(query.limit !== undefined ? { limit: query.limit } : {}),
      });
      if (!timeline) throw apiError('not_found', `unknown workspace ${params.id}`);
      return { ...timeline, items: await withAuthors(timeline.items) };
    }),

  // An event a hub that does NOT hold the store produced. 201 on append, 200
  // when its `key` was already in the log (a retried report lands once).
  recordEvent: w.recordEvent
    .use(backendOr404('workspace'))
    .use(jsonBody)
    .handler(async ({ context, input: { params, body: b } }) => {
      const res = await context.backend.recordTimelineEvent(
        params.id,
        dropUndefined({
          type: b.type,
          actor: b.actor,
          managerId: b.managerId,
          boxId: b.boxId,
          boxName: b.boxName,
          agent: b.agent,
          branch: b.branch,
          base: b.base,
          projectId: b.projectId,
          text: b.text,
          prompt: b.prompt,
          key: b.key,
          turn: b.turn,
          additions: b.additions,
          deletions: b.deletions,
          at: b.at,
          noteKind: b.noteKind,
          boxRunning: b.boxRunning,
          taskIds: b.taskIds,
          pr: b.pr && dropUndefined({ ...b.pr }),
          task: b.task && dropUndefined({ ...b.task }),
        }) as Parameters<HubBackend['recordTimelineEvent']>[1],
      );
      if (!res) throw apiError('not_found', `unknown workspace ${params.id}`);
      if (!res.ok) throw actionError(res.error);
      return res.event
        ? { status: 201 as const, body: { event: res.event } }
        : { status: 200 as const, body: { deduped: true } };
    }),

  // Running first, then the most recently seen.
  listManagers: w.listManagers
    .use(backendOr404('workspace'))
    .handler(async ({ context, input: { params } }) => {
      const managers = await context.backend.listWorkspaceManagers(params.id);
      if (!managers) throw apiError('not_found', `unknown workspace ${params.id}`);
      return { managers: await managerViews(managers, context) };
    }),

  // Runs the agent LOCALLY, in a session the hub owns. A `sessionId` some
  // manager already holds resumes THAT manager instead of creating a second one.
  startManager: w.startManager
    .use(withBackend)
    .use(jsonBody)
    .handler(async ({ context, input: { params, body } }) => {
      const res = await context.backend.startManager(
        params.id,
        {
          agent: body.agent,
          ...(body.sessionId ? { sessionId: body.sessionId } : {}),
          ...(body.restart !== undefined ? { restart: body.restart } : {}),
          ...(context.userId ? { ownerUserId: context.userId } : {}),
        },
        await timelineMeta(context, context.backend, { wsId: params.id }),
      );
      if (!res.ok) throw carrierError(res);
      return managerView(res.manager, context);
    }),

  // A session another machine just opened. With heartbeat, the only manager
  // write accepted from another host.
  registerManager: w.registerManager
    .use(withBackend)
    .use(jsonBody)
    .handler(async ({ context, input: { params, body } }) => {
      const res = await context.backend.registerManager(
        params.id,
        {
          ...(body.id ? { id: body.id } : {}),
          agent: body.agent,
          kind: body.kind,
          host: body.host,
          ...(body.machineId ? { machineId: body.machineId } : {}),
          cwd: body.cwd,
          ...(body.kind === 'tmux' ? { tmuxSession: body.tmuxSession! } : {}),
          ...(body.pty
            ? {
                pty: {
                  pid: body.pty.pid,
                  socket: body.pty.socket,
                  runId: body.pty.runId,
                  ...(body.pty.pidStartedAt ? { pidStartedAt: body.pty.pidStartedAt } : {}),
                },
              }
            : {}),
          ...(body.sessionId ? { sessionId: body.sessionId } : {}),
          ...(body.argv ? { argv: body.argv } : {}),
          // From the caller, never the body: a new record is the caller's.
          ...(context.userId
            ? { ownerUserId: context.userId, createdByUserId: context.userId }
            : {}),
        },
        await timelineMeta(context, context.backend, { wsId: params.id }),
      );
      if (!res.ok) throw managerError(res);
      return managerView(res.manager, context);
    }),

  // `supported: false` means this agent's session format is not one we can resume.
  managerSessions: w.managerSessions
    .use(backendOr404('workspace'))
    .handler(async ({ context, input: { params, query } }) => {
      const res = await context.backend.listManagerSessions(params.id, query.agent);
      if (!res) throw apiError('not_found', `unknown workspace ${params.id}`);
      if (!res.ok) throw managerError(res);
      return res.sessions;
    }),
});

export const managersRouter = hub.managers.router({
  // `status` is derived from the process, never from the record. Host-machine
  // state: the hosted path holds no managers.
  list: m.list
    .use(async ({ next }) => {
      const backend: HubBackend | null = backendOrNull();
      if (!backend) return { output: { managers: [] }, context: { backend } };
      return next({ context: { backend: backend as HubBackend | null } });
    })
    .handler(async ({ context, input: { query } }) => ({
      managers: await managerViews(
        await context.backend!.listManagers({
          ...(query.status ? { status: query.status } : {}),
          ...(query.workspaceId ? { workspaceId: query.workspaceId } : {}),
        }),
        context,
      ),
    })),

  // Matched by (agent, sessionId). When no workspace contains `cwd`, one is
  // created there; 201 when anything was created.
  detect: m.detect
    .use(withBackend)
    .use(jsonBody)
    .handler(async ({ context, input: { body } }) => {
      const res = await context.backend.detectManager({
        ...(context.userId ? { ownerUserId: context.userId } : {}),
        agent: body.agent,
        sessionId: body.sessionId,
        cwd: body.cwd,
        ...(body.pid !== undefined ? { pid: body.pid } : {}),
        ...(body.host ? { host: body.host } : {}),
        ...(body.machineId ? { machineId: body.machineId } : {}),
        ...(body.managerId ? { managerId: body.managerId } : {}),
        ...(body.tmuxPane !== undefined ? { tmuxPane: body.tmuxPane } : {}),
        ...(body.tmuxSession !== undefined ? { tmuxSession: body.tmuxSession } : {}),
        ...(body.runId !== undefined ? { runId: body.runId } : {}),
        ...(body.boxId ? { boxId: body.boxId } : {}),
        ...(body.boxJobId ? { boxJobId: body.boxJobId } : {}),
        ...(body.projects !== undefined
          ? {
              projects: body.projects.map((p) => ({
                path: p.path,
                ...(p.name ? { name: p.name } : {}),
                ...(p.repoUrl ? { repoUrl: p.repoUrl } : {}),
              })),
            }
          : {}),
        ...(body.home ? { home: body.home } : {}),
      });
      if (!res.ok) {
        throw res.invalid ? apiError('invalid_request', res.error) : actionError(res.error);
      }
      return {
        status: res.created ? (201 as const) : (200 as const),
        body: { manager: await managerView(res.manager, context), workspace: res.workspace },
      };
    }),

  get: m.get.use(backendOr404('manager')).handler(async ({ context, input: { params } }) => {
    const manager = await context.backend.getManager(params.id);
    if (!manager) throw apiError('not_found', `unknown manager ${params.id}`);
    return managerView(manager, context);
  }),

  // Refused (409) while it runs: the record is the only handle on that session
  // and the boxes it made. `?force=1` forgets it anyway.
  remove: m.remove.use(withBackend).handler(async ({ context, input: { params, query } }) => {
    const res = await context.backend.removeManager(params.id, { force: isForce(query.force) });
    if (!res.ok) throw actionError(res.error);
    return { ok: true };
  }),

  stop: m.stop.use(withBackend).handler(async ({ context, input: { params } }) => {
    const res = await context.backend.stopManager(
      params.id,
      await timelineMeta(context, context.backend),
    );
    if (!res.ok) throw managerError(res);
    return res.notice ? { ...res.manager, notice: res.notice } : res.manager;
  }),

  pin: m.pin
    .use(withBackend)
    .use(jsonBody)
    .handler(async ({ context, input: { params, body } }) => {
      const res = await context.backend.pinManager(params.id, body.pinned);
      if (!res.ok) throw managerError(res);
      return managerView(res.manager, context);
    }),

  resume: m.resume.use(withBackend).handler(async ({ context, input: { params } }) => {
    const res = await context.backend.resumeManager(
      params.id,
      await timelineMeta(context, context.backend),
    );
    if (!res.ok) throw carrierError(res);
    return managerView(res.manager, context);
  }),

  attach: m.attach.use(withBackend).handler(async ({ context, input: { params } }) => {
    const res = await context.backend.attachManager(params.id);
    if (!res.ok) {
      if (res.error === TMUX_MISSING) throw apiError('backend_unavailable', res.error);
      throw managerError(res);
    }
    return managerView(res.manager, context);
  }),

  notes: m.notes
    .use(withBackend)
    .use(jsonBody)
    .handler(async ({ context, input: { params, body } }) => {
      const res = await context.backend.addManagerNote(
        params.id,
        { text: body.text, ...(body.kind ? { kind: body.kind } : {}) },
        await timelineMeta(context, context.backend),
      );
      if (!res.ok) throw actionError(res.error);
      return res.event;
    }),

  // The only liveness a hub that merely holds the record has.
  heartbeat: m.heartbeat
    .use(withBackend)
    .use(jsonBody)
    .handler(async ({ context, input: { params, body } }) => {
      const res = await context.backend.reportManager(params.id, {
        status: body.status,
        ...(body.sessionId ? { sessionId: body.sessionId } : {}),
        ...(body.title ? { title: body.title } : {}),
        ...(body.turn !== undefined ? { turn: body.turn } : {}),
        ...(body.prompt ? { prompt: body.prompt } : {}),
        ...(body.lastExit !== undefined ? { lastExit: body.lastExit } : {}),
        ...(body.background
          ? { background: dropUndefined({ ...body.background }) as { id: string } }
          : {}),
        ...(body.terminalSession !== undefined ? { terminalSession: body.terminalSession } : {}),
        ...(body.tmuxSession !== undefined ? { tmuxSession: body.tmuxSession } : {}),
        ...(body.ptyAttach ? { ptyAttach: body.ptyAttach } : {}),
      });
      if (!res.ok) throw managerError(res);
      return managerView(res.manager, context);
    }),

  // Appends one id and can neither move nor remove anything, which is why it is
  // accepted from another host at all.
  attachBox: m.attachBox
    .use(withBackend)
    .use(jsonBody)
    .handler(async ({ context, input: { params, body } }) => {
      const res = await context.backend.attachManagerBox(
        params.id,
        body.boxId ? { boxId: body.boxId } : { boxJobId: body.boxJobId! },
      );
      if (!res.ok) throw actionError(res.error);
      return { ok: true };
    }),

  // A manager outside tmux cannot be typed into: 409 `manager_unreachable`.
  message: m.message
    .use(withBackend)
    .use(jsonBody)
    .handler(async ({ context, input: { params, body } }) => {
      const res = await context.backend.sendManagerMessage(
        params.id,
        {
          text: body.text,
          ...(body.prNumber !== undefined ? { prNumber: body.prNumber } : {}),
          ...(body.repo !== undefined ? { repo: body.repo } : {}),
        },
        await timelineMeta(context, context.backend),
      );
      if (!res.ok) throw carrierError(res);
      return {
        delivered: res.delivered,
        manager: await managerView(res.manager, context),
        event: res.event,
      };
    }),
});

export const tasksRouter = hub.tasks.router({
  // The cross-workspace read: "what is assigned to this box" without knowing
  // which workspace owns it. Host-machine state: the hosted path holds none.
  list: hub.tasks.list
    .use(async ({ next }) => {
      const backend: HubBackend | null = backendOrNull();
      if (!backend) return { output: { tasks: [] }, context: { backend } };
      return next({ context: { backend: backend as HubBackend | null } });
    })
    .handler(async ({ context, input: { query } }) => ({
      tasks: await withPeople(
        await context.backend!.listAllTasks({
          ...(query.status ? { status: query.status } : {}),
          ...(query.workspaceId ? { workspaceId: query.workspaceId } : {}),
          ...(query.projectId ? { projectId: query.projectId } : {}),
          ...(query.boxId ? { boxId: query.boxId } : {}),
          ...(query.managerId ? { managerId: query.managerId } : {}),
          ...assigneeFilter(query.assigneeUserId, context.userId),
        }),
      ),
    })),
});

/**
 * `?assigneeUserId=` as a filter. `me` is the caller's own list; a caller that
 * is no person (a hub without users, the API key) has every task, so no filter.
 */
function assigneeFilter(
  raw: string | undefined,
  userId: string | null,
): { assigneeUserId?: string } {
  if (!raw) return {};
  if (raw === 'me') return userId ? { assigneeUserId: userId } : {};
  return { assigneeUserId: raw };
}

function withoutSession(headers: Headers): Headers {
  const h = new Headers(headers);
  h.delete(SESSION_HEADER);
  h.delete(SESSION_TURN_HEADER);
  return h;
}

function externalRef(ref: { kind: string; id: string; url?: string }) {
  return { kind: ref.kind, id: ref.id, ...(ref.url ? { url: ref.url } : {}) };
}

/** The validator's output had no keys for absent fields; zod's has them as undefined. */
function dropUndefined<T extends Record<string, unknown>>(o: T): T {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T;
}
