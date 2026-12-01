/**
 * better-auth's organization roles, built from the hub's role model
 * (`lib/permissions.ts`) so `/api/auth/organization/*` enforces the same rules:
 *
 * - owner:  renames the organization, manages members (roles too), invitations
 *           and teams. Nobody deletes the organization (`disableOrganizationDeletion`).
 * - admin:  renames, invites, removes members and manages teams, but changes no
 *           role (`editMemberRole` is owner-only).
 * - member: none of it.
 *
 * Client-safe: `better-auth/plugins/access` has no server dependencies, so the
 * Phase 2 UI can hand the same roles to `organizationClient`.
 */
import { createAccessControl } from 'better-auth/plugins/access';
import { defaultStatements } from 'better-auth/plugins/organization/access';

export const hubAccessControl = createAccessControl(defaultStatements);

export const hubRoles = {
  owner: hubAccessControl.newRole({
    organization: ['update'],
    member: ['create', 'update', 'delete'],
    invitation: ['create', 'cancel'],
    team: ['create', 'update', 'delete'],
  }),
  admin: hubAccessControl.newRole({
    organization: ['update'],
    member: ['create', 'delete'],
    invitation: ['create', 'cancel'],
    team: ['create', 'update', 'delete'],
  }),
  member: hubAccessControl.newRole({}),
};
