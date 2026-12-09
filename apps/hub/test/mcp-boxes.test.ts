// The box tools of the hub MCP server: they call the `/api/v1` procedures with
// the caller's own context (role, person, organization), are offered to hub
// callers only, and check their input before anything reaches the backend.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { McpBoxScope } from '@agentbox/core';
import type { HubBackend } from '../lib/boxes/backend-types';
import { createMcpServer, type McpHubScope, type McpScope } from '../lib/mcp-server';
import type { HubRpcContext } from '../lib/orpc';
import { hubRouter } from '../lib/orpc-router';
import { BOX_TOOL_NAMES, boxesMcpTools } from '../app/(boxes)/lib/mcp-boxes';
import type { MemberRole } from '../lib/permissions';

vi.mock('server-only', () => ({}));
vi.mock('../app/(iam)/lib/people', () => ({
  hasUsers: () => true,
  isMember: async (userId: string) => ['u-a', 'u-b'].includes(userId),
  userNames: async (ids: Iterable<string>) => {
    const known: Record<string, string> = { 'u-a': 'Ada', 'u-b': 'Bo' };
    return new Map([...ids].filter((id) => known[id]).map((id) => [id, known[id]!]));
  },
}));

const box = (id: string, extra: object = {}) => ({
  id,
  name: id,
  projectId: 'p1',
  projectName: 'web',
  repo: 'r',
  branch: 'b',
  task: id,
  agent: 'claude',
  status: 'running',
  state: 'running',
  createdAt: 1,
  lastActivity: 1,
  host: 'h',
  provider: 'docker',
  commits: null,
  filesTouched: null,
  error: null,
  webUrl: null,
  vncUrl: null,
  ...extra,
});

const creates: unknown[][] = [];
const actions: string[] = [];
const OTHER_ORG_BOX = 'theirs';

beforeEach(() => {
  creates.length = 0;
  actions.length = 0;
  const lifecycle = (name: string) => async (id: string) => {
    actions.push(`${name}:${id}`);
    return { ok: true };
  };
  globalThis.__AGENTBOX_HUB_BACKEND = {
    create: async (...args: unknown[]) => {
      creates.push(args);
      return { ok: true, jobId: 'job-1' };
    },
    timelineStamp: async () => undefined,
    getData: async () => ({
      user: { login: 'u', name: 'u' },
      projects: [{ id: 'p1', name: 'web', repo: 'github.com/acme/web' }],
      workspaces: [],
      boxes: [
        box('alpha-1', {
          ownerUserId: 'u-a',
          lastActivity: 5,
          originUrl: 'https://u:secret@github.com/acme/web',
        }),
        box('beta-2', { state: 'stopped', status: 'stopped', lastActivity: 9 }),
        box('alpha-3', { lastActivity: 1 }),
      ],
      approvals: [],
      providers: [],
      controlPlane: null,
    }),
    getJob: async (id: string) => (id === 'job-1' ? { id, status: 'running' } : null),
    listJobs: async () => [],
    listApprovals: async () => [
      {
        id: 'a1',
        boxId: 'alpha-1',
        message: 'run gh pr create?',
        defaultAnswer: 'n',
        createdAt: 7,
      },
    ],
    boxInOrganization: async (id: string) => id !== OTHER_ORG_BOX,
    boxReassigning: () => false,
    assignIncompleteAll: async () => new Map(),
    start: lifecycle('start'),
    stop: lifecycle('stop'),
    pause: lifecycle('pause'),
    resume: lifecycle('resume'),
    destroy: lifecycle('destroy'),
  } as unknown as HubBackend;
});
afterEach(() => {
  globalThis.__AGENTBOX_HUB_BACKEND = undefined;
});

function context(role: MemberRole, userId: string | null = 'u-b'): HubRpcContext {
  const headers = new Headers({
    'x-agentbox-actor': 'session',
    'x-agentbox-organization': 'org_default',
    'x-agentbox-role': role,
    ...(userId ? { 'x-agentbox-user': userId } : {}),
  });
  return {
    actor: { kind: 'session' },
    organizationId: 'org_default',
    teamId: null,
    role,
    userId,
    tenant: { organizationId: 'org_default', teamId: null },
    adminToken: false,
    headers,
  };
}

