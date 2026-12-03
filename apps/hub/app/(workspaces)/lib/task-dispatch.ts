// A box created for workspace tasks (`agentbox create --tasks`): each task must
// be on the box owner's list, since the box runs as its owner, and the person
// who wrote the tasks is recorded as what triggered the box when that is not
// its creator. A manager creates boxes as its owner, so a teammate's task gets
// to its assignee's manager by way of their list, never to the caller's box.
import { apiError } from '@agentbox/hub-api';
import type { BoxOwnerStamp } from '@agentbox/core';
import type { HubBackend } from '@/lib/boxes/backend-types';
import { authMode } from '@/lib/auth-config';
import { getAuthDb } from '@/lib/db/index';
import { userNames } from '@/lib/user-names';

export interface CreateTasks {
  workspaceId: string;
  ids: string[];
}

/** `triggeredByUserId` for a box created for `tasks`, after checking them against `owner`. */
export async function stampForTasks(
  backend: Pick<HubBackend, 'getTask' | 'getWorkspace'>,
  tasks: CreateTasks,
  owner: BoxOwnerStamp,
): Promise<Pick<BoxOwnerStamp, 'triggeredByUserId'>> {
  // A workspace kept on another hub (`--url` at a hub that is not the store):
  // the client checked its tasks there, and nothing here can.
  if (!(await backend.getWorkspace(tasks.workspaceId).catch(() => null))) return {};
  const rows = await Promise.all(
    [...new Set(tasks.ids)].map(async (id) => {
      const task = await backend.getTask(tasks.workspaceId, id);
      if (!task)
        throw apiError('not_found', `unknown task ${id} in workspace ${tasks.workspaceId}`);
      return task;
    }),
  );
  const wrong = owner.ownerUserId
    ? rows.filter((t) => t.assigneeUserId && t.assigneeUserId !== owner.ownerUserId)
    : [];
  if (wrong.length > 0) {
    const ids = [wrong[0]!.assigneeUserId!, owner.ownerUserId!];
    const names =
      authMode() === 'password'
        ? await userNames(await getAuthDb(), ids).catch(() => new Map<string, string>())
        : new Map<string, string>();
    const name = (id: string) => names.get(id) ?? id;
    throw apiError(
      'conflict',
      `${wrong.map((t) => t.id).join(', ')} ${wrong.length === 1 ? 'is' : 'are'} on ${name(ids[0]!)}'s list, and this box would be ${name(ids[1]!)}'s: a task goes only to a box of its assignee`,
    );
  }
  const author = rows.find(
    (t) => t.authorUserId && t.authorUserId !== owner.createdByUserId,
  )?.authorUserId;
  return author ? { triggeredByUserId: author } : {};
}
