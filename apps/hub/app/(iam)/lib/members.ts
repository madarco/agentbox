// Members of the caller's active organization: list, change a role, remove,
// leave. Every query is scoped to `session.organizationId`.
import { and, asc, eq, inArray, ne, sql } from 'drizzle-orm';
import { apiError, type Member } from '@agentbox/hub-api';
import type { AuthDb } from '@/lib/db/index';
import {
  canManageMember,
  getAssignableRoles,
  hasPermission,
  toMemberRole,
  type MemberRole,
} from '@/lib/permissions';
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

/** An organization always keeps an owner. */
async function assertNotLastOwner(
  authDb: AuthDb,
  organizationId: string,
  excludingMemberId: string,
  message: string,
): Promise<void> {
  const { db, t } = authDb;
  const others = await db
    .select({ id: t.member.id, role: t.member.role })
    .from(t.member)
    .where(and(eq(t.member.organizationId, organizationId), ne(t.member.id, excludingMemberId)));
  if (!others.some((o) => toMemberRole(o.role) === 'owner')) throw apiError('conflict', message);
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
  if (current === 'owner' && role !== 'owner') {
    await assertNotLastOwner(
      authDb,
      session.organizationId,
      target.id,
      'The organization needs at least one owner. Make someone else an owner first.',
    );
  }
  if (current !== role) {
    const { db, t } = authDb;
    await db.update(t.member).set({ role }).where(eq(t.member.id, target.id));
    await cancelInvitationsBy(authDb, session.organizationId, target.userId, role);
  }
  const all = await listMembers(authDb, session);
  const updated = all.find((m) => m.id === target.id);
  if (!updated) throw apiError('not_found', 'No such member in this organization.');
  return updated;
}

async function dropMembership(
  authDb: AuthDb,
  organizationId: string,
  target: { id: string; userId: string },
): Promise<void> {
  const { db, t } = authDb;
  const teamIds = await orgTeamIds(authDb, organizationId);
  await db.delete(t.member).where(eq(t.member.id, target.id));
  if (teamIds.length > 0) {
    await db
      .delete(t.teamMember)
      .where(and(eq(t.teamMember.userId, target.userId), inArray(t.teamMember.teamId, teamIds)));
    await syncTeamCounts(authDb, teamIds);
  }
  await cancelInvitationsBy(authDb, organizationId, target.userId, null);
  await endSessions(authDb, target.userId, organizationId);
}

export async function removeMember(
  authDb: AuthDb,
  session: SignedInSession,
  id: string,
): Promise<void> {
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
  if (role === 'owner') {
    await assertNotLastOwner(
      authDb,
      session.organizationId,
      target.id,
      "The organization's last owner can't be removed.",
    );
  }
  await dropMembership(authDb, session.organizationId, target);
}

export async function leaveOrganization(authDb: AuthDb, session: SignedInSession): Promise<void> {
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
  if (toMemberRole(self.role) === 'owner') {
    await assertNotLastOwner(
      authDb,
      session.organizationId,
      self.id,
      "You are the last owner, so you can't leave. Make someone else an owner first.",
    );
  }
  await dropMembership(authDb, session.organizationId, self);
}
