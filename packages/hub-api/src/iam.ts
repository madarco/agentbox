// Identity and access on a hub with users (the hetzner and vercel profiles):
// the organization, its members, teams and invitations, and the signed-in
// person's own second factor. Served at /api/v1/{organization,organizations,
// members,teams,invitations,me/security,me/two-factor} and /api/rpc/iam/*.
//
// Every procedure but the invitation ones a signed-out invitee calls needs
// a signed-in session: a localhost hub has no users and answers 404.
import { z } from 'zod';
import { hubContract, NO_SECURITY } from './base.js';
import { apiErrors } from './errors.js';
import {
  currentPasswordInput,
  emailInput,
  nameInput,
  newPasswordInput,
  totpCodeInput,
} from './forms.js';

const isoDate = z.iso.datetime();

export const memberRoleSchema = z.enum(['owner', 'admin', 'member']);
export type MemberRoleName = z.infer<typeof memberRoleSchema>;

const okSchema = z.object({ ok: z.literal(true) });

const ROLE = 'role must be owner, admin or member';
const roleInput = z.enum(['owner', 'admin', 'member'], { error: ROLE });

// --- organization ---

export const organizationSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    slug: z.string(),
    requireTwoFactor: z
      .boolean()
      .describe('Everyone in the organization must have an authenticator app or a passkey'),
    role: memberRoleSchema.describe("The caller's role in it"),
    active: z.boolean().describe("The caller's session acts in it"),
  })
  .describe('An organization the caller belongs to.');
export type Organization = z.infer<typeof organizationSchema>;

// --- members ---

export const memberSchema = z.object({
  id: z.string().describe('Membership id'),
  userId: z.string(),
  name: z.string(),
  email: z.string(),
  role: memberRoleSchema,
  createdAt: isoDate,
  teams: z.array(z.object({ id: z.string(), name: z.string() })),
  hasSecondFactor: z.boolean().describe('An authenticator app or a passkey'),
  isSelf: z.boolean(),
  canManage: z.boolean().describe('The caller may change or remove this member'),
});
export type Member = z.infer<typeof memberSchema>;

// --- removal ---

export const removalItemSchema = z.object({
  id: z.string().describe('Stable within the step: a box id, an account `agent/id`, a device id'),
  label: z.string(),
  status: z.enum(['pending', 'done', 'retry', 'skipped']),
  note: z.string().optional(),
});
export type RemovalItem = z.infer<typeof removalItemSchema>;

export const removalStepSchema = z.object({
  name: z.string(),
  title: z.string(),
  status: z
    .enum(['pending', 'done', 'retry', 'skipped', 'notice'])
    .describe('`notice`: listed for the remover, nothing is changed'),
  note: z.string().optional(),
  items: z.array(removalItemSchema),
});
export type RemovalStep = z.infer<typeof removalStepSchema>;

export const removalSchema = z
  .object({
    memberId: z.string(),
    userId: z.string(),
    name: z.string(),
    email: z.string(),
    self: z.boolean().describe('The person is leaving'),
    by: z.string().optional().describe('Who removed them (a user id)'),
    status: z
      .enum(['preview', 'running', 'retry', 'awaiting-rotation', 'done'])
      .describe(
        '`preview`: nothing ran yet. `retry`: something could not be reached; the hub retries it. `awaiting-rotation`: everything else is done; rotate the hub keys and confirm.',
      ),
    startedAt: isoDate.optional(),
    updatedAt: isoDate.optional(),
    finishedAt: isoDate.optional(),
    steps: z.array(removalStepSchema),
    rotateCommand: z.string().optional().describe('The command that rotates the shared hub keys'),
    notes: z.array(z.string()),
  })
  .describe("A person's removal from the hub: what it does, or what it did.");
export type Removal = z.infer<typeof removalSchema>;

// --- teams ---

export const teamSchema = z.object({
  id: z.string(),
  name: z.string(),
  createdAt: isoDate,
  isDefault: z.boolean().describe('The team every hub starts with; it cannot be deleted'),
  members: z.array(z.object({ userId: z.string(), name: z.string(), email: z.string() })),
});
export type Team = z.infer<typeof teamSchema>;

// --- invitations ---

export const invitationStatusSchema = z.enum([
  'pending',
  'accepted',
  'rejected',
  'canceled',
  'expired',
]);

