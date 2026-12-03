// The `(user)` procedures: who is signed in, and their own profile. Served at
// /api/v1/me and /api/rpc/user/*.
import { eq } from 'drizzle-orm';
import { apiError, type Me } from '@agentbox/hub-api';
import type { AuthDb } from '@/lib/db/index';
import { hub } from '@/lib/orpc';
import { twoFactorRequirementUnmet } from '@/lib/two-factor-requirement';
import { member, type SignedInSession } from '@/app/(iam)/lib/context';

export async function describeMe(authDb: AuthDb, session: SignedInSession): Promise<Me> {
  const { db, t } = authDb;
  const [users, orgs, unmet] = await Promise.all([
    db.select().from(t.user).where(eq(t.user.id, session.user.id)).limit(1),
    db
      .select({ id: t.organization.id, name: t.organization.name })
      .from(t.organization)
      .where(eq(t.organization.id, session.organizationId))
      .limit(1),
    twoFactorRequirementUnmet(authDb, {
      userId: session.user.id,
      organizationId: session.organizationId,
    }),
  ]);
  const user = users[0];
  const org = orgs[0];
  if (!user || !org) throw apiError('not_found', 'You are not a member of this organization.');
  return {
    user: {
      id: user.id,
      name: user.name,
      email: user.email,
      image: user.image ?? null,
      createdAt: new Date(user.createdAt).toISOString(),
    },
    organization: { id: org.id, name: org.name },
    role: session.memberRole,
    teamIds: session.teamIds,
    teamId: session.teamId,
    twoFactorEnabled: Boolean(user.twoFactorEnabled),
    setupRequired: unmet,
  };
}

const p = hub.user;

export const userRouter = hub.user.router({
  me: p.me.use(member()).handler(({ context }) => describeMe(context.authDb, context.session)),

  // Your own name is not a write the two-factor requirement holds back.
  updateMe: p.updateMe.use(member()).handler(async ({ context, input }) => {
    const { db, t } = context.authDb;
    await db
      .update(t.user)
      .set({ name: input.name, updatedAt: new Date() })
      .where(eq(t.user.id, context.session.user.id));
    return describeMe(context.authDb, context.session);
  }),
});
