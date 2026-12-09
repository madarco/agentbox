// The box tool set of the hub's MCP server (docs/plans/hub-mcp-access-plan.md,
// Phase 1): list, read, create and drive boxes on the hub the agent is
// connected to. Every tool calls the `/api/v1` procedure itself, with the
// request's own context, so the caller's role, person and organization apply
// exactly as they do over REST: there is no second code path.
//
// Hub callers only (`hubOnly`): a box's `agentbox-ctl mcp` neither lists nor
// calls them, so a box does not spawn boxes. `destroy` is not offered.
import { call, ORPCError } from '@orpc/server';
import { createBoxSchema } from '@agentbox/hub-api';
import { schemaInput } from '../../../lib/mcp-input';
import {
  McpToolError,
  type McpRpc,
  type McpScope,
  type McpTool,
  type McpToolResult,
} from '../../../lib/mcp-server';

/** The lifecycle actions offered as tools; `destroy` and `screen` stay out. */
export const MCP_BOX_ACTIONS = ['start', 'stop', 'pause', 'resume'] as const;
type McpBoxAction = (typeof MCP_BOX_ACTIONS)[number];

/** Most rows one `boxes_list` reply carries. */
const LIST_MAX = 200;

function rpcOf(scope: McpScope): McpRpc {
  if (scope.kind !== 'hub' || !scope.rpc) {
    throw new McpToolError('box tools are only available to a hub client (POST /api/mcp)');
  }
  return scope.rpc;
}

/** Runs a procedure as the caller; an API refusal becomes the tool's error. */
async function as<T>(promise: Promise<T>): Promise<T> {
  try {
    return await promise;
  } catch (err) {
    if (err instanceof ORPCError) {
      throw new McpToolError(err.message || String(err.code), String(err.code).toLowerCase());
    }
    throw err;
  }
}

const str = (v: unknown): string | undefined =>
  typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined;

function required(args: Record<string, unknown>, key: string): string {
  const raw = args[key];
  if (raw !== undefined && raw !== null && typeof raw !== 'string') {
    throw new McpToolError(`${key} must be a string`, 'invalid_request');
  }
  const v = str(raw);
  if (!v) throw new McpToolError(`${key} is required`, 'invalid_request');
  return v;
}

/** A field the tool passes on only when given, as a string. */
function optionalString(args: Record<string, unknown>, key: string): string | undefined {
  const v = args[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'string') throw new McpToolError(`${key} must be a string`, 'invalid_request');
  return v.trim() === '' ? undefined : v.trim();
}

type BoxView = Record<string, unknown> & { id: string };

/** The fields an agent needs to pick a box; `box_get` has the rest. */
export function boxSummary(b: BoxView): Record<string, unknown> {
  const owner = b.owner as { name?: unknown } | undefined;
  const agentStatus = b.agentStatus as Record<string, { state?: unknown }> | undefined;
  return {
    id: b.id,
    name: b.name ?? b.displayName ?? null,
    state: b.state ?? b.status ?? null,
    provider: b.provider ?? null,
    agent: b.agent ?? null,
    ...(agentStatus
      ? {
          agentState: Object.fromEntries(
            Object.entries(agentStatus).map(([agent, s]) => [agent, s?.state ?? null]),
          ),
        }
      : {}),
    projectId: b.projectId ?? null,
    project: b.projectName ?? null,
    branch: b.branch ?? null,
    ...(owner?.name ? { owner: owner.name } : {}),
    ...(b.error ? { error: b.error } : {}),
    lastActivity: b.lastActivity ?? null,
  };
}

/** Resolves `ref` (id, unique id prefix, name) the way `agentbox` resolves a box. */
async function resolveBox(rpc: McpRpc, ref: string): Promise<BoxView> {
  const { boxes } = await as(
    call(rpc.router.boxes.list, { query: { ref } }, { context: rpc.context }),
  );
  const matches = boxes as BoxView[];
  if (matches.length === 0) throw new McpToolError(`box not found: ${ref}`, 'not_found');
  if (matches.length > 1) {
    const names = matches.map((b) => `${String(b.name ?? b.id)} (${b.id})`).join(', ');
    throw new McpToolError(`"${ref}" matches several boxes: ${names}`, 'ambiguous');
  }
  return matches[0]!;
}

const READ_ONLY = { readOnlyHint: true, openWorldHint: false };
const WRITE = { readOnlyHint: false, destructiveHint: false, openWorldHint: true };

const boxProp = {
  box: {
    type: 'string',
    description: 'The box: its id, a unique id prefix, or its name (as boxes_list shows them).',
  },
};