export const invitationSchema = z.object({
  id: z.string(),
  email: z.string(),
  role: memberRoleSchema,
  status: invitationStatusSchema.describe('A pending invitation past its expiry reads `expired`'),
  teamId: z.string().nullable(),
  teamName: z.string().nullable(),
  inviterName: z.string().nullable(),
  createdAt: isoDate,
  expiresAt: isoDate,
  canManage: z
    .boolean()
    .describe('The caller may make a new link for it or revoke it (an admin never an owner one)'),
});
export type Invitation = z.infer<typeof invitationSchema>;

export const INVITATION_EXPIRY_DAYS = [1, 7, 30] as const;

export const invitationPreviewSchema = z.object({
  email: z.string(),
  role: memberRoleSchema,
  organizationName: z.string(),
  teamName: z.string().nullable(),
  inviterName: z.string().nullable(),
  expiresAt: isoDate,
  accountExists: z
    .boolean()
    .describe('The address already has an account: sign in to accept instead of registering'),
});
export type InvitationPreview = z.infer<typeof invitationPreviewSchema>;

const TOKEN = 'token must be the secret from the invitation link';
const tokenInput = z.string({ error: TOKEN }).min(16, TOKEN);

/** The link to hand over: shown once, when it is made. */
const linkOutput = z
  .string()
  .describe(
    'The invitation link relative to the hub, `/invite/<token>`. It is the only proof the invitee needs, so it is shown only here: the hub keeps a hash of it.',
  );

// --- security ---

export const passkeySchema = z.object({
  id: z.string(),
  name: z.string().nullable(),
  createdAt: isoDate.nullable(),
  deviceType: z.string(),
  backedUp: z.boolean(),
});
export type Passkey = z.infer<typeof passkeySchema>;

export const securityOverviewSchema = z.object({
  twoFactorEnabled: z.boolean().describe('An authenticator app is set up'),
  backupCodes: z
    .object({
      state: z.enum(['none', 'unreadable', 'counted']),
      remaining: z.number().nullable(),
    })
    .describe('`unreadable`: the codes exist but could not be counted'),
  passkeys: z.array(passkeySchema),
  passkeysAvailable: z.boolean().describe('The hub is reached over https, so passkeys work'),
  organizationRequiresTwoFactor: z.boolean(),
  setupRequired: z
    .boolean()
    .describe('The organization requires a second factor the caller does not have yet'),
});
export type SecurityOverview = z.infer<typeof securityOverviewSchema>;

const SESSION = 'A signed-in session: a localhost hub has no users and answers 404.';

const tag = (t: string) => [t];

