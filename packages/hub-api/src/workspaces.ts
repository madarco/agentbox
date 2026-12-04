// Workspaces, their tasks, their timeline and their manager sessions, served at
// /api/v1/{workspaces,managers,tasks}/* and /api/rpc/{workspaces,managers,tasks}/*.
//
// Inputs are `detailed` ({ params, query, body }): a path `id` and a body `id`
// are different things on `managers/register`, and a non-object body must answer
// "body must be a JSON object" rather than be dropped. The field schemas carry
// the hand-written validators' messages, in the order those checked them, so a
// single bad field answers the same text as before.
//
// Outputs are `asReturned()`: the records are spread from files and patched over time,
// so their key order is data, and the wire must keep it.
import { z } from 'zod';
import { hubContract } from './base.js';
import { apiErrors } from './errors.js';
import { asReturned } from './as-returned.js';
import { accessSchema, ownerFields, userRefSchema } from './owners.js';

// ── shared input pieces ──

export const TASK_STATUSES = ['todo', 'in_progress', 'blocked', 'done'] as const;
export const MANAGER_STATUSES = ['running', 'stopped'] as const;
export const NOTE_KINDS = ['note', 'replan', 'plan'] as const;
/** The agents built into this release; a hub with a registry accepts its own list (see {@link setManagerAgents}). */
export const MANAGER_AGENT_NAMES = ['claude', 'codex', 'opencode', 'pi'] as const;
export const NOTE_MAX = 2000;
export const TIMELINE_LIMIT_MAX = 500;

export const TIMELINE_EVENT_TYPES = [
  'task.created',
  'task.status',
  'task.assigned',
  'task.unassigned',
  'task.removed',
  'manager.joined',
  'manager.started',
  'manager.resumed',
  'manager.stopped',
  'manager.note',
  'manager.message',
  'box.created',
  'box.ready',
  'box.failed',
  'box.started',
  'box.stopped',
  'box.destroyed',
  'box.branch',
  'git.push',
  'pr.opened',
  'pr.ready',
  'pr.merged',
  'pr.closed',
] as const;

/**
 * Who a FORWARDED event may claim to be. `github` stays out: that row is written
 * by the sync that owns the hub's `gh`, never reported by another machine.
 */
const FORWARDED_ACTORS = ['box', 'hub', 'manager', 'human'] as const;

const TASK_ID_RE = /^T-\d+$/;
const MANAGER_ID_RE = /^[0-9a-f]{16}$/;
const WORKSPACE_ID_RE = /^[0-9a-f]{16}$/;
const MACHINE_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** A session id as both agent stores write it. Never a flag: a resume puts it in an argv. */
const SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const MANAGER_TMUX_SESSION_RE = /^agentbox-manager-[0-9a-f]{16}$/;
const BACKGROUND_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const RUN_ID_RE = /^[0-9a-f]{32}$/u;
const PR_REPO_RE = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;
const ARGV_MAX = 32;
const ARG_MAX = 512;

let managerAgents: () => readonly string[] = () => MANAGER_AGENT_NAMES;

/**
 * The agents a manager may run as: the hub passes its live registry minus the
 * service agents, so a plugin agent is accepted too. Read on every validation.
 */
export function setManagerAgents(list: () => readonly string[]): void {
  managerAgents = list;
}

const agentMessage = (): string => `agent must be one of ${managerAgents().join(', ')}`;

const managerAgent = (description: string) =>
  z
    .string({ error: agentMessage })
    .refine((a) => managerAgents().includes(a), { error: agentMessage })
    .describe(description);

const BODY = 'body must be a JSON object';

/** The old routes read an absent or blank body as `{}`, so its fields' own messages answer. */
const orEmpty = <S extends z.ZodType>(schema: S) =>
  z.preprocess((v) => (v === undefined ? {} : v), schema);

const body = <S extends z.ZodRawShape>(shape: S) => orEmpty(z.object(shape, { error: BODY }));

/** `optionalString` of the old validator: absent, or a string. */
const optString = (field: string) => z.string({ error: `${field} must be a string` }).optional();

/** A string the old route dropped when empty. */
const optNonEmpty = (field: string) => optString(field).transform((v) => (v ? v : undefined));

/** Who a task is for: a member's user id or display name, or their email (the hub resolves it). */
const assigneeInput = {
  assigneeUserId: optNonEmpty('assigneeUserId').describe(
    'The member whose list this task goes on (default: the caller): their user id, or their display name when exactly one member of the organization has it (case-blind). 400 for someone who is not a member of the organization, and for a name several members share.',
  ),
  assigneeEmail: optNonEmpty('assigneeEmail').describe(
    'The same, named by email (what `agentbox tasks add --for` sends).',
  ),
};

function oneAssignee(
  v: { assigneeUserId?: string | null; assigneeEmail?: string },
  ctx: z.RefinementCtx,
): void {
  if (v.assigneeUserId !== undefined && v.assigneeEmail !== undefined) {
    ctx.addIssue({ code: 'custom', message: 'give assigneeUserId or assigneeEmail, not both' });
  }
}

const NOTE_DESCRIPTION =
  "Why: recorded on the workspace timeline as a `manager.note` next to this change (stamped with the caller's manager and turn when the CLI sends `X-AgentBox-Session`).";

/** A timeline note: capped, trimmed, and dropped when blank. */
const note = (field = 'note') =>
  z
    .string({ error: `${field} must be a string` })
    .max(NOTE_MAX, `${field} too long (max ${String(NOTE_MAX)} chars)`)
    .transform((v) => v.trim() || undefined)
    .optional()
    .describe(NOTE_DESCRIPTION);

const TEXT_REQUIRED = 'text is required (non-empty string)';
const requiredText = z
  .string({ error: (iss) => (iss.input === undefined ? TEXT_REQUIRED : 'text must be a string') })
  .max(NOTE_MAX, `text too long (max ${String(NOTE_MAX)} chars)`)
  .transform((v) => v.trim())
  .refine((v) => v.length > 0, { error: TEXT_REQUIRED });

const optManagerId = (field: string) => {
  const msg = `${field} must be a manager id (16 hex)`;
  return z.string({ error: msg }).regex(MANAGER_ID_RE, msg).optional();
};

const MACHINE_ID_MSG = 'machineId must be a machine id (a lowercase UUID)';
const machineId = z
  .guid({ error: MACHINE_ID_MSG })
  .refine((v) => MACHINE_ID_RE.test(v), { error: MACHINE_ID_MSG })
  .optional()
  .describe(
    "That machine's `~/.agentbox/machine-id`: its identity. `host` is only its label. Optional for clients that predate machine ids.",
  );

const taskIds = (field: string) => {
  const required = `${field} is required (non-empty array of task ids)`;
  const entries = `${field} entries must be task ids like T-1`;
  return z
    .array(z.string({ error: entries }).regex(TASK_ID_RE, entries), { error: required })
    .min(1, required);
};

/** `optionalStringArray`: absent, or strings only; an empty list reads as absent. */
const stringArray = (field: string) => {
  const msg = `${field} must be an array of strings`;
  return z
    .array(z.string({ error: msg }), { error: msg })
    .optional()
    .transform((v) => (v && v.length > 0 ? v : undefined));
};

const absolutePath = (msg: string) =>
  z.string({ error: msg }).refine((v) => v.startsWith('/') && v.length <= 4096, { error: msg });

const workspaceProjects = z
  .array(
    z.object(
      {
        path: absolutePath('project.path must be an absolute path').describe(
          'Absolute path on `host`.',
        ),
        name: optNonEmpty('project.name'),
        repoUrl: optString('project.repoUrl')
          .refine((v) => (v?.length ?? 0) <= 1024, {
            error: 'project.repoUrl too long (max 1024 chars)',
          })
          .transform((v) => (v ? v : undefined))
          .describe(
            "The project's `origin` remote. Without one the project is host-local: no other machine can join a box to it.",
          ),
        repos: z
          .array(
            z.object(
              {
                url: z.string({ error: 'project.repos[].url is required' }).max(2048),
                path: z.string().max(100).optional(),
                primary: z.boolean().optional(),
              },
              { error: 'project.repos must be a list of { url, path?, primary? }' },
            ),
            { error: 'project.repos must be a list of { url, path?, primary? }' },
          )
          .max(32, 'too many repos (max 32)')
          .optional()
          .describe(
            'Set when the folder is a container of clones (a multi-repo project): its repos. The hub links the folder to its multi-repo project, creating it on first use, and the workspace project takes that id. Needs `machineId`.',
          ),
      },
      { error: 'each project must be an object' },
    ),
    { error: 'projects must be an array' },
  )
  .max(200, 'too many projects (max 200)');

