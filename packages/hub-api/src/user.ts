// The signed-in person: who they are, where they act, and their own profile.
// Served at /api/v1/me and /api/rpc/user/*. A localhost hub has no users and
// answers 404.
import { z } from 'zod';
import { hubContract } from './base.js';
import { apiErrors } from './errors.js';
import { nameInput } from './forms.js';
import { memberRoleSchema } from './iam.js';

const isoDate = z.iso.datetime();

export const meSchema = z.object({
  user: z.object({
    id: z.string(),
    name: z.string(),
    email: z.string(),
    image: z.string().nullable(),
    createdAt: isoDate,
  }),
  organization: z.object({ id: z.string(), name: z.string() }),
  role: memberRoleSchema,
  teamIds: z.array(z.string()),
  teamId: z.string().nullable().describe('The active team'),
  twoFactorEnabled: z.boolean(),
  setupRequired: z
    .boolean()
    .describe(
      'The organization requires a second factor the caller does not have: writes are refused until one is set up',
    ),
});
export type Me = z.infer<typeof meSchema>;

export const githubLinkSchema = z.object({
  configured: z
    .boolean()
    .describe('The hub has a GitHub App with a client id, so a person can link GitHub'),
  linked: z.boolean(),
  login: z.string().optional(),
  githubId: z.number().int().optional(),
  noreply: z
    .string()
    .optional()
    .describe('The id-form noreply address commits use when no git email is set'),
  accessTokenExpiresAt: isoDate.optional(),
  refreshTokenExpiresAt: isoDate.optional(),
  needsReauth: z
    .boolean()
    .optional()
    .describe('The refresh chain broke: authorize again to keep PRs under your name'),
  pending: z
    .object({
      userCode: z.string(),
      verificationUri: z.string(),
      expiresAt: isoDate,
      state: z.enum(['pending', 'linked', 'denied', 'expired', 'failed']),
      error: z.string().optional(),
    })
    .optional()
    .describe('The device sign-in in progress (or the last one)'),
  reach: z
    .array(
      z.object({
        account: z.string(),
        all: z.boolean(),
        repositories: z.array(z.string()),
      }),
    )
    .optional()
    .describe('Checked live: the App installations you can use, with their repos'),
  reachError: z.string().optional(),
});
export type GitHubLink = z.infer<typeof githubLinkSchema>;

export const userGitIdentitySchema = z.object({
  identity: z.object({ name: z.string(), email: z.string() }).nullable(),
  effective: z
    .object({ name: z.string(), email: z.string(), source: z.string() })
    .nullable()
    .describe('What your boxes commit as now; null when nothing resolves (creates then fail)'),
});
export type UserGitIdentity = z.infer<typeof userGitIdentitySchema>;

export const memberProfileSchema = z
  .object({
    user: z.object({
      id: z.string(),
      name: z.string(),
      email: z.string(),
      image: z.string().nullable(),
    }),
    role: memberRoleSchema
      .nullable()
      .describe('Their role in your organization; null for someone who was removed'),
    memberSince: isoDate.optional(),
    deactivatedAt: isoDate
      .optional()
      .describe('When a removal deactivated them. Their boxes, sessions and commits keep the name'),
    gitIdentity: z
      .object({ name: z.string(), email: z.string(), source: z.string() })
      .nullable()
      .describe('What boxes they own commit as now; null when nothing resolves'),
    github: z.object({
      configured: z.boolean().describe('The hub has a GitHub App people can link'),
      linked: z.boolean(),
      login: z.string().optional(),
      needsReauth: z.boolean().optional(),
    }),
    unavailable: z
      .array(z.enum(['gitIdentity', 'github']))
      .optional()
      .describe('Parts the hub could not read this time: show them as unknown, not as unset'),
  })
  .describe(
    'A person on this hub as a box they own runs: their commit identity and GitHub link. Never a token.',
  );
