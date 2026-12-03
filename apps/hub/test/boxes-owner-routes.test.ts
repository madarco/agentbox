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
  globalThis.__AGENTBOX_HUB_BACKEND = {
    create: async (...args: unknown[]) => {
      creates.push(args);
      return { ok: true, jobId: 'job-1' };
    },
    getManager: async (id: string) =>
      id === '0123456789abcdef' ? { id, ownerUserId: 'u-a' } : null,
    timelineStamp: async () => undefined,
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
  } as unknown as HubBackend;
});
afterEach(() => {
  globalThis.__AGENTBOX_HUB_BACKEND = undefined;
});

const call = (path: string, user: string | null, body?: unknown) =>
  dispatchBoxes(
    new Request(`http://hub.test/api/v1${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: {
        'content-type': 'application/json',
        'x-agentbox-actor': user ? 'session' : 'hub-token',
        'x-agentbox-organization': 'org_default',
        'x-agentbox-role': 'owner',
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
    expect(owned.access).toEqual({ attach: false, reassign: true });
    expect(owned).not.toHaveProperty('ownerUserId');
    const old = boxes.find((b) => b.id === 'old')!;
    expect(old.owner).toBeUndefined();
    expect(old.access).toEqual({ attach: true, reassign: true });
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