const externalRefInput = z
  .object(
    {
      kind: z
        .string({ error: 'externalRef.kind is required (string)' })
        .min(1, 'externalRef.kind is required (string)'),
      id: z
        .string({ error: 'externalRef.id is required (string)' })
        .min(1, 'externalRef.id is required (string)'),
      url: optNonEmpty('externalRef.url'),
    },
    { error: 'externalRef must be an object' },
  )
  .optional();

const workspaceIdParams = z.object({ id: z.string().describe('Workspace id.') });
const taskParams = z.object({
  id: z.string().describe('Workspace id.'),
  taskId: z.string(),
});
const managerIdParams = z.object({ id: z.string().describe('Manager id.') });

const taskStatusQuery = z
  .enum(TASK_STATUSES, { error: (iss) => `unknown status ${String(iss.input)}` })
  .optional();

const forceQuery = (description: string) =>
  z.object({ force: z.string().optional().describe(description) });

// ── output documentation (the shapes `openapi.ts` named; see `asReturned()`) ──

const counts = z.object({ open: z.number(), done: z.number() });

export const workspaceProjectSchema = z
  .object({
    id: z
      .string()
      .describe(
        'Hash of the normalised repo URL, or of `<host>:<folder>` for a project with no remote.',
      ),
    name: z.string(),
    repoUrl: z.string().optional().describe('The `origin` remote, as the scanner saw it.'),
    projectId: z
      .string()
      .optional()
      .describe('The multi-repo project this entry is (`mr-` id); `id` is the same.'),
  })
  .describe(
    'One project in a workspace, identified by its REPO: the same repo is a different folder on every machine, and a control box has no folder at all.',
  );

export const workspaceHostSchema = z
  .object({
    root: z.string().describe('Absolute folder path on that machine.'),
    projectRoots: z
      .record(z.string(), z.string())
      .describe('Project id -> absolute path on that machine.'),
    seenAt: z.string(),
    label: z
      .string()
      .optional()
      .describe("That machine's hostname, for display. Present on an entry keyed by machine id."),
  })
  .describe("One machine's folders for a workspace.");

export const workspaceSchema = z
  .object({
    id: z.string().describe('Random 16 hex; NOT derived from a path.'),
    name: z.string(),
    projects: z.array(workspaceProjectSchema),
    hosts: z
      .record(z.string(), workspaceHostSchema)
      .describe(
        "Keyed by the machine id of the machine holding the folders (an entry written before machine ids is keyed by its hostname and has no `label`). Each entry's `label` is that machine's hostname.",
      ),
    root: z
      .string()
      .optional()
      .describe("This HUB's own folder for the workspace; absent when it has no checkout."),
    projectIds: z
      .array(z.string())
      .describe(
        'Every project id a client may hold: the repo-keyed ids, plus the path hash of each folder the hub itself has (what a box record and `GET /projects` key by).',
      ),
    taskCounts: counts,
    managers: z
      .object({ running: z.number(), total: z.number() })
      .describe('How many manager sessions this workspace has, and how many run now.'),
    createdAt: z.string(),
    updatedAt: z.string(),
  })
  .describe(
    'One or more projects grouped together, owning a task list and its managers. Machine-independent: `projects` are repos and `hosts` maps each machine that has a checkout to its folders.',
  );
export type Workspace = z.infer<typeof workspaceSchema>;

export const workTaskExternalRefSchema = z
  .object({ kind: z.string(), id: z.string(), url: z.string().optional() })
  .describe('Back-reference to an external tracker. One ticket routinely becomes several tasks.');

const taskStatus = z.enum(TASK_STATUSES);

const taskPersonSchema = z.object({ id: z.string(), name: z.string() });

export const workTaskSchema = z.object({
  id: z.string(),
  workspaceId: z.string(),
  projectId: z.string().optional(),
  title: z.string(),
  description: z.string().optional(),
  status: taskStatus,
  order: z.number().describe('Position in the list; the order IS the priority.'),
  boxId: z.string().optional(),
  boxJobId: z
    .string()
    .optional()
    .describe('A create job that has not produced a box yet; healed to boxId on read.'),
  managerId: z
    .string()
    .optional()
    .describe(
      'The manager session this task belongs to. Set by `agentbox tasks add` inside a session, and inherited from the box on assignment.',
    ),
  dependsOn: z.array(z.string()).optional(),
  createdBy: z.enum(['human', 'manager', 'api']),
  assigneeUserId: z
    .string()
    .optional()
    .describe(
      'The person whose list the task is on; their manager dispatches it and the work runs as them. Defaults to whoever added it. Absent on a hub without users.',
    ),
  assignee: taskPersonSchema.optional().describe("The assignee's id and display name, when known."),
  authorUserId: z
    .string()
    .optional()
    .describe(
      'The person who added the task (the signed-in user or the device owner). Absent on a hub without users.',
    ),
  author: taskPersonSchema.optional().describe("The author's id and display name, when known."),
  externalRef: workTaskExternalRefSchema.optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
  doneAt: z.string().optional(),
});
export type WorkTask = z.infer<typeof workTaskSchema>;

export const timelinePrSchema = z.object({
  repo: z.string().describe('`owner/name`.'),
  number: z.number(),
  title: z.string(),
  url: z.string(),
  base: z.string(),
  head: z.string(),
  additions: z.number().optional(),
  deletions: z.number().optional(),
  checks: z.enum(['pass', 'fail', 'pending', 'none']).optional(),
  mergeState: z.string().optional(),
  autoMerge: z.boolean().optional(),
  mergedBy: z.string().optional(),
});

const eventTask = z.object({
  id: z.string(),
  title: z.string(),
  from: taskStatus.optional(),
  to: taskStatus.optional(),
});

const timelineEventFields = {
  id: z.string().describe('Time-sortable: zero-padded base-36 ms, then a random suffix.'),
  at: z.string().describe('ISO time.'),
  type: z.enum(TIMELINE_EVENT_TYPES),
  actor: z.enum(['human', 'manager', 'box', 'hub', 'github']),
  actorUserId: z
    .string()
    .optional()
    .describe(
      'The signed-in person whose request made the change (a task added, moved or noted), on a hub with users.',
    ),
  managerId: z.string().optional(),
  turn: z
    .number()
    .optional()
    .describe(
      "The manager session's turn when this happened; only when its transcript is on the hub's disk.",
    ),
  prompt: z.string().optional().describe("That turn's prompt, as a one-line title."),
  boxId: z.string().optional(),
  boxName: z.string().optional(),
  agent: z.string().optional(),
  branch: z.string().optional(),
  base: z.string().optional(),
  projectId: z.string().optional(),
  taskIds: z.array(z.string()).optional(),
  task: eventTask.optional(),
  pr: timelinePrSchema.optional(),
  text: z.string().optional().describe('A note, or the message sent to a manager.'),
  noteKind: z.enum(NOTE_KINDS).optional(),
  boxRunning: z.boolean().optional(),
  additions: z.number().optional(),
  deletions: z.number().optional(),
  key: z.string().optional(),
};

export const timelineEventSchema = z
  .object(timelineEventFields)
  .describe("One line of a workspace's append-only timeline log.");
export type TimelineEvent = z.infer<typeof timelineEventSchema>;

export const timelineBranchUrlSchema = z
  .string()
  .describe(
    "The row's branch on the web, each branch segment URL-encoded. Added at read time, never stored.",
  );

export const timelineLaneSchema = z
  .object({
    id: z.string().describe('`trunk`, `box:<boxId>`, or `branch:<head>`.'),
    kind: z.enum(['trunk', 'box', 'branch']),
    from: z.string().optional(),
    into: z.string().optional(),
    branch: z.string().optional(),
    open: z.boolean().optional(),
  })
  .describe('Where a row sits when the timeline is drawn as a branch graph.');

export const timelineItemSchema = z
  .object({
    ...timelineEventFields,
    type: z.enum([...TIMELINE_EVENT_TYPES, 'plan']),
    count: z.number().optional().describe('`plan`: how many tasks it created.'),
    approvedByYou: z.boolean().optional(),
    author: userRefSchema
      .optional()
      .describe("`actorUserId`'s name, added at read time where the hub knows the person."),
    branchUrl: timelineBranchUrlSchema.optional(),
    lane: timelineLaneSchema.optional(),
  })
  .describe(
    'A timeline row: an event, or a `plan` that 3+ `task.created` events from one manager turn collapsed into.',
  );

