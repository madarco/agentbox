/**
 * `GET /api/auth/hub-scope`: the caller's user id, organization, team and role, which the
 * gate (proxy.ts) stamps on every request of a signed-in user. The gate cannot
 * open the auth database itself (see `probeSession` there), so it asks this.
 *
 * Neither the session nor the membership comes from better-auth's 5-minute
 * cookie cache: both are read from the store on every call, so an ended session
 * or a removed member is refused, and a demoted one loses the role, on their
 * next request. Answers `null` when the user is in no organization. `twoFactorOwed`
 * is read the same way, so turning the requirement on applies at once.
 *
 * A better-auth plugin rather than a Next route: `/api/auth` is the one prefix
 * the gate's matcher leaves out, so this cannot recurse into the gate.
 */
import type { BetterAuthPlugin } from 'better-auth';
import { APIError, createAuthEndpoint, getSessionFromCtx } from 'better-auth/api';
import { resolveMembership } from './auth-tenant';
import type { AuthDb } from './db/index';
import type { SessionMembership } from './request-scope';
import { twoFactorRequirementUnmet } from './two-factor-requirement';

export function hubScopePlugin(authDb: AuthDb): BetterAuthPlugin {
  return {
    id: 'agentbox-hub-scope',
    endpoints: {
      hubScope: createAuthEndpoint('/hub-scope', { method: 'GET' }, async (ctx) => {
        // Past the cookie cache: a session the hub ended (a removal, a password
        // change, the two-step requirement) is refused on its next request.
        const found = await getSessionFromCtx(ctx, { disableCookieCache: true });
        if (!found) throw new APIError('UNAUTHORIZED', { message: 'Sign in first.' });
        const { session, user } = found;
        const s = session as {
          activeOrganizationId?: string | null;
          activeTeamId?: string | null;
        };
        const m = await resolveMembership(authDb, user.id, {
          organizationId: s.activeOrganizationId,
          teamId: s.activeTeamId,
        });
        const body: SessionMembership | null = m
          ? {
              userId: user.id,
              organizationId: m.organizationId,
              teamId: m.teamId,
              role: m.memberRole,
              twoFactorOwed: await twoFactorRequirementUnmet(authDb, {
                userId: user.id,
                organizationId: m.organizationId,
              }),
            }
          : null;
        return ctx.json(body);
      }),
    },
  };
}