export type MemberProfile = z.infer<typeof memberProfileSchema>;

export const userContract = {
  me: hubContract
    .route({
      method: 'GET',
      path: '/me',
      tags: ['Profile'],
      summary: 'Who is signed in',
      description: 'A signed-in session: a localhost hub has no users and answers 404.',
      successDescription: 'The caller',
    })
    .errors(apiErrors('unauthorized', 'not_found'))
    .output(meSchema),

  updateMe: hubContract
    .route({
      method: 'PATCH',
      path: '/me',
      tags: ['Profile'],
      summary: 'Change your name',
      description: 'Your password changes through `/api/auth/change-password`.',
      successDescription: 'The caller',
    })
    .errors(apiErrors('invalid_request', 'unauthorized', 'not_found'))
    .input(z.object({ name: nameInput }, { error: 'body must be {name}' }))
    .output(meSchema),

  github: hubContract
    .route({
      method: 'GET',
      path: '/me/github',
      tags: ['Profile'],
      summary: 'Your GitHub link',
      description:
        "Whether you authorized the hub's GitHub App, and (live) which installations and repos you reach. PRs and `gh` in your boxes run as you when linked.",
      successDescription: 'The link',
    })
    .errors(apiErrors('unauthorized', 'not_found'))
    .output(githubLinkSchema),

  linkGitHub: hubContract
    .route({
      method: 'POST',
      path: '/me/github',
      tags: ['Profile'],
      summary: 'Link your GitHub account',
      description:
        'Starts a device sign-in: open `pending.verificationUri` and enter `pending.userCode`, then poll `GET /me/github`.',
      successDescription: 'The link with the sign-in in progress',
    })
    .errors(apiErrors('invalid_request', 'unauthorized', 'not_found', 'upstream_error'))
    .output(githubLinkSchema),

  unlinkGitHub: hubContract
    .route({
      method: 'DELETE',
      path: '/me/github',
      tags: ['Profile'],
      summary: 'Remove your GitHub link',
      description:
        'Forgets your tokens on this hub. Revoke the App under GitHub, Settings, Applications, Authorized GitHub Apps to end the grant itself.',
      successDescription: 'The link, now unlinked',
    })
    .errors(apiErrors('unauthorized', 'not_found'))
    .output(githubLinkSchema),

  profile: hubContract
    .route({
      method: 'GET',
      path: '/users/{id}/profile',
      tags: ['Profile'],
      summary: "A person's profile",
      description:
        'Any signed-in member reads any person of their organization, a removed one included: who they are, and the commit identity and GitHub link a box they own runs with (no token, and no live check with GitHub). A localhost hub has no users and answers 404.',
      successDescription: 'The person',
    })
    .errors(apiErrors('invalid_request', 'unauthorized', 'not_found'))
    .input(z.object({ id: z.string().min(1, 'id must be a user id') }))
    .output(memberProfileSchema),

  gitIdentity: hubContract
    .route({
      method: 'GET',
      path: '/me/git-identity',
      tags: ['Profile'],
      summary: 'Your commit identity',
      description: 'The name and email your boxes commit as.',
      successDescription: 'Your identity',
    })
    .errors(apiErrors('unauthorized', 'not_found'))
    .output(userGitIdentitySchema),

  setGitIdentity: hubContract
    .route({
      method: 'PUT',
      path: '/me/git-identity',
      tags: ['Profile'],
      summary: 'Set your commit identity',
      description:
        '`identity: null` clears it: your boxes then commit as your name with your GitHub noreply address.',
      successDescription: 'Your identity',
    })
    .errors(apiErrors('invalid_request', 'unauthorized', 'not_found'))
    .input(
      z.object(
        {
          identity: z
            .object({ name: z.string().min(1).max(256), email: z.string().min(1).max(256) })
            .nullable(),
        },
        { error: 'body must be {identity: {name, email} | null}' },
      ),
    )
    .output(userGitIdentitySchema),
};
