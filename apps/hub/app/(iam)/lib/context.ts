// Who an `(iam)` or `(user)` procedure acts for, and the one place these
// modules read the caller. The person comes from their better-auth session;
// the organization, team and role from the request scope the gate (proxy.ts)
// resolved and stamped for this very request (`lib/request-scope.ts`).
import { apiError } from '@agentbox/hub-api';
import { authMode } from '@/lib/auth-config';
import { type AuthDb, getAuthDb } from '@/lib/db/index';
import { and, eq } from 'drizzle-orm';
import { teamIdsIn } from '@/lib/auth-tenant';
import { hub, type HubRpcContext } from '@/lib/orpc';
import { hasPermission, type Permission } from '@/lib/permissions';
import type { HubSession, HubSessionUser } from '@/lib/session';
import { twoFactorRequirementUnmet } from '@/lib/two-factor-requirement';

export type SignedInSession = HubSession & { user: HubSessionUser };

export const NO_USERS = 'This hub has no user accounts: it is a local hub.';
export const SIGN_IN = 'Sign in first.';
export const ROLE_FORBIDS = "Your role can't do this. Ask an owner or admin.";
export const TWO_FACTOR_OWED =
  'Your organization requires two-step sign-in. Set it up in My profile > Security first.';

function requireUsers(): void {
  if (authMode() !== 'password') throw apiError('not_found', NO_USERS);
}

/** The signed-in member, in the organization this request acts in. */
export async function memberSession(context: HubRpcContext): Promise<SignedInSession> {
  requireUsers();
  const user = await currentUser(context.headers);
  if (!user) throw apiError('unauthorized', SIGN_IN);
  const authDb = await getAuthDb();
  const { db, t } = authDb;
  // The gate already refuses a session in no organization; this holds for a call
  // that never passed through it, whose scope is the default organization.
  const rows = await db
    .select({ id: t.member.id })
    .from(t.member)
    .where(and(eq(t.member.userId, user.id), eq(t.member.organizationId, context.organizationId)))
    .limit(1);
  if (rows.length === 0) throw apiError('unauthorized', SIGN_IN);
  const teamIds = await teamIdsIn(authDb, user.id, context.organizationId);
  return {
    user,
    organizationId: context.organizationId,
    memberRole: context.role,
    teamIds,
    teamId: context.teamId,
  };
}

/**
 * The signed-in user, whether or not they belong to an organization: someone
 * who was removed can still accept a new invitation.
 */
export async function signedInUser(headers: Headers): Promise<HubSessionUser> {
  requireUsers();
  const user = await currentUser(headers);
  if (!user) throw apiError('unauthorized', SIGN_IN);
  return user;
}

/** The signed-in user, member or not; null when signed out. Past the cookie cache. */
export async function currentUser(headers: Headers): Promise<HubSessionUser | null> {
  const { getAuth } = await import('@/lib/auth');
  const auth = await getAuth();
  const res = await auth.api.getSession({ headers, query: { disableCookieCache: true } });
  return res ? { id: res.user.id, email: res.user.email, name: res.user.name } : null;
}

export interface MemberOptions {
  permission?: Permission;
  /**
   * A write: refused while the organization requires a second factor the
   * caller does not have. Enrolment and reading are never refused.
   */
  write?: boolean;
}

/** Gate a procedure on a signed-in member, a permission and the two-factor requirement. */
export function member(opts: MemberOptions = {}) {
  return hub.middleware(async ({ context, next }) => {
    const session = await memberSession(context);
    if (opts.permission && !hasPermission(session.memberRole, opts.permission)) {
      throw apiError('forbidden', ROLE_FORBIDS);
    }
    const authDb = await getAuthDb();
    if (opts.write) await assertWritable(authDb, session);
    return next({ context: { session, authDb } });
  });
}

/** Refuse a write while the caller owes their organization a second factor. */
export async function assertWritable(authDb: AuthDb, session: SignedInSession): Promise<void> {
  if (
    await twoFactorRequirementUnmet(authDb, {
      userId: session.user.id,
      organizationId: session.organizationId,
    })
  ) {
    throw apiError('forbidden', TWO_FACTOR_OWED);
  }
}

/** For the public invitation procedures: only the database, nobody signed in. */
export const withAuthDb = hub.middleware(async ({ next }) => {
  requireUsers();
  return next({ context: { authDb: await getAuthDb() } });
});

export type { AuthDb };
