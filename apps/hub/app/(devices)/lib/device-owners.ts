// Who a device belongs to, read from the auth database: the hub's first owner
// (the owner of devices enrolled before devices had owners, and of a device the
// operator enrolls with the API key and the admin token), every person's
// current role (a device acts with its owner's), and display names.
//
// Plain node with relative imports: server.ts loads it under tsx at boot.
import { and, asc, eq, inArray, like } from 'drizzle-orm';
import { DEFAULT_ORGANIZATION_ID } from '@agentbox/core';
import type { AuthDb } from '../../../lib/db/index';
import { toMemberRole } from '../../../lib/permissions';
import type { DeviceRepo, DeviceService } from './devices';

/** How often the roles are re-read, for a change made outside the hub's own member procedures. */
export const OWNER_ROLES_RELOAD_MS = 30_000;

/**
 * The organization's first owner: the env admin when they are an owner of it,
 * else its oldest owner. `owners` is how many it has, so the upgrade knows
 * whether its pick may be wrong. Null when it has none.
 */
export async function firstOwner(
  authDb: AuthDb,
  organizationId: string = DEFAULT_ORGANIZATION_ID,
  adminEmail: string | undefined = process.env.AGENTBOX_HUB_ADMIN_EMAIL,
): Promise<{ userId: string; owners: number } | null> {
  const { db, t } = authDb;
  const rows = await db
    .select({ userId: t.member.userId, email: t.user.email })
    .from(t.member)
    .innerJoin(t.user, eq(t.user.id, t.member.userId))
    .where(and(eq(t.member.organizationId, organizationId), like(t.member.role, '%owner%')))
    .orderBy(asc(t.member.createdAt));
  if (rows.length === 0) return null;
  const admin = adminEmail?.trim().toLowerCase();
  const pick = (admin ? rows.find((r) => r.email.toLowerCase() === admin) : undefined) ?? rows[0]!;
  return { userId: pick.userId, owners: rows.length };
}

/** Every membership, as the device service records roles. */
export async function memberRoles(
  authDb: AuthDb,
): Promise<{ userId: string; organizationId: string; role: ReturnType<typeof toMemberRole> }[]> {
  const { db, t } = authDb;
  const rows = await db
    .select({
      userId: t.member.userId,
      organizationId: t.member.organizationId,
      role: t.member.role,
    })
    .from(t.member);
  return rows.map((r) => ({ ...r, role: toMemberRole(r.role) }));
}

/** Display names (the name, else the email) by user id. Unknown ids are left out. */
export async function userNames(authDb: AuthDb, ids: string[]): Promise<Map<string, string>> {
  const unique = [...new Set(ids)];
  if (unique.length === 0) return new Map();
  const { db, t } = authDb;
  const rows = await db
    .select({ id: t.user.id, name: t.user.name, email: t.user.email })
    .from(t.user)
    .where(inArray(t.user.id, unique));
  return new Map(rows.map((r) => [r.id, r.name || r.email]));
}

/**
 * Re-read every role into the device service, then revoke the devices of
 * anyone no longer a member of their device's organization: a removal the
 * hub's own member procedures did not make (they revoke at once) still closes
 * the device's streams and keeps its token dead if the person comes back. A
 * reload overtaken by a recorded change is dropped.
 */
export async function reloadOwnerRoles(devices: DeviceService, authDb: AuthDb): Promise<void> {
  const seen = devices.ownerRolesGeneration();
  const roles = await memberRoles(authDb);
  if (!devices.replaceOwnerRoles(roles, seen)) return;
  // Never on an empty answer: a hub always has an owner, so that is a fault.
  if (roles.length === 0) return;
  const members = new Set(roles.map((r) => `${r.organizationId}\0${r.userId}`));
  for (const d of devices.list()) {
    if (d.revokedAt !== null || d.userId === null) continue;
    if (!members.has(`${d.organizationId}\0${d.userId}`)) devices.revoke(d.id);
  }
}

/**
 * At boot: give every device without an owner to its organization's first
 * owner (once per devices database; unconfirmed when that organization has
 * several owners), then load the roles. An organization with no owner yet
 * keeps its devices ownerless until a later boot.
 */
export async function prepareDeviceOwners(
  devices: DeviceService,
  repo: Pick<DeviceRepo, 'list' | 'backfillOwners'>,
  authDb: AuthDb,
  log: (line: string) => void,
): Promise<void> {
  const orgs = new Set(repo.list().flatMap((d) => (d.userId === null ? [d.organizationId] : [])));
  const owners = new Map<string, { userId: string; unconfirmed: boolean }>();
  for (const org of orgs) {
    const first = await firstOwner(authDb, org);
    if (first) owners.set(org, { userId: first.userId, unconfirmed: first.owners > 1 });
  }
  const n = repo.backfillOwners(owners);
  if (n) {
    log(
      `devices: ${String(n)} device(s) enrolled before owners now belong to their organization's first owner` +
        ([...owners.values()].some((o) => o.unconfirmed)
          ? ' (marked "check owner" on the Devices page)'
          : ''),
    );
  }
  await reloadOwnerRoles(devices, authDb);
}
