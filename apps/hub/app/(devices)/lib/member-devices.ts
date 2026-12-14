// What a membership change does to that person's devices, called by the IAM
// procedures (`app/(iam)/lib/members.ts`). A hub with no device service (a
// local hub, or vercel) has no devices to touch.
import type { MemberRole } from '@/lib/permissions';

/** Their devices act with the new role from their next request. */
export function memberRoleChanged(userId: string, organizationId: string, role: MemberRole): void {
  globalThis.__AGENTBOX_HUB_DEVICES?.setOwnerRole(userId, organizationId, role);
}

/**
 * They left or were removed: every device of theirs in that organization is
 * revoked (its open streams close) and refused from then on. Returns the ids.
 */
export function memberRemoved(userId: string, organizationId: string): string[] {
  const devices = globalThis.__AGENTBOX_HUB_DEVICES;
  if (!devices) return [];
  devices.setOwnerRole(userId, organizationId, null);
  return devices.revokeUser(userId, organizationId);
}
