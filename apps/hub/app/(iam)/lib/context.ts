// Who an `(iam)` or `(user)` procedure acts for. The one place these modules
// read the caller: Phase 3 moves the organization onto `context.tenant`, and
// only this file changes.
import { apiError } from '@agentbox/hub-api';
import { authMode } from '@/lib/auth-config';
import { type AuthDb, getAuthDb } from '@/lib/db/index';
import { hub } from '@/lib/orpc';
import { hasPermission, type Permission } from '@/lib/permissions';
import { getSession, type HubSession, type HubSessionUser } from '@/lib/session';
import { twoFactorRequirementUnmet } from '@/lib/two-factor-requirement';

export type SignedInSession = HubSession & { user: HubSessionUser };

export const NO_USERS = 'This hub has no user accounts: it is a local hub.';
export const SIGN_IN = 'Sign in first.';
export const ROLE_FORBIDS = "Your role can't do this. Ask an owner or admin.";
export const TWO_FACTOR_OWED =
  'Your organization requires two-step sign-in. Set it up in Settings > Security first.';

function requireUsers(): void {
  if (authMode() !== 'password') throw apiError('not_found', NO_USERS);
}

/** The signed-in member, in their active organization. */
export async function memberSession(headers: Headers): Promise<SignedInSession> {
  requireUsers();
  const session = await getSession(headers);
  if (!session?.user) throw apiError('unauthorized', SIGN_IN);
  return session as SignedInSession;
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
    const session = await memberSession(context.headers);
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
