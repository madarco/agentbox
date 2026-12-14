// Approvals: the host actions a box is waiting on (the relay's prompt mailbox),
// served at /api/v1/approvals/* and /api/rpc/approvals/*. And the activity
// ledger the dashboard reads (box lifecycle, pushes, PR states), served at
// /api/v1/activity and /api/rpc/activity/list.
//
// The input schemas carry the hand-written routes' own messages, because a
// validation failure answers `invalid_request` with the first issue's message
// and old clients show it as is.
import { z } from 'zod';
import { hubContract } from './base.js';
import { apiErrors } from './errors.js';
import { userRefSchema } from './owners.js';

// Key order is the backend's own (mapApproval): zod emits keys in schema order,
// and the wire kept that order before the contract. `kind` and `defaultAnswer`
// come from the box as is, so they stay strings: one prompt from a newer ctl
// must not fail the whole list's output check.
export const approvalSchema = z.object({
  id: z.string(),
  boxId: z.string(),
  kind: z
    .string()
    .optional()
    .describe(
      'Which widget to draw (`confirm`, `select`, `text` or `open-link`); absent means `confirm`. `open-link` is not a question: it carries a `url` the client is asked to open on ITS OWN machine, answering with `openedByClient: true` so the host does not open a second copy (on a control box that would be a tab nobody can see). A client that cannot open URLs may answer a plain `y` and let the host try.',
    ),
  message: z.string(),
  detail: z.string().optional(),
  command: z.string().optional(),
  cwd: z.string().optional(),
  argv: z.array(z.string()).optional(),
  defaultAnswer: z.string().describe('`y` or `n`'),
  createdAt: z.number().describe('Epoch ms'),
  url: z.string().optional().describe('`open-link` only: the http(s) URL to open.'),
  autoOpen: z
    .boolean()
    .optional()
    .describe(
      '`open-link` only: the host already approved this link (safe subset + rate budget), so a client that can open URLs should claim it and open it without asking. Absent means a human has to act.',
    ),
  targets: z
    .array(z.string())
    .optional()
    .describe(
      "`open-link` only: where the link may open, `['host', 'box']`, present only when the box has a desktop of its own (a vz-macos / vz-omarchy screen, an Xvnc box with VNC on). Answer `openIn: 'box'` to open it in the box. Absent: this machine is the only choice.",
    ),
  preferredTarget: z
    .string()
    .optional()
    .describe(
      '`open-link` only, with `targets`: `host` or `box`, the pick `box.openLinksIn` makes when nobody chooses. Draw it as the primary button.',
    ),
  callback: z
    .object({
      port: z.number(),
      path: z.string(),
      forwarded: z.boolean(),
      reason: z.string().optional(),
    })
    .optional()
    .describe(
      "`open-link` only: the link is a login whose `redirect_uri` is the box's own `localhost:<port><path>`. `forwarded: true` means the hub listens on its own `127.0.0.1:<port>` and carries the callback into the box, so opening it on the hub's machine completes the login. `forwarded: false` comes with `reason` (`port-in-use`, `remote-hub`, `unsupported`, `failed`): opening it on this machine strands the redirect, so steer to the box (when `targets` has it) or tell the user.",
    ),
  owner: userRefSchema
    .describe(
      "The box owner's, on a hub with users: shown to them first. Any member may answer it.",
    )
    .optional(),
  mine: z
    .boolean()
    .describe("The box is the caller's: the list puts these first. Absent on a hub without users.")
    .optional(),
});
export type ApprovalView = z.infer<typeof approvalSchema>;

const BODY = 'body must be a JSON object';
const ANSWER = "answer must be 'y' or 'n'";

export const approvalsContract = {
  list: hubContract
    .route({
      method: 'GET',
      path: '/approvals',
      tags: ['Approvals'],
      summary: 'List pending host-action approvals',
      successDescription: 'Approvals',
    })
    .errors(apiErrors('unauthorized'))
    .output(z.object({ approvals: z.array(approvalSchema) })),

  answer: hubContract
    .route({
      method: 'POST',
      path: '/approvals/{id}/answer',
      tags: ['Approvals'],
      summary: 'Answer a pending approval',
      successDescription: 'Resolved',
    })
    .errors(
      apiErrors(
        'invalid_request',
        'unauthorized',
        'forbidden',
        'not_found',
        'conflict',
        'backend_unavailable',
      ),
    )
    .input(
      // Checked in this order, so the first issue is the one the old route named.
      z.object(
        {
          id: z.string(),
          answer: z.enum(['y', 'n'], { error: ANSWER }),
          openedByClient: z
            .boolean({ error: 'openedByClient must be a boolean when present' })
            .optional()
            .describe(
              '`open-link` only: this client already opened the URL on its own machine, so the host must not open it again. Answering is also the CLAIM — several surfaces see the same link and only the first gets 200; a 404 means someone else opened it, so open nothing.',
            ),
          openIn: z
            .enum(['host', 'box'], { error: "openIn must be 'host' or 'box' when present" })
            .optional()
            .describe(
              "`open-link` only, with `answer: 'y'`: `box` makes the hub open the link in the box's own desktop browser (offered when the approval's `targets` has `box`); the client opens nothing. Absent or `host`: the classic open-on-this-machine.",
            ),
          cancelled: z
            .boolean({ error: 'cancelled must be a boolean when present' })
            .optional()
            .describe(
              'Mark a dismissal distinctly from a plain deny in the audit trail (the `agent approve --cancel` capability). Still leaves the action unapproved.',
            ),
        },
        { error: BODY },
      ),
    )
    .output(
      z.object({
        ok: z.literal(true),
        missingSecrets: z
          .array(z.string())
          .optional()
          .describe(
            'An MCP project request approved here: the keys its server reads that the library has no value for yet',
          ),
      }),
    ),
};

