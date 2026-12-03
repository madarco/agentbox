// The first step of a removal: the person's access ends. Their membership
// goes (unless they are the last owner), their devices are revoked before their
// sessions end, their invitations are cancelled (the ones they sent and the
// ones addressed to them), and the user row is marked deactivated: it stays, so
// history, activity and commits keep the name.
import { and, eq, isNull } from 'drizzle-orm';
import type { AuthDb } from '@/lib/db/index';
import { afterMembershipDropped, deleteMembership } from './members';
import { cancelInvitationsTo } from './invitations';
import type { PlannedItem, RemovalStepDef, RemovalTarget } from './removal';

export interface AccessStepDeps {
  authDb(): Promise<AuthDb>;
  /** The person's devices that still work, in the organization. */
  devices(userId: string, organizationId: string): { id: string; label: string }[];
  now?(): Date;
}

export const ACCESS_STEP = 'access';
const MEMBERSHIP = 'membership';

export function accessRemovalStep(deps: AccessStepDeps): RemovalStepDef {
  return {
    name: ACCESS_STEP,
    title: 'Access',
    order: 10,
    async plan(t: RemovalTarget): Promise<PlannedItem[]> {
      const devices = deps.devices(t.userId, t.organizationId);
      return [
        {
          id: MEMBERSHIP,
          label: `Membership, sessions, trusted browsers and pending invitations of ${t.name}`,
        },
        ...devices.map((d) => ({ id: `device:${d.id}`, label: `Device ${d.label}` })),
      ];
    },
    async run(t, item) {
      // The devices are revoked by the membership item (before the sessions
      // end); their own items only confirm it on a retry.
      if (item.id.startsWith('device:')) {
        const id = item.id.slice('device:'.length);
        const still = deps.devices(t.userId, t.organizationId).some((d) => d.id === id);
        return still ? { retry: 'still active' } : 'revoked';
      }
      const authDb = await deps.authDb();
      const { db, t: tables } = authDb;
      const member = await db
        .select({ id: tables.member.id })
        .from(tables.member)
        .where(
          and(eq(tables.member.id, t.memberId), eq(tables.member.organizationId, t.organizationId)),
        )
        .limit(1);
      // The only throw: refused before anything changed (the last owner).
      if (member[0]) {
        await deleteMembership(
          authDb,
          t.organizationId,
          { id: t.memberId, userId: t.userId },
          t.self
            ? "You are the last owner, so you can't leave. Make someone else an owner first."
            : "The organization's last owner can't be removed.",
        );
      }
      // From here the membership is gone: a failure is retried, never thrown,
      // or the job holding the rest of the removal would be lost with it.
      try {
        await afterMembershipDropped(authDb, t.organizationId, t.userId);
        // Deactivated only with no membership left: on a hub with several
        // organizations, the others keep them.
        const left = await db
          .select({ id: tables.member.id })
          .from(tables.member)
          .where(eq(tables.member.userId, t.userId))
          .limit(1);
        if (left.length === 0) {
          await db
            .update(tables.user)
            .set({ deactivatedAt: (deps.now?.() ?? new Date()).toISOString() })
            .where(and(eq(tables.user.id, t.userId), isNull(tables.user.deactivatedAt)));
        }
        const n = await cancelInvitationsTo(authDb, t.organizationId, t.email);
        return n > 0 ? `cancelled ${String(n)} invitation(s) addressed to ${t.email}` : undefined;
      } catch (err) {
        return { retry: err instanceof Error ? err.message : String(err) };
      }
    },
  };
}
