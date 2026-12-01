// Teams of the caller's active organization. On day 0 a team is a label rows
// carry; access checks stop at the organization.
import { randomBytes } from 'node:crypto';
import { and, asc, eq, inArray } from 'drizzle-orm';
import { DEFAULT_TEAM_ID } from '@agentbox/core';
import { apiError, type Team } from '@agentbox/hub-api';
import { teamMembershipKey } from '@/lib/auth-tenant';
import type { AuthDb } from '@/lib/db/index';
import type { SignedInSession } from './context';
import { syncTeamCounts } from './members';

export async function listTeams(authDb: AuthDb, organizationId: string): Promise<Team[]> {
  const { db, t } = authDb;
  const teams = await db
    .select()
    .from(t.team)
    .where(eq(t.team.organizationId, organizationId))
    .orderBy(asc(t.team.createdAt));
  if (teams.length === 0) return [];
  const members = await db
    .select({
      teamId: t.teamMember.teamId,
      userId: t.user.id,
      name: t.user.name,
      email: t.user.email,
    })
    .from(t.teamMember)
    .innerJoin(t.user, eq(t.user.id, t.teamMember.userId))
    .where(
      inArray(
        t.teamMember.teamId,
        teams.map((x) => x.id),
      ),
    )
    .orderBy(asc(t.user.name));
  return teams.map((team) => ({
    id: team.id,
    name: team.name,
    createdAt: new Date(team.createdAt).toISOString(),
    isDefault: team.id === DEFAULT_TEAM_ID,
    members: members
      .filter((m) => m.teamId === team.id)
      .map((m) => ({ userId: m.userId, name: m.name || m.email, email: m.email })),
  }));
}

async function teamIn(authDb: AuthDb, organizationId: string, id: string): Promise<Team> {
  const team = (await listTeams(authDb, organizationId)).find((x) => x.id === id);
  if (!team) throw apiError('not_found', 'No such team in this organization.');
  return team;
}

async function assertNameFree(
  authDb: AuthDb,
  organizationId: string,
  name: string,
  exceptId?: string,
): Promise<void> {
  const taken = (await listTeams(authDb, organizationId)).some(
    (x) => x.id !== exceptId && x.name.toLowerCase() === name.toLowerCase(),
  );
  if (taken) throw apiError('conflict', 'A team with that name already exists.');
}

export async function createTeam(
  authDb: AuthDb,
  session: SignedInSession,
  name: string,
): Promise<Team> {
  await assertNameFree(authDb, session.organizationId, name);
  const { db, t } = authDb;
  const id = `team_${randomBytes(12).toString('hex')}`;
  const now = new Date();
  await db.insert(t.team).values({
    id,
    name,
    organizationId: session.organizationId,
    memberCount: 0,
    createdAt: now,
    updatedAt: now,
  });
  return teamIn(authDb, session.organizationId, id);
}

export async function renameTeam(
  authDb: AuthDb,
  session: SignedInSession,
  id: string,
  name: string,
): Promise<Team> {
  await teamIn(authDb, session.organizationId, id);
  await assertNameFree(authDb, session.organizationId, name, id);
  const { db, t } = authDb;
  await db.update(t.team).set({ name, updatedAt: new Date() }).where(eq(t.team.id, id));
  return teamIn(authDb, session.organizationId, id);
}

export async function deleteTeam(
  authDb: AuthDb,
  session: SignedInSession,
  id: string,
): Promise<void> {
  const team = await teamIn(authDb, session.organizationId, id);
  if (team.isDefault) throw apiError('invalid_request', "The default team can't be deleted.");
  const { db, t } = authDb;
  await db.delete(t.teamMember).where(eq(t.teamMember.teamId, id));
  await db.update(t.invitation).set({ teamId: null }).where(eq(t.invitation.teamId, id));
  await db.update(t.session).set({ activeTeamId: null }).where(eq(t.session.activeTeamId, id));
  await db.delete(t.team).where(eq(t.team.id, id));
}

export async function addTeamMember(
  authDb: AuthDb,
  session: SignedInSession,
  id: string,
  userId: string,
): Promise<void> {
  await teamIn(authDb, session.organizationId, id);
  const { db, t } = authDb;
  const inOrg = await db
    .select({ id: t.member.id })
    .from(t.member)
    .where(and(eq(t.member.userId, userId), eq(t.member.organizationId, session.organizationId)))
    .limit(1);
  if (inOrg.length === 0) {
    throw apiError('invalid_request', 'That person is not a member of this organization.');
  }
  await addToTeam(authDb, id, userId);
}

/** Idempotent: a person already in the team stays in it once. */
export async function addToTeam(authDb: AuthDb, teamId: string, userId: string): Promise<void> {
  const { db, t } = authDb;
  await db
    .insert(t.teamMember)
    .values({
      id: `teammember_${randomBytes(12).toString('hex')}`,
      teamId,
      userId,
      membershipKey: teamMembershipKey(teamId, userId),
      createdAt: new Date(),
    })
    .onConflictDoNothing();
  await syncTeamCounts(authDb, [teamId]);
}

export async function removeTeamMember(
  authDb: AuthDb,
  session: SignedInSession,
  id: string,
  userId: string,
): Promise<void> {
  const team = await teamIn(authDb, session.organizationId, id);
  if (!team.members.some((m) => m.userId === userId)) {
    throw apiError('not_found', 'That person is not in this team.');
  }
  const { db, t } = authDb;
  await db
    .delete(t.teamMember)
    .where(and(eq(t.teamMember.teamId, id), eq(t.teamMember.userId, userId)));
  await db
    .update(t.session)
    .set({ activeTeamId: null })
    .where(and(eq(t.session.userId, userId), eq(t.session.activeTeamId, id)));
  await syncTeamCounts(authDb, [id]);
}
