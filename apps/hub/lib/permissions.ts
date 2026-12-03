/**
 * Roles inside an organization, and what each may do.
 *
 * - owner:  everything, including members, roles and enrolled devices.
 * - admin:  every write on boxes, projects and settings; invites and removes
 *           admins and members, never an owner.
 * - member: reads. Sees the boxes, projects, approvals, usage and history,
 *           and can open a box's web UI, but changes nothing.
 *
 * Pure: no runtime imports, safe on the client and in `proxy.ts`.
 */
import type { RequestActor } from './request-actor';

export type MemberRole = 'owner' | 'admin' | 'member';

export const permissions = {
  // Organization
  manageOrganization: ['owner'],
  renameOrganization: ['owner', 'admin'],
  viewOrganizationSettings: ['owner', 'admin'],

  // Members and teams
  inviteMembers: ['owner', 'admin'],
  removeMember: ['owner', 'admin'],
  editMemberRole: ['owner'],
  viewMembers: ['owner', 'admin', 'member'],
  manageTeams: ['owner', 'admin'],
  viewTeams: ['owner', 'admin', 'member'],

  // Enrolled PCs: approving one hands out a hub credential, so owners only.
  manageDevices: ['owner'],
  viewDevices: ['owner', 'admin', 'member'],
  readPendingDevices: ['owner', 'admin'],

  // Boxes: create, start, stop, destroy, git, services, checkpoints.
  manageBoxes: ['owner', 'admin'],
  viewBoxes: ['owner', 'admin', 'member'],
  openBox: ['owner', 'admin', 'member'],

  // Projects and workspaces.
  manageProjects: ['owner', 'admin'],
  viewProjects: ['owner', 'admin', 'member'],

  // Host-action approvals a box asks for (git push, cp, host tools).
  answerApprovals: ['owner', 'admin'],
  viewApprovals: ['owner', 'admin', 'member'],

  // LLM subscriptions and accounts: they hold credentials.
  manageSubscriptions: ['owner', 'admin'],
  viewSubscriptions: ['owner', 'admin', 'member'],

  // Skills library.
  manageSkills: ['owner', 'admin'],
  viewSkills: ['owner', 'admin', 'member'],
  // Comparing, pulling and sending skills with an enrolled PC: acts on the owner's machine.
  actOnMachines: ['owner'],

  // Usage, history and benchmarks.
  viewUsage: ['owner', 'admin', 'member'],
  shareUsage: ['owner', 'admin'],
  viewHistory: ['owner', 'admin', 'member'],
  manageBenchmarks: ['owner', 'admin'],
  viewBenchmarks: ['owner', 'admin', 'member'],

  // Hub settings: providers, git accounts, files, system.
  manageSettings: ['owner', 'admin'],
  viewSettings: ['owner', 'admin', 'member'],
  // What custody holds (agent credentials, project secrets, keys), names included.
  readCustody: ['owner', 'admin'],
} as const satisfies Record<string, readonly MemberRole[]>;

export type Permission = keyof typeof permissions;

/** Higher number, more permissions. */
export const roleHierarchy: Record<MemberRole, number> = { owner: 3, admin: 2, member: 1 };

/** What an unknown or missing role falls back to. */
export const LEAST_PRIVILEGED_ROLE: MemberRole = 'member';

export function hasPermission(role: MemberRole, permission: Permission): boolean {
  return (permissions[permission] as readonly MemberRole[]).includes(role);
}

/**
 * Why `role` may not use a control that needs `permission`, for the page to show;
 * undefined when it may.
 */
export function deniedReason(role: MemberRole, permission: Permission): string | undefined {
  if (hasPermission(role, permission)) return undefined;
  const least = (['member', 'admin', 'owner'] as const).find((r) => hasPermission(r, permission));
  return `Needs the ${getRoleDisplayName(least ?? 'owner')} role`;
}

export function isRoleHigherOrEqual(a: MemberRole, b: MemberRole): boolean {
  return roleHierarchy[a] >= roleHierarchy[b];
}

export function isValidRole(role: string | null | undefined): role is MemberRole {
  return role === 'owner' || role === 'admin' || role === 'member';
}

/**
 * Coerce whatever the database holds into a role, defaulting to the least
 * privileged. better-auth stores a member with several roles as a comma list
 * (`"owner,admin"`); the highest one counts.
 */
export function toMemberRole(role: string | null | undefined): MemberRole {
  let best: MemberRole | null = null;
  for (const part of (role ?? '').split(',')) {
    const r = part.trim();
    if (isValidRole(r) && (best === null || roleHierarchy[r] > roleHierarchy[best])) best = r;
  }
  return best ?? LEAST_PRIVILEGED_ROLE;
}

export function getRoleDisplayName(role: MemberRole): string {
  return { owner: 'Owner', admin: 'Admin', member: 'Member' }[role];
}

export function getRoleDescription(role: MemberRole): string {
  return {
    owner: 'Full control, including members, roles and devices',
    admin: 'Every write except roles, owners and devices',
    member: 'Read-only: boxes, projects, approvals and usage',
  }[role];
}

/** Roles `role` may hand out: its own and everything below, or none without `inviteMembers`. */
export function getAssignableRoles(role: MemberRole): MemberRole[] {
  if (!hasPermission(role, 'inviteMembers')) return [];
  return (['owner', 'admin', 'member'] as const).filter((r) => isRoleHigherOrEqual(role, r));
}

/**
 * Can `actor` change or remove a member holding `target`? An admin manages admins
 * and members, never an owner.
 */
export function canManageMember(actor: MemberRole, target: MemberRole): boolean {
  if (!hasPermission(actor, 'removeMember')) return false;
  return isRoleHigherOrEqual(actor, target);
}

/** Who is asking: the gate's actor and the role it resolved for them (`lib/request-scope.ts`). */
export interface Caller {
  actor: RequestActor;
  role: MemberRole;
}

/** What the caller proved beyond its actor (the admin token, checked by the route). */
export interface OwnerProof {
  adminToken: boolean;
}

/**
 * Whether the caller may enroll a new device (approve, deny, clear pending). A
 * signed-in owner may; so may the API key, but only together with the admin
 * token: the key alone travels to the tray and every thin client, and an
 * enrolled device's token is an elevated credential (custody byte reads), so
 * the key must not be able to mint one. Never a device: a stolen laptop must not
 * mint itself a spare token before it is revoked. (No devices exist on a hub
 * without the password profile, so other actors never reach this.)
 */
export function canApproveDevices(
  caller: Caller,
  proof: OwnerProof = { adminToken: false },
): boolean {
  const { actor, role } = caller;
  if (actor.kind === 'session') return hasPermission(role, 'manageDevices');
  return actor.kind === 'api-key' && proof.adminToken;
}

/**
 * Whether the caller may revoke or rename device `id`: whoever may approve
 * devices may touch any device; a device only itself (`agentbox hub logout`).
 * A stolen laptop must not be able to lock the owner's other computers out.
 */
export function canManageDevice(
  caller: Caller,
  id: string,
  proof: OwnerProof = { adminToken: false },
): boolean {
  if (canApproveDevices(caller, proof)) return true;
  return caller.actor.kind === 'device' && caller.actor.deviceId === id;
}