const hubScope = (role: MemberRole = 'member', withRpc = true): McpHubScope => ({
  kind: 'hub',
  origin: { boxId: null, boxName: 'hub' },
  approve: async () => false,
  redact: async (b) => b,
  ...(withRpc ? { rpc: { context: context(role), router: hubRouter } } : {}),
});

const boxScope: McpBoxScope = {
  kind: 'box',
  boxId: 'b1',
  boxName: 'b1',
  repoKey: 'github.com/acme/web',
  origin: { boxId: 'b1', boxName: 'b1' },
  approve: async () => false,
  redact: async (b) => b,
};

const server = createMcpServer({ name: 't', version: '0', toolSets: [() => boxesMcpTools()] });

interface ToolReply {
  structuredContent: Record<string, unknown>;
  isError?: boolean;
}

async function tool(scope: McpScope, name: string, args: object = {}): Promise<ToolReply> {
  const reply = (await server.handle(
    { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
    scope,
  )) as { result?: ToolReply; error?: { code: number; message: string } };
  if (reply.error) throw Object.assign(new Error(reply.error.message), reply.error);
  return reply.result!;
}

async function listed(scope: McpScope): Promise<string[]> {
  const reply = (await server.handle({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, scope)) as {
    result: { tools: Array<{ name: string }> };
  };
  return reply.result.tools.map((t) => t.name);
}

describe('who gets the box tools', () => {
  it('each scope is told about its own tools only', async () => {
    const instructions = createMcpServer({
      name: 't',
      version: '0',
      instructions: 'base.',
      hubInstructions: ' hub.',
      boxInstructions: ' box.',
      toolSets: [],
    });
    const init = async (scope: McpScope) =>
      (
        (await instructions.handle(
          { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} },
          scope,
        )) as { result: { instructions: string } }
      ).result.instructions;
    expect(await init(hubScope())).toBe('base. hub.');
    expect(await init(boxScope)).toBe('base. box.');
  });

  it('a hub caller lists every one of them, without destroy', async () => {
    const names = await listed(hubScope());
    expect(names).toEqual([...BOX_TOOL_NAMES]);
    expect(names.some((n) => n.includes('destroy'))).toBe(false);
  });

  it('a box neither lists nor calls them', async () => {
    expect(await listed(boxScope)).toEqual([]);
    await expect(
      tool(boxScope, 'box_create', { projectId: 'p1', agent: 'none' }),
    ).rejects.toMatchObject({
      code: -32602,
    });
    expect(creates).toEqual([]);
  });

  it('a hub caller with no request context is refused', async () => {
    const r = await tool(hubScope('owner', false), 'boxes_list');
    expect(r.isError).toBe(true);
    expect(r.structuredContent.error).toMatch(/hub client/);
  });
});

describe('box tools act as the caller, through the /api/v1 procedures', () => {
  it('boxes_list filters and sorts the organization boxes', async () => {
    const failed = await tool(hubScope(), 'boxes_list', { state: 'error' });
    expect(failed.structuredContent.boxes).toEqual([]);
    const r = await tool(hubScope(), 'boxes_list', { project: 'WEB', state: 'running' });
    const rows = r.structuredContent.boxes as Array<{ id: string; owner?: string }>;
    expect(rows.map((b) => b.id)).toEqual(['alpha-1', 'alpha-3']);
    expect(rows[0]!.owner).toBe('Ada');
  });

  it('box_get applies the role redaction REST applies', async () => {
    const asMember = await tool(hubScope('member'), 'box_get', { box: 'alpha-1' });
    expect((asMember.structuredContent.box as { originUrl: string }).originUrl).toBe(
      'https://github.com/acme/web',
    );
    const asOwner = await tool(hubScope('owner'), 'box_get', { box: 'alpha-1' });
    expect((asOwner.structuredContent.box as { originUrl: string }).originUrl).toContain('secret');
  });

  it('a box name prefix that matches several boxes is refused, naming them', async () => {
    const r = await tool(hubScope(), 'box_stop', { box: 'alpha' });
    expect(r.isError).toBe(true);
    expect(r.structuredContent.code).toBe('ambiguous');
    expect(actions).toEqual([]);
  });

  it('box_create records the caller as owner and creator and returns the job', async () => {
    const r = await tool(hubScope(), 'box_create', {
      projectId: 'p1',
      agent: 'none',
      name: 'smoke',
      prompt: 'hi',
    });
    expect(r.structuredContent.jobId).toBe('job-1');
    expect(creates).toHaveLength(1);
    const [body, , tenant, owner] = creates[0]!;
    expect(body).toMatchObject({ projectId: 'p1', agent: 'none', name: 'smoke', prompt: 'hi' });
    expect(tenant).toEqual({ organizationId: 'org_default', teamId: null });
    expect(owner).toEqual({ ownerUserId: 'u-b', createdByUserId: 'u-b' });
  });

  it('box_create checks its input before the backend sees it', async () => {
    for (const args of [
      { agent: 'none' },
      { projectId: 'p1', repoUrl: 'https://github.com/acme/web', agent: 'none' },
      { projectId: 'p1' },
      { projectId: 'p1', agent: 'none', name: 5 },
      { projectId: 'p1', agent: 1 },
    ]) {
      const r = await tool(hubScope(), 'box_create', args);
      expect(r.isError, JSON.stringify(args)).toBe(true);
      expect(r.structuredContent.code).toBe('invalid_request');
    }
    expect(creates).toEqual([]);
  });

  it('box_create surfaces the procedure refusal (an unknown agent)', async () => {
    const r = await tool(hubScope(), 'box_create', { projectId: 'p1', agent: 'nope' });
    expect(r.isError).toBe(true);
    expect(r.structuredContent.code).toBe('invalid_request');
    expect(creates).toEqual([]);
  });

  it('job_get reads the job, and an unknown one is not found', async () => {
    const r = await tool(hubScope(), 'job_get', { jobId: 'job-1' });
    expect((r.structuredContent.job as { status: string }).status).toBe('running');
    const missing = await tool(hubScope(), 'job_get', { jobId: 'nope' });
    expect(missing.structuredContent.code).toBe('not_found');
  });

  it('the lifecycle tools run the action on the resolved box', async () => {
    for (const action of ['start', 'stop', 'pause', 'resume']) {
      const r = await tool(hubScope(), `box_${action}`, { box: 'beta-2' });
      expect(r.structuredContent).toMatchObject({ ok: true, box: 'beta-2', action });
    }
    expect(actions).toEqual(['start:beta-2', 'stop:beta-2', 'pause:beta-2', 'resume:beta-2']);
  });

  it("another organization's box does not exist for the caller", async () => {
    // Visible in the list (as a stale state could have it), refused by the procedure.
    const backend = globalThis.__AGENTBOX_HUB_BACKEND as unknown as {
      getData: () => Promise<{ boxes: unknown[] }>;
    };
    const getData = backend.getData;
    backend.getData = async () => {
      const d = await getData();
      return { ...d, boxes: [...d.boxes, box(OTHER_ORG_BOX)] };
    };
    const r = await tool(hubScope(), 'box_stop', { box: OTHER_ORG_BOX });
    expect(r.isError).toBe(true);
    expect(r.structuredContent.code).toBe('not_found');
    expect(actions).toEqual([]);
  });

  it('projects_list and approvals_list read', async () => {
    const p = await tool(hubScope(), 'projects_list');
    expect(p.structuredContent.projects).toEqual([
      { id: 'p1', name: 'web', repo: 'github.com/acme/web' },
    ]);
    const a = await tool(hubScope(), 'approvals_list');
    expect(a.structuredContent.approvals).toEqual([
      {
        id: 'a1',
        boxId: 'alpha-1',
        message: 'run gh pr create?',
        defaultAnswer: 'n',
        createdAt: 7,
      },
    ]);
  });
});
