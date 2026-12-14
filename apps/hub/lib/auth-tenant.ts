/**
 * The organization and team every password hub has, and who belongs to them.
 *
 * A hub is one tenant (see `@agentbox/core`'s `tenant.ts`): one organization
 * `DEFAULT_ORGANIZATION_ID` and one team `DEFAULT_TEAM_ID`, written with those
 * fixed ids rather than through better-auth's `createOrganization`, which would
 * mint random ones. Every write is an insert that does nothing on conflict, keyed
 * on a deterministic id, so concurrent boots converge on the same rows instead of
 * racing into duplicates.
 *
 * Plain node: imported from `lib/auth.ts`, which `server.ts` loads under tsx.
 */
import { createHash } from 'node:crypto';
import { and, asc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { DEFAULT_ORGANIZATION_ID, DEFAULT_TEAM_ID } from '@agentbox/core';
import type { AuthDb } from './db/index';
import { type MemberRole, toMemberRole } from './permissions';

/** Marks the one-time "everyone already here becomes an owner" pass as done. */
const BACKFILL_MARKER = 'tenant-backfill-v1';

/** better-auth's own `teamMember.membershipKey`: base64url(sha256(JSON [teamId, userId])). */
export function teamMembershipKey(teamId: string, userId: string): string {
  return createHash('sha256')
    .update(JSON.stringify([teamId, userId]))
    .digest('base64url');
}

async function addOwner(authDb: AuthDb, userId: string, now: Date): Promise<void> {
  const { db, t } = authDb;
  await db
    .insert(t.member)
    .values({
      id: `member_${DEFAULT_ORGANIZATION_ID}_${userId}`,
      organizationId: DEFAULT_ORGANIZATION_ID,
      userId,
      role: 'owner',
      createdAt: now,
    })
    .onConflictDoNothing();
}

async function addToDefaultTeam(authDb: AuthDb, userId: string, now: Date): Promise<void> {
  const { db, t } = authDb;
  await db
    .insert(t.teamMember)
    .values({
      id: `teammember_${DEFAULT_TEAM_ID}_${userId}`,
      teamId: DEFAULT_TEAM_ID,
      userId,
      membershipKey: teamMembershipKey(DEFAULT_TEAM_ID, userId),
      createdAt: now,
    })
    .onConflictDoNothing();
}

async function isMemberOfDefault(authDb: AuthDb, userId: string): Promise<boolean> {
  const { db, t } = authDb;
  const rows = await db
    .select({ id: t.member.id })
    .from(t.member)
    .where(and(eq(t.member.userId, userId), eq(t.member.organizationId, DEFAULT_ORGANIZATION_ID)))
    .limit(1);
  return rows.length > 0;
}

/**
 * Removed from the hub. The env admin is the operator's recovery account, but a
 * removal of that account must survive a boot: otherwise the person removed is
 * back as an owner at the next restart. Changing AGENTBOX_HUB_ADMIN_EMAIL (or a
 * new invitation) is the way back.
 */
async function isDeactivated(authDb: AuthDb, userId: string): Promise<boolean> {
  const { db, t } = authDb;
  const rows = await db
    .select({ at: t.user.deactivatedAt })
    .from(t.user)
    .where(eq(t.user.id, userId))
    .limit(1);
  return Boolean(rows[0]?.at);
}

/**
 * Make sure the default organization and team exist and the hub has an owner.
 *
 * - The organization is created as "Default" once and never renamed here, so an
 *   owner's rename survives every later boot.
 * - The env admin (`adminUserId`) is an owner whenever they have no membership in
 *   the default organization: it is the operator's recovery account. A role
 *   someone gave them since is left alone, and so is a removal (deactivated).
 * - Once per database (the marker row), every user who already existed without
 *   any membership becomes an owner and joins the default team. This is the 1.6
 *   upgrade: those users had full access before. It is not repeated, so a member
 *   an owner removes later does not come back on the next boot.
 * - Sessions created before the upgrade get the default organization (and team)
 *   as their active one.
 */
export async function ensureDefaultTenant(
  authDb: AuthDb,
  opts: { adminUserId?: string | null; now?: Date } = {},
): Promise<void> {
  const { db, t, meta } = authDb;
  const now = opts.now ?? new Date();

  await db
    .insert(t.organization)
    .values({ id: DEFAULT_ORGANIZATION_ID, name: 'Default', slug: 'default', createdAt: now })
    .onConflictDoNothing();
  const org = await db
    .select({ id: t.organization.id })
    .from(t.organization)
    .where(eq(t.organization.id, DEFAULT_ORGANIZATION_ID))
    .limit(1);
  if (org.length === 0) {
    throw new Error(
      `cannot create the default organization: the slug "default" belongs to another organization`,
    );
  }
  await db
    .insert(t.team)
    .values({
      id: DEFAULT_TEAM_ID,
      name: 'Default',
      organizationId: DEFAULT_ORGANIZATION_ID,
      memberCount: 0,
      createdAt: now,
      updatedAt: now,
    })
    .onConflictDoNothing();

  if (
    opts.adminUserId &&
    !(await isMemberOfDefault(authDb, opts.adminUserId)) &&
    !(await isDeactivated(authDb, opts.adminUserId))
  ) {
    await addOwner(authDb, opts.adminUserId, now);
    await addToDefaultTeam(authDb, opts.adminUserId, now);
  }

  const done = await db
    .select({ key: meta.key })
    .from(meta)
    .where(eq(meta.key, BACKFILL_MARKER))
    .limit(1);
  if (done.length === 0) {
    const orphans = await db
      .select({ id: t.user.id })
      .from(t.user)
      .leftJoin(t.member, eq(t.member.userId, t.user.id))
      .where(isNull(t.member.id));
    for (const { id } of orphans) await addOwner(authDb, id, now);
    // Every member of the default organization who is in none of its teams.
    const teamless = await db
      .select({ userId: t.member.userId })
      .from(t.member)
      .where(
        and(
          eq(t.member.organizationId, DEFAULT_ORGANIZATION_ID),
          sql`not exists (select 1 from ${t.teamMember} inner join ${t.team} on ${t.team.id} = ${t.teamMember.teamId} where ${t.teamMember.userId} = ${t.member.userId} and ${t.team.organizationId} = ${DEFAULT_ORGANIZATION_ID})`,
        ),
      );
    for (const { userId } of teamless) await addToDefaultTeam(authDb, userId, now);
    await db
      .insert(meta)
      .values({ key: BACKFILL_MARKER, value: now.toISOString() })
      .onConflictDoNothing();
  }

  // better-auth keeps `team.memberCount` itself on every team change; the rows
  // above bypass it, so bring the count back in line.
  await db
    .update(t.team)
    .set({
      memberCount: sql`(select count(*) from ${t.teamMember} where ${t.teamMember.teamId} = ${DEFAULT_TEAM_ID})`,
    })
    .where(eq(t.team.id, DEFAULT_TEAM_ID));

  const defaultMembers = db
    .select({ userId: t.member.userId })
    .from(t.member)
    .where(eq(t.member.organizationId, DEFAULT_ORGANIZATION_ID));
  await db
    .update(t.session)
    .set({ activeOrganizationId: DEFAULT_ORGANIZATION_ID })
    .where(and(isNull(t.session.activeOrganizationId), inArray(t.session.userId, defaultMembers)));
  const defaultTeamMembers = db
    .select({ userId: t.teamMember.userId })
    .from(t.teamMember)
    .where(eq(t.teamMember.teamId, DEFAULT_TEAM_ID));
  await db
    .update(t.session)
    .set({ activeTeamId: DEFAULT_TEAM_ID })
    .where(
      and(
        isNull(t.session.activeTeamId),
        eq(t.session.activeOrganizationId, DEFAULT_ORGANIZATION_ID),
        inArray(t.session.userId, defaultTeamMembers),
      ),
    );
}

/** The user's teams inside one organization (`teamMember` has no organization column). */
export async function teamIdsIn(
  authDb: AuthDb,
  userId: string,
  organizationId: string,
): Promise<string[]> {
  const { db, t } = authDb;
  const rows = await db
    .select({ teamId: t.teamMember.teamId })
    .from(t.teamMember)
    .innerJoin(t.team, eq(t.team.id, t.teamMember.teamId))
    .where(and(eq(t.teamMember.userId, userId), eq(t.team.organizationId, organizationId)))
    .orderBy(asc(t.teamMember.createdAt));
  return rows.map((r) => r.teamId);
}

export interface Membership {
  organizationId: string;
  memberRole: MemberRole;
  teamIds: string[];
  /** The requested team when the user is in it, else their first team in the organization. */
  teamId: string | null;
}

/**
 * Where a user stands: in `preferredOrganizationId` when they are a member of it,
 * else in the default organization, else in the first one they joined. Null when
 * they belong to none.
 */
export async function resolveMembership(
  authDb: AuthDb,
  userId: string,
  preferred: { organizationId?: string | null; teamId?: string | null } = {},
): Promise<Membership | null> {
  const { db, t } = authDb;
  const rows = await db
    .select({ organizationId: t.member.organizationId, role: t.member.role })
    .from(t.member)
    .where(eq(t.member.userId, userId))
    .orderBy(asc(t.member.createdAt));
  if (rows.length === 0) return null;
  const pick =
    rows.find((r) => r.organizationId === preferred.organizationId) ??
    rows.find((r) => r.organizationId === DEFAULT_ORGANIZATION_ID) ??
    rows[0]!;
  const teamIds = await teamIdsIn(authDb, userId, pick.organizationId);
  const teamId =
    preferred.teamId && teamIds.includes(preferred.teamId)
      ? preferred.teamId
      : (teamIds[0] ?? null);
  return {
    organizationId: pick.organizationId,
    memberRole: toMemberRole(pick.role),
    teamIds,
    teamId,
  };
}