const createInput = schemaInput(createBoxSchema);

const ACTION_TEXT: Record<McpBoxAction, string> = {
  start:
    'Start a stopped box (resumes a paused one; nothing to do when it already runs). It does not restart the agent session; that happens on the next attach.',
  stop: 'Stop a box. Its disk is kept; box_start brings it back.',
  pause: 'Pause a box (cheap to resume, keeps its memory where the provider can).',
  resume: 'Resume a paused box.',
};

function lifecycleTool(action: McpBoxAction): McpTool {
  return {
    name: `box_${action}`,
    title: `${action[0]!.toUpperCase()}${action.slice(1)} a box`,
    description: ACTION_TEXT[action],
    inputSchema: { type: 'object', properties: boxProp, required: ['box'] },
    annotations: { ...WRITE, idempotentHint: true },
    hubOnly: true,
    scope: 'boxes:write',
    async run(args, scope): Promise<McpToolResult> {
      const rpc = rpcOf(scope);
      const box = await resolveBox(rpc, required(args, 'box'));
      await as(
        call(rpc.router.boxes.action, { params: { id: box.id, action } }, { context: rpc.context }),
      );
      return { data: { ok: true, box: box.id, action } };
    },
  };
}

export function boxesMcpTools(): McpTool[] {
  return [
    {
      name: 'boxes_list',
      title: 'List boxes',
      description:
        "The boxes on this hub that the caller's organization can see, newest activity first: id, name, state, provider, agent and its live state, project and branch. Filter by project (id or name) or state.",
      inputSchema: {
        type: 'object',
        properties: {
          project: { type: 'string', description: 'Only boxes of this project (id or name).' },
          state: {
            type: 'string',
            enum: ['running', 'paused', 'stopped', 'missing', 'creating', 'error'],
            description:
              'Only boxes in this state; `creating` and `error` are create jobs still building or failed.',
          },
          limit: {
            type: 'integer',
            minimum: 1,
            maximum: LIST_MAX,
            default: 50,
            description: `Default 50, max ${String(LIST_MAX)}.`,
          },
        },
      },
      annotations: READ_ONLY,
      hubOnly: true,
      async run(args, scope) {
        const rpc = rpcOf(scope);
        const { boxes } = await as(
          call(rpc.router.boxes.list, { query: {} }, { context: rpc.context }),
        );
        const project = str(args.project);
        const state = str(args.state);
        const limitArg = typeof args.limit === 'number' ? args.limit : Number(args.limit);
        const limit = Number.isSafeInteger(limitArg)
          ? Math.min(Math.max(limitArg, 1), LIST_MAX)
          : 50;
        const rows = (boxes as BoxView[])
          .filter(
            (b) =>
              !project ||
              b.projectId === project ||
              (typeof b.projectName === 'string' &&
                b.projectName.toLowerCase() === project.toLowerCase()),
          )
          .filter((b) => !state || (b.state ?? b.status) === state)
          .sort((a, b) => Number(b.lastActivity ?? 0) - Number(a.lastActivity ?? 0));
        return {
          data: {
            total: rows.length,
            boxes: rows.slice(0, limit).map(boxSummary),
            ...(rows.length > limit ? { truncated: true } : {}),
          },
        };
      },
    },
    {
      name: 'box_get',
      title: 'Read a box',
      description:
        'One box in full, as GET /api/v1/boxes/{id} returns it: state, agent status and session title, repos and branches, web URL, owner and what the caller may do with it.',
      inputSchema: { type: 'object', properties: boxProp, required: ['box'] },
      annotations: READ_ONLY,
      hubOnly: true,
      async run(args, scope) {
        const rpc = rpcOf(scope);
        const { id } = await resolveBox(rpc, required(args, 'box'));
        const box = await as(
          call(rpc.router.boxes.get, { params: { id } }, { context: rpc.context }),
        );
        return { data: { box: box as Record<string, unknown> } };
      },
    },
    {
      name: 'projects_list',
      title: 'List projects',
      description:
        'The projects this hub can build boxes from (id, name, repo, default branch, last provider and agent). Pass an id to box_create as projectId.',
      inputSchema: { type: 'object', properties: {} },
      annotations: READ_ONLY,
      hubOnly: true,
      async run(_args, scope) {
        const rpc = rpcOf(scope);
        const { projects } = await as(
          call(rpc.router.projects.list, undefined, { context: rpc.context }),
        );
        return {
          data: {
            projects: (projects as Array<Record<string, unknown>>).map((p) => ({
              id: p.id,
              name: p.name,
              ...(p.repo ? { repo: p.repo } : {}),
              ...(p.defaultBranch ? { defaultBranch: p.defaultBranch } : {}),
              ...(p.lastProvider ? { lastProvider: p.lastProvider } : {}),
              ...(p.lastAgent ? { lastAgent: p.lastAgent } : {}),
            })),
          },
        };
      },
    },
    {
      name: 'box_create',
      title: 'Create a box',
      description:
        'Start building a box from a project (projectId, see projects_list) or a repo URL, with a coding agent and an optional first prompt. Asynchronous: returns a job id; poll job_get until it is done, then the box id is in the job. agent "none" makes a plain box with no agent. A project whose agentbox.yaml asks to carry files from a PC cannot be answered here: such a create fails, and the job says why.',
      inputSchema: {
        type: 'object',
        properties: {
          projectId: createInput('projectId'),
          repoUrl: createInput('repoUrl'),
          agent: createInput('agent'),
          provider: createInput('provider'),
          name: createInput('name', { description: 'The box name (default: generated).' }),
          prompt: createInput('prompt', {
            description: "The agent's first prompt. Ignored for agent none.",
          }),
          fromBranch: createInput('fromBranch'),
        },
        required: ['agent'],
      },
      annotations: WRITE,
      hubOnly: true,
      scope: 'boxes:write',
      async run(args, scope) {
        const rpc = rpcOf(scope);
        const projectId = optionalString(args, 'projectId');
        const repoUrl = optionalString(args, 'repoUrl');
        if (!projectId === !repoUrl) {
          throw new McpToolError('give exactly one of projectId or repoUrl', 'invalid_request');
        }
        const body: Record<string, unknown> = {
          ...(projectId ? { projectId } : {}),
          ...(repoUrl ? { repoUrl } : {}),
          agent: required(args, 'agent'),
        };
        for (const key of ['provider', 'name', 'prompt', 'fromBranch'] as const) {
          const v = optionalString(args, key);
          if (v !== undefined) body[key] = v;
        }
        const { jobId } = await as(
          call(rpc.router.boxes.create, { body: body as never }, { context: rpc.context }),
        );
        return {
          data: {
            jobId,
            next: 'Poll job_get with this jobId until status is done (boxId set), failed or cancelled.',
          },
        };
      },
    },
    {
      name: 'job_get',
      title: 'Read a create job',
      description:
        'A box create job: status (queued, running, done, failed, cancelled), its steps, the box id once built, and the error when it failed. A job that waits on a login code says so in `login`; that needs a person at the hub.',
      inputSchema: {
        type: 'object',
        properties: { jobId: { type: 'string', description: 'The id box_create returned.' } },
        required: ['jobId'],
      },
      annotations: READ_ONLY,
      hubOnly: true,
      async run(args, scope) {
        const rpc = rpcOf(scope);
        const job = await as(
          call(
            rpc.router.jobs.get,
            { params: { id: required(args, 'jobId') } },
            { context: rpc.context },
          ),
        );
        return { data: { job: job as Record<string, unknown> } };
      },
    },
    ...MCP_BOX_ACTIONS.map(lifecycleTool),
    {
      name: 'approvals_list',
      title: 'List pending approvals',
      description:
        'What boxes are waiting on a human for (a host action, a link to open, a write to confirm). Read only: a person answers them in the hub, the tray or the CLI.',
      inputSchema: { type: 'object', properties: {} },
      annotations: READ_ONLY,
      hubOnly: true,
      async run(_args, scope) {
        const rpc = rpcOf(scope);
        const { approvals } = await as(
          call(rpc.router.approvals.list, undefined, { context: rpc.context }),
        );
        return {
          data: {
            approvals: (approvals as Array<Record<string, unknown>>).map((a) => ({
              id: a.id,
              boxId: a.boxId,
              ...(a.kind ? { kind: a.kind } : {}),
              message: a.message,
              ...(a.detail ? { detail: a.detail } : {}),
              ...(a.command ? { command: a.command } : {}),
              ...(a.url ? { url: a.url } : {}),
              defaultAnswer: a.defaultAnswer,
              createdAt: a.createdAt,
            })),
          },
        };
      },
    },
  ];
}

/** The tool names, for docs and tests. */
export const BOX_TOOL_NAMES = [
  'boxes_list',
  'box_get',
  'projects_list',
  'box_create',
  'job_get',
  ...MCP_BOX_ACTIONS.map((a) => `box_${a}`),
  'approvals_list',
] as const;