export const iamContract = {
  // ---------------------------------------------------------------- organization
  organization: hubContract
    .route({
      method: 'GET',
      path: '/organization',
      tags: tag('Organization'),
      summary: 'Get the active organization',
      description: SESSION,
      successDescription: 'The organization',
    })
    .errors(apiErrors('unauthorized', 'not_found'))
    .output(z.object({ organization: organizationSchema })),

  updateOrganization: hubContract
    .route({
      method: 'PATCH',
      path: '/organization',
      tags: tag('Organization'),
      summary: 'Rename the organization or require a second factor',
      description:
        'Owners and admins rename it; only an owner changes `requireTwoFactor`, and only once they have a second factor themselves.',
      successDescription: 'The organization',
    })
    .errors(apiErrors('invalid_request', 'unauthorized', 'forbidden', 'not_found'))
    .input(
      z.object(
        {
          name: z.optional(nameInput),
          requireTwoFactor: z.boolean({ error: 'requireTwoFactor must be a boolean' }).optional(),
        },
        { error: 'body must be a JSON object {name?, requireTwoFactor?}' },
      ),
    )
    .output(z.object({ organization: organizationSchema })),

  organizations: hubContract
    .route({
      method: 'GET',
      path: '/organizations',
      tags: tag('Organization'),
      summary: 'List the organizations the caller belongs to',
      description: SESSION,
      successDescription: 'Organizations',
    })
    .errors(apiErrors('unauthorized', 'not_found'))
    .output(z.object({ organizations: z.array(organizationSchema) })),

  setActiveOrganization: hubContract
    .route({
      method: 'POST',
      path: '/organizations/active',
      tags: tag('Organization'),
      summary: 'Switch the active organization',
      description:
        'Moves the session to the organization and to one of its teams the caller is in.',
      successDescription: 'The organization now active',
    })
    .errors(apiErrors('invalid_request', 'unauthorized', 'forbidden', 'not_found'))
    .input(
      z.object(
        {
          organizationId: z
            .string({ error: 'organizationId must be a non-empty string' })
            .min(1, 'organizationId must be a non-empty string'),
        },
        { error: 'body must be {organizationId}' },
      ),
    )
    .output(z.object({ organization: organizationSchema })),

  // ---------------------------------------------------------------- members
  members: hubContract
    .route({
      method: 'GET',
      path: '/members',
      tags: tag('Members'),
      summary: 'List the members of the organization',
      description: `${SESSION} \`assignableRoles\` are the roles the caller may hand out.`,
      successDescription: 'Members',
    })
    .errors(apiErrors('unauthorized', 'not_found'))
    .output(
      z.object({
        members: z.array(memberSchema),
        assignableRoles: z.array(memberRoleSchema),
        removals: z
          .array(removalSchema)
          .optional()
          .describe('Removals that have not finished (to a caller who may remove members)'),
      }),
    ),

  updateMember: hubContract
    .route({
      method: 'PATCH',
      path: '/members/{id}',
      tags: tag('Members'),
      summary: "Change a member's role",
      description:
        'Owners only, never their own role. The last owner cannot be demoted. An admin cannot make owners.',
      successDescription: 'The member',
    })
    .errors(apiErrors('invalid_request', 'unauthorized', 'forbidden', 'not_found', 'conflict'))
    .input(
      z.object(
        { id: z.string().min(1, 'id must be a membership id'), role: roleInput },
        { error: 'body must be {role}' },
      ),
    )
    .output(z.object({ member: memberSchema })),

  removeMember: hubContract
    .route({
      method: 'DELETE',
      path: '/members/{id}',
      tags: tag('Members'),
      summary: 'Remove a member',
      description:
        'Owners remove anyone, admins remove admins and members. The last owner cannot be removed. Their devices, sessions and invitations end at once; the rest runs as a removal job (`removal`, then GET /members/{id}/removal): their subscriptions and the logins in boxes are deleted, the GitHub link removed, their boxes and managers stopped and left unassigned, never destroyed. It ends waiting for the hub keys to be rotated.',
      successDescription: 'Removed',
    })
    .errors(apiErrors('invalid_request', 'unauthorized', 'forbidden', 'not_found', 'conflict'))
    .input(z.object({ id: z.string().min(1, 'id must be a membership id') }))
    .output(okSchema.extend({ removal: removalSchema.optional() })),

  memberRemoval: hubContract
    .route({
      method: 'GET',
      path: '/members/{id}/removal',
      tags: tag('Members'),
      summary: 'What removing a member does, or did',
      description:
        'Before a removal: the preview, every step with what it will touch (devices, sessions, invitations, subscriptions, the logins in boxes, the GitHub link, boxes and managers to stop and leave unassigned, open tasks, pending approvals). After: the removal job, also once the membership is gone.',
      successDescription: 'The removal',
    })
    .errors(apiErrors('unauthorized', 'forbidden', 'not_found'))
    .input(z.object({ id: z.string().min(1, 'id must be a membership id') }))
    .output(z.object({ removal: removalSchema })),

  retryMemberRemoval: hubContract
    .route({
      method: 'POST',
      path: '/members/{id}/removal',
      successStatus: 202,
      tags: tag('Members'),
      summary: 'Retry a removal',
      description:
        'Runs every step that has not finished again. `wake`: start a stopped cloud box to clear the login on its disk (otherwise it is cleared when the box next starts).',
      successDescription: 'The removal',
    })
    .errors(apiErrors('invalid_request', 'unauthorized', 'forbidden', 'not_found', 'conflict'))
    .input(
      z.object({
        id: z.string().min(1, 'id must be a membership id'),
        wake: z.boolean().optional(),
      }),
    )
    .output(z.object({ removal: removalSchema })),

  confirmMemberRemovalRotation: hubContract
    .route({
      method: 'POST',
      path: '/members/{id}/removal/rotated',
      tags: tag('Members'),
      summary: 'Confirm the hub keys were rotated',
      description:
        'Ends a removal waiting for the key rotation. Refused (`409`) while this hub still runs with the keys it had when the removal started.',
      successDescription: 'The removal',
    })
    .errors(apiErrors('unauthorized', 'forbidden', 'not_found', 'conflict'))
    .input(z.object({ id: z.string().min(1, 'id must be a membership id') }))
    .output(z.object({ removal: removalSchema })),

  leaveOrganization: hubContract
    .route({
      method: 'POST',
      path: '/members/leave',
      tags: tag('Members'),
      summary: 'Leave the organization',
      description:
        'The last owner cannot leave. Ends every session of the caller, then runs the same removal as DELETE /members/{id}: their subscriptions are deleted and their boxes stopped and left unassigned. An owner confirms the key rotation.',
      successDescription: 'Left',
    })
    .errors(apiErrors('unauthorized', 'not_found', 'conflict'))
    .output(okSchema.extend({ removal: removalSchema.optional() })),

  signInLink: hubContract
    .route({
      method: 'POST',
      path: '/members/sign-in-link',
      tags: tag('Members'),
      summary: 'Mint a one-time sign-in link for a member (testing aid)',
      description:
        "Off unless the hub's machine sets `hub.signInLinks: true` (404 otherwise, and on a hub without users). Only the hub's admin credential mints: the API key together with `X-Agentbox-Admin-Token`. A signed-in session and a device token are refused (403). The link signs an existing, active member in once, within `ttlMinutes` (default 10, at most 60); a member with two-step sign-in on still gets the second step. A change of the setting or a hub restart ends every unused link, and the hub logs only a fingerprint of the link. Anyone holding the admin credential can become any member: keep it off on a hub real people use.",
      successDescription: 'The link',
    })
    .errors(apiErrors('invalid_request', 'unauthorized', 'forbidden', 'not_found'))
    .input(
      z.object(
        {
          user: z
            .string({ error: 'user must be an email or a user id' })
            .trim()
            .min(1, 'user must be an email or a user id'),
          ttlMinutes: z
            .number({ error: 'ttlMinutes must be a number' })
            .optional()
            .describe('Default 10, at most 60'),
          redirect: z
            .string({ error: 'redirect must be a path' })
            .optional()
            .describe('A same-origin path to land on after sign-in (default `/`)'),
        },
        { error: 'body must be {user, ttlMinutes?, redirect?}' },
      ),
    )
    .output(
      z.object({
        path: z.string().describe('`/api/auth/sign-in-link?token=…`, relative to the hub address'),
        url: z
          .string()
          .optional()
          .describe(
            'The full link, when the hub knows its own address (`BETTER_AUTH_URL`, else its public URL)',
          ),
        expiresAt: isoDate,
        user: z.object({ id: z.string(), email: z.string(), name: z.string() }),
      }),
    ),

  // ---------------------------------------------------------------- teams
  teams: hubContract
    .route({
      method: 'GET',
      path: '/teams',
      tags: tag('Teams'),
      summary: 'List the teams of the organization',
      description: SESSION,
      successDescription: 'Teams',
    })
    .errors(apiErrors('unauthorized', 'not_found'))
    .output(z.object({ teams: z.array(teamSchema) })),

  createTeam: hubContract
    .route({
      method: 'POST',
      path: '/teams',
      successStatus: 201,
      tags: tag('Teams'),
      summary: 'Create a team',
      description: 'Owners and admins.',
      successDescription: 'Created',
    })
    .errors(apiErrors('invalid_request', 'unauthorized', 'forbidden', 'not_found', 'conflict'))
    .input(z.object({ name: nameInput }, { error: 'body must be {name}' }))
    .output(z.object({ team: teamSchema })),

  updateTeam: hubContract
    .route({
      method: 'PATCH',
      path: '/teams/{id}',
      tags: tag('Teams'),
      summary: 'Rename a team',
      description: 'Owners and admins.',
      successDescription: 'The team',
    })
    .errors(apiErrors('invalid_request', 'unauthorized', 'forbidden', 'not_found', 'conflict'))
    .input(z.object({ id: z.string().min(1), name: nameInput }, { error: 'body must be {name}' }))
    .output(z.object({ team: teamSchema })),

  deleteTeam: hubContract
    .route({
      method: 'DELETE',
      path: '/teams/{id}',
      tags: tag('Teams'),
      summary: 'Delete a team',
      description: 'Owners and admins. The default team cannot be deleted.',
      successDescription: 'Deleted',
    })
    .errors(apiErrors('invalid_request', 'unauthorized', 'forbidden', 'not_found'))
    .input(z.object({ id: z.string().min(1) }))
    .output(okSchema),

  addTeamMember: hubContract
    .route({
      method: 'POST',
      path: '/teams/{id}/members',
      tags: tag('Teams'),
      summary: 'Add a member to a team',
      description: 'Owners and admins. The person must be a member of the organization.',
      successDescription: 'Added',
    })
    .errors(apiErrors('invalid_request', 'unauthorized', 'forbidden', 'not_found'))
    .input(
      z.object(
        {
          id: z.string().min(1),
          userId: z
            .string({ error: 'userId must be a non-empty string' })
            .min(1, 'userId must be a non-empty string'),
        },
        { error: 'body must be {userId}' },
      ),
    )
    .output(okSchema),

  removeTeamMember: hubContract
    .route({
      method: 'DELETE',
      path: '/teams/{id}/members/{userId}',
      tags: tag('Teams'),
      summary: 'Remove a member from a team',
      description: 'Owners and admins.',
      successDescription: 'Removed',
    })
    .errors(apiErrors('invalid_request', 'unauthorized', 'forbidden', 'not_found'))
    .input(z.object({ id: z.string().min(1), userId: z.string().min(1) }))
    .output(okSchema),

  // ---------------------------------------------------------------- invitations
  invitations: hubContract
    .route({
      method: 'GET',
      path: '/invitations',
      tags: tag('Invitations'),
      summary: 'List invitations',
      description: 'Owners and admins. `status` filters; the default is `pending`.',
      successDescription: 'Invitations',
    })
    .errors(apiErrors('invalid_request', 'unauthorized', 'forbidden', 'not_found'))
    .input(
      z.object({
        status: z
          .enum(['pending', 'accepted', 'canceled', 'expired', 'all'], {
            error: 'status must be pending, accepted, canceled, expired or all',
          })
          .optional(),
      }),
    )
    .output(z.object({ invitations: z.array(invitationSchema) })),

  createInvitation: hubContract
    .route({
      method: 'POST',
      path: '/invitations',
      successStatus: 201,
      tags: tag('Invitations'),
      summary: 'Invite someone',
      description:
        'Owners and admins; an admin cannot invite an owner. The hub sends no email: hand the invitee the link in `path`, which is shown only in this answer. It works once, until `expiresAt`.',
      successDescription: 'Created',
    })
    .errors(apiErrors('invalid_request', 'unauthorized', 'forbidden', 'not_found', 'conflict'))
    .input(
      z.object(
        {
          email: emailInput,
          role: roleInput,
          teamId: z.string().min(1).optional(),
          expiresInDays: z
            .union([z.literal(1), z.literal(7), z.literal(30)], {
              error: 'expiresInDays must be 1, 7 or 30',
            })
            .optional()
            .describe('Default 7'),
        },
        { error: 'body must be {email, role, teamId?, expiresInDays?}' },
      ),
    )
    .output(z.object({ invitation: invitationSchema, path: linkOutput })),

  reissueInvitationLink: hubContract
    .route({
      method: 'POST',
      path: '/invitations/{id}/link',
      tags: tag('Invitations'),
      summary: 'Make a new link for an invitation',
      description:
        'For a pending invitation whose link was lost. The previous link stops working. Owners and admins, for a role they could invite (an admin never an owner invitation).',
      successDescription: 'The new link',
    })
    .errors(apiErrors('unauthorized', 'forbidden', 'not_found', 'conflict'))
    .input(z.object({ id: z.string().min(1) }))
    .output(z.object({ path: linkOutput })),

  revokeInvitation: hubContract
    .route({
      method: 'POST',
      path: '/invitations/{id}/revoke',
      tags: tag('Invitations'),
      summary: 'Revoke an invitation',
      description: 'Owners and admins. The link stops working at once.',
      successDescription: 'Revoked',
    })
    .errors(apiErrors('unauthorized', 'forbidden', 'not_found', 'conflict'))
    .input(z.object({ id: z.string().min(1) }))
    .output(okSchema),

  acceptInvitation: hubContract
    .meta({ access: 'public' })
    .route({
      method: 'POST',
      path: '/invitations/accept',
      tags: tag('Invitations'),
      summary: 'Accept an invitation with an existing account',
      description:
        "The link token plus either a signed-in session of the invited address, or (signed out) that account's `password`. Joins the organization; then sign in.",
      successDescription: 'Joined',
      spec: NO_SECURITY,
    })
    .errors(
      apiErrors(
        'invalid_request',
        'unauthorized',
        'forbidden',
        'not_found',
        'conflict',
        'rate_limited',
      ),
    )
    .input(
      z.object(
        { token: tokenInput, password: z.string().min(1).optional() },
        { error: 'body must be {token, password?}' },
      ),
    )
    .output(z.object({ organizationId: z.string(), role: memberRoleSchema })),

  previewInvitation: hubContract
    .meta({ access: 'public' })
    .route({
      method: 'POST',
      path: '/invitations/lookup',
      tags: tag('Invitations'),
      summary: 'Read an invitation from its link',
      description:
        'Unauthenticated: the token in the link is the proof. Answers 404 for an unknown, revoked, used or expired invitation.',
      successDescription: 'The invitation',
      spec: NO_SECURITY,
    })
    .errors(apiErrors('invalid_request', 'not_found'))
    .input(z.object({ token: tokenInput }, { error: 'body must be {token}' }))
    .output(z.object({ invitation: invitationPreviewSchema })),

  registerInvitation: hubContract
    .meta({ access: 'public' })
    .route({
      method: 'POST',
      path: '/invitations/register',
      successStatus: 201,
      tags: tag('Invitations'),
      summary: 'Create an account from an invitation',
      description:
        'Unauthenticated: the token in the link is the proof. Creates the invited address an account with this name and password and joins it to the organization; then sign in. Refused when the address already has an account. This is the only way to create an account: sign-up is off.',
      successDescription: 'Account created',
      spec: NO_SECURITY,
    })
    .errors(apiErrors('invalid_request', 'not_found', 'conflict'))
    .input(
      z.object(
        {
          token: tokenInput,
          name: nameInput,
          password: newPasswordInput,
        },
        { error: 'body must be {token, name, password}' },
      ),
    )
    .output(z.object({ email: z.string() })),

  // ---------------------------------------------------------------- security
  security: hubContract
    .route({
      method: 'GET',
      path: '/me/security',
      tags: tag('Security'),
      summary: "The caller's second factors",
      description: `${SESSION} Turning an authenticator app on and adding a passkey go through \`/api/auth/two-factor/*\` and \`/api/auth/passkey/*\`.`,
      successDescription: 'Security overview',
    })
    .errors(apiErrors('unauthorized', 'not_found'))
    .output(securityOverviewSchema),

  disableTwoFactor: hubContract
    .route({
      method: 'POST',
      path: '/me/two-factor/disable',
      tags: tag('Security'),
      summary: 'Turn the authenticator app off',
      description:
        'Needs a current code and the password. Refused while the organization requires a second factor.',
      successDescription: 'Turned off',
    })
    .errors(apiErrors('invalid_request', 'unauthorized', 'not_found', 'conflict', 'rate_limited'))
    .input(
      z.object(
        { code: totpCodeInput, password: currentPasswordInput },
        { error: 'body must be {code, password}' },
      ),
    )
    .output(okSchema),

  authorizePasskey: hubContract
    .route({
      method: 'POST',
      path: '/me/passkeys/authorize',
      tags: tag('Security'),
      summary: 'Confirm it is you before adding a passkey',
      description:
        'The password, and a current code when an authenticator app is on. For the next 5 minutes this session may add a passkey through `/api/auth/passkey/*`; without it those endpoints refuse.',
      successDescription: 'Authorized until `expiresAt`',
    })
    .errors(apiErrors('invalid_request', 'unauthorized', 'not_found', 'rate_limited'))
    .input(
      z.object(
        { password: currentPasswordInput, code: z.optional(totpCodeInput) },
        { error: 'body must be {password, code?}' },
      ),
    )
    .output(z.object({ expiresAt: isoDate })),

  regenerateBackupCodes: hubContract
    .route({
      method: 'POST',
      path: '/me/two-factor/backup-codes',
      tags: tag('Security'),
      summary: 'Replace the backup codes',
      description:
        'Needs a current code and the password. The old codes stop working; the new ones are shown once.',
      successDescription: 'The new codes',
    })
    .errors(apiErrors('invalid_request', 'unauthorized', 'not_found', 'rate_limited'))
    .input(
      z.object(
        { code: totpCodeInput, password: currentPasswordInput },
        { error: 'body must be {code, password}' },
      ),
    )
    .output(z.object({ backupCodes: z.array(z.string()) })),
};