export const timelineLiveItemSchema = z
  .object({
    id: z.string(),
    type: z.enum(['task.in_progress', 'pr.ready']),
    at: z.string(),
    boxId: z.string().optional(),
    boxName: z.string().optional(),
    agent: z.string().optional(),
    branch: z.string().optional(),
    branchUrl: timelineBranchUrlSchema.optional(),
    managerId: z.string().optional(),
    task: z.object({ id: z.string(), title: z.string() }).optional(),
    taskIds: z.array(z.string()).optional(),
    filesChanged: z.number().optional(),
    additions: z.number().optional(),
    deletions: z.number().optional(),
    pr: timelinePrSchema.optional(),
    awaiting: z.boolean().optional(),
    approved: z.boolean().optional(),
    lane: timelineLaneSchema.optional(),
  })
  .describe('A row true right now, built at read time.');

export const timelineSummarySchema = z.object({
  since: z.string(),
  merged: z.number(),
  additions: z.number(),
  deletions: z.number(),
  tasksDone: z.number(),
  awaiting: z.number(),
});

export const timelineSchema = z.object({
  items: z.array(timelineItemSchema),
  live: z.array(timelineLiveItemSchema),
  summary: timelineSummarySchema.optional(),
  github: z
    .enum(['ok', 'syncing', 'unavailable'])
    .describe('`unavailable`: no gh, not logged in, or no GitHub repo behind the workspace.'),
});
export type Timeline = z.infer<typeof timelineSchema>;

export const managerSchema = z
  .object({
    id: z.string(),
    workspaceId: z.string(),
    workspaceName: z.string(),
    agent: z.string(),
    kind: z.enum(['external', 'tmux', 'pty']),
    status: z.enum(MANAGER_STATUSES),
    resumable: z.boolean(),
    resumeBlockedBy: z.enum(['running', 'unsupported-agent', 'no-session']).optional(),
    cwd: z.string().describe('Folder the session runs in; a resume runs there.'),
    sessionId: z.string().optional(),
    title: z.string().optional().describe("The session's first user turn, when readable."),
    host: z
      .string()
      .describe(
        'Hostname of the machine the session runs on: a display label. A process op only works on a hub running there; anywhere else it answers 409 `wrong_host`.',
      ),
    machineId: z.guid().optional().describe('The id of that machine (`~/.agentbox/machine-id`).'),
    hostIsHub: z.boolean().describe('Whether the hub that answered IS that machine.'),
    pid: z.number().optional(),
    pidStartedAt: z.string().optional(),
    tmuxSession: z.string().optional(),
    tmuxPane: z.string().optional(),
    attachCommand: z.string().optional(),
    ptyAttach: z
      .object({
        command: z.array(z.string()).optional(),
        socket: z.string().optional(),
        protocol: z.number().optional(),
      })
      .optional(),
    pinned: z.boolean().optional(),
    background: z
      .object({
        id: z.string(),
        status: z.string().optional(),
        state: z.string().optional(),
        name: z.string().optional(),
      })
      .optional(),
    terminalSession: z.string().optional(),
    boxIds: z.array(z.string()),
    boxJobIds: z.array(z.string()),
    taskCounts: counts,
    createdAt: z.string(),
    lastSeenAt: z.string(),
    startedAt: z.string().optional(),
    stoppedAt: z.string().optional(),
    lastExit: z.number().optional(),
    ...ownerFields,
    access: accessSchema.optional(),
  })
  .describe('A host agent session that creates and watches boxes. Many per workspace.');
export type Manager = z.infer<typeof managerSchema>;

export const hostSessionSchema = z.object({
  id: z.string(),
  agent: z.string(),
  title: z.string().describe('First user turn of the transcript.'),
  updatedAt: z.string(),
});

const okTrue = z.object({ ok: z.literal(true) });
const tasksOut = z.object({ tasks: z.array(workTaskSchema) });
const managersOut = z.object({ managers: z.array(managerSchema) });
const detectOut = z.object({ manager: managerSchema, workspace: workspaceSchema });

// ── forwarded timeline events ──

const capped = (field: string, max: number) =>
  optString(field).transform((v) => (v === undefined ? undefined : v.slice(0, max)));

const optNumber = (field: string) => z.number({ error: `${field} must be a number` }).optional();

const isoDateTime = (field: string) =>
  z
    .string({ error: `${field} must be an ISO date-time` })
    .refine((v) => !Number.isNaN(Date.parse(v)), { error: `${field} must be an ISO date-time` })
    .transform((v) => new Date(Date.parse(v)).toISOString())
    .optional();

const prInput = z
  .object(
    {
      repo: z.string({ error: 'pr needs a repo and an integer number' }).describe('`owner/name`.'),
      number: z
        .number({ error: 'pr needs a repo and an integer number' })
        .int('pr needs a repo and an integer number'),
      title: optString('pr.title').transform((v) => v ?? ''),
      url: optString('pr.url').transform((v) => v ?? ''),
      base: optString('pr.base').transform((v) => v ?? ''),
      head: optString('pr.head').transform((v) => v ?? ''),
      additions: optNumber('pr.additions'),
      deletions: optNumber('pr.deletions'),
      checks: optString('pr.checks'),
      mergeState: optString('pr.mergeState'),
      mergedBy: optString('pr.mergedBy'),
      autoMerge: z.boolean({ error: 'pr.autoMerge must be a boolean' }).optional(),
    },
    { error: 'pr must be an object' },
  )
  .optional();

const taskStatusMsg = (field: string) =>
  z.enum(TASK_STATUSES, { error: `task.${field} must be a task status` }).optional();

const taskInput = z
  .object(
    {
      id: z
        .string({ error: 'task.id must be a T-<n> id' })
        .regex(TASK_ID_RE, 'task.id must be a T-<n> id'),
      title: z.string({ error: 'task.title must be a string' }),
      from: taskStatusMsg('from'),
      to: taskStatusMsg('to'),
    },
    { error: 'task must be an object' },
  )
  .optional();

export const timelineEventInputSchema = body({
  type: z.enum(TIMELINE_EVENT_TYPES, {
    error: `type must be one of ${TIMELINE_EVENT_TYPES.join(', ')}`,
  }),
  actor: z.enum(FORWARDED_ACTORS, {
    error: `actor must be one of ${FORWARDED_ACTORS.join(', ')}`,
  }),
  managerId: optString('managerId'),
  boxId: optString('boxId'),
  boxName: optString('boxName'),
  agent: optString('agent'),
  branch: optString('branch'),
  base: optString('base'),
  projectId: optString('projectId'),
  text: capped('text', 2000),
  prompt: capped('prompt', 500),
  key: capped('key', 200).describe(
    'Dedupe key: an append carrying a key already in the log is a no-op (200, not 201).',
  ),
  turn: optNumber('turn'),
  additions: optNumber('additions'),
  deletions: optNumber('deletions'),
  at: isoDateTime('at').describe(
    'ISO time the event happened. Honoured, so a late forward is ordered by when it happened rather than when it arrived; stamped on arrival when absent.',
  ),
  noteKind: z
    .string({ error: 'noteKind must be a string' })
    .refine((v) => (NOTE_KINDS as readonly string[]).includes(v), {
      error: `noteKind must be one of ${NOTE_KINDS.join(', ')}`,
    })
    .optional(),
  boxRunning: z.boolean({ error: 'boxRunning must be a boolean' }).optional(),
  taskIds: stringArray('taskIds'),
  pr: prInput,
  task: taskInput,
}).describe(
  'An event another hub forwards into this workspace. Same fields as `TimelineEvent` minus `id` (minted here) and with `actor` limited to the ones a forwarder may claim.',
);

// ── manager bodies ──

const ptyRegistration = z
  .object(
    {
      pid: z
        .number({ error: 'pty.pid must be a positive integer' })
        .int('pty.pid must be a positive integer')
        .positive('pty.pid must be a positive integer'),
      socket: absolutePath('pty.socket must be an absolute path'),
      runId: z
        .string({ error: 'pty.runId must be 32 hex characters' })
        .regex(RUN_ID_RE, 'pty.runId must be 32 hex characters')
        .describe(
          "Minted by the host and exported into the agent's environment, so a later detect can prove which manager it is.",
        ),
      pidStartedAt: optNonEmpty('pty.pidStartedAt'),
    },
    { error: 'pty must be an object' },
  )
  .optional()
  .describe('The pty host serving this session, on `host`.');

const tmuxSessionField = (field: string) => {
  const msg = `${field} must be an agentbox-manager-<16 hex> session name`;
  return z.string({ error: msg }).regex(MANAGER_TMUX_SESSION_RE, msg).optional();
};

const sessionIdField = optString('sessionId').refine(
  (v) => v === undefined || SESSION_ID_RE.test(v),
  { error: 'sessionId must be alphanumeric with - or _' },
);

