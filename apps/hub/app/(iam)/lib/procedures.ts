// The `(iam)` procedures: organization, members, teams, invitations and the
// caller's second factors. Served at /api/v1/{organization,organizations,
// members,teams,invitations,me/security,me/two-factor} and /api/rpc/iam/*.
import { hub } from '@/lib/orpc';
import { assertWritable, member, signedInUser, withAuthDb } from './context';
import {
  createInvitation,
  acceptInvitation,
  reissueInvitationLink,
  listInvitations,
  previewInvitation,
  registerFromInvitation,
  revokeInvitation,
} from './invitations';
import { apiError } from '@agentbox/hub-api';
import {
  assignableRoles,
  listMembers,
  ownMembership,
  removableMember,
  updateMemberRole,
} from './members';
import { canMintSignInLinks, hasPermission } from '@/lib/permissions';
import {
  dropPendingSignInLinks,
  mintSignInLink,
  SignInLinkRefusal,
  signInLinksUnavailable,
} from '@/lib/sign-in-links';
import { accessOnly, removalSlice, removalTarget, unwrapRemoval } from './removal-routes';
import type { SignedInSession } from './context';
import type { RemovalTarget } from './removal';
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
import {
  authorizePasskey,
  disableTwoFactor,
  regenerateBackupCodes,
  securityOverview,
} from './two-factor';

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
      return {
        organization: await updateOrganization(
          context.authDb,
          context.session,
          input,
          context.headers,
        ),
      };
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

  members: p.members.use(member({ permission: 'viewMembers' })).handler(async ({ context }) => {
    const slice = removalSlice();
    const removals =
      slice && hasPermission(context.session.memberRole, 'removeMember')
        ? await slice.unfinishedRemovals(context.session.organizationId).catch(() => [])
        : [];
    return {
      members: await listMembers(context.authDb, context.session),
      assignableRoles: assignableRoles(context.session),
      ...(removals.length > 0 ? { removals } : {}),
    };
  }),

  updateMember: p.updateMember
    .use(member({ permission: 'editMemberRole', write: true }))
    .handler(async ({ context, input }) => ({
      member: await updateMemberRole(context.authDb, context.session, input.id, input.role),
    })),

  removeMember: p.removeMember
    .use(member({ permission: 'removeMember', write: true }))
    .handler(async ({ context, input }) => {
      const m = await removableMember(context.authDb, context.session, input.id);
      const target = await removalTarget(context.authDb, context.session.organizationId, m, false);
      return start(context.authDb, target, context.session);
    }),

  memberRemoval: p.memberRemoval
    .use(member({ permission: 'removeMember' }))
    .handler(async ({ context, input }) => {
      const slice = removalSlice();
      const known = slice ? await slice.removalByMember(input.id) : null;
      if (known && slice && known.organizationId === context.session.organizationId) {
        const removal = await slice.getRemoval(known.userId);
        if (removal) return { removal };
      }
      if (!slice) throw apiError('not_found', 'This hub runs no removal jobs.');
      const m = await removableMember(context.authDb, context.session, input.id);
      const target = await removalTarget(context.authDb, context.session.organizationId, m, false);
      return { removal: await slice.removalPreview(target, false) };
    }),

  retryMemberRemoval: p.retryMemberRemoval
    .use(member({ permission: 'removeMember', write: true }))
    .handler(async ({ context, input }) => {
      const { slice, target } = await knownRemoval(input.id, context.session);
      return {
        removal: unwrapRemoval(
          await slice.retryRemoval(target.userId, input.wake ? { wake: true } : {}),
        ),
      };
    }),

  confirmMemberRemovalRotation: p.confirmMemberRemovalRotation
    .use(member({ permission: 'removeMember', write: true }))
    .handler(async ({ context, input }) => {
      const { slice, target } = await knownRemoval(input.id, context.session);
      return { removal: unwrapRemoval(await slice.confirmRemovalRotation(target.userId)) };
    }),

  // Leaving is never blocked by the two-factor requirement: it gives up access.
  leaveOrganization: p.leaveOrganization.use(member()).handler(async ({ context }) => {
    const m = await ownMembership(context.authDb, context.session);
    const target = await removalTarget(context.authDb, context.session.organizationId, m, true);
    return start(context.authDb, target, context.session);
  }),

  // A testing aid, off by default. 404 first (as if the route did not exist),
  // then the admin credential: a session or a device token never mints.
  signInLink: p.signInLink
    .use(withAuthDb)
    .use(async ({ context, next }) => {
      const unavailable = await signInLinksUnavailable();
      if (unavailable) {
        await dropPendingSignInLinks(context.authDb);
        throw apiError('not_found', unavailable);
      }
      if (!canMintSignInLinks(context, { adminToken: context.adminToken })) {
        throw apiError(
          'forbidden',
          "only the hub's admin credential (the API key with the admin token) mints sign-in links",
        );
      }
      return next();
    })
    .handler(async ({ context, input }) => {
      try {
        return await mintSignInLink(context.authDb, input);
      } catch (err) {
        if (err instanceof SignInLinkRefusal) throw apiError(err.code, err.message);
        throw err;
      }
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
    .handler(async ({ context, input }) =>
      createInvitation(context.authDb, context.session, input),
    ),

  reissueInvitationLink: p.reissueInvitationLink
    .use(member({ permission: 'inviteMembers', write: true }))
    .handler(async ({ context, input }) => ({
      path: await reissueInvitationLink(context.authDb, context.session, input.id),
    })),

  revokeInvitation: p.revokeInvitation
    .use(member({ permission: 'inviteMembers', write: true }))
    .handler(async ({ context, input }) => {
      await revokeInvitation(context.authDb, context.session, input.id);
      return ok;
    }),

  // A signed-in user of the invited address, or that account's password when
  // signed out: someone removed earlier cannot get a session to accept with.
  acceptInvitation: p.acceptInvitation.use(withAuthDb).handler(async ({ context, input }) => {
    if (input.password !== undefined) {
      return acceptInvitation(context.authDb, input.token, { password: input.password });
    }
    const user = await signedInUser(context.headers);
    return acceptInvitation(context.authDb, input.token, { user });
  }),

  previewInvitation: p.previewInvitation.use(withAuthDb).handler(async ({ context, input }) => ({
    invitation: await previewInvitation(context.authDb, input.token),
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

  authorizePasskey: p.authorizePasskey
    .use(member())
    .handler(async ({ context, input }) =>
      authorizePasskey(context.authDb, context.session, { ...input, headers: context.headers }),
    ),

  regenerateBackupCodes: p.regenerateBackupCodes
    .use(member())
    .handler(async ({ context, input }) => ({
      backupCodes: await regenerateBackupCodes(context.authDb, context.session, {
        ...input,
        headers: context.headers,
      }),
    })),
});

/** Start a removal: the access step answers now, the rest runs in the hub. */
async function start(
  authDb: Parameters<typeof accessOnly>[0],
  target: RemovalTarget,
  session: SignedInSession,
) {
  const slice = removalSlice();
  if (!slice) {
    await accessOnly(authDb, target);
    return ok;
  }
  const removal = unwrapRemoval(
    await slice.startRemoval(target, { self: target.self === true, by: session.user.id }),
  );
  return { ...ok, removal };
}

/** A removal that was started: the membership is usually gone by now. */
async function knownRemoval(memberId: string, session: SignedInSession) {
  const slice = removalSlice();
  if (!slice) throw apiError('not_found', 'This hub runs no removal jobs.');
  const target = await slice.removalByMember(memberId);
  if (!target || target.organizationId !== session.organizationId) {
    throw apiError('not_found', 'No removal of that member was started.');
  }
  return { slice, target };
}
