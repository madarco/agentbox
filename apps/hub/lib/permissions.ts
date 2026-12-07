/**
 * Roles inside an organization, and what each may do.
 *
 * - owner:  everything, including members, roles and everyone's devices.
 * - admin:  every write on projects and settings, and creates boxes; invites and
 *           removes admins and members, never an owner.
 * - member: works on every box of the organization (start, stop, git, services,
 *           VNC, checkpoints, reassign, approvals), enrolls and revokes their own
 *           PCs, and reads everything else. Attaching is the box owner's
 *           (lib/authz.ts).
 *
 * Pure: no runtime imports, safe on the client and in `proxy.ts`.
 */
import type { RequestActor } from './request-actor';

export type MemberRole = 'owner' | 'admin' | 'member';

/**
 * Whether members create boxes (and clone and restore them). On since a box
 * runs on its owner's own subscription and git identity: a member's box never
 * uses the hub-wide login or GitHub token.
 */
export const MEMBERS_CREATE_BOXES = true;

const CREATORS: readonly MemberRole[] = MEMBERS_CREATE_BOXES
  ? ['owner', 'admin', 'member']
  : ['owner', 'admin'];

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

  // Enrolled PCs. Everyone enrolls their own (approve, deny a code, see the
  // waiting ones); the device is theirs and acts with their role. Owners manage
  // every device: revoke, rename, clear the waiting codes, confirm an owner.
  enrollDevices: ['owner', 'admin', 'member'],
  manageDevices: ['owner'],
  viewDevices: ['owner', 'admin', 'member'],

  // Boxes: start, stop, destroy, git, services, checkpoints, VNC, reassign.
  manageBoxes: ['owner', 'admin', 'member'],
  // Create, clone and restore a box (MEMBERS_CREATE_BOXES).
  createBoxes: CREATORS,
  // Move a box onto another of its owner's subscriptions.
  switchBoxAccounts: ['owner', 'admin', 'member'],
  viewBoxes: ['owner', 'admin', 'member'],
  openBox: ['owner', 'admin', 'member'],

  // Projects and workspaces.
  manageProjects: ['owner', 'admin'],
  viewProjects: ['owner', 'admin', 'member'],

  // Host-action approvals a box asks for (git push, cp, host tools).
  answerApprovals: ['owner', 'admin', 'member'],
  viewApprovals: ['owner', 'admin', 'member'],

  // LLM subscriptions and accounts: they hold credentials. Each person adds,
  // signs in and removes their own (the procedures refuse another person's);
  // the hub-wide on-limit policy is an admin's.
  manageSubscriptions: ['owner', 'admin'],
  manageOwnSubscriptions: ['owner', 'admin', 'member'],
  viewSubscriptions: ['owner', 'admin', 'member'],

  // Skills library.
  manageSkills: ['owner', 'admin'],
  // A person's own skills: the library refuses another person's and the team's.
  manageOwnSkills: ['owner', 'admin', 'member'],
  viewSkills: ['owner', 'admin', 'member'],
  // The MCP servers library: definitions and their secrets (written, never read back).
  manageMcp: ['owner', 'admin'],
  viewMcp: ['owner', 'admin', 'member'],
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
  readCustody: ['owner', 'admin', 'member'],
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
    admin: "Every write except roles, owners and other people's devices",
    member: 'Works on every box, answers approvals, enrolls their own computers; reads the rest',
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
  /** The signed-in person (or a device's owner); null or absent for none. */
  userId?: string | null;
}

/** What the caller proved beyond its actor (the admin token, checked by the route). */
export interface OwnerProof {
  adminToken: boolean;
}

/**
 * Whether the caller may approve or deny an enrollment code. Any signed-in
 * member may: the device becomes theirs and acts with their role. So may the
 * API key, but only together with the admin token: the key alone travels to
 * the tray and every thin client, and an enrolled device's token is an elevated
 * credential (custody byte reads), so the key must not be able to mint one.
 * Never a device: a stolen laptop must not mint itself a spare token before it
 * is revoked. (No devices exist on a hub without the password profile, so other
 * actors never reach this.)
 */
export function canApproveDevices(
  caller: Caller,
  proof: OwnerProof = { adminToken: false },
): boolean {
  const { actor, role } = caller;
  if (actor.kind === 'session') return hasPermission(role, 'enrollDevices');
  return actor.kind === 'api-key' && proof.adminToken;
}

/**
 * Whether the caller manages every device (revoke, rename, clear codes,
 * confirm an owner): a signed-in owner, or the API key with the admin token.
 */
export function canManageAllDevices(
  caller: Caller,
  proof: OwnerProof = { adminToken: false },
): boolean {
  const { actor, role } = caller;
  if (actor.kind === 'session') return hasPermission(role, 'manageDevices');
  return actor.kind === 'api-key' && proof.adminToken;
}

/**
 * Whether the caller may mint a one-time sign-in link (lib/sign-in-links.ts):
 * only the API key together with the admin token, the credential that exists
 * on the hub's host and the machine that set it up. Never a session (an owner
 * in a browser must not become another member from the web UI) and never a
 * device token (a member's laptop must not be able to sign in as anyone else).
 */
export function canMintSignInLinks(
  caller: Caller,
  proof: OwnerProof = { adminToken: false },
): boolean {
  return caller.actor.kind === 'api-key' && proof.adminToken;
}

/**
 * Whether the caller may revoke or rename `device`: whoever manages every
 * device; its owner signed in; the device itself (`agentbox hub logout`). A
 * stolen laptop must not be able to lock its owner's other computers out, so a
 * device never reaches its siblings.
 */
export function canManageDevice(
  caller: Caller,
  device: { id: string; userId: string | null },
  proof: OwnerProof = { adminToken: false },
): boolean {
  if (canManageAllDevices(caller, proof)) return true;
  if (caller.actor.kind === 'device') return caller.actor.deviceId === device.id;
  return (
    caller.actor.kind === 'session' &&
    Boolean(caller.userId) &&
    device.userId === caller.userId &&
    hasPermission(caller.role, 'enrollDevices')
  );
}