const boxTarget = {
  boxId: optNonEmpty('boxId'),
  boxJobId: optNonEmpty('boxJobId'),
};

function exactlyOneBox(
  v: { boxId?: string; boxJobId?: string },
  ctx: z.RefinementCtx,
  required: boolean,
): void {
  if (required && !v.boxId && !v.boxJobId) {
    ctx.addIssue({ code: 'custom', message: 'boxId or boxJobId is required' });
  } else if (v.boxId && v.boxJobId) {
    ctx.addIssue({ code: 'custom', message: 'send either boxId or boxJobId, not both' });
  }
}

const ptyAttachInput = (() => {
  const entries = `ptyAttach.command must have 1-${String(ARGV_MAX)} entries`;
  const strings = 'ptyAttach.command must be an array of strings';
  return z
    .object(
      {
        command: z
          .array(z.string({ error: strings }), {
            error: (iss) => (iss.input === undefined ? entries : strings),
          })
          .min(1, entries)
          .max(ARGV_MAX, entries)
          .refine((argv) => argv.every((a) => a.length <= ARG_MAX && !a.includes('\0')), {
            error: 'ptyAttach.command entries must be plain strings under 512 chars',
          }),
        socket: absolutePath('ptyAttach.socket must be an absolute path'),
        protocol: z
          .number({ error: 'ptyAttach.protocol must be a positive integer' })
          .int('ptyAttach.protocol must be a positive integer')
          .min(1, 'ptyAttach.protocol must be a positive integer'),
      },
      { error: 'ptyAttach must be an object' },
    )
    .optional()
    .describe('How to attach, when the reporting machine runs it on a pty host.');
})();

const backgroundShort = (field: string) => {
  const msg = `background.${field} must be a short string`;
  return z.string({ error: msg }).max(100, msg).optional();
};

const BACKGROUND_ID = 'background.id must be a background session id';

// ── the contract ──

const WS = ['Workspaces'];
const TASKS = ['Tasks'];
const MANAGERS = ['Managers'];
const TIMELINE = ['Timeline'];

const ws = hubContract.route({ inputStructure: 'detailed' });

