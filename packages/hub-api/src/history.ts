// Session history: the recorded agent sessions, full-text search over their
// turns, the hub-owned agent memory and this machine's host-session watcher.
// Served at /api/v1/history/* and /api/rpc/history/*.
//
// Every check (and its message and order) is the handler's, as it was the
// route's: query parameters are documented as their types but handed on as
// sent (`asReturned`). Two routes stay plain route handlers, outside the contract:
// `POST /history/chunks` (a raw frame with a byte cap read before parsing)
// and `GET /history/sessions/{ref}/raw` (a byte stream).
import { z } from 'zod';
import { asReturned } from './as-returned.js';
import { hubContract } from './base.js';
import { apiErrors } from './errors.js';

const isoDate = z.iso.datetime();
const optionalQuery = asReturned(z.string().optional());

const ACCOUNT =
  "The subscription the session ran on, as `<agent>/<account>` (`claude/default`); a session of an agent running on another agent's login (`--model-auth`) names the lender's. Null when the box was unknown (host sessions, a box this hub never recorded).";

export const historySessionSchema = z.object({
  id: z.string(),
  key: z.string(),
  agent: z.string(),
  boxId: z.string().nullable(),
  boxName: z.string().nullable(),
  provider: z.string().nullable(),
  hostId: z.string().nullable(),
  projectRepoUrl: z.string().nullable(),
  account: z.string().nullable().describe(ACCOUNT),
  user: z
    .object({ id: z.string(), name: z.string() })
    .optional()
    .describe(
      "The person the session ran for: its box's owner when the hub first saw it, or the owner of the PC that ran a host session. Absent on a hub without user accounts.",
    ),
  parentSessionId: z.string().nullable(),
  title: z.string().nullable(),
  firstTs: z.string().nullable(),
  lastTs: z.string().nullable(),
  turns: z.int(),
  inputTokens: z.int(),
  outputTokens: z.int(),
  createdAt: isoDate,
  updatedAt: isoDate,
});
export type HistorySession = z.infer<typeof historySessionSchema>;

export const historyTurnSchema = z.object({
  index: z.int(),
  kind: z.enum(['turn', 'tool']),
  role: z.string().nullable(),
  name: z.string().nullable(),
  text: z.string().nullable(),
  ts: z.string().nullable(),
  path: z.string(),
  at: z.int(),
});
export type HistoryTurn = z.infer<typeof historyTurnSchema>;

export const memoryFileSchema = z.object({
  path: z.string(),
  version: z.int(),
  sha256: z.string(),
  size: z.int(),
  deleted: z.boolean(),
  updatedAt: z.string(),
  origin: z.object({
    boxId: z.string().nullable(),
    boxName: z.string().nullable(),
    provider: z.string().nullable(),
    hostId: z.string().nullable(),
    user: z
      .object({ id: z.string(), name: z.string() })
      .optional()
      .describe(
        "Who wrote this version: the writing box's owner, or the PC's for a copy imported from a PC. Absent on a hub without user accounts and on versions from before.",
      ),
  }),
});
export type MemoryFile = z.infer<typeof memoryFileSchema>;

const memoryKeyOut = { repoKey: z.string(), agent: z.string(), scope: z.string() };

const memoryKeyQuery = {
  repo: asReturned(
    z
      .string()
      .describe(
        'A git remote URL in any spelling (ssh, https, scp form) or its repo key (`github.com/owner/repo`, `local:<machine>:<path>`).',
      ),
  ),
  agent: asReturned(z.string().optional().describe('Default `claude`.')),
  scope: asReturned(z.enum(['project', 'global']).optional().describe('Default `project`.')),
};
const memoryPathQuery = asReturned(
  z.string().describe('Memory file path relative to the agent memory dir (e.g. `MEMORY.md`).'),
);

