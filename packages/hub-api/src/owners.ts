// Whose a box, job or manager is, as payloads name it. On a hub with users only:
// a hub without users (the localhost token gate) answers none of these fields.
import { z } from 'zod';

export const userRefSchema = z
  .object({
    id: z.string().describe('The user id.'),
    name: z.string().describe('Display name (the email when the user has no name).'),
  })
  .describe('A person on this hub.');

export const ownerFields = {
  owner: userRefSchema
    .describe(
      "Whose it is: the person whose context it runs in. Absent on a hub without users, and on a row from before owners that the hub's upgrade has not reached.",
    )
    .optional(),
  createdBy: userRefSchema
    .describe('Who asked for it. Differs from `owner` when one member created it for another.')
    .optional(),
};

/** On a box: whose tasks it was created for. */
export const triggeredByField = {
  triggeredBy: userRefSchema
    .describe(
      'Whose request it carries out, when that is not its creator: the author of the workspace tasks it was created for (`POST /boxes` with `tasks`). Set by the hub from the task records.',
    )
    .optional(),
};

export const accessSchema = z
  .object({
    attach: z
      .boolean()
      .describe(
        'The caller may open a terminal on it: its owner, an operator key, or anyone when it has no owner. Informational for now: attach is not refused on it yet.',
      ),
    reassign: z
      .boolean()
      .describe(
        "The caller may reassign it: any signed-in member, to take it, and its owner, to hand it to someone else.",
      ),
    manage: z
      .boolean()
      .describe(
        'Start, stop, pause, resume, rename, services, checkpoints. Absent from older hubs.',
      )
      .optional(),
    push: z.boolean().describe('Git push, pull and branch ops. Absent from older hubs.').optional(),
    destroy: z.boolean().describe('Destroy it. Absent from older hubs.').optional(),
  })
  .describe(
    'What the caller may do, computed by the hub so clients do not repeat the rules. Absent when neither the caller nor the row has a user.',
  );

export type UserRef = z.infer<typeof userRefSchema>;
export type Access = z.infer<typeof accessSchema>;
