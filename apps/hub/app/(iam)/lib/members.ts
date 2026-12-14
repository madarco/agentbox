// Members of the caller's active organization: list, change a role, remove,
// leave. Every query is scoped to `session.organizationId`.
import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import { apiError, type Member } from '@agentbox/hub-api';
import type { AuthDb } from '@/lib/db/index';
import {
  canManageMember,
  getAssignableRoles,
  hasPermission,
  toMemberRole,
  type MemberRole,
} from '@/lib/permissions';
import { forgetTrustedBrowsers } from '@/lib/auth-guards';
import { memberRemoved, memberRoleChanged } from '@/app/(devices)/lib/member-devices';
import type { SignedInSession } from './context';
import { cancelInvitationsBy } from './invitations';

/** Bring `team.memberCount` in line: better-auth keeps it, the hub's own writes bypass it. */
export async function syncTeamCounts(authDb: AuthDb, teamIds: string[]): Promise<void> {
  const { db, t } = authDb;
  for (const id of new Set(teamIds)) {
    await db
      .update(t.team)
      .set({
        memberCount: sql`(select count(*) from ${t.teamMember} where ${t.teamMember.teamId} = ${id})`,
      })
      .where(eq(t.team.id, id));
  }
}

export async function orgTeamIds(authDb: AuthDb, organizationId: string): Promise<string[]> {
  const { db, t } = authDb;
  const rows = await db
    .select({ id: t.team.id })
    .from(t.team)
    .where(eq(t.team.organizationId, organizationId));
  return rows.map((r) => r.id);
}

/**
 * End the user's sessions in this organization, so a removed member's next
 * request is signed out. With no membership left anywhere, every session goes.
 */
export async function endSessions(
  authDb: AuthDb,
  userId: string,
  organizationId: string,
): Promise<void> {
  const { db, t } = authDb;
  const left = await db
    .select({ id: t.member.id })
    .from(t.member)
    .where(eq(t.member.userId, userId))
    .limit(1);
  await db
    .delete(t.session)
    .where(
      left.length === 0
        ? eq(t.session.userId, userId)
        : and(eq(t.session.userId, userId), eq(t.session.activeOrganizationId, organizationId)),
    );
}

/**
 * The condition under which `memberId` may stop being an owner: it is not one,
 * or another owner stays. Part of the same UPDATE or DELETE, so the check and
 * the write cannot be split by a concurrent one (SQLite serialises writes;
 * Postgres also takes {@link withOwnerLock}).
 */
function keepsAnOwner(authDb: AuthDb, organizationId: string, memberId: string) {
  const { t } = authDb;
  return sql`(${t.member.role} not like '%owner%' or exists (select 1 from "member" as "m2" where "m2"."organizationId" = ${organizationId} and "m2"."id" <> ${memberId} and "m2"."role" like '%owner%'))`;
}

/**
 * Run `fn` holding a per-organization lock on Postgres, where two concurrent
 * demotions would each still see the other owner in their snapshot.
 */