/** The host-session watcher's view; its rows come from this machine's config and status file. */
export const hostSessionsViewSchema = asReturned(
  z.object({
    enabled: z.boolean().optional().describe('The global `history.hostSessions`.'),
    projects: z
      .array(
        z.looseObject({
          folder: z.string().optional(),
          repoUrl: z.string().optional(),
          mode: z.enum(['allow', 'deny', 'inherit']).optional(),
          allowed: z.boolean().optional(),
          reason: z
            .enum(['project', 'global', 'history.capture off', 'config unreadable', 'off'])
            .optional(),
        }),
      )
      .optional(),
    status: z
      .looseObject({
        enabled: z.boolean().optional(),
        target: z.string().nullable().optional().describe('`local`, a hub URL, or null.'),
        hostId: z.string().nullable().optional(),
        lastPassAt: z.string().nullable().optional(),
        projects: z.array(z.record(z.string(), z.unknown())).optional(),
        sessions: z.int().optional(),
        bytesShipped: z.int().optional(),
        errors: z.array(z.string()).optional(),
        backoffUntil: z
          .string()
          .optional()
          .describe(
            'Present while the hub refused frames (or was unreachable): nothing ships until this time.',
          ),
      })
      .nullable()
      .optional(),
  }),
);
export type HostSessionsView = z.infer<typeof hostSessionsViewSchema>;

const READ_ERRORS = apiErrors(
  'invalid_request',
  'unauthorized',
  'not_found',
  'conflict',
  'backend_unavailable',
);
const MEMORY_ERRORS = apiErrors(
  'invalid_request',
  'unauthorized',
  'not_found',
  'backend_unavailable',
);
const REF = asReturned(
  z.string().describe('Session id, an id prefix of 8+ characters, or `<agent>:<id>`.'),
);

