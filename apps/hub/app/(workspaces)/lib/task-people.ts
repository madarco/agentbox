// Whose a task is: the assignee a request names (resolved to an active member
// of the caller's organization), and the names a task payload carries for its
// assignee and author. A hub without users has no people: a task there carries
// neither, as it always did.
import { and, eq, sql } from 'drizzle-orm';
import { apiError, type WorkTask } from '@agentbox/hub-api';
import { authMode } from '@/lib/auth-config';
import { getAuthDb } from '@/lib/db/index';
import type { HubRpcContext } from '@/lib/orpc';
import { userNames } from '@/lib/user-names';

const NO_USERS = 'this hub has no user accounts, so a task cannot be assigned to a person';

const hasUsers = (): boolean => authMode() === 'password';

/** The member a request names, as a user id; 400 for anyone who is not one. Teams are a label: any member of the organization can be named. */
export async function resolveAssignee(
  context: Pick<HubRpcContext, 'organizationId'>,
  named: { assigneeUserId?: string | null; assigneeEmail?: string },
): Promise<string | undefined> {
  const { assigneeUserId: id, assigneeEmail: email } = named;
  if (!id && !email) return undefined;
  if (!hasUsers()) throw apiError('invalid_request', NO_USERS);
  const { db, t } = await getAuthDb();
  const rows = await db
    .select({ id: t.user.id })
    .from(t.member)
    .innerJoin(t.user, eq(t.user.id, t.member.userId))
    .where(
      and(
        eq(t.member.organizationId, context.organizationId),
        id ? eq(t.user.id, id) : sql`lower(${t.user.email}) = ${email!.trim().toLowerCase()}`,
      ),
    )
    .limit(1);
  const found = rows[0];
  if (!found) {
    throw apiError(
      'invalid_request',
      `${id ? `user ${id}` : email!} is not a member of this organization`,
    );
  }
  return found.id;
}

/**
 * The assignee of a new task: the one named, else the caller (a signed-in user,
 * or the owner of the calling device). None on a hub without users.
 */
export async function assigneeForNewTask(
  context: Pick<HubRpcContext, 'organizationId' | 'userId'>,
  named: { assigneeUserId?: string; assigneeEmail?: string },
): Promise<string | undefined> {
  return (await resolveAssignee(context, named)) ?? context.userId ?? undefined;
}

/** `tasks` with `assignee` / `author` names filled in where the hub knows the person. */
export async function withPeople(tasks: WorkTask[]): Promise<WorkTask[]> {
  const ids = tasks.flatMap((t) => [t.assigneeUserId, t.authorUserId].filter(Boolean) as string[]);
  if (ids.length === 0 || !hasUsers()) return tasks;
  let names: Map<string, string>;
  try {
    names = await userNames(await getAuthDb(), ids);
  } catch {
    // Names are decoration: a task read must not fail because the auth store did.
    return tasks;
  }
  const person = (id: string | undefined) => {
    const name = id ? names.get(id) : undefined;
    return id && name !== undefined ? { id, name } : undefined;
  };
  return tasks.map((t) => {
    const assignee = person(t.assigneeUserId);
    const author = person(t.authorUserId);
    return { ...t, ...(assignee ? { assignee } : {}), ...(author ? { author } : {}) };
  });
}

export async function withPeopleOne(task: WorkTask): Promise<WorkTask> {
  return (await withPeople([task]))[0]!;
}