async function withOwnerLock<T>(
  authDb: AuthDb,
  organizationId: string,
  fn: (db: AuthDb) => Promise<T>,
): Promise<T> {
  if (authDb.dialect !== 'pg') return fn(authDb);
  return authDb.db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`owners:${organizationId}`}))`);
    return fn({ ...authDb, db: tx as unknown as AuthDb['db'] });
  });
}

async function findMember(authDb: AuthDb, organizationId: string, id: string) {
  const { db, t } = authDb;
  const rows = await db
    .select()
    .from(t.member)
    .where(and(eq(t.member.id, id), eq(t.member.organizationId, organizationId)))
    .limit(1);
  const row = rows[0];
  if (!row) throw apiError('not_found', 'No such member in this organization.');
  return row;
}

export async function listMembers(authDb: AuthDb, session: SignedInSession): Promise<Member[]> {
  const { db, t } = authDb;
  const { organizationId } = session;
  const rows = await db
    .select({
      id: t.member.id,
      userId: t.member.userId,
      role: t.member.role,
      createdAt: t.member.createdAt,
      name: t.user.name,
      email: t.user.email,
      twoFactorEnabled: t.user.twoFactorEnabled,
      passkeys: sql<number>`(select count(*) from ${t.passkey} where ${t.passkey.userId} = ${t.member.userId})`,
    })
    .from(t.member)
    .innerJoin(t.user, eq(t.user.id, t.member.userId))
    .where(eq(t.member.organizationId, organizationId))
    .orderBy(asc(t.member.createdAt));
  if (rows.length === 0) return [];

  const teamRows = await db
    .select({ userId: t.teamMember.userId, id: t.team.id, name: t.team.name })
    .from(t.teamMember)
    .innerJoin(t.team, eq(t.team.id, t.teamMember.teamId))
    .where(
      and(
        eq(t.team.organizationId, organizationId),
        inArray(
          t.teamMember.userId,
          rows.map((r) => r.userId),
        ),
      ),
    )
    .orderBy(asc(t.team.name));
  const teamsBy = new Map<string, { id: string; name: string }[]>();
  for (const r of teamRows) {
    const list = teamsBy.get(r.userId) ?? [];
    list.push({ id: r.id, name: r.name });
    teamsBy.set(r.userId, list);
  }

  return rows.map((r) => {
    const role = toMemberRole(r.role);
    const isSelf = r.userId === session.user.id;
    return {
      id: r.id,
      userId: r.userId,
      name: r.name || r.email,
      email: r.email,
      role,
      createdAt: new Date(r.createdAt).toISOString(),
      teams: teamsBy.get(r.userId) ?? [],
      hasSecondFactor: Boolean(r.twoFactorEnabled) || Number(r.passkeys) > 0,
      isSelf,
      canManage: !isSelf && canManageMember(session.memberRole, role),
    };
  });
}

export function assignableRoles(session: SignedInSession): MemberRole[] {
  return getAssignableRoles(session.memberRole);
}

export async function updateMemberRole(
  authDb: AuthDb,
  session: SignedInSession,
  id: string,
  role: MemberRole,
): Promise<Member> {
  if (!hasPermission(session.memberRole, 'editMemberRole')) {
    throw apiError('forbidden', 'Only an owner can change roles.');
  }
  const target = await findMember(authDb, session.organizationId, id);
  if (target.userId === session.user.id) {
    throw apiError('forbidden', "You can't change your own role.");
  }
  const current = toMemberRole(target.role);
  if (!canManageMember(session.memberRole, current)) {
    throw apiError('forbidden', "You can't change that member's role.");
  }
  if (!getAssignableRoles(session.memberRole).includes(role)) {
    throw apiError('forbidden', "You can't give that role.");
  }
  if (current !== role) {
    await withOwnerLock(authDb, session.organizationId, async (adb) => {
      const { db, t } = adb;
      const changed = await db
        .update(t.member)
        .set({ role })
        .where(
          and(
            eq(t.member.id, target.id),
            role === 'owner' ? sql`1 = 1` : keepsAnOwner(adb, session.organizationId, target.id),
          ),
        )
        .returning({ id: t.member.id });
      if (changed.length === 0) {
        throw apiError(
          'conflict',
          'The organization needs at least one owner. Make someone else an owner first.',
        );
      }
    });
    memberRoleChanged(target.userId, session.organizationId, role);
    await cancelInvitationsBy(authDb, session.organizationId, target.userId, role);
  }
  const all = await listMembers(authDb, session);
  const updated = all.find((m) => m.id === target.id);
  if (!updated) throw apiError('not_found', 'No such member in this organization.');
  return updated;
}

export async function dropMembership(
  authDb: AuthDb,
  organizationId: string,
  target: { id: string; userId: string },
  lastOwnerMessage: string,
): Promise<void> {
  const teamIds = await orgTeamIds(authDb, organizationId);
  await deleteMembership(authDb, organizationId, target, lastOwnerMessage);
  await afterMembershipDropped(authDb, organizationId, target.userId, teamIds);
}

/** Read-only: `memberId` is the organization's last owner (so it cannot go). */
export async function isLastOwner(
  authDb: AuthDb,
  organizationId: string,
  memberId: string,
): Promise<boolean> {
  const { db, t } = authDb;
  const rows = await db
    .select({ id: t.member.id })
    .from(t.member)
    .where(and(eq(t.member.id, memberId), keepsAnOwner(authDb, organizationId, memberId)))
    .limit(1);
  const exists = await db
    .select({ id: t.member.id })
    .from(t.member)
    .where(eq(t.member.id, memberId))
    .limit(1);
  return exists.length > 0 && rows.length === 0;
}

/** Delete the membership row, unless it is the last owner's (a `conflict`, nothing changed). */
export async function deleteMembership(
  authDb: AuthDb,
  organizationId: string,
  target: { id: string; userId: string },
  lastOwnerMessage: string,
): Promise<void> {
  await withOwnerLock(authDb, organizationId, async (adb) => {
    const gone = await adb.db
      .delete(adb.t.member)
      .where(and(eq(adb.t.member.id, target.id), keepsAnOwner(adb, organizationId, target.id)))
      .returning({ id: adb.t.member.id });
    if (gone.length === 0) throw apiError('conflict', lastOwnerMessage);
  });
}

/**
 * Everything that follows a membership's end, safe to run again: their
 * devices, team rows, invitations they made, trusted browsers and sessions.
 */
export async function afterMembershipDropped(
  authDb: AuthDb,
  organizationId: string,
  userId: string,
  teamIds?: string[],
): Promise<void> {
  const { db, t } = authDb;
  const teams = teamIds ?? (await orgTeamIds(authDb, organizationId));
  // Their computers first: a device token outlives the session it was approved
  // from, so it must stop working before anything else is cleaned up.
  memberRemoved(userId, organizationId);
  if (teams.length > 0) {
    await db
      .delete(t.teamMember)
      .where(and(eq(t.teamMember.userId, userId), inArray(t.teamMember.teamId, teams)));
    await syncTeamCounts(authDb, teams);
  }
  await cancelInvitationsBy(authDb, organizationId, userId, null);
  await forgetTrustedBrowsers(authDb, userId);
  await endSessions(authDb, userId, organizationId);
}

/**
 * The member `session` may remove: owners anyone, admins admins and members,
 * never themselves (they leave instead).
 */
export async function removableMember(
  authDb: AuthDb,
  session: SignedInSession,
  id: string,
): Promise<{ id: string; userId: string; role: MemberRole }> {
  if (!hasPermission(session.memberRole, 'removeMember')) {
    throw apiError('forbidden', "Your role can't remove members.");
  }
  const target = await findMember(authDb, session.organizationId, id);
  if (target.userId === session.user.id) {
    throw apiError('invalid_request', "You can't remove yourself. Leave the organization instead.");
  }
  const role = toMemberRole(target.role);
  if (!canManageMember(session.memberRole, role)) {
    throw apiError('forbidden', "You can't remove that member.");
  }
  return { id: target.id, userId: target.userId, role };
}

/** The caller's own membership in the active organization. */
export async function ownMembership(
  authDb: AuthDb,
  session: SignedInSession,
): Promise<{ id: string; userId: string; role: MemberRole }> {
  const { db, t } = authDb;
  const rows = await db
    .select()
    .from(t.member)
    .where(
      and(
        eq(t.member.userId, session.user.id),
        eq(t.member.organizationId, session.organizationId),
      ),
    )
    .limit(1);
  const self = rows[0];
  if (!self) throw apiError('not_found', 'You are not a member of this organization.');
  return { id: self.id, userId: self.userId, role: toMemberRole(self.role) };
}

/** Remove a member at once, without the removal job (tests, and a hub with no backend). */
export async function removeMember(
  authDb: AuthDb,
  session: SignedInSession,
  id: string,
): Promise<void> {
  const target = await removableMember(authDb, session, id);
  await dropMembership(
    authDb,
    session.organizationId,
    target,
    "The organization's last owner can't be removed.",
  );
}

/** Leave at once, without the removal job (tests, and a hub with no backend). */
export async function leaveOrganization(authDb: AuthDb, session: SignedInSession): Promise<void> {
  await dropMembership(
    authDb,
    session.organizationId,
    await ownMembership(authDb, session),
    "You are the last owner, so you can't leave. Make someone else an owner first.",
  );
}
