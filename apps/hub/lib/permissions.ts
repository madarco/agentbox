/**
 * Roles inside an organization, and what each may do.
 *
 * - owner:  everything, including members, roles and enrolled devices.
 * - admin:  every write on boxes, projects and settings; invites and removes
 *           admins and members, never an owner.
 * - member: reads. Sees the boxes, projects, approvals, usage and history,
 *           and can open a box's web UI, but changes nothing.
 *
 * Pure: no imports, safe on the client and in `proxy.ts`.
 */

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

  // Usage, history and benchmarks.
  viewUsage: ['owner', 'admin', 'member'],
  viewHistory: ['owner', 'admin', 'member'],
  manageBenchmarks: ['owner', 'admin'],
  viewBenchmarks: ['owner', 'admin', 'member'],

  // Hub settings: providers, git accounts, files, system.
  manageSettings: ['owner', 'admin'],
  viewSettings: ['owner', 'admin', 'member'],
} as const satisfies Record<string, readonly MemberRole[]>;

export type Permission = keyof typeof permissions;

/** Higher number, more permissions. */
export const roleHierarchy: Record<MemberRole, number> = { owner: 3, admin: 2, member: 1 };

/** What an unknown or missing role falls back to. */
export const LEAST_PRIVILEGED_ROLE: MemberRole = 'member';

export function hasPermission(role: MemberRole, permission: Permission): boolean {
  return (permissions[permission] as readonly MemberRole[]).includes(role);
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
