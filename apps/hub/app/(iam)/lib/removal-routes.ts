// What the members procedures need of a removal: the person as the job knows
// them, and the hub backend's removal slice (or, on a hub with no backend, the
// access step alone: such a hub has no boxes, subscriptions or keys to touch).
import { eq } from 'drizzle-orm';
import { apiError, type Removal } from '@agentbox/hub-api';
import type { AuthDb } from '@/lib/db/index';
import type { MemberRole } from '@/lib/permissions';
import { firstOwnerId } from './people';
import { accessRemovalStep } from './removal-access';
import type { RemovalResult, RemovalSlice, RemovalStepDef, RemovalTarget } from './removal';

export async function removalTarget(
  authDb: AuthDb,
  organizationId: string,
  member: { id: string; userId: string; role?: MemberRole },
  self: boolean,
): Promise<RemovalTarget> {
  const { db, t } = authDb;
  const rows = await db
    .select({ name: t.user.name, email: t.user.email })
    .from(t.user)
    .where(eq(t.user.id, member.userId))
    .limit(1);
  const user = rows[0];
  return {
    userId: member.userId,
    memberId: member.id,
    organizationId,
    name: user?.name || user?.email || member.userId,
    email: user?.email ?? '',
    ...(self ? { self: true } : {}),
    ...(member.role ? { role: member.role } : {}),
    firstOwnerId: await firstOwnerId(),
  };
}

export function removalSlice(): RemovalSlice | null {
  return globalThis.__AGENTBOX_HUB_BACKEND ?? null;
}

/** Turn a slice result into the procedure's answer or its error. */
export function unwrapRemoval(r: RemovalResult): Removal {
  if (r.ok) return r.removal;
  throw apiError(r.code, r.error);
}

/** No backend (the vercel profile): only the access step runs, at once; a retry is an error. */
export async function accessOnly(
  authDb: AuthDb,
  target: RemovalTarget,
  step: RemovalStepDef = accessRemovalStep({
    authDb: () => Promise.resolve(authDb),
    devices: () => [],
  }),
): Promise<void> {
  const out = await step.run!(target, { id: 'membership', label: 'membership' }, { wake: false });
  // With no job to retry it, a half-done access step is the caller's error: a
  // pending invitation left behind would be a way back in.
  if (out && typeof out === 'object' && 'retry' in out) {
    throw apiError('internal', `The member was removed, but not all of it finished: ${out.retry}`);
  }
}
