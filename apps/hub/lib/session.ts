/**
 * Who is calling, in which organization and team, with which role. The server
 * helper Phase 2 (pages, the `(iam)` procedures) and Phase 3 (per-request
 * organization) build on.
 *
 * The role and teams are always read from the membership tables, never from the
 * session cookie cache, so a role change or a removal applies on the next
 * request rather than when the 5-minute cache cookie lapses.
 */
import { DEFAULT_ORGANIZATION_ID, DEFAULT_TEAM_ID } from '@agentbox/core';
import { authMode } from './auth-config';
import type { MemberRole } from './permissions';

export interface HubSessionUser {
  id: string;
  email: string;
  name: string;
}

export interface HubSession {
  /** Null on a hub without users (localhost's token gate, or auth off). */
  user: HubSessionUser | null;
  organizationId: string;
  memberRole: MemberRole;
  /** The caller's teams inside {@link organizationId}. */
  teamIds: string[];
  /** The active team: the session's own when the caller is in it, else their first. */
  teamId: string | null;
}

/** What a hub without users acts as: the default organization's owner. */
const USERLESS_SESSION: HubSession = {
  user: null,
  organizationId: DEFAULT_ORGANIZATION_ID,
  memberRole: 'owner',
  teamIds: [DEFAULT_TEAM_ID],
  teamId: DEFAULT_TEAM_ID,
};

/**
 * The caller's session, or null when they are not signed in, belong to no
 * organization, or the hub is misconfigured (`locked`).
 *
 * `requestHeaders` defaults to the current request's (`next/headers`); pass them
 * explicitly from a route handler that has the `Request`, or from a test.
 */
export async function getSession(requestHeaders?: Headers): Promise<HubSession | null> {
  const mode = authMode();
  if (mode === 'off' || mode === 'token')
    return { ...USERLESS_SESSION, teamIds: [DEFAULT_TEAM_ID] };
  if (mode === 'locked') return null;

  const hdrs = requestHeaders ?? new Headers(await (await import('next/headers')).headers());
  const [{ getAuth }, { getAuthDb }, { resolveMembership }] = await Promise.all([
    import('./auth'),
    import('./db/index'),
    import('./auth-tenant'),
  ]);
  const auth = await getAuth();
  // Past the cookie cache: a removed member's deleted session must stop working
  // now, not when the 5-minute cache cookie lapses.
  const res = await auth.api.getSession({ headers: hdrs, query: { disableCookieCache: true } });
  if (!res) return null;

  // A session from before the upgrade, or a cookie cache minted then, has no
  // active organization: resolveMembership falls back to the default one.
  const s = res.session as { activeOrganizationId?: string | null; activeTeamId?: string | null };
  const m = await resolveMembership(await getAuthDb(), res.user.id, {
    organizationId: s.activeOrganizationId,
    teamId: s.activeTeamId,
  });
  if (!m) return null;
  return {
    user: { id: res.user.id, email: res.user.email, name: res.user.name },
    organizationId: m.organizationId,
    memberRole: m.memberRole,
    teamIds: m.teamIds,
    teamId: m.teamId,
  };
}