export const workspacesContract = {
  list: ws
    .route({
      method: 'GET',
      path: '/workspaces',
      tags: WS,
      summary: 'List registered workspaces',
      description:
        'A workspace groups one or more projects — repos, identified by their origin URL — and owns a task list and its manager sessions. It is machine-independent: `hosts` maps each machine that has a checkout to its folder there, and `root` is this hub’s own, absent on a hub that has none (a control box). One is created automatically when a manager session is detected in a folder no workspace contains.',
      successDescription: 'Workspaces',
    })
    .errors(apiErrors('unauthorized'))
    .input(orEmpty(z.object({})))
    .output(asReturned(z.object({ workspaces: z.array(workspaceSchema) }))),

  add: ws
    .route({
      method: 'POST',
      path: '/workspaces',
      tags: WS,
      summary: "Register a workspace from the caller's scan",
      description:
        "The CLIENT scans its own folder (depth 1: a `.git` or an `agentbox.yaml`) and posts what it found; the hub stats nothing, so a hub that holds no checkout of these repos registers the same workspace. Idempotent, matched in order by `id`, then by (`host`, `root`), then by any shared repo in a record with no folder on `host` yet — that last case merges another machine's checkout in, while a second working copy on the same machine stays its own workspace. Project folders on the HUB's own machine are registered in `GET /projects` too.",
      successDescription: 'The workspace',
    })
    .errors(apiErrors('invalid_request', 'unauthorized', 'backend_unavailable'))
    .input(
      z.object({
        body: body({
          host: z
            .string({ error: 'host is required (the hostname the folders are on)' })
            .refine((h) => h.trim().length > 0 && h.length <= 255, {
              error: 'host is required (the hostname the folders are on)',
            })
            .describe('Hostname of the machine the folders are on (its display label).'),
          machineId,
          root: z
            .string({ error: 'root is required (absolute folder path on `host`)' })
            .min(1, 'root is required (absolute folder path on `host`)')
            .refine((r) => r.startsWith('/'), { error: 'root must be absolute' })
            .describe('Absolute folder path on `host`.'),
          name: optString('name')
            .refine((n) => n === undefined || n.trim().length > 0, {
              error: 'name must not be empty',
            })
            .refine((n) => (n?.length ?? 0) <= 60, { error: 'name too long (max 60 chars)' })
            .describe('Display name (default: folder basename).'),
          projects: workspaceProjects
            .optional()
            .transform((p) => p ?? [])
            .describe('The projects found under `root`.'),
          id: optString('id')
            .refine((v) => v === undefined || WORKSPACE_ID_RE.test(v), {
              error: 'id must be a workspace id (16 hex chars)',
            })
            .describe(
              'Refresh this workspace (what `agentbox workspace rescan` sends) instead of matching by folder or repo.',
            ),
        }),
      }),
    )
    .output(asReturned(workspaceSchema)),

  get: ws
    .route({
      method: 'GET',
      path: '/workspaces/{id}',
      tags: WS,
      summary: 'Get one workspace',
      successDescription: 'The workspace',
    })
    .errors(apiErrors('unauthorized', 'not_found'))
    .input(z.object({ params: workspaceIdParams }))
    .output(asReturned(workspaceSchema)),

  remove: ws
    .route({
      method: 'DELETE',
      path: '/workspaces/{id}',
      tags: WS,
      summary: 'Unregister a workspace',
      description:
        'Drops the workspace record, its tasks and its managers. The folder, its projects and their boxes are untouched. Refused (409) while any of its managers is running, unless `force=1`.',
      successDescription: 'Done',
    })
    .errors(apiErrors('unauthorized', 'not_found', 'conflict', 'backend_unavailable'))
    .input(
      z.object({
        params: workspaceIdParams,
        query: forceQuery('Remove it even while one of its managers reads as running.'),
      }),
    )
    .output(asReturned(okTrue)),

  rename: ws
    .route({
      method: 'POST',
      path: '/workspaces/{id}/rename',
      tags: WS,
      summary: 'Rename a workspace',
      successDescription: 'The workspace',
    })
    .errors(apiErrors('invalid_request', 'unauthorized', 'not_found', 'backend_unavailable'))
    .input(
      z.object({
        params: workspaceIdParams,
        body: body({
          name: z
            .string({ error: 'name is required (non-empty string)' })
            .refine((n) => n.trim().length > 0, { error: 'name is required (non-empty string)' })
            .refine((n) => n.length <= 60, { error: 'name too long (max 60 chars)' }),
        }),
      }),
    )
    .output(asReturned(workspaceSchema)),

  listTasks: ws
    .route({
      method: 'GET',
      path: '/workspaces/{id}/tasks',
      tags: TASKS,
      summary: "List a workspace's tasks",
      description:
        'In priority order (the list order IS the priority). Assignments are healed on read: a task pointed at a create job moves to the box id once the worker records it, and a task whose box is gone returns to the backlog.',
      successDescription: 'Tasks',
    })
    .errors(apiErrors('invalid_request', 'unauthorized', 'not_found'))
    .input(
      z.object({
        params: workspaceIdParams,
        query: z.object({
          status: taskStatusQuery,
          projectId: z.string().optional(),
          boxId: z.string().optional(),
          managerId: z.string().optional(),
          assigneeUserId: z
            .string()
            .optional()
            .describe(
              "Only this person's tasks. `me`: the caller's own list (every task for a caller that is no person); what a manager plans from.",
            ),
        }),
      }),
    )
    .output(asReturned(tasksOut)),

  addTask: ws
    .route({
      method: 'POST',
      path: '/workspaces/{id}/tasks',
      successStatus: 201,
      tags: TASKS,
      summary: 'Add a task',
      description:
        "Any member may add a task to anyone's list; setting `boxId`, `boxJobId` or `managerId` needs an admin. On a hub with users the task is assigned to the caller unless `assigneeUserId` or `assigneeEmail` names another member of the organization (400 otherwise, and on a hub without users). The author is always the caller. The assignee's live-update stream gets a `task.assigned` event.",
      successDescription: 'The task',
    })
    .errors(
      apiErrors('invalid_request', 'unauthorized', 'not_found', 'conflict', 'backend_unavailable'),
    )
    .input(
      z.object({
        params: workspaceIdParams,
        body: body({
          managerId: optManagerId('managerId').describe(
            "The manager session this task belongs to; 400 when it belongs to another workspace (or is unknown). Omitted with a box: the box's manager, when it is this workspace's.",
          ),
          note: note(),
          title: z
            .string({ error: 'title is required (non-empty string)' })
            .refine((t) => t.trim().length > 0, { error: 'title is required (non-empty string)' })
            .refine((t) => t.length <= 300, { error: 'title too long (max 300 chars)' })
            .transform((t) => t.trim()),
          description: optNonEmpty('description'),
          projectId: optNonEmpty('projectId').describe('Scope the task to one project.'),
          externalRef: externalRefInput,
          boxId: optNonEmpty('boxId').describe('Assign to this box immediately.'),
          boxJobId: optNonEmpty('boxJobId').describe(
            'Assign to the box this create job will produce.',
          ),
          createdBy: z
            .enum(['human', 'manager', 'api'], {
              error: 'createdBy must be one of human, manager, api',
            })
            .optional(),
          dependsOn: taskIds('dependsOn').optional(),
          ...assigneeInput,
        })
          .superRefine((v, ctx) => exactlyOneBox(v, ctx, false))
          .superRefine(oneAssignee),
      }),
    )
    .output(asReturned(workTaskSchema)),

  reorderTasks: ws
    .route({
      method: 'POST',
      path: '/workspaces/{id}/tasks/reorder',
      tags: TASKS,
      summary: 'Set the whole task order',
      description:
        "`ids` must be an exact permutation of the workspace's tasks — a partial list would silently renumber the rest, and this order is the priority the manager reads.",
      successDescription: 'Tasks',
    })
    .errors(apiErrors('invalid_request', 'unauthorized', 'not_found', 'backend_unavailable'))
    .input(
      z.object({
        params: workspaceIdParams,
        body: body({ ids: taskIds('ids'), note: note() }),
      }),
    )
    .output(asReturned(tasksOut)),

  assignTasks: ws
    .route({
      method: 'POST',
      path: '/workspaces/{id}/tasks/assign',
      tags: TASKS,
      summary: 'Assign several tasks to one box',
      description:
        'The bulk form the manager uses when it groups tasks that touch the same files into one box. Exactly one of `boxId` / `boxJobId`; a `todo` task becomes `in_progress`.',
      successDescription: 'Tasks',
    })
    .errors(
      apiErrors('invalid_request', 'unauthorized', 'not_found', 'conflict', 'backend_unavailable'),
    )
    .input(
      z.object({
        params: workspaceIdParams,
        body: body({ ids: taskIds('ids'), ...boxTarget, note: note() }).superRefine((v, ctx) =>
          exactlyOneBox(v, ctx, true),
        ),
      }),
    )
    .output(asReturned(tasksOut)),

  getTask: ws
    .route({
      method: 'GET',
      path: '/workspaces/{id}/tasks/{taskId}',
      tags: TASKS,
      summary: 'Get one task',
      successDescription: 'The task',
    })
    .errors(apiErrors('unauthorized', 'not_found'))
    .input(z.object({ params: taskParams }))
    .output(asReturned(workTaskSchema)),

  updateTask: ws
    .route({
      method: 'POST',
      path: '/workspaces/{id}/tasks/{taskId}',
      tags: TASKS,
      summary: 'Update a task',
      description:
        'Partial update (this API has no PATCH). `projectId: null` clears the project scope and `managerId: null` the manager; an omitted field is left alone.',
      successDescription: 'The task',
    })
    .errors(
      apiErrors('invalid_request', 'unauthorized', 'not_found', 'conflict', 'backend_unavailable'),
    )
    .input(
      z.object({
        params: taskParams,
        body: orEmpty(
          z
            .object(
              {
                title: z
                  .string({ error: 'title must be a non-empty string' })
                  .refine((t) => t.trim().length > 0, { error: 'title must be a non-empty string' })
                  .refine((t) => t.length <= 300, { error: 'title too long (max 300 chars)' })
                  .transform((t) => t.trim())
                  .optional(),
                description: optString('description'),
                status: z
                  .enum(TASK_STATUSES, {
                    error: `status must be one of ${TASK_STATUSES.join(', ')}`,
                  })
                  .optional(),
                projectId: z
                  .string({ error: 'projectId must be a string or null' })
                  .nullable()
                  .optional(),
                // An empty list clears the dependencies; a non-empty one must hold task ids.
                dependsOn: z
                  .array(
                    z
                      .string({ error: 'dependsOn entries must be task ids like T-1' })
                      .regex(TASK_ID_RE, 'dependsOn entries must be task ids like T-1'),
                    { error: 'dependsOn is required (non-empty array of task ids)' },
                  )
                  .optional(),
                externalRef: externalRefInput,
                managerId: optManagerId('managerId')
                  .nullable()
                  .describe(
                    '`null` clears the manager; 400 for a manager of another workspace (or an unknown one).',
                  ),
                assigneeUserId: optNonEmpty('assigneeUserId')
                  .nullable()
                  .describe(
                    "Move the task to this member's list; `null` clears the assignee. 400 for someone who is not a member of the organization.",
                  ),
                assigneeEmail: assigneeInput.assigneeEmail,
                note: note(),
              },
              { error: BODY },
            )
            .superRefine(oneAssignee)
            .superRefine((v, ctx) => {
              const fields = Object.entries(v).filter(([k]) => k !== 'note');
              if (fields.every(([, f]) => f === undefined)) {
                ctx.addIssue({ code: 'custom', message: 'no updatable field in body' });
              }
            }),
        ),
      }),
    )
    .output(asReturned(workTaskSchema)),

  removeTask: ws
    .route({
      method: 'DELETE',
      path: '/workspaces/{id}/tasks/{taskId}',
      tags: TASKS,
      summary: 'Remove a task',
      description: "Also drops the id from every other task's dependsOn.",
      successDescription: 'Done',
    })
    .errors(apiErrors('unauthorized', 'not_found', 'backend_unavailable'))
    .input(z.object({ params: taskParams }))
    .output(asReturned(okTrue)),

  completeTask: ws
    .route({
      method: 'POST',
      path: '/workspaces/{id}/tasks/{taskId}/done',
      tags: TASKS,
      summary: 'Mark a task done',
      successDescription: 'The task',
    })
    .errors(apiErrors('unauthorized', 'not_found', 'backend_unavailable'))
    .input(z.object({ params: taskParams }))
    .output(asReturned(workTaskSchema)),

  assignTask: ws
    .route({
      method: 'POST',
      path: '/workspaces/{id}/tasks/{taskId}/assign',
      tags: TASKS,
      summary: 'Assign one task to a box',
      description: 'Exactly one of `boxId` / `boxJobId`.',
      successDescription: 'The task',
    })
    .errors(
      apiErrors('invalid_request', 'unauthorized', 'not_found', 'conflict', 'backend_unavailable'),
    )
    .input(
      z.object({
        params: taskParams,
        body: orEmpty(
          z
            .object(
              {
                // The path names the task; a list here is still checked, as it always was.
                ids: taskIds('ids').optional(),
                ...boxTarget,
                note: note(),
              },
              { error: BODY },
            )
            .superRefine((v, ctx) => exactlyOneBox(v, ctx, true)),
        ),
      }),
    )
    .output(asReturned(workTaskSchema)),

  unassignTask: ws
    .route({
      method: 'POST',
      path: '/workspaces/{id}/tasks/{taskId}/unassign',
      tags: TASKS,
      summary: 'Return a task to the backlog',
      description: 'Finished work stays finished; only an in-progress task reverts to todo.',
      successDescription: 'The task',
    })
    .errors(apiErrors('unauthorized', 'not_found', 'backend_unavailable'))
    .input(z.object({ params: taskParams }))
    .output(asReturned(workTaskSchema)),

  timeline: ws
    .route({
      method: 'GET',
      path: '/workspaces/{id}/timeline',
      tags: TIMELINE,
      summary: "A workspace's timeline",
      description:
        "What happened in the workspace, newest first: task, manager, box, push and PR events from its append-only log, with 3+ task creates from one manager turn (within 10 minutes) collapsed into one `plan` item. `live` holds the rows true right now, never stored: a box working an in-progress task (with its uncommitted diff when running) and a ready PR nobody merged yet (`awaiting`, `approved` once a message about it was sent). `?since=` adds a `summary` of what changed since then. A GitHub sync (`gh pr list` on the repos behind the workspace's projects) starts in the background when the last one is over a minute old; `github` reports it, and rows it adds fire the usual change event.",
      successDescription: 'Timeline',
    })
    .errors(apiErrors('invalid_request', 'unauthorized', 'not_found'))
    .input(
      z.object({
        params: workspaceIdParams,
        query: z.object({
          sync: z
            .string()
            .optional()
            .transform((s) => (s === '0' ? false : undefined))
            .describe(
              '`0`: do not start a GitHub sync; `github` reports the last one (`syncing` before any).',
            ),
          managerId: z
            .string()
            .optional()
            .transform((m) => m?.trim() || undefined)
            .describe("Only one manager session's rows."),
          before: timelineTime('before').describe(
            'Only items strictly older than this ISO time (paging).',
          ),
          since: timelineTime('since').describe(
            'ISO time the summary counts from; items are not filtered by it.',
          ),
          limit: z
            .string()
            .optional()
            .refine(
              (l) => {
                if (l === undefined || l === '') return true;
                const n = Number(l);
                return Number.isInteger(n) && n >= 1 && n <= TIMELINE_LIMIT_MAX;
              },
              { error: `limit must be an integer from 1 to ${String(TIMELINE_LIMIT_MAX)}` },
            )
            .transform((l) => (l === undefined || l === '' ? undefined : Number(l))),
        }),
      }),
    )
    .output(asReturned(timelineSchema)),

  recordEvent: ws
    .route({
      method: 'POST',
      path: '/workspaces/{id}/timeline/events',
      outputStructure: 'detailed',
      tags: TIMELINE,
      summary: 'Record one event from another hub',
      description:
        "Append one event to this workspace's log. For a hub that does NOT hold the store: with a control box configured, the workspaces, tasks and timeline live there, so a PC hub's own rows (its docker boxes' lifecycle, its queue worker's `box.ready`, an in-box `git push` its relay saw) are forwarded here. `key` dedupes: a retried report lands once, and the second call answers 200 instead of 201. `id` is minted here; `at` is honoured, so a late forward keeps the time the thing happened.",
    })
    .errors(apiErrors('invalid_request', 'unauthorized', 'not_found'))
    .input(z.object({ params: workspaceIdParams, body: timelineEventInputSchema }))
    .output(
      asReturned(
        z.union([
          z.object({
            status: z.literal(201).describe('Recorded'),
            body: z.object({ event: timelineEventSchema }),
          }),
          z.object({
            status: z.literal(200).describe('Already recorded (the event key was in the log)'),
            body: z.object({ deduped: z.boolean() }),
          }),
        ]),
      ),
    ),

  listManagers: ws
    .route({
      method: 'GET',
      path: '/workspaces/{id}/managers',
      tags: MANAGERS,
      summary: "List a workspace's managers",
      successDescription: 'Managers',
    })
    .errors(apiErrors('unauthorized', 'not_found'))
    .input(z.object({ params: workspaceIdParams }))
    .output(asReturned(managersOut)),

  startManager: ws
    .route({
      method: 'POST',
      path: '/workspaces/{id}/managers/start',
      tags: MANAGERS,
      summary: 'Start a manager agent in the workspace folder',
      description:
        'Runs a coding agent LOCALLY in the workspace folder, in a detached tmux session the hub owns, with AGENTBOX_WORKSPACE and AGENTBOX_MANAGER set. Clients attach to that session rather than the hub proxying a terminal. Send `agent` — one this hub knows, has installed, and can attach to (a `service` agent is a daemon and is refused) — optionally with a `sessionId` to resume (claude and codex only). A `sessionId` some manager already holds resumes that manager rather than creating a second one (409 while it runs, unless `restart` and it is hub-run). There is deliberately no free-form command, and `sessionId` must look like an id: this runs on the hub host, not in a box. 503 when the hub host has no tmux.',
      successDescription: 'Manager',
    })
    .errors(
      apiErrors(
        'invalid_request',
        'unauthorized',
        'not_found',
        'conflict',
        'wrong_host',
        'backend_unavailable',
      ),
    )
    .input(
      z.object({
        params: workspaceIdParams,
        body: body({
          agent: managerAgent(
            'An agent this hub knows (GET /agents); the built-ins are claude, codex, opencode and pi.',
          ),
          sessionId: sessionIdField.describe(
            'Resume this session (claude and codex only; refused for any other agent).',
          ),
          restart: z
            .boolean({ error: 'restart must be a boolean' })
            .optional()
            .describe(
              'With a `sessionId` whose hub-run manager is running: restart it instead of refusing.',
            ),
        }),
      }),
    )
    .output(asReturned(managerSchema)),

  registerManager: ws
    .route({
      method: 'POST',
      path: '/workspaces/{id}/managers/register',
      tags: MANAGERS,
      summary: 'Record a manager session another machine opened',
      description:
        "A manager runs where its folder is: a hub with a control box configured starts the tmux session on ITS machine and registers the record here, where the workspace, its tasks and its timeline live. Sending an `id` moves that manager onto the new session (a resume, logged as `manager.resumed`); without one a manager is minted (`manager.started`). This and POST /managers/{id}/heartbeat are the only manager writes accepted from another host — start, resume, attach, stop and message all need the session's own machine and answer 409 `wrong_host` elsewhere. `argv` is recorded, never executed here.",
      successDescription: 'Manager',
    })
    .errors(
      apiErrors('invalid_request', 'unauthorized', 'not_found', 'conflict', 'backend_unavailable'),
    )
    .input(
      z.object({
        params: workspaceIdParams,
        body: body({
          id: optManagerId('id').describe('An existing manager to move onto this session.'),
          agent: managerAgent('An agent this hub knows (GET /agents).'),
          kind: z
            .enum(['tmux', 'pty'], { error: 'kind must be "tmux" or "pty"' })
            .describe('Which carrier ran it. `pty` requires `pty`, `tmux` requires `tmuxSession`.'),
          host: z
            .string({ error: 'host is required (max 255 chars)' })
            .min(1, 'host is required (max 255 chars)')
            .max(255, 'host is required (max 255 chars)')
            .describe('Hostname of the machine the session runs on (its display label).'),
          machineId,
          cwd: absolutePath('cwd must be an absolute path').describe(
            'Absolute folder on that machine.',
          ),
          // Read only for `kind: tmux`, where the refinement below checks it.
          tmuxSession: z.string().optional().catch(undefined),
          pty: ptyRegistration,
          sessionId: sessionIdField,
          argv: stringArray('argv')
            .refine((a) => (a?.length ?? 0) <= ARGV_MAX, {
              error: `argv must have at most ${String(ARGV_MAX)} entries`,
            })
            .refine((a) => !a || a.every((x) => x.length <= ARG_MAX && !x.includes('\0')), {
              error: 'argv entries must be plain strings under 512 chars',
            })
            .describe('What was run, for the record. Never executed by this hub.'),
        }).superRefine((v, ctx) => {
          if (
            v.kind === 'tmux' &&
            (v.tmuxSession === undefined || !MANAGER_TMUX_SESSION_RE.test(v.tmuxSession))
          ) {
            ctx.addIssue({
              code: 'custom',
              message: 'tmuxSession must be an agentbox-manager-<16 hex> session name',
            });
          } else if (v.kind === 'pty' && !v.pty) {
            ctx.addIssue({ code: 'custom', message: 'pty is required for a pty registration' });
          }
        }),
      }),
    )
    .output(asReturned(managerSchema)),

  managerSessions: ws
    .route({
      method: 'GET',
      path: '/workspaces/{id}/managers/sessions',
      tags: MANAGERS,
      summary: 'Resumable agent sessions for the workspace folder',
      description:
        'Read from the agent\'s own on-disk store, for the "resume a session" picker, newest first. Only claude and codex are readable today; for anything else `supported: false` means that agent\'s session format is not one we can resume — not an error.',
      successDescription: 'Sessions',
    })
    .errors(apiErrors('unauthorized', 'not_found', 'conflict', 'wrong_host'))
    .input(
      z.object({
        params: workspaceIdParams,
        query: z.object({ agent: z.string().optional() }),
      }),
    )
    .output(
      asReturned(
        z.object({
          agent: z.string(),
          supported: z.boolean(),
          sessions: z.array(hostSessionSchema),
        }),
      ),
    ),
};

