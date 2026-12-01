// The caller's organizations: read the active one, list them, switch, rename,
// and the two-factor requirement.
import { and, asc, eq } from 'drizzle-orm';
import { apiError, type Organization } from '@agentbox/hub-api';
import type { AuthDb } from '@/lib/db/index';
import { hasPermission, toMemberRole } from '@/lib/permissions';
import { hasSecondFactor } from '@/lib/two-factor-requirement';
import type { SignedInSession } from './context';

export async function listOrganizations(
  authDb: AuthDb,
  session: SignedInSession,
): Promise<Organization[]> {
  const { db, t } = authDb;
  const rows = await db
    .select({
      id: t.organization.id,
      name: t.organization.name,
      slug: t.organization.slug,
      requireTwoFactor: t.organization.requireTwoFactor,
      role: t.member.role,
    })
    .from(t.member)
    .innerJoin(t.organization, eq(t.organization.id, t.member.organizationId))
    .where(eq(t.member.userId, session.user.id))
    .orderBy(asc(t.organization.name));
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    slug: r.slug,
    requireTwoFactor: Boolean(r.requireTwoFactor),
    role: toMemberRole(r.role),
    active: r.id === session.organizationId,
  }));
}

export async function activeOrganization(
  authDb: AuthDb,
  session: SignedInSession,
): Promise<Organization> {
  const org = (await listOrganizations(authDb, session)).find((o) => o.active);
  if (!org) throw apiError('not_found', 'You are not a member of this organization.');
  return org;
}

export async function updateOrganization(
  authDb: AuthDb,
  session: SignedInSession,
  input: { name?: string; requireTwoFactor?: boolean },
): Promise<Organization> {
  const { db, t } = authDb;
  const set: { name?: string; requireTwoFactor?: boolean } = {};
  if (input.name !== undefined) {
    if (!hasPermission(session.memberRole, 'renameOrganization')) {
      throw apiError('forbidden', 'Only owners and admins can rename the organization.');
    }
    set.name = input.name;
  }
  if (input.requireTwoFactor !== undefined) {
    if (!hasPermission(session.memberRole, 'manageOrganization')) {
      throw apiError('forbidden', 'Only an owner can change the two-step sign-in requirement.');
    }
    // Requiring it without having it would lock the owner out of the switch.
    if (input.requireTwoFactor && !(await hasSecondFactor(authDb, session.user.id))) {
      throw apiError(
        'invalid_request',
        'Set up two-step sign-in for your own account first, or this would lock you out.',
      );
    }
    set.requireTwoFactor = input.requireTwoFactor;
  }
  if (Object.keys(set).length > 0) {
    await db.update(t.organization).set(set).where(eq(t.organization.id, session.organizationId));
  }
  return activeOrganization(authDb, session);
}

/** `sent`'s cookies with every cookie `issued` set laid over them. */
function withIssuedCookies(sent: Headers, issued: Headers): Headers {
  const jar = new Map<string, string>();
  const put = (pair: string) => {
    const i = pair.indexOf('=');
    if (i > 0) jar.set(pair.slice(0, i).trim(), pair.slice(i + 1).trim());
  };
  for (const pair of (sent.get('cookie') ?? '').split(';')) put(pair);
  for (const c of issued.getSetCookie()) put(c.split(';')[0] ?? '');
  const next = new Headers(sent);
  next.set('cookie', Array.from(jar, ([k, v]) => `${k}=${v}`).join('; '));
  return next;
}

/**
 * Point the session at `organizationId` and a team the user is in there. Two
 * better-auth calls (they rewrite the session cookie, which a direct UPDATE on
 * the row would not); the second reads the cookie the first issued, since
 * `set-active-team` looks the team up in the session's active organization.
 */
export async function switchOrganization(
  authDb: AuthDb,
  session: SignedInSession,
  headers: Headers,
  organizationId: string,
): Promise<Organization> {
  const { db, t } = authDb;
  const membership = await db
    .select({ id: t.member.id })
    .from(t.member)
    .where(and(eq(t.member.userId, session.user.id), eq(t.member.organizationId, organizationId)))
    .limit(1);
  if (membership.length === 0) {
    throw apiError('forbidden', "You aren't a member of that organization.");
  }
  const team = await db
    .select({ id: t.team.id })
    .from(t.teamMember)
    .innerJoin(t.team, eq(t.team.id, t.teamMember.teamId))
    .where(and(eq(t.teamMember.userId, session.user.id), eq(t.team.organizationId, organizationId)))
    .limit(1);

  const { getAuth } = await import('@/lib/auth');
  const auth = await getAuth();
  const { headers: issued } = await auth.api.setActiveOrganization({
    headers,
    body: { organizationId },
    returnHeaders: true,
  });
  if (team[0]) {
    await auth.api.setActiveTeam({
      headers: withIssuedCookies(headers, issued),
      body: { teamId: team[0].id },
    });
  }
  const orgs = await listOrganizations(authDb, session);
  const org = orgs.find((o) => o.id === organizationId);
  if (!org) throw apiError('not_found', 'No such organization.');
  return { ...org, active: true };
}
