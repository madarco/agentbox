/**
 * The organization-wide two-factor requirement. When an owner turns it on,
 * anyone in the organization without a second factor keeps reading but cannot
 * write until they set one up; enrolment itself stays open. The page shell
 * sends them to Settings > Security, and every write procedure refuses them.
 *
 * A passkey counts as a second factor: signing in with one is never challenged
 * for a code (lib/auth.ts), so asking a passkey holder to add an authenticator
 * app as well would demand the weaker thing of someone who has the stronger.
 *
 * Plain node, no Next imports: the gate's per-request check (Phase 3) can call it.
 */
import { eq } from 'drizzle-orm';
import type { AuthDb } from './db/index';

export async function hasSecondFactor(authDb: AuthDb, userId: string): Promise<boolean> {
  const { db, t } = authDb;
  const [me, keys] = await Promise.all([
    db.select({ on: t.user.twoFactorEnabled }).from(t.user).where(eq(t.user.id, userId)).limit(1),
    db.select({ id: t.passkey.id }).from(t.passkey).where(eq(t.passkey.userId, userId)).limit(1),
  ]);
  return Boolean(me[0]?.on) || keys.length > 0;
}

export async function organizationRequiresTwoFactor(
  authDb: AuthDb,
  organizationId: string,
): Promise<boolean> {
  const { db, t } = authDb;
  const rows = await db
    .select({ required: t.organization.requireTwoFactor })
    .from(t.organization)
    .where(eq(t.organization.id, organizationId))
    .limit(1);
  return Boolean(rows[0]?.required);
}

/** Whether this person still owes their organization a second factor. */
export async function twoFactorRequirementUnmet(
  authDb: AuthDb,
  input: { userId: string; organizationId: string },
): Promise<boolean> {
  if (!(await organizationRequiresTwoFactor(authDb, input.organizationId))) return false;
  return !(await hasSecondFactor(authDb, input.userId));
}

/** Whether any organization the user is in requires a second factor. */
export async function anyOrganizationRequiresTwoFactor(
  authDb: AuthDb,
  userId: string,
): Promise<boolean> {
  const { db, t } = authDb;
  const rows = await db
    .select({ required: t.organization.requireTwoFactor })
    .from(t.member)
    .innerJoin(t.organization, eq(t.organization.id, t.member.organizationId))
    .where(eq(t.member.userId, userId));
  return rows.some((r) => Boolean(r.required));
}

/**
 * Whether removing one passkey would leave the user owing a second factor:
 * required somewhere, no authenticator app, and this is their last passkey.
 */
export async function passkeyRemovalLocksOut(authDb: AuthDb, userId: string): Promise<boolean> {
  if (!(await anyOrganizationRequiresTwoFactor(authDb, userId))) return false;
  const { db, t } = authDb;
  const [me, keys] = await Promise.all([
    db.select({ on: t.user.twoFactorEnabled }).from(t.user).where(eq(t.user.id, userId)).limit(1),
    db.select({ id: t.passkey.id }).from(t.passkey).where(eq(t.passkey.userId, userId)).limit(2),
  ]);
  return !me[0]?.on && keys.length <= 1;
}