export const ACTIVITY_EVENT_TYPE_VALUES = [
  'box.created',
  'box.ready',
  'box.failed',
  'box.started',
  'box.stopped',
  'box.paused',
  'box.resumed',
  'box.destroyed',
  'box.checkpointed',
  'box.op-failed',
  'git.push',
  'pr.opened',
  'pr.ready',
  'pr.merged',
  'pr.closed',
  'box.assigned',
  'approval.answered',
] as const;

const int = z.number().int();

// Key order is the ledger's own (`fromRow` in @agentbox/relay's activity store).
// Enums the ledger owns (actor, step, error category) stay strings here: the
// ledger already drops values it does not know, and a new one must not make
// this route fail its output check before the contract learns it.
export const activityEventSchema = z.object({
  id: z.string(),
  type: z.enum(ACTIVITY_EVENT_TYPE_VALUES),
  at: z.string(),
  source: z.enum(['live', 'backfill']),
  actor: z.string().optional(),
  actorUserId: z
    .string()
    .optional()
    .describe(
      'The signed-in user whose request caused the row; absent for keys, tokens and the hub.',
    ),
  fromUserId: z.string().optional().describe('`box.assigned`: the previous owner.'),
  toUserId: z.string().optional().describe('`box.assigned`: the new owner.'),
  boxId: z.string().optional(),
  boxName: z.string().optional(),
  provider: z.string().optional(),
  agent: z.string().optional(),
  account: z.string().optional(),
  repoUrl: z.string().optional(),
  projectKey: z.string().optional(),
  workspaceId: z.string().optional(),
  managerId: z.string().optional(),
  jobId: z.string().optional(),
  branch: z.string().optional(),
  commits: int.optional(),
  filesChanged: int.optional(),
  additions: int.optional(),
  deletions: int.optional(),
  hostOnly: z.boolean().optional(),
  size: z.string().optional(),
  location: z.string().optional().describe('The location asked for; docker boxes record local.'),
  landedLocation: z.string().optional(),
  durationMs: int.optional(),
  errorCategory: z.string().optional(),
  op: z.enum(['start', 'stop', 'pause', 'resume', 'checkpoint', 'push']).optional(),
  steps: z
    .array(z.object({ step: z.string(), ms: int, ok: z.boolean() }))
    .optional()
    .describe("Per-step timings, in order; a failed create ends with its failing step's ok false."),
  pr: z.object({ repo: z.string(), number: int, url: z.string().optional() }).optional(),
});
export type ActivityEventView = z.infer<typeof activityEventSchema>;

// Query values stay strings, as the hand-written route read them: the handler
// trims, parses and refuses them with its own messages, in its own order. A
// repeated key arrives as an array; the route always read its first value.
const query = (description: string) =>
  z
    .preprocess((v) => (Array.isArray(v) ? (v as unknown[])[0] : v), z.string().optional())
    .describe(description);

export const activityContract = {
  list: hubContract
    .route({
      method: 'GET',
      path: '/activity',
      tags: ['History'],
      summary: 'Activity ledger',
      description:
        'Box lifecycle (created, ready, failed, started, stopped, paused, resumed, destroyed), pushes (commits, files changed, lines added and removed) and PR states for every box this hub owns, in a workspace or not, oldest first. Rows imported from workspace timelines carry `source: backfill` and no provider or account.',
      successDescription: 'Events in the window',
    })
    .errors(apiErrors('invalid_request', 'unauthorized', 'backend_unavailable'))
    .input(
      z.object({
        since: query('ISO-8601, or a duration back from now (`30m`, `24h`, `7d`, `2w`).'),
        until: query('Exclusive end, same forms as `since`.'),
        type: query('Comma-separated event types, e.g. `box.paused,box.resumed`.'),
        box: query('Box id.'),
        order: query(
          '`asc` (default) keeps the oldest `limit` events of the window, `desc` the newest. Either way they are returned oldest first.',
        ),
        limit: query('Rows returned; default 1000, max 50000.'),
      }),
    )
    .output(
      z.object({
        since: z.string().nullable(),
        until: z.string().nullable(),
        events: z.array(activityEventSchema),
        truncated: z.boolean().describe('The window held at least `limit` events.'),
      }),
    ),
};
