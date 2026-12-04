// Owners through the real /api/v1 boxes and jobs routes: a create records whose
// box it is and who asked, from the caller's identity; a listing names them and
// says what the caller may do; a hub without users answers as it always did.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { HubBackend } from '../lib/boxes/backend-types';
import { dispatchBoxes } from './_boxes-dispatch';

vi.mock('server-only', () => ({}));
vi.mock('../app/(iam)/lib/people', () => ({
  hasUsers: () => true,
  isMember: async (userId: string) => ['u-a', 'u-b'].includes(userId),
  userNames: async (ids: Iterable<string>) => {
    const known: Record<string, string> = { 'u-a': 'Ada', 'u-b': 'Bo' };
    return new Map([...ids].filter((id) => known[id]).map((id) => [id, known[id]!]));
  },
}));

const creates: unknown[][] = [];
let reassigning = false;
let incomplete: { to: string; step?: string; error: string } | null = null;
const assigns: unknown[][] = [];
const execs: unknown[][] = [];
const box = (id: string, extra: object = {}) => ({
  id,
  projectId: 'p1',
  repo: 'r',
  branch: 'b',
  task: id,
  agent: 'claude',
  status: 'running',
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

beforeEach(() => {
  creates.length = 0;
  assigns.length = 0;
  execs.length = 0;
  reassigning = false;
  incomplete = null;
  globalThis.__AGENTBOX_HUB_BACKEND = {
    create: async (...args: unknown[]) => {
      creates.push(args);
      return { ok: true, jobId: 'job-1' };
    },
    getManager: async (id: string) =>
      id === '0123456789abcdef' ? { id, ownerUserId: 'u-a' } : null,
    timelineStamp: async () => undefined,
    getWorkspace: async (id: string) => (id === 'ws1' ? { id } : null),
    getTask: async (_ws: string, id: string) =>
      ({
        'T-1': { id: 'T-1', assigneeUserId: 'u-a', authorUserId: 'u-b' },
        'T-2': { id: 'T-2', assigneeUserId: 'u-b', authorUserId: 'u-b' },
      })[id] ?? null,
    getData: async () => ({
      user: { login: 'u', name: 'u' },
      projects: [],
      workspaces: [],
      boxes: [box('owned', { ownerUserId: 'u-a', createdByUserId: 'u-b' }), box('old')],
      approvals: [],
      providers: [],
      controlPlane: null,
    }),
    listJobs: async () => [{ id: 'j1', status: 'queued', ownerUserId: 'u-a' }],
    boxInOrganization: async () => true,
    boxReassigning: () => reassigning,
    assignIncomplete: async (id: string) => (id === 'owned' ? incomplete : null),
    assignIncompleteAll: async () => new Map(incomplete ? [['owned', incomplete]] : []),
    clearLoginsBeforeAttach: async () => ({ ok: true as const }),
    execInBox: async (...args: unknown[]) => {
      execs.push(args);
      return { ok: true, exitCode: 0, stdout: '', stderr: '' };
    },
    assignBox: async (...args: unknown[]) => {
      assigns.push(args);
      return {
        ok: true,
        job: {
          jobId: 'assign-1',
          boxId: args[0],
          status: 'running',
          from: 'u-a',
          to: 'u-b',
          by: 'u-b',
          startedAt: '2026-12-03T00:00:00.000Z',
          steps: [],
        },
      };
    },
    assignStatus: () => null,
    createCheckpoint: async () => ({ ok: true, kind: 'docker', name: 'cp1' }),
    getJob: async (id: string) =>
      id === 'jt'
        ? {
            id,
            status: 'queued',
            ownerUserId: 'u-a',
            createdByUserId: 'u-a',
            triggeredByUserId: 'u-b',
          }
        : null,
  } as unknown as HubBackend;
});
afterEach(() => {
  globalThis.__AGENTBOX_HUB_BACKEND = undefined;
});

const call = (path: string, user: string | null, body?: unknown, role = 'owner') =>
  dispatchBoxes(
    new Request(`http://hub.test/api/v1${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: {
        'content-type': 'application/json',
        'x-agentbox-actor': user ? 'session' : 'hub-token',
        'x-agentbox-organization': 'org_default',
        'x-agentbox-role': role,
        ...(user ? { 'x-agentbox-user': user } : {}),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
  );

const createBody = { projectId: 'p1', agent: 'claude' };
const ownerArg = () => creates[0]?.[3];

describe('POST /boxes owner', () => {
  it('is the caller by default', async () => {
    expect((await call('/boxes', 'u-b', createBody)).status).toBe(202);
    expect(ownerArg()).toEqual({ ownerUserId: 'u-b', createdByUserId: 'u-b' });
  });

  it('is another member when the body names one; the creator stays the caller', async () => {
    expect((await call('/boxes', 'u-b', { ...createBody, ownerUserId: 'u-a' })).status).toBe(202);
    expect(ownerArg()).toEqual({ ownerUserId: 'u-a', createdByUserId: 'u-b' });
  });

  it('refuses a non-member, before anything is queued', async () => {
    const res = await call('/boxes', 'u-b', { ...createBody, ownerUserId: 'u-stranger' });
    expect(res.status).toBe(400);
    expect(await res.text()).toMatch(/not a member/);
    expect(creates).toEqual([]);
  });

  it("is the manager's owner for a create a manager asks for", async () => {
    await call('/boxes', 'u-b', { ...createBody, managerId: '0123456789abcdef' });
    expect(ownerArg()).toEqual({ ownerUserId: 'u-a', createdByUserId: 'u-b' });
  });

  it('is nobody for a caller without a user', async () => {
    await call('/boxes', null, createBody);
    expect(ownerArg()).toEqual({});
  });

  it('refuses a malformed ownerUserId', async () => {
    expect((await call('/boxes', 'u-b', { ...createBody, ownerUserId: 5 })).status).toBe(400);
  });
});

describe('GET /boxes and /jobs owners', () => {
  it("names the owner and creator, with the caller's access", async () => {
    const { boxes } = (await (await call('/boxes', 'u-b')).json()) as {
      boxes: Record<string, unknown>[];
    };
    const owned = boxes.find((b) => b.id === 'owned')!;
    expect(owned.owner).toEqual({ id: 'u-a', name: 'Ada' });
    expect(owned.createdBy).toEqual({ id: 'u-b', name: 'Bo' });
    expect(owned.access).toEqual({
      attach: false,
      reassign: true,
      manage: true,
      push: true,
      destroy: true,
    });
    expect(owned).not.toHaveProperty('ownerUserId');
    const old = boxes.find((b) => b.id === 'old')!;
    expect(old.owner).toBeUndefined();
    expect(old.access).toMatchObject({ attach: true, reassign: true });
  });

  it('adds nothing for a caller without a user on an unowned box', async () => {
    const { boxes } = (await (await call('/boxes', null)).json()) as {
      boxes: Record<string, unknown>[];
    };
    const old = boxes.find((b) => b.id === 'old')!;
    expect(Object.keys(old)).not.toContain('access');
    expect(Object.keys(old)).not.toContain('owner');
  });

  it("names a job's owner", async () => {
    const { jobs } = (await (await call('/jobs', 'u-a')).json()) as {
      jobs: Record<string, unknown>[];
    };
    expect(jobs[0]?.owner).toEqual({ id: 'u-a', name: 'Ada' });
    expect(jobs[0]).not.toHaveProperty('ownerUserId');
  });
});

describe('POST /boxes/{id}/attach', () => {
  it("refuses someone else's box, naming the owner and the way to take it", async () => {
    const res = await call('/boxes/owned/attach', 'u-b', {}, 'member');
    expect(res.status).toBe(403);
    const body = (await res.json()) as {
      error: { code: string; message: string; details: unknown };
    };
    expect(body.error.code).toBe('not_box_owner');
    expect(body.error.message).toBe(
      'box owned is assigned to Ada; run `agentbox assign owned` to take it',
    );
    expect(body.error.details).toEqual({ owner: { id: 'u-a', name: 'Ada' } });
  });

  it('lets the owner, anyone on a box with no owner, and an operator key attach', async () => {
    expect((await call('/boxes/owned/attach', 'u-a', {}, 'member')).status).toBe(200);
    expect((await call('/boxes/old/attach', 'u-b', {}, 'member')).status).toBe(200);
    expect((await call('/boxes/owned/attach', null, {})).status).toBe(200);
  });

  it('refuses everyone while a reassign runs', async () => {
    reassigning = true;
    const res = await call('/boxes/owned/attach', 'u-a', {}, 'member');
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe('reassigning');
    const { boxes } = (await (await call('/boxes', 'u-a')).json()) as {
      boxes: { id: string; access?: { attach: boolean } }[];
    };
    expect(boxes.find((b) => b.id === 'owned')?.access?.attach).toBe(false);
  });
});

describe('a reassign that did not finish', () => {
  beforeEach(() => {
    incomplete = { to: 'u-a', step: 'subscriptions', error: 'claude could not move' };
  });

  it('keeps exec closed too, as attach is', async () => {
    const res = await call('/boxes/owned/exec', 'u-a', { cmd: 'true' }, 'member');
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe('reassigning');
    expect(execs).toHaveLength(0);
    incomplete = null;
    expect((await call('/boxes/owned/exec', 'u-a', { cmd: 'true' }, 'member')).status).toBe(200);
    expect(execs).toHaveLength(1);
  });

  it('refuses the new owner, naming the failed step and how to finish it', async () => {
    const res = await call('/boxes/owned/attach', 'u-a', {}, 'member');
    expect(res.status).toBe(409);
    const body = (await res.json()) as { error: { code: string; message: string } };
    expect(body.error.code).toBe('reassigning');
    expect(body.error.message).toMatch(/reassign to Ada did not finish/);
    expect(body.error.message).toMatch(/subscriptions: claude could not move/);
    expect(body.error.message).toMatch(/`agentbox assign owned`/);
    // Someone else is told to name the target.
    const other = await call('/boxes/owned/attach', 'u-b', {}, 'member');
    expect(((await other.json()) as { error: { message: string } }).error.message).toMatch(
      /`agentbox assign owned --to u-a`/,
    );
  });

  it('lets an operator key attach, to repair it', async () => {
    expect((await call('/boxes/owned/attach', null, {})).status).toBe(200);
  });

  it('shows on the listing, with attach off', async () => {
    const { boxes } = (await (await call('/boxes', 'u-a')).json()) as {
      boxes: { id: string; access?: { attach: boolean }; assignIncomplete?: unknown }[];
    };
    const owned = boxes.find((b) => b.id === 'owned')!;
    expect(owned.assignIncomplete).toEqual({
      to: { id: 'u-a', name: 'Ada' },
      step: 'subscriptions',
      error: 'claude could not move',
    });
    expect(owned.access?.attach).toBe(false);
    expect(boxes.find((b) => b.id === 'old')).not.toHaveProperty('assignIncomplete');
  });
});

describe('POST /boxes/{id}/assign', () => {
  it('starts a reassign for a member, to the caller by default, naming the people', async () => {
    const res = await call('/boxes/owned/assign', 'u-b', {}, 'member');
    expect(res.status).toBe(202);
    expect(assigns[0]).toEqual([
      'owned',
      {},
      { userId: 'u-b', tenant: { organizationId: 'org_default', teamId: null } },
    ]);
    expect(await res.json()).toMatchObject({
      jobId: 'assign-1',
      from: { id: 'u-a', name: 'Ada' },
      to: { id: 'u-b', name: 'Bo' },
      by: { id: 'u-b', name: 'Bo' },
    });
  });

  it('passes a named member and refuses a malformed one', async () => {
    await call('/boxes/owned/assign', 'u-b', { userId: 'u-a' }, 'member');
    expect(assigns[0]?.[1]).toEqual({ userId: 'u-a' });
    expect((await call('/boxes/owned/assign', 'u-b', { userId: 5 }, 'member')).status).toBe(400);
  });

  it('answers 404 before any reassign', async () => {
    expect((await call('/boxes/owned/assign', 'u-b')).status).toBe(404);
  });
});

describe("the requester's machine", () => {
  const body = {
    repoUrl: 'https://github.com/acme/app.git',
    agent: 'claude',
    requester: { machineId: '00000000-0000-4000-8000-000000000001', label: 'laptop' },
  };
  afterEach(() => {
    globalThis.__AGENTBOX_HUB_DEVICES = undefined;
  });
  const devices = (rows: object[]) => {
    globalThis.__AGENTBOX_HUB_DEVICES = {
      list: () => rows,
    } as unknown as typeof globalThis.__AGENTBOX_HUB_DEVICES;
  };
  const sentRequester = () => (creates[0]?.[0] as { requester?: unknown }).requester;

  it("is kept when it is one of the signed-in caller's computers", async () => {
    devices([{ id: body.requester.machineId, userId: 'u-b', revokedAt: null }]);
    expect((await call('/boxes', 'u-b', body)).status).toBe(202);
    expect(sentRequester()).toEqual(body.requester);
  });

  it("is dropped when it is someone else's, or no computer at all", async () => {
    devices([{ id: body.requester.machineId, userId: 'u-a', revokedAt: null }]);
    await call('/boxes', 'u-b', body);
    expect(sentRequester()).toBeUndefined();
    creates.length = 0;
    devices([]);
    await call('/boxes', 'u-b', body);
    expect(sentRequester()).toBeUndefined();
  });

  it('is kept from an operator key, as before', async () => {
    devices([]);
    await call('/boxes', null, body);
    expect(sentRequester()).toEqual(body.requester);
  });
});

describe('POST /boxes/{id}/checkpoint', () => {
  it("lets a member take one, but not change the project's default", async () => {
    expect((await call('/boxes/owned/checkpoint', 'u-b', {}, 'member')).status).toBe(200);
    for (const body of [{ setDefault: true }, { replace: true }]) {
      expect((await call('/boxes/owned/checkpoint', 'u-b', body, 'member')).status).toBe(403);
    }
    expect(
      (await call('/boxes/owned/checkpoint', 'u-a', { setDefault: true }, 'admin')).status,
    ).toBe(200);
  });
});

describe('a create for workspace tasks', () => {
  it("records the tasks' author as the trigger; createdBy stays the caller", async () => {
    const res = await call('/boxes', 'u-a', {
      ...createBody,
      tasks: { workspaceId: 'ws1', ids: ['T-1'] },
    });
    expect(res.status).toBe(202);
    expect(creates[0]![3]).toEqual({
      ownerUserId: 'u-a',
      createdByUserId: 'u-a',
      triggeredByUserId: 'u-b',
    });
  });

  it("refuses before enqueueing a task on another person's list", async () => {
    const res = await call('/boxes', 'u-a', {
      ...createBody,
      tasks: { workspaceId: 'ws1', ids: ['T-2'] },
    });
    expect(res.status).toBe(409);
    expect(creates).toHaveLength(0);
  });

  it('leaves the check to the hub that holds the workspace', async () => {
    const res = await call('/boxes', 'u-a', {
      ...createBody,
      tasks: { workspaceId: 'elsewhere', ids: ['T-2'] },
    });
    expect(res.status).toBe(202);
    expect(creates[0]![3]).toEqual({ ownerUserId: 'u-a', createdByUserId: 'u-a' });
  });

  it('does not take a trigger from the body', async () => {
    await call('/boxes', 'u-a', { ...createBody, triggeredByUserId: 'u-b' });
    expect(creates[0]![3]).toEqual({ ownerUserId: 'u-a', createdByUserId: 'u-a' });
  });
});

describe("a job created for a teammate's task", () => {
  it('names who triggered it', async () => {
    const res = await call('/jobs/jt', 'u-a');
    expect(await res.json()).toMatchObject({
      owner: { id: 'u-a', name: 'Ada' },
      createdBy: { id: 'u-a', name: 'Ada' },
      triggeredBy: { id: 'u-b', name: 'Bo' },
    });
  });
});
