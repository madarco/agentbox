// Usage: token usage from the recorded sessions, the usage dashboard's stats,
// other PCs' usage contributions and public usage shares. Served at
// /api/v1/usage/* and /api/rpc/usage/*.
//
// As for history, every check is the handler's (`asReturned` inputs). One route
// stays a plain route handler, outside the contract: `POST /usage/contributions`
// (a strict parse of the raw body under a byte cap read before parsing).
import { z } from 'zod';
import { asReturned } from './as-returned.js';
import { hubContract } from './base.js';
import { apiErrors } from './errors.js';
import { shareNameInput } from './forms.js';

const optionalQuery = asReturned(z.string().optional());
const RANGE_IDS = ['1d', '7d', '30d', 'month', '90d', 'year'] as const;

const usageTotalsShape = {
  inputTokens: z.int(),
  outputTokens: z.int(),
  cacheReadTokens: z.int(),
  cacheWriteTokens: z.int(),
  totalTokens: z.int(),
  messages: z.int().describe('Model responses counted.'),
  sessions: z.int(),
};

export const usageReportSchema = z.object({
  by: z.array(z.string()),
  since: z.string().nullable(),
  until: z.string().nullable(),
  tzOffset: z.int(),
  totals: z.object(usageTotalsShape),
  groups: z.array(
    z.object({
      keys: z
        .record(z.string(), z.string().nullable())
        .describe('One entry per `by` dimension; null = unknown.'),
      labels: z
        .record(z.string(), z.string().nullable())
        .describe('Box name for `box`, title for `session`.'),
      ...usageTotalsShape,
    }),
  ),
  truncated: z.boolean(),
});
export type UsageReport = z.infer<typeof usageReportSchema>;

const objectArray = z.array(z.record(z.string(), z.unknown()));

/**
 * `UsageStats` from `@agentbox/usage-view`, whose own schema is the strict one:
 * this one keeps every key in the order the hub writes them.
 */
export const usageStatsSchema = z.object({
  version: z.int(),
  generatedAt: z.string(),
  range: z.object({
    id: z.enum(RANGE_IDS),
    since: z.string(),
    until: z.string(),
    today: z.string(),
    tz: z.string(),
  }),
  hero: z.object({
    agentHours: z.number(),
    wallHours: z.number(),
    speedup: z.number(),
    peakAtOnce: z.int(),
    peakDate: z.string().nullable(),
    parallelHours: z.number(),
    maxPrsInSession: z.int(),
    sessionsWith3Plus: z.int(),
    streakDays: z.int(),
    prsMerged: z.int(),
    commits: z.int(),
    additions: z.int(),
    deletions: z.int(),
    files: z.int(),
    boxes: z.int(),
    bestDayPrs: z.int(),
    bestDayCommits: z.int(),
    biggestPrAdditions: z.int(),
  }),
  kpis: z.record(z.string(), z.unknown()),
  daily: objectArray,
  wall: objectArray,
  streaks: z.record(z.string(), z.unknown()),
  gantt: objectArray,
  ganttDays: objectArray.optional(),
  cost: z.record(z.string(), z.unknown()).optional(),
  sessions: objectArray,
  punchcard: z.array(z.array(z.number())),
  providers: objectArray,
  feed: objectArray,
  feedTotal: z.int().describe('Merged PRs behind `feed` in all.'),
  boxes: objectArray,
  projects: objectArray,
  subscriptions: objectArray,
});
export type UsageStatsWire = z.infer<typeof usageStatsSchema>;

export const usageShareRecordSchema = z.object({
  endpoint: z.string(),
  origin: z.string(),
  id: z.string(),
  url: z.string(),
  createdAt: z.iso.datetime(),
});
export type UsageShareRecord = z.infer<typeof usageShareRecordSchema>;

const windowQuery = {
  since: optionalQuery.describe(
    'First local day (`YYYY-MM-DD`), or a number of days or weeks ending at `until` (`7d`, `2w`, `365d`). Default `30d`.',
  ),
  until: optionalQuery.describe('Last local day, inclusive (`YYYY-MM-DD`). Default today.'),
  tz: optionalQuery.describe(
    'IANA time zone the days are bucketed in (`Europe/Rome`), correct across DST. Default `UTC`.',
  ),
  range: asReturned(
    z
      .enum(RANGE_IDS)
      .optional()
      .describe("The page's range label. Default from the window's length."),
  ),
  subscription: optionalQuery.describe(
    'Only sessions and boxes on this subscription, `<agent>/<account>`.',
  ),
};