export const historyContract = {
  sessions: hubContract
    .route({
      method: 'GET',
      path: '/history/sessions',
      tags: ['History'],
      summary: 'List recorded sessions',
      description:
        'Agent sessions the hub recorded, newest activity first. Filters are ANDed. `q` is plain words that must all appear in one turn (never query syntax).',
      successDescription: 'Sessions',
    })
    .errors(READ_ERRORS)
    .input(
      z.object({
        agent: optionalQuery.describe('Only this agent (e.g. `claude`).'),
        box: optionalQuery.describe('Only this box: its id or name.'),
        project: optionalQuery.describe("Substring of the project's repo URL."),
        host: optionalQuery.describe('Only sessions shipped by this machine id.'),
        user: optionalQuery.describe(
          'Only the sessions of this person (a user id): the ones `user` names. Matches nothing on a hub without user accounts.',
        ),
        since: optionalQuery.describe('Last activity at or after this ISO-8601 time.'),
        q: optionalQuery.describe('Words that must all appear in one of the session turns.'),
        limit: optionalQuery.describe('Default 50, max 500.'),
      }),
    )
    .output(z.object({ sessions: z.array(historySessionSchema) })),

  session: hubContract
    .route({
      method: 'GET',
      path: '/history/sessions/{ref}',
      tags: ['History'],
      summary: 'One session, condensed',
      description:
        'The session row, its files (the main transcript plus one per subagent, with byte sizes), the turn count, tool-name counts, and the first user prompt and last assistant reply. 409 with `details.candidates` when a prefix is ambiguous.',
      successDescription: 'The session',
    })
    .errors(READ_ERRORS)
    .input(z.object({ ref: REF }))
    .output(
      z.object({
        session: historySessionSchema,
        files: z.array(z.object({ path: z.string(), child: z.boolean(), bytes: z.int() })),
        turns: z.int(),
        tools: z.array(z.object({ name: z.string(), count: z.int() })),
        firstPrompt: z.string().nullable(),
        lastReply: z.string().nullable(),
      }),
    ),

  turns: hubContract
    .route({
      method: 'GET',
      path: '/history/sessions/{ref}/turns',
      tags: ['History'],
      summary: "A session's transcript rows",
      description:
        'Turn and tool rows in session order (subagent rows interleaved by time), `from` to `to` inclusive, at most 1000 per call.',
      successDescription: 'Rows',
    })
    .errors(READ_ERRORS)
    .input(
      z.object({
        ref: REF,
        from: optionalQuery.describe('First row index (default 0).'),
        to: optionalQuery.describe('Last row index, inclusive (default from+199).'),
      }),
    )
    .output(z.object({ turns: z.array(historyTurnSchema) })),

  search: hubContract
    .route({
      method: 'GET',
      path: '/history/search',
      tags: ['History'],
      summary: 'Full-text search over turns',
      description:
        'Turns containing all the words in `q`, best first, each with a snippet (matches in [brackets]) and its session.',
      successDescription: 'Hits',
    })
    .errors(READ_ERRORS)
    .input(
      z.object({
        q: asReturned(z.string().describe('Plain words; no query syntax.')),
        limit: optionalQuery.describe('Default 20, max 200.'),
      }),
    )
    .output(
      z.object({
        hits: z.array(
          z.object({
            session: z
              .record(z.string(), z.unknown())
              .describe('`{ id, agent, boxName, title }`, or `{ key }` for a session since gone.'),
            role: z.string().nullable(),
            ts: z.string().nullable(),
            snippet: z.string(),
          }),
        ),
      }),
    ),

  memory: hubContract
    .route({
      method: 'GET',
      path: '/history/memory',
      tags: ['History'],
      summary: 'Live memory files of a repo',
      description:
        "The latest version of every memory file the hub holds for one repo's agent; tombstoned (deleted) paths are left out unless `deleted=1`. Boxes seed from this set and ship each change back as a new version (per-file last-writer-wins, every version kept).",
      successDescription: 'OK',
    })
    .errors(MEMORY_ERRORS)
    .input(
      z.object({
        ...memoryKeyQuery,
        deleted: asReturned(
          z
            .enum(['1', 'true'])
            .optional()
            .describe('Also list tombstoned paths (`deleted: true`).'),
        ),
      }),
    )
    .output(z.object({ ...memoryKeyOut, files: z.array(memoryFileSchema) })),

  memoryRepos: hubContract
    .route({
      method: 'GET',
      path: '/history/memory/repos',
      tags: ['History'],
      summary: 'Repos with memory',
      description: 'Every (repo, agent, scope) the hub holds memory for, newest write first.',
      successDescription: 'OK',
    })
    .errors(MEMORY_ERRORS)
    .output(
      z.object({
        sets: z.array(
          z.object({
            repoKey: z.string(),
            agent: z.string(),
            scope: z.string(),
            files: z.int(),
            versions: z.int(),
            updatedAt: z.string(),
          }),
        ),
      }),
    ),

  memoryVersions: hubContract
    .route({
      method: 'GET',
      path: '/history/memory/versions',
      tags: ['History'],
      summary: 'Every version of a memory file',
      description:
        'Oldest first, tombstones included, each with the box (or host import) that wrote it.',
      successDescription: 'OK',
    })
    .errors(MEMORY_ERRORS)
    .input(z.object({ ...memoryKeyQuery, path: memoryPathQuery }))
    .output(z.object({ ...memoryKeyOut, path: z.string(), versions: z.array(memoryFileSchema) })),

  memoryFile: hubContract
    .route({
      method: 'GET',
      path: '/history/memory/file',
      tags: ['History'],
      summary: 'One version of a memory file',
      description:
        'Default: the latest. `content` is base64 of the stored bytes (redacted at the edge).',
      successDescription: 'OK',
    })
    .errors(MEMORY_ERRORS)
    .input(
      z.object({
        ...memoryKeyQuery,
        path: memoryPathQuery,
        version: optionalQuery.describe('Default: the latest live version.'),
      }),
    )
    .output(
      z.object({
        ...memoryKeyOut,
        file: memoryFileSchema,
        content: z.string().describe('base64'),
      }),
    ),

  host: hubContract
    .route({
      method: 'GET',
      path: '/history/host',
      tags: ['History'],
      summary: 'Host-session watcher',
      description:
        "This hub machine's host-session watcher (agent-history Phase 5): the global toggle (`history.hostSessions`), every project folder agentbox knows here with its own setting (`allow`/`deny`/`inherit`) and outcome, and the watcher's last pass (`status`, null when it never ran).",
      successDescription: 'OK',
    })
    .output(hostSessionsViewSchema),

  setHost: hubContract
    .route({
      method: 'PUT',
      path: '/history/host',
      tags: ['History'],
      summary: 'Toggle host sessions',
      description:
        "Turn the watcher on or off (`enabled`, the global key), and/or allow, deny or reset one project folder (`project`). Writes this hub machine's config; the watcher applies it on its next pass. Refused (403) for a device-token caller: only the hub owner decides what this machine ships. Answers the updated view.",
      successDescription: 'OK',
    })
    .errors(apiErrors('invalid_request', 'unauthorized', 'forbidden'))
    .input(
      asReturned(
        z.object({
          enabled: z.boolean().optional(),
          project: z
            .object({
              folder: z.string().describe('Absolute path.'),
              mode: z.enum(['allow', 'deny', 'inherit']),
            })
            .optional(),
        }),
      ),
    )
    .output(hostSessionsViewSchema),
};
