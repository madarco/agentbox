// The signed-in person: who they are, where they act, and their own profile.
// Served at /api/v1/me and /api/rpc/user/*. A localhost hub has no users and
// answers 404.
import { z } from 'zod';
import { hubContract } from './base.js';
import { apiErrors } from './errors.js';
import { memberRoleSchema } from './iam.js';

const isoDate = z.iso.datetime();

const NAME = 'name must be a non-empty string of at most 64 characters';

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
    .input(
      z.object(
        { name: z.string({ error: NAME }).trim().min(1, NAME).max(64, NAME) },
        { error: 'body must be {name}' },
      ),
    )
    .output(meSchema),
};
