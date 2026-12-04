// People as other domains need them: a display name for a user id, whether a
// user belongs to an organization, and who the hub's first owner is. Every
// lookup answers empty on a hub without users (the localhost token gate), and
// never loads better-auth there.
import { and, asc, eq, inArray, isNull, like, sql } from 'drizzle-orm';
import { authMode } from '../../../lib/auth-config';
import { getAuthDb } from '../../../lib/db/index';

/**
 * Display names of `ids`, from the user table, so a person who left still has
 * a name on the boxes they owned. An id with no user row is left out.
 */
export async function userNames(ids: Iterable<string>): Promise<Map<string, string>> {
  const wanted = [...new Set(ids)].filter((id) => id.length > 0);
  if (wanted.length === 0 || authMode() !== 'password') return new Map();
  const { db, t } = await getAuthDb();
  const rows = await db
    .select({ id: t.user.id, name: t.user.name, email: t.user.email })
    .from(t.user)
    .where(inArray(t.user.id, wanted));
  return new Map(rows.map((r) => [r.id, r.name || r.email]));
}

/** The hub has user accounts (the password profile). */
export function hasUsers(): boolean {
  return authMode() === 'password';
}

/** People who are members of an organization and not deactivated. 0 on a hub without users. */
export async function activeMemberCount(): Promise<number> {
  if (authMode() !== 'password') return 0;
  const { db, t } = await getAuthDb();
  const rows = await db
    .select({ userId: t.member.userId })
    .from(t.member)
    .innerJoin(t.user, eq(t.user.id, t.member.userId))
    .where(isNull(t.user.deactivatedAt));
  return new Set(rows.map((r) => r.userId)).size;
}

/** `userId` is a member of `organizationId` now. False on a hub without users. */
export async function isMember(userId: string, organizationId: string): Promise<boolean> {
  if (authMode() !== 'password') return false;
  const { db, t } = await getAuthDb();
  const rows = await db
    .select({ id: t.member.id })
    .from(t.member)
    .where(and(eq(t.member.userId, userId), eq(t.member.organizationId, organizationId)))
    .limit(1);
  return rows.length > 0;
}

/** The user id of the member of `organizationId` with this email (any case), or null. */
export async function memberIdByEmail(
  email: string,
  organizationId: string,
): Promise<string | null> {
  if (authMode() !== 'password') return null;
  const { db, t } = await getAuthDb();
  const rows = await db
    .select({ id: t.user.id })
    .from(t.member)
    .innerJoin(t.user, eq(t.user.id, t.member.userId))
    .where(
      and(
        eq(t.member.organizationId, organizationId),
        sql`lower(${t.user.email}) = ${email.trim().toLowerCase()}`,
      ),
    )
    .limit(1);
  return rows[0]?.id ?? null;
}

/**
 * The person the hub's rows from before owners belong to: the env admin when
 * that account is an owner, else the earliest owner of any organization. Null
 * on a hub without users, or before anyone owns it.
 */
export async function firstOwnerId(
  adminEmail = process.env.AGENTBOX_HUB_ADMIN_EMAIL,
): Promise<string | null> {
  if (authMode() !== 'password') return null;
  const { db, t } = await getAuthDb();
  const owners = await db
    .select({ userId: t.member.userId, email: t.user.email })
    .from(t.member)
    .innerJoin(t.user, eq(t.user.id, t.member.userId))
    .where(like(t.member.role, '%owner%'))
    .orderBy(asc(t.member.createdAt));
  const admin = adminEmail?.trim().toLowerCase();
  const env = admin ? owners.find((o) => o.email.toLowerCase() === admin) : undefined;
  return (env ?? owners[0])?.userId ?? null;
}

/**
 * A once-per-database marker in the auth `meta` table, for upgrades that must
 * not repeat (a row an owner changes later must not be rewritten on a boot).
 */
export function authMarker(key: string): { done(): Promise<boolean>; mark(): Promise<void> } {
  return {
    async done() {
      const { db, meta } = await getAuthDb();
      const rows = await db.select({ key: meta.key }).from(meta).where(eq(meta.key, key)).limit(1);
      return rows.length > 0;
    },
    async mark() {
      const { db, meta } = await getAuthDb();
      await db.insert(meta).values({ key, value: new Date().toISOString() }).onConflictDoNothing();
    },
  };
}