export const usageContract = {
  tokens: hubContract
    .route({
      method: 'GET',
      path: '/usage',
      tags: ['History'],
      summary: 'Token usage',
      description:
        'Tokens from the recorded sessions (every agent, box and PC that ships to this hub), summed per model response and grouped by up to two dimensions. Usage rows outlive transcript retention. Cost is not computed.',
      successDescription: 'Totals and groups',
    })
    .errors(apiErrors('invalid_request', 'unauthorized', 'backend_unavailable'))
    .input(
      z.object({
        by: optionalQuery.describe(
          'Comma-separated, at most two of: day, agent, account, box, project, host, model, session. Omit for totals only.',
        ),
        since: optionalQuery.describe(
          'ISO-8601, or a duration back from now (`30m`, `24h`, `7d`, `2w`).',
        ),
        until: optionalQuery.describe('Exclusive end, same forms as `since`.'),
        tzOffset: optionalQuery.describe('Minutes east of UTC that `day` buckets in (default 0).'),
        agent: optionalQuery,
        account: optionalQuery.describe(
          "A subscription as `<agent>/<account>` (`claude/personal`); a bare account id matches that id of any agent. A box that borrows another agent's login (`--model-auth`) counts under the lender's subscription, and the `account` dimension's keys use the same `<agent>/<account>` form.",
        ),
        box: optionalQuery.describe('Box id or name.'),
        project: optionalQuery.describe(
          'A repo URL or `host/owner/repo` key matches that repo exactly (ssh and https alike); other text is a substring of the repo URL.',
        ),
        host: optionalQuery.describe('Machine id.'),
        model: optionalQuery,
        limit: optionalQuery.describe('Groups returned; default 200, max 1000.'),
      }),
    )
    .output(usageReportSchema),

  stats: hubContract
    .route({
      method: 'GET',
      path: '/usage/stats',
      tags: ['History'],
      summary: 'Usage dashboard stats',
      description:
        "The usage dashboard's `UsageStats` for a window (the shape `@agentbox/usage-view` defines). Agent-hours, wall hours, speed-up and peak at once come from the recorded sessions' busy intervals: each turn counts from its prompt to its last reply or tool call, plus one minute, and a pause over 10 minutes inside it cuts it. The wait for the next prompt never counts, and a turn started by an automated wakeup (a task notification, a scheduled tick) counts only when it stays busy for 30 seconds or more. A session with no box counts as provider `host`. Commits, lines, files, merged PRs and box-hours come from the activity ledger; a host-only landing counts only when no published push of the same box follows it. Intervals outlive transcript retention. The speed-up counts only the time with two or more boxes running (`version` 2). Cached for a minute per window, zone, subscription and day.",
      successDescription:
        'The UsageStats: `range`, `hero`, `kpis`, `daily`, `wall`, `streaks`, `gantt`, `ganttDays`, `cost`, `sessions`, `punchcard`, `providers`, `feed`, `feedTotal`, `boxes`, `projects`, `subscriptions`.',
    })
    .errors(apiErrors('invalid_request', 'backend_unavailable'))
    .input(
      z.object({
        ...windowQuery,
        day: optionalQuery.describe(
          'A local day (`YYYY-MM-DD`) of the window whose Gantt lanes to add to the busiest three; `ganttDays` lists every day with work.',
        ),
      }),
    )
    .output(usageStatsSchema),

  contributions: hubContract
    .route({
      method: 'GET',
      path: '/usage/contributions',
      tags: ['History'],
      summary: 'Machines that sent usage contributions',
      description:
        '`{ machines: [{ machineId, receivedAt, window, tz, intervals, tokenRows, shippedRows, boxes, boxRuns }] }`, counts only.',
      successDescription: 'The machines.',
    })
    .output(z.record(z.string(), z.unknown())),

  sync: hubContract
    .route({
      method: 'POST',
      path: '/usage/contributions/sync',
      inputStructure: 'detailed',
      tags: ['History'],
      summary: "Push this PC's usage contribution now",
      description:
        "On a PC's hub: send this PC's contribution to its configured control box now: the last 35 days (the year on a first push, or after a time-zone change), skipped when unchanged; `?full=1` sends the year whatever changed. A device token may only send its own machine id. `agentbox usage` calls it before reading a remote hub. `status`: `pushed` (with `target`, `days`, `intervals`, `bytes`), `unchanged`, `disabled` (`history.contributeUsage` is false), `no-remote` or `no-machine-id`.",
      successDescription: 'What happened.',
    })
    .errors(apiErrors('backend_unavailable'))
    .input(
      z.object({
        query: z.object({
          full: asReturned(
            z.enum(['1']).optional().describe('`1`: send the year whatever changed.'),
          ),
        }),
      }),
    )
    .output(z.record(z.string(), z.unknown())),

  shares: hubContract
    .route({
      method: 'GET',
      path: '/usage/share',
      tags: ['History'],
      summary: 'Usage shares',
      description:
        'The site a usage share is posted to (`share.endpoint`), the shares this hub made (newest first, on any site) and the display name of the last one. An invalid `share.endpoint` gives `endpoint: null` and `endpointError`, and the shares are still listed. Delete secrets are never returned.',
      successDescription: 'Endpoint, past shares and the last name',
    })
    .errors(apiErrors('invalid_request', 'backend_unavailable'))
    .output(
      z.object({
        endpoint: z.string().nullable(),
        endpointError: z.string().optional(),
        shares: z.array(usageShareRecordSchema),
        lastName: z.string().nullable(),
      }),
    ),

  share: hubContract
    .route({
      method: 'POST',
      path: '/usage/share',
      outputStructure: 'detailed',
      tags: ['History'],
      summary: 'Share usage publicly',
      description:
        "Builds the public `UsageShare` of a window (metrics, dates, agent/provider ids, the IANA time zone the days are in, plus an optional display name; no box, project, branch, PR or session names) and posts it to `share.endpoint` (default `https://agent-box.sh/api/share`) from the hub. With `share` (a preview's `share`, its `name` set) the hub posts that object as it is after checking it against the share schema (an invalid one is a 400), and `name` is ignored: the preview the caller showed is what goes out. The site answers with a random id (the page is `/s/<id>`) and a delete secret, which the hub keeps in `~/.agentbox/hub/share.json` (0600) and never returns. The name is plain text on the page, not an identity: never in the URL, never unique. With `preview: true` nothing is posted and the share is returned.",
    })
    .errors(
      apiErrors(
        'invalid_request',
        'payload_too_large',
        'rate_limited',
        'upstream_error',
        'backend_unavailable',
      ),
    )
    .input(
      asReturned(
        z.object({
          name: z.optional(shareNameInput),
          preview: z.boolean().optional(),
          since: z.string().optional(),
          until: z.string().optional(),
          tz: z.string().optional(),
          range: z.enum(RANGE_IDS).optional(),
          subscription: z.string().optional(),
          share: z
            .record(z.string(), z.unknown())
            .optional()
            .describe(
              'A `UsageShare` from a preview, its `name` set: posted as it is once it passes the share schema.',
            ),
        }),
      ),
    )
    .output(
      z.union([
        z.object({
          status: z.literal(200),
          body: z
            .record(z.string(), z.unknown())
            .describe('Preview: `{ share, endpoint, bytes }`, nothing posted'),
        }),
        z.object({
          status: z.literal(201),
          body: z
            .object({ url: z.string(), id: z.string(), createdAt: z.iso.datetime() })
            .describe('Posted: `{ url, id, createdAt }`'),
        }),
      ]),
    ),

  shareImage: hubContract
    .route({
      method: 'POST',
      path: '/usage/share/image',
      tags: ['History'],
      summary: "A usage share's card as a PNG",
      description:
        "Renders a `UsageShare` (a `/usage/share` preview's `share`, its `name` set) as the card the Share dialog copies: `format: wide` is the link-preview card (1200x630), `square` a 1080x1080 one for posts. Made on this hub; nothing is posted. The PNG comes back base64-encoded.",
      successDescription: '`{ format, width, height, png }`',
    })
    .errors(apiErrors('invalid_request', 'backend_unavailable'))
    .input(
      z.object({
        share: z
          .record(z.string(), z.unknown())
          .describe('A `UsageShare` from a preview, its `name` set.'),
        format: z.enum(['wide', 'square']).optional(),
      }),
    )
    .output(
      z.object({
        format: z.enum(['wide', 'square']),
        width: z.number().int(),
        height: z.number().int(),
        png: z.string().describe('The PNG, base64'),
      }),
    ),

  deleteShare: hubContract
    .route({
      method: 'DELETE',
      path: '/usage/share/{id}',
      tags: ['History'],
      summary: 'Delete a usage share',
      description:
        "Deletes one of this hub's shares on the site that holds it, with the delete secret kept in `share.json`, then forgets it. `deleted: false` when the site no longer had it (it is forgotten too). A share the site refuses to delete (wrong secret) or a site that cannot be reached leaves the record in place.",
      successDescription: '`{ id, deleted }`',
    })
    .errors(
      apiErrors('not_found', 'conflict', 'rate_limited', 'upstream_error', 'backend_unavailable'),
    )
    .input(z.object({ id: z.string() }))
    .output(z.object({ id: z.string(), deleted: z.boolean() })),
};
