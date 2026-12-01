// The `(iam)` procedures: organization, members, teams, invitations and the
// caller's second factors. Served at /api/v1/{organization,organizations,
// members,teams,invitations,me/security,me/two-factor} and /api/rpc/iam/*.
import { hub } from '@/lib/orpc';
import { assertWritable, member, signedInUser, withAuthDb } from './context';
import {
  createInvitation,
  acceptInvitation,
  listInvitations,
  previewInvitation,
  registerFromInvitation,
  revokeInvitation,
} from './invitations';
import {
  assignableRoles,
  leaveOrganization,
  listMembers,
  removeMember,
  updateMemberRole,
} from './members';
import {
  activeOrganization,
  listOrganizations,
  switchOrganization,
  updateOrganization,
} from './organization';
import {
  addTeamMember,
  createTeam,
  deleteTeam,
  listTeams,
  removeTeamMember,
  renameTeam,
} from './teams';
import { disableTwoFactor, regenerateBackupCodes, securityOverview } from './two-factor';
import { getAuthDb } from '@/lib/db/index';

const p = hub.iam;
const ok = { ok: true as const };

export const iamRouter = hub.iam.router({
  organization: p.organization.use(member()).handler(async ({ context }) => ({
    organization: await activeOrganization(context.authDb, context.session),
  })),

  // Lifting the requirement is never held back by it: an owner who lost their
  // last factor must still be able to undo it.
  updateOrganization: p.updateOrganization
    .use(member({ permission: 'renameOrganization' }))
    .handler(async ({ context, input }) => {
      if (input.name !== undefined || input.requireTwoFactor === true) {
        await assertWritable(context.authDb, context.session);
      }
      return { organization: await updateOrganization(context.authDb, context.session, input) };
    }),

  organizations: p.organizations.use(member()).handler(async ({ context }) => ({
    organizations: await listOrganizations(context.authDb, context.session),
  })),

  setActiveOrganization: p.setActiveOrganization
    .use(member())
    .handler(async ({ context, input }) => ({
      organization: await switchOrganization(
        context.authDb,
        context.session,
        context.headers,
        input.organizationId,
      ),
    })),

  members: p.members.use(member({ permission: 'viewMembers' })).handler(async ({ context }) => ({
    members: await listMembers(context.authDb, context.session),
    assignableRoles: assignableRoles(context.session),
  })),

  updateMember: p.updateMember
    .use(member({ permission: 'editMemberRole', write: true }))
    .handler(async ({ context, input }) => ({
      member: await updateMemberRole(context.authDb, context.session, input.id, input.role),
    })),

  removeMember: p.removeMember
    .use(member({ permission: 'removeMember', write: true }))
    .handler(async ({ context, input }) => {
      await removeMember(context.authDb, context.session, input.id);
      return ok;
    }),

  // Leaving is never blocked by the two-factor requirement: it gives up access.
  leaveOrganization: p.leaveOrganization.use(member()).handler(async ({ context }) => {
    await leaveOrganization(context.authDb, context.session);
    return ok;
  }),

  teams: p.teams.use(member({ permission: 'viewTeams' })).handler(async ({ context }) => ({
    teams: await listTeams(context.authDb, context.session.organizationId),
  })),

  createTeam: p.createTeam
    .use(member({ permission: 'manageTeams', write: true }))
    .handler(async ({ context, input }) => ({
      team: await createTeam(context.authDb, context.session, input.name),
    })),

  updateTeam: p.updateTeam
    .use(member({ permission: 'manageTeams', write: true }))
    .handler(async ({ context, input }) => ({
      team: await renameTeam(context.authDb, context.session, input.id, input.name),
    })),

  deleteTeam: p.deleteTeam
    .use(member({ permission: 'manageTeams', write: true }))
    .handler(async ({ context, input }) => {
      await deleteTeam(context.authDb, context.session, input.id);
      return ok;
    }),

  addTeamMember: p.addTeamMember
    .use(member({ permission: 'manageTeams', write: true }))
    .handler(async ({ context, input }) => {
      await addTeamMember(context.authDb, context.session, input.id, input.userId);
      return ok;
    }),

  removeTeamMember: p.removeTeamMember
    .use(member({ permission: 'manageTeams', write: true }))
    .handler(async ({ context, input }) => {
      await removeTeamMember(context.authDb, context.session, input.id, input.userId);
      return ok;
    }),

  invitations: p.invitations
    .use(member({ permission: 'inviteMembers' }))
    .handler(async ({ context, input }) => ({
      invitations: await listInvitations(
        context.authDb,
        context.session.organizationId,
        input.status,
        context.session.memberRole,
      ),
    })),

  createInvitation: p.createInvitation
    .use(member({ permission: 'inviteMembers', write: true }))
    .handler(async ({ context, input }) => ({
      invitation: await createInvitation(context.authDb, context.session, input),
    })),

  revokeInvitation: p.revokeInvitation
    .use(member({ permission: 'inviteMembers', write: true }))
    .handler(async ({ context, input }) => {
      await revokeInvitation(context.authDb, context.session, input.id);
      return ok;
    }),

  // A signed-in user, member or not: someone removed earlier can join again.
  acceptInvitation: p.acceptInvitation.handler(async ({ context, input }) => {
    const user = await signedInUser(context.headers);
    return acceptInvitation(await getAuthDb(), user, input.id);
  }),

  previewInvitation: p.previewInvitation.use(withAuthDb).handler(async ({ context, input }) => ({
    invitation: await previewInvitation(context.authDb, input.invitationId),
  })),

  registerInvitation: p.registerInvitation
    .use(withAuthDb)
    .handler(async ({ context, input }) => registerFromInvitation(context.authDb, input)),

  security: p.security
    .use(member())
    .handler(async ({ context }) => securityOverview(context.authDb, context.session)),

  disableTwoFactor: p.disableTwoFactor.use(member()).handler(async ({ context, input }) => {
    await disableTwoFactor(context.authDb, context.session, { ...input, headers: context.headers });
    return ok;
  }),

  regenerateBackupCodes: p.regenerateBackupCodes
    .use(member())
    .handler(async ({ context, input }) => ({
      backupCodes: await regenerateBackupCodes(context.authDb, context.session, {
        ...input,
        headers: context.headers,
      }),
    })),
});