function timelineTime(field: 'before' | 'since') {
  const msg = `${field} must be an ISO date-time`;
  return z
    .string()
    .optional()
    .refine((v) => v === undefined || v === '' || !Number.isNaN(Date.parse(v)), { error: msg })
    .transform((v) => (v ? new Date(Date.parse(v)).toISOString() : undefined));
}

export const managersContract = {
  list: ws
    .route({
      method: 'GET',
      path: '/managers',
      tags: MANAGERS,
      summary: 'List manager sessions across every workspace',
      description:
        'A manager is a host agent session that creates and watches boxes: `external` (a claude/codex session in your own terminal, registered when the `agentbox` CLI runs inside it) or `hub` (one this hub started in tmux). Running first, then the most recently seen. `status` is derived from the process — the tmux session for a hub manager, the pid for an external one reported from this host, else a 30-minute last-seen window. Empty on a hosted hub.',
      successDescription: 'Managers',
    })
    .errors(apiErrors('invalid_request', 'unauthorized'))
    .input(
      orEmpty(
        z.object({
          query: orEmpty(
            z.object({
              workspaceId: z.string().optional(),
              status: z
                .enum(MANAGER_STATUSES, { error: (iss) => `unknown status ${String(iss.input)}` })
                .optional(),
            }),
          ),
        }),
      ),
    )
    .output(asReturned(managersOut)),

  detect: ws
    .route({
      method: 'POST',
      path: '/managers/detect',
      outputStructure: 'detailed',
      tags: MANAGERS,
      summary: 'Register the host session a CLI call came from',
      description:
        "Matched by `(agent, sessionId)`, so repeating it refreshes one record (`lastSeenAt`, `pid`). A `managerId` (the caller's `$AGENTBOX_MANAGER`) joins the session to the hub-run manager it runs in. When no workspace on `host` contains `cwd`, one is created there from the caller's `projects` scan, named after the folder — except at `/`, the caller's `home`, or a folder above it, which answer 400. The folder is never stat'd: it is on the CALLER's machine. A session already registered stays in its workspace. `boxId` / `boxJobId` attaches a box this session just made in the same call. 201 when a manager or workspace was created, 200 when an existing one was refreshed.",
    })
    .errors(apiErrors('invalid_request', 'unauthorized', 'backend_unavailable'))
    .input(
      z.object({
        body: body({
          runId: z
            .string({ error: 'runId must be 32 hex characters' })
            .regex(RUN_ID_RE, 'runId must be 32 hex characters')
            .optional()
            .describe(
              '`$AGENTBOX_MANAGER_RUN`: the run id the pty host that started this session minted.',
            ),
          tmuxPane: z
            .string({ error: 'tmuxPane must be a tmux pane id like %3' })
            .regex(/^%\d+$/, 'tmuxPane must be a tmux pane id like %3')
            .optional()
            .describe("`$TMUX_PANE` of the session's terminal."),
          tmuxSession: tmuxSessionField('tmuxSession').describe(
            'The AgentBox manager tmux session that pane belongs to.',
          ),
          agent: managerAgent(
            'An agent this hub knows with a session surface (not a service agent).',
          ),
          sessionId: z
            .string({ error: 'sessionId is required (alphanumeric with - or _)' })
            .regex(SESSION_ID_RE, 'sessionId is required (alphanumeric with - or _)')
            .describe('Claude session uuid / codex thread uuid.'),
          cwd: absolutePath('cwd must be an absolute path').describe(
            'Absolute folder the session runs in.',
          ),
          pid: z
            .number({ error: 'pid must be a positive integer' })
            .int('pid must be a positive integer')
            .positive('pid must be a positive integer')
            .optional(),
          host: optString('host')
            .refine((h) => (h?.length ?? 0) <= 255, { error: 'host too long (max 255 chars)' })
            .transform((h) => (h ? h : undefined))
            .describe('Hostname of the machine the session runs on (its display label).'),
          machineId,
          managerId: optManagerId('managerId'),
          projects: workspaceProjects
            .optional()
            .describe(
              "The caller's scan of `cwd` (same shape as POST /workspaces), used only when a workspace has to be created here.",
            ),
          home: optString('home')
            .refine((h) => h === undefined || h.startsWith('/'), {
              error: 'home must be an absolute path',
            })
            .transform((h) => (h ? h : undefined))
            .describe("The caller's `$HOME`: a workspace is refused at it or above it."),
          ...boxTarget,
        }).superRefine((v, ctx) => {
          // An id names the machine `host` labels: alone it would stamp a record with no label.
          if (v.machineId && !v.host) {
            ctx.addIssue({ code: 'custom', message: 'machineId needs host (its hostname label)' });
            return;
          }
          exactlyOneBox(v, ctx, false);
        }),
      }),
    )
    .output(
      asReturned(
        z.union([
          z.object({ status: z.literal(200).describe('Refreshed'), body: detectOut }),
          z.object({ status: z.literal(201).describe('Created'), body: detectOut }),
        ]),
      ),
    ),

  get: ws
    .route({
      method: 'GET',
      path: '/managers/{id}',
      tags: MANAGERS,
      summary: 'Get one manager',
      successDescription: 'Manager',
    })
    .errors(apiErrors('unauthorized', 'not_found'))
    .input(z.object({ params: managerIdParams }))
    .output(asReturned(managerSchema)),

  remove: ws
    .route({
      method: 'DELETE',
      path: '/managers/{id}',
      tags: MANAGERS,
      summary: 'Forget a manager',
      description:
        'Drops the record. Its boxes and tasks are untouched (tasks keep a `managerId` nothing resolves). Refused (409) while it runs, unless `force=1` — which forgets it regardless of status and leaves its process (a tmux session, a terminal) alone.',
      successDescription: 'Forgotten',
    })
    .errors(apiErrors('unauthorized', 'not_found', 'conflict', 'backend_unavailable'))
    .input(
      z.object({
        params: managerIdParams,
        query: forceQuery('Forget it regardless of status.'),
      }),
    )
    .output(asReturned(z.object({ ok: z.boolean() }))),

  stop: ws
    .route({
      method: 'POST',
      path: '/managers/{id}/stop',
      tags: MANAGERS,
      summary: 'Stop a hub-run manager',
      description:
        "Kills its tmux session. Idempotent; the record is kept so it can be resumed. An external manager is your own terminal process, which the hub never signals: 409 while it runs, a no-op once it has exited. A claude manager whose session runs in Claude's background daemon is never ended by this: only the hub's attach session (POST /managers/{id}/attach) is closed, and the answer carries `notice` saying the session keeps running (end it with `claude stop <id>`).",
      successDescription:
        "Manager, plus `notice` (string) when the agent session was left running in Claude's background daemon.",
    })
    .errors(apiErrors('unauthorized', 'not_found', 'conflict', 'wrong_host', 'backend_unavailable'))
    .input(z.object({ params: managerIdParams }))
    .output(asReturned(managerSchema)),

  pin: ws
    .route({
      method: 'POST',
      path: '/managers/{id}/pin',
      tags: MANAGERS,
      summary: 'Keep a hub-run manager alive with nothing attached',
      description:
        "Without a pin, a session a client holds a lease on is stopped once that client stays away past the grace window (`manager.leaseGraceSeconds`) — so quitting the app that opened it ends its terminals, while a relaunch inside the window keeps them. A pin overrides that: only an explicit stop ends the session. Written to the record and pushed to the live host, so it takes effect at once. 409 for an external manager: the hub never keeps someone else's terminal process alive.",
      successDescription: 'Manager',
    })
    .errors(
      apiErrors('invalid_request', 'unauthorized', 'not_found', 'conflict', 'backend_unavailable'),
    )
    .input(
      z.object({
        params: managerIdParams,
        // The old route never checked for an object: any non-object read as a missing `pinned`.
        body: orEmpty(
          z.object(
            { pinned: z.boolean({ error: 'pinned must be a boolean' }) },
            { error: 'pinned must be a boolean' },
          ),
        ),
      }),
    )
    .output(asReturned(managerSchema)),

  resume: ws
    .route({
      method: 'POST',
      path: '/managers/{id}/resume',
      tags: MANAGERS,
      summary: "Resume a manager's session in the hub",
      description:
        "Reopens the session in a tmux session the hub owns (`claude --resume <id>` / `codex resume <id>`, run in the manager's `cwd`), and the manager becomes `hub`-run. 409 while the session still runs anywhere (two processes writing one transcript corrupt it), for a manager with no session id, for an agent whose sessions cannot be resumed, and for an external session reported from another host (its transcript is not on this machine); 503 when the hub host has no tmux.",
      successDescription: 'Manager',
    })
    .errors(apiErrors('unauthorized', 'not_found', 'conflict', 'wrong_host', 'backend_unavailable'))
    .input(z.object({ params: managerIdParams }))
    .output(asReturned(managerSchema)),

  attach: ws
    .route({
      method: 'POST',
      path: '/managers/{id}/attach',
      tags: MANAGERS,
      summary: "Open a manager's Claude background session in the hub",
      description:
        "For a claude manager whose session is a detached Claude Code background session (`background` on the manager): starts, or reuses, the tmux session `agentbox-manager-<managerId>` on the hub user's default tmux server running `claude attach <background.id>` in the manager's `cwd`, and answers the manager with `attachCommand` for it. The record keeps its kind, session id and pid. The session keeps running in Claude's daemon when that tmux session ends, and the manager stays `running`. 409 when the manager has no running background session, or when something the hub can see may already show it (an AgentBox tmux session starting in its folder, or a `claude attach` client); 503 when the hub host has no tmux.",
      successDescription: 'Manager',
    })
    .errors(apiErrors('unauthorized', 'not_found', 'conflict', 'wrong_host', 'backend_unavailable'))
    .input(z.object({ params: managerIdParams }))
    .output(asReturned(managerSchema)),

  notes: ws
    .route({
      method: 'POST',
      path: '/managers/{id}/notes',
      successStatus: 201,
      tags: ['Managers', 'Timeline'],
      summary: 'Record a manager note on the timeline',
      description:
        "A note explaining what the manager decided (`kind`: `note`, `replan` when it re-planned, `plan` when it made one). Stamped with the manager's current turn and that turn's prompt when its transcript is on this hub's disk.",
      successDescription: 'The recorded event',
    })
    .errors(
      apiErrors('invalid_request', 'unauthorized', 'not_found', 'conflict', 'backend_unavailable'),
    )
    .input(
      z.object({
        params: managerIdParams,
        body: body({
          text: requiredText,
          kind: z
            .enum(NOTE_KINDS, { error: `kind must be one of ${NOTE_KINDS.join(', ')}` })
            .optional(),
        }),
      }),
    )
    .output(asReturned(timelineEventSchema)),

  heartbeat: ws
    .route({
      method: 'POST',
      path: '/managers/{id}/heartbeat',
      tags: MANAGERS,
      summary: 'Report what the machine a manager runs on sees',
      description:
        "A hub that only HOLDS the record cannot probe a pid, a tmux server or a transcript on another machine, so the machine that runs the manager reports instead — every 30 s, and right after a start, resume, stop or attach. The reported values drive that manager's row (status, title, turn, background session) until three intervals pass with no heartbeat, after which the record falls back to its last-seen window. 409 `wrong_host` for a record whose `host` is this hub's own: there the process is readable, and a report nothing can check must not override it.",
      successDescription: 'Manager',
    })
    .errors(
      apiErrors(
        'invalid_request',
        'unauthorized',
        'not_found',
        'conflict',
        'wrong_host',
        'backend_unavailable',
      ),
    )
    .input(
      z.object({
        params: managerIdParams,
        body: body({
          status: z.enum(MANAGER_STATUSES, { error: 'status must be running or stopped' }),
          sessionId: sessionIdField,
          title: optNonEmpty('title').refine((t) => (t?.length ?? 0) <= 200, {
            error: 'title too long (max 200 chars)',
          }),
          turn: z
            .number({ error: 'turn must be a number' })
            .int('turn must be a positive integer')
            .min(1, 'turn must be a positive integer')
            .optional()
            .describe("1-based count of the session's user turns."),
          prompt: optNonEmpty('prompt')
            .refine((p) => (p?.length ?? 0) <= 500, { error: 'prompt too long (max 500 chars)' })
            .describe("That turn's prompt, as one line."),
          ptyAttach: ptyAttachInput,
          lastExit: z
            .number({ error: 'lastExit must be a number' })
            .int('lastExit must be an exit code (-1 to 255)')
            .min(-1, 'lastExit must be an exit code (-1 to 255)')
            .max(255, 'lastExit must be an exit code (-1 to 255)')
            .optional(),
          background: z
            .object(
              {
                id: z.string({ error: BACKGROUND_ID }).regex(BACKGROUND_ID_RE, BACKGROUND_ID),
                status: backgroundShort('status'),
                state: backgroundShort('state'),
                name: backgroundShort('name'),
              },
              { error: BACKGROUND_ID },
            )
            .optional(),
          terminalSession: tmuxSessionField('terminalSession'),
          tmuxSession: tmuxSessionField('tmuxSession').describe(
            'The tmux session showing it right now, when one does.',
          ),
        }),
      }),
    )
    .output(asReturned(managerSchema)),

  attachBox: ws
    .route({
      method: 'POST',
      path: '/managers/{id}/attach-box',
      tags: MANAGERS,
      summary: 'Record a box a manager produced',
      description:
        "The hub that BUILT a box says which manager it belongs to. Usually that is this hub and nothing travels; with a control box configured and `hub.mode=local` the box is built on the user's own machine while the record lives here, and the id is a fact only the builder has. Send `boxJobId` while the create is still a queued job (it is promoted to the box id when the worker writes it back) or `boxId` for a box that exists. Appends one id to the manager's list and can neither move nor remove anything, which is why — unlike every other patch — it is accepted from another host.",
      successDescription: 'Attached',
    })
    .errors(apiErrors('invalid_request', 'unauthorized', 'not_found', 'backend_unavailable'))
    .input(
      z.object({
        params: managerIdParams,
        body: body(boxTarget).superRefine((v, ctx) => exactlyOneBox(v, ctx, true)),
      }),
    )
    .output(asReturned(z.object({ ok: z.boolean().optional() }))),

  message: ws
    .route({
      method: 'POST',
      path: '/managers/{id}/message',
      tags: ['Managers', 'Timeline'],
      summary: "Type a message into a manager's session",
      description:
        "Types `text` into the session and submits it (newlines are flattened to spaces). A running hub-run manager gets it in its tmux session (`delivered: session`); a running external manager in the tmux pane it reported at detect (`pane`, only when it runs on this hub's machine); a stopped manager with a session is resumed in the hub's tmux with the text as its prompt (`resumed`). A running external manager outside tmux answers 409 with code `manager_unreachable` — a client offers the text to paste instead. `prNumber` (with `repo`, `owner/name`, when the workspace spans several repos) ties the message to a PR, which is how a later merge shows `approvedByYou`; without `repo` the PR is matched only when one repo in the log has that number. Records `manager.message` on success.",
      successDescription: 'Delivered',
    })
    .errors(
      apiErrors(
        'invalid_request',
        'unauthorized',
        'not_found',
        'conflict',
        'manager_unreachable',
        'wrong_host',
        'backend_unavailable',
      ),
    )
    .input(
      z.object({
        params: managerIdParams,
        body: body({
          text: requiredText,
          prNumber: z
            .number({ error: 'prNumber must be a positive integer' })
            .int('prNumber must be a positive integer')
            .positive('prNumber must be a positive integer')
            .optional(),
          repo: z
            .string({ error: 'repo must be owner/name' })
            .regex(PR_REPO_RE, 'repo must be owner/name')
            .optional()
            .describe('`owner/name` of the PR; requires `prNumber`.'),
        }).superRefine((v, ctx) => {
          if (v.repo !== undefined && v.prNumber === undefined) {
            ctx.addIssue({ code: 'custom', message: 'repo needs prNumber' });
          }
        }),
      }),
    )
    .output(
      asReturned(
        z.object({
          delivered: z.enum(['session', 'pane', 'resumed']),
          manager: managerSchema,
          event: timelineEventSchema.nullable(),
        }),
      ),
    ),
};

