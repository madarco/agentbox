// Tells a person that a task landed on their list: the `task.assigned` event
// on their own live-update stream (`/api/events`). In process: the routes that
// add or reassign a task and the stream run in the same server.
import type { WorkTask } from '@agentbox/hub-api';

export interface TaskAssignedEvent {
  workspaceId: string;
  taskId: string;
  title: string;
  /** Who put it there; absent for a caller that is no person. */
  byUserId?: string;
}

type Listener = (event: TaskAssignedEvent) => void;

interface Registry {
  byUser: Map<string, Set<Listener>>;
}

declare global {
  var __AGENTBOX_HUB_TASK_EVENTS: Registry | undefined;
}

function registry(): Registry {
  globalThis.__AGENTBOX_HUB_TASK_EVENTS ??= { byUser: new Map() };
  return globalThis.__AGENTBOX_HUB_TASK_EVENTS;
}

/** Listen for tasks assigned to `userId`. Returns an unsubscribe. */
export function onTaskAssigned(userId: string, listener: Listener): () => void {
  const { byUser } = registry();
  let set = byUser.get(userId);
  if (!set) byUser.set(userId, (set = new Set()));
  set.add(listener);
  return () => {
    set.delete(listener);
    if (set.size === 0 && byUser.get(userId) === set) byUser.delete(userId);
  };
}

/** Tell the task's assignee, unless they put it on their own list. */
export function taskAssigned(task: WorkTask, byUserId: string | null): void {
  const to = task.assigneeUserId;
  if (!to || to === byUserId) return;
  const event: TaskAssignedEvent = {
    workspaceId: task.workspaceId,
    taskId: task.id,
    title: task.title,
    ...(byUserId ? { byUserId } : {}),
  };
  for (const l of registry().byUser.get(to) ?? []) {
    try {
      l(event);
    } catch {
      /* one closed stream must not stop the others */
    }
  }
}
