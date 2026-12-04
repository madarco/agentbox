// Whose a task is: the assignee a request names (resolved to an active member
// of the caller's organization), and the names a task payload carries for its
// assignee and author. A hub without users has no people: a task there carries
// neither, as it always did.
import { eq } from 'drizzle-orm';
import { apiError, type UserRef, type WorkTask } from '@agentbox/hub-api';
import { authMode } from '@/lib/auth-config';
import { getAuthDb } from '@/lib/db/index';
import type { HubRpcContext } from '@/lib/orpc';
import { userNames } from '@/lib/user-names';

const NO_USERS = 'this hub has no user accounts, so a task cannot be assigned to a person';

const hasUsers = (): boolean => authMode() === 'password';

/**
 * The member a request names, as a user id; 400 for anyone who is not one.
 * `assigneeUserId` also takes a member's display name when no id matches it
 * (`agentbox tasks add --for alice`), as long as exactly one member has it.
 * Teams are a label: any member of the organization can be named.
 */
export async function resolveAssignee(
  context: Pick<HubRpcContext, 'organizationId'>,
  named: { assigneeUserId?: string | null; assigneeEmail?: string },
): Promise<string | undefined> {
  const { assigneeUserId: id, assigneeEmail: email } = named;
  if (!id && !email) return undefined;
  if (!hasUsers()) throw apiError('invalid_request', NO_USERS);
  const { db, t } = await getAuthDb();
  const members = await db
    .select({ id: t.user.id, email: t.user.email, name: t.user.name })
    .from(t.member)
    .innerJoin(t.user, eq(t.user.id, t.member.userId))
    .where(eq(t.member.organizationId, context.organizationId));
  const found = matchMember(members, id ? { idOrName: id } : { email: email! });
  if (found.ok) return found.id;
  throw apiError('invalid_request', found.error);
}

/**
 * Who `named` means among `members` (pure): an email matches case-blind; an id
 * matches exactly; else a display name, exactly (case-blind) and only when
 * nobody else could be meant. Members choose their own display names, so a
 * name that also starts another member's name or email is refused, listing
 * them by email: renaming yourself "alice" must not take Alice Smith's tasks.
 */
export function matchMember(
  members: readonly { id: string; email: string; name: string | null }[],
  named: { email: string } | { idOrName: string },
): { ok: true; id: string } | { ok: false; error: string } {
  if ('email' in named) {
    const want = named.email.trim().toLowerCase();
    const hit = members.find((m) => m.email.toLowerCase() === want);
    return hit
      ? { ok: true, id: hit.id }
      : { ok: false, error: `${named.email.trim()} is not a member of this organization` };
  }
  const v = named.idOrName.trim();
  const byId = members.find((m) => m.id === v);
  if (byId) return { ok: true, id: byId.id };
  const want = v.toLowerCase();
  const nameOf = (m: { name: string | null }): string => (m.name ?? '').trim().toLowerCase();
  const exact = members.filter((m) => nameOf(m) === want);
  const alsoMeant = members.filter(
    (m) =>
      !exact.includes(m) &&
      want.length > 0 &&
      (nameOf(m).startsWith(want) || m.email.toLowerCase().startsWith(want)),
  );
  if (exact.length === 1 && alsoMeant.length === 0) return { ok: true, id: exact[0]!.id };
  if (exact.length > 0) {
    const candidates = [...exact, ...alsoMeant].map((m) => m.email).join(', ');
    return { ok: false, error: `${v} could mean ${candidates}; name them by email` };
  }
  return {
    ok: false,
    error: `no member ${v} in this organization; name them by email, user id or display name`,
  };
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

/** Timeline rows with `author` filled in from their `actorUserId`, where the hub knows the person. */
export async function withAuthors<T extends { actorUserId?: string; author?: UserRef }>(
  items: T[],
): Promise<T[]> {
  const ids = items.flatMap((i) => (i.actorUserId ? [i.actorUserId] : []));
  if (ids.length === 0 || !hasUsers()) return items;
  let names: Map<string, string>;
  try {
    names = await userNames(await getAuthDb(), ids);
  } catch {
    return items;
  }
  return items.map((i) => {
    const name = i.actorUserId ? names.get(i.actorUserId) : undefined;
    return i.actorUserId && name !== undefined ? { ...i, author: { id: i.actorUserId, name } } : i;
  });
}