export const tasksContract = {
  list: ws
    .route({
      method: 'GET',
      path: '/tasks',
      tags: TASKS,
      summary: 'List tasks across every workspace',
      description:
        'The cross-workspace read a fleet view needs: answers "what is assigned to this box" without knowing which workspace owns it.',
      successDescription: 'Tasks',
    })
    .errors(apiErrors('invalid_request', 'unauthorized'))
    .input(
      orEmpty(
        z.object({
          query: orEmpty(
            z.object({
              workspaceId: z.string().optional(),
              projectId: z.string().optional(),
              boxId: z.string().optional(),
              managerId: z.string().optional(),
              assigneeUserId: z.string().optional(),
              status: taskStatusQuery,
            }),
          ),
        }),
      ),
    )
    .output(asReturned(tasksOut)),
};

/** The shapes the hand-written document names, so the generated `$ref`s keep those names. */
export const workspacesCommonSchemas = {
  Workspace: { schema: workspaceSchema },
  WorkspaceProject: { schema: workspaceProjectSchema },
  WorkspaceHost: { schema: workspaceHostSchema },
  WorkTask: { schema: workTaskSchema },
  WorkTaskExternalRef: { schema: workTaskExternalRefSchema },
  TimelinePr: { schema: timelinePrSchema },
  TimelineEvent: { schema: timelineEventSchema },
  TimelineEventInput: { schema: timelineEventInputSchema },
  TimelineBranchUrl: { schema: timelineBranchUrlSchema },
  TimelineLane: { schema: timelineLaneSchema },
  TimelineItem: { schema: timelineItemSchema },
  TimelineLiveItem: { schema: timelineLiveItemSchema },
  TimelineSummary: { schema: timelineSummarySchema },
  Timeline: { schema: timelineSchema },
  Manager: { schema: managerSchema },
  HostSession: { schema: hostSessionSchema },
};
