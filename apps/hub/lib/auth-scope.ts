/**
 * `GET /api/auth/hub-scope`: the caller's organization, team and role, which the
 * gate (proxy.ts) stamps on every request of a signed-in user. The gate cannot
 * open the auth database itself (see `probeSession` there), so it asks this.
 *
 * The session may come from better-auth's 5-minute cookie cache, but the
 * membership never does: it is read from the member tables on every call, so a
 * removed member is refused, and a demoted one loses the role, on their next
 * request. Answers `null` when the user is in no organization. `twoFactorOwed`
 * is read the same way, so turning the requirement on applies at once.
 *
 * A better-auth plugin rather than a Next route: `/api/auth` is the one prefix
 * the gate's matcher leaves out, so this cannot recurse into the gate.
 */
import type { BetterAuthPlugin } from 'better-auth';
import { createAuthEndpoint, sessionMiddleware } from 'better-auth/api';
import { resolveMembership } from './auth-tenant';
import type { AuthDb } from './db/index';
import type { SessionMembership } from './request-scope';
import { twoFactorRequirementUnmet } from './two-factor-requirement';

export function hubScopePlugin(authDb: AuthDb): BetterAuthPlugin {
  return {
    id: 'agentbox-hub-scope',
    endpoints: {
      hubScope: createAuthEndpoint(
        '/hub-scope',
        { method: 'GET', use: [sessionMiddleware] },
        async (ctx) => {
          const { session, user } = ctx.context.session;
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
        },
      ),
    },
  };
}
