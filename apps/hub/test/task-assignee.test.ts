// A task is on one person's list: the caller's by default, or another member's.
// The author is always the caller, and the assignee's own live-update stream
// is told.
import { mkdir, mkdtemp, realpath } from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { addWorkspace } from '@agentbox/relay';
import { DEFAULT_TENANT_SCOPE } from '@agentbox/core';
import type { BackendDeps } from '../lib/backend-deps';
import { createWorkspaceBackend } from '../app/(workspaces)/lib/workspaces';
import { createTimelineBackend } from '../app/(workspaces)/lib/timeline';
import type { HubBackend } from '../lib/boxes/backend-types';
import { dispatchWorkspaces } from './_workspaces-dispatch';

process.env.AGENTBOX_HUB_PROFILE = 'hetzner';
process.env.BETTER_AUTH_SECRET = 'test-secret-for-task-assignee-0123456789';
process.env.AGENTBOX_HUB_ADMIN_EMAIL = 'owner@example.com';
process.env.AGENTBOX_HUB_ADMIN_PASSWORD = 'owner-password-123';

const { ensureAuthReady, getAuth } = await import('../lib/auth');
const { getAuthDb } = await import('../lib/db/index');
const { eq } = await import('drizzle-orm');
const events = await import('../app/api/events/route');

const ORG = DEFAULT_TENANT_SCOPE.organizationId;
const users: Record<string, string> = {};
let wsId = '';

// Boxes and create jobs with owners, for the dispatch rule.
const boxOwners = new Map<string, string>();
const jobOwners = new Map<string, string>();
// A control box's jobs, which only the store knows.
const storeJobOwners = new Map<string, string>();

function makeBackend(): HubBackend {
  const deps = {
    notify: () => {},
    liveBoxIds: async () => new Set<string>(boxOwners.keys()),
    jobs: async () =>
      [...jobOwners].map(([id, ownerUserId]) => ({
        id,
        status: 'running',
        createOpts: { workspace: '/x', ownerUserId },
      })),
    boxOwner: async (id: string) => boxOwners.get(id),
    storeCreateJob: async (id: string) =>
      storeJobOwners.has(id) ? { ownerUserId: storeJobOwners.get(id) } : null,
    userNames: async (ids: string[]) => {
      const { userNames } = await import('../lib/user-names');
      return userNames(await getAuthDb(), ids);
    },
    hostname: () => hostname(),
    machineId: () => 'm-test',
  } as unknown as BackendDeps;
  return {
    ...createWorkspaceBackend(deps),
    ...createTimelineBackend(deps, { sync: undefined }),
  } as unknown as HubBackend;
}

async function addUser(email: string, name: string, org = ORG): Promise<string> {
  const ctx = await (await getAuth()).$context;
  const user = await ctx.internalAdapter.createUser(
    { email, name, emailVerified: false },
    { method: 'admin' },
  );
  const { db, t } = await getAuthDb();
  if (org === ORG) {
    await db.insert(t.member).values({
      id: `m-${user.id}`,
      organizationId: ORG,
      userId: user.id,
      role: 'member',
      createdAt: new Date(),
    });
  }
  return user.id;
}

const call = (
  as: { userId?: string; role?: 'owner' | 'admin' | 'member'; actor?: string },
  method: string,
  path: string,
  body?: unknown,
) =>
  dispatchWorkspaces(
    new Request(`http://hub.test/api/v1${path}`, {
      method,
      headers: {
        'content-type': 'application/json',
        'x-agentbox-actor': as.actor ?? 'session',
        'x-agentbox-organization': ORG,
        'x-agentbox-role': as.role ?? 'member',
        ...(as.userId ? { 'x-agentbox-user': as.userId } : {}),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
  );

type Task = {
  id: string;
  assigneeUserId?: string;
  authorUserId?: string;
  assignee?: { name: string };
  author?: { name: string };
};

beforeAll(async () => {
  await ensureAuthReady();
  const { db, t } = await getAuthDb();
  users.owner = (
    await db.select().from(t.user).where(eq(t.user.email, 'owner@example.com'))
  )[0]!.id;
  users.walter = await addUser('walter@example.com', 'Walter');
  users.marco = await addUser('Marco@Example.com', 'Marco');
  users.stranger = await addUser('stranger@example.com', 'Stranger', 'org_none');
  globalThis.__AGENTBOX_HUB_BACKEND = makeBackend();
  const root = await realpath(await mkdtemp(join(tmpdir(), 'agentbox-assignee-')));
  await mkdir(join(root, '.git'), { recursive: true });
  wsId = (
    await addWorkspace(
      { host: hostname(), root, projects: [{ path: root, name: 'x' }] },
      { register: async () => {} },
    )
  ).id;
});
afterAll(() => {
  globalThis.__AGENTBOX_HUB_BACKEND = undefined;
});

describe('adding a task', () => {
  it("goes on the caller's own list by default", async () => {
    const res = await call({ userId: users.walter }, 'POST', `/workspaces/${wsId}/tasks`, {
      title: 'mine',
    });
    expect(res.status).toBe(201);
    expect(await res.json()).toMatchObject({
      assigneeUserId: users.walter,
      authorUserId: users.walter,
      assignee: { name: 'Walter' },
      author: { name: 'Walter' },
    });
  });

  it("a member puts one on another member's list, by email, and the author stays the caller", async () => {
    const res = await call({ userId: users.walter }, 'POST', `/workspaces/${wsId}/tasks`, {
      title: 'for marco',
      assigneeEmail: 'marco@example.com',
      // Not an input: the author always comes from the request.
      authorUserId: users.owner,
    });
    expect(res.status).toBe(201);
    const task = (await res.json()) as Task;
    expect(task).toMatchObject({ assigneeUserId: users.marco, authorUserId: users.walter });
    const list = (await (
      await call(
        { userId: users.marco },
        'GET',
        `/workspaces/${wsId}/tasks?assigneeUserId=${users.marco}`,
      )
    ).json()) as { tasks: Task[] };
    expect(list.tasks.map((t) => t.id)).toEqual([task.id]);
  });

  it('takes a unique display name, case-blind; never one from another organization', async () => {
    const res = await call({ userId: users.walter }, 'POST', `/workspaces/${wsId}/tasks`, {
      title: 'by name',
      assigneeUserId: 'marco',
    });
    expect(res.status).toBe(201);
    expect(await res.json()).toMatchObject({ assigneeUserId: users.marco });
    const other = await call({ userId: users.walter }, 'POST', `/workspaces/${wsId}/tasks`, {
      title: 'x',
      assigneeUserId: 'Stranger',
    });
    expect(other.status).toBe(400);
    expect(JSON.stringify(await other.json())).toMatch(/name them by email/);
  });

  it("records the author on the timeline's task.created, with their name on read", async () => {
    const res = await call({ userId: users.walter }, 'POST', `/workspaces/${wsId}/tasks`, {
      title: 'on the timeline',
    });
    const task = (await res.json()) as Task;
    const tl = (await (
      await call({ userId: users.walter }, 'GET', `/workspaces/${wsId}/timeline?sync=false`)
    ).json()) as {
      items: { type: string; taskIds?: string[]; actorUserId?: string; author?: unknown }[];
    };
    const row = tl.items.find((i) => i.type === 'task.created' && i.taskIds?.includes(task.id));
    expect(row).toMatchObject({
      actor: 'human',
      actorUserId: users.walter,
      author: { id: users.walter, name: 'Walter' },
    });
  });

  it('refuses someone who is not a member of the organization', async () => {
    for (const named of [
      { assigneeUserId: users.stranger },
      { assigneeUserId: 'no-such-user' },
      { assigneeEmail: 'stranger@example.com' },
    ]) {
      const res = await call({ userId: users.walter }, 'POST', `/workspaces/${wsId}/tasks`, {
        title: 'x',
        ...named,
      });
      expect(res.status, JSON.stringify(named)).toBe(400);
    }
    const both = await call({ userId: users.walter }, 'POST', `/workspaces/${wsId}/tasks`, {
      title: 'x',
      assigneeUserId: users.marco,
      assigneeEmail: 'marco@example.com',
    });
    expect(both.status).toBe(400);
  });

  it("keeps a box or manager target an admin's", async () => {
    const res = await call({ userId: users.walter }, 'POST', `/workspaces/${wsId}/tasks`, {
      title: 'x',
      boxId: 'box-1',
    });
    expect(res.status).toBe(403);
    const asManager = await call({ userId: users.walter }, 'POST', `/workspaces/${wsId}/tasks`, {
      title: 'x',
      createdBy: 'manager',
    });
    expect(asManager.status).toBe(403);
  });

  it('a caller that is no person assigns no one unless asked', async () => {
    const res = await call(
      { actor: 'api-key', role: 'owner' },
      'POST',
      `/workspaces/${wsId}/tasks`,
      {
        title: 'from the api key',
      },
    );
    const task = (await res.json()) as Task;
    expect(task.assigneeUserId).toBeUndefined();
    expect(task.authorUserId).toBeUndefined();
  });
});

describe('reassigning', () => {
  it('moves a task to another list and clears it with null', async () => {
    const add = (await (
      await call({ userId: users.walter }, 'POST', `/workspaces/${wsId}/tasks`, {
        title: 'move me',
      })
    ).json()) as Task;
    const moved = await call(
      { userId: users.owner, role: 'admin' },
      'POST',
      `/workspaces/${wsId}/tasks/${add.id}`,
      {
        assigneeUserId: users.marco,
      },
    );
    expect(((await moved.json()) as Task).assigneeUserId).toBe(users.marco);
    const cleared = await call(
      { userId: users.owner, role: 'admin' },
      'POST',
      `/workspaces/${wsId}/tasks/${add.id}`,
      {
        assigneeUserId: null,
      },
    );
    const t = (await cleared.json()) as Task;
    expect(t.assigneeUserId).toBeUndefined();
    expect(t.authorUserId).toBe(users.walter);
  });
});

describe('the assignee is told on their own stream', () => {
  async function open(userId: string) {
    const ac = new AbortController();
    const res = events.GET(
      new Request('http://hub.test/api/events', {
        signal: ac.signal,
        headers: {
          'x-agentbox-actor': 'session',
          'x-agentbox-organization': ORG,
          'x-agentbox-role': 'member',
          'x-agentbox-user': userId,
        },
      }),
    );
    const reader = res.body!.getReader();
    const dec = new TextDecoder();
    let text = '';
    const pump = (async () => {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) return;
        text += dec.decode(value);
      }
    })();
    return {
      text: () => text,
      close: async () => {
        ac.abort();
        await pump.catch(() => {});
      },
    };
  }

  it('sends task.assigned to the assignee only, and not for your own list', async () => {
    const marco = await open(users.marco!);
    const walter = await open(users.walter!);
    await call({ userId: users.walter }, 'POST', `/workspaces/${wsId}/tasks`, {
      title: 'ping marco',
      assigneeUserId: users.marco,
    });
    await call({ userId: users.walter }, 'POST', `/workspaces/${wsId}/tasks`, { title: 'own' });
    await new Promise((r) => setTimeout(r, 20));
    await marco.close();
    await walter.close();
    const got = marco.text().match(/event: task\.assigned\ndata: (.*)\n/g) ?? [];
    expect(got).toHaveLength(1);
    expect(got[0]).toContain('"title":"ping marco"');
    expect(got[0]).toContain(`"byUserId":"${users.walter}"`);
    expect(walter.text()).not.toContain('task.assigned');
  });
});

describe('a hub without users', () => {
  it('writes neither field and refuses an assignee', async () => {
    const saved = { ...process.env };
    process.env.AGENTBOX_HUB_PROFILE = 'localhost';
    delete process.env.AGENTBOX_HUB_TOKEN;
    try {
      const plain = await call(
        { actor: 'open', role: 'owner' },
        'POST',
        `/workspaces/${wsId}/tasks`,
        {
          title: 'as always',
        },
      );
      expect(plain.status).toBe(201);
      const task = (await plain.json()) as Record<string, unknown>;
      expect(Object.keys(task).filter((k) => /assignee|author/i.test(k))).toEqual([]);
      const named = await call(
        { actor: 'open', role: 'owner' },
        'POST',
        `/workspaces/${wsId}/tasks`,
        {
          title: 'x',
          assigneeEmail: 'marco@example.com',
        },
      );
      expect(named.status).toBe(400);
    } finally {
      process.env = saved;
    }
  });
});

describe('a task goes only to a box of its assignee', () => {
  const admin = () => ({ userId: users.owner, role: 'admin' as const });

  it("refuses to assign a teammate's task to a box of someone else, and takes it for theirs", async () => {
    boxOwners.set('box-marco', users.marco!);
    boxOwners.set('box-walter', users.walter!);
    boxOwners.set('box-old', '');
    const t = (await (
      await call({ userId: users.walter }, 'POST', `/workspaces/${wsId}/tasks`, {
        title: 'walter work',
      })
    ).json()) as Task;
    const wrong = await call(admin(), 'POST', `/workspaces/${wsId}/tasks/${t.id}/assign`, {
      boxId: 'box-marco',
    });
    expect(wrong.status).toBe(409);
    expect(await wrong.text()).toContain("on Walter's list, and this box is Marco's");
    // The bulk form, and a task added straight to a box, follow the same rule.
    const bulk = await call(admin(), 'POST', `/workspaces/${wsId}/tasks/assign`, {
      ids: [t.id],
      boxId: 'box-marco',
    });
    expect(bulk.status).toBe(409);
    const added = await call(admin(), 'POST', `/workspaces/${wsId}/tasks`, {
      title: 'x',
      assigneeUserId: users.walter,
      boxId: 'box-marco',
    });
    expect(added.status).toBe(409);
    // A create job counts by its owner too.
    jobOwners.set('job-marco', users.marco!);
    const job = await call(admin(), 'POST', `/workspaces/${wsId}/tasks/${t.id}/assign`, {
      boxJobId: 'job-marco',
    });
    expect(job.status).toBe(409);
    const ok = await call(admin(), 'POST', `/workspaces/${wsId}/tasks/${t.id}/assign`, {
      boxId: 'box-walter',
    });
    expect(ok.status).toBe(200);
    // A box with no owner (older than owners) is not refused.
    const t2 = (await (
      await call({ userId: users.walter }, 'POST', `/workspaces/${wsId}/tasks`, { title: 'y' })
    ).json()) as Task;
    expect(
      (
        await call(admin(), 'POST', `/workspaces/${wsId}/tasks/${t2.id}/assign`, {
          boxId: 'box-old',
        })
      ).status,
    ).toBe(200);
  });

  it('refuses a store-only create job of someone else, and a new assignee for a task in a box', async () => {
    storeJobOwners.set('job-store-marco', users.marco!);
    const t = (await (
      await call({ userId: users.walter }, 'POST', `/workspaces/${wsId}/tasks`, { title: 'z' })
    ).json()) as Task;
    const res = await call(admin(), 'POST', `/workspaces/${wsId}/tasks/${t.id}/assign`, {
      boxJobId: 'job-store-marco',
    });
    expect(res.status).toBe(409);
    expect(await res.text()).toContain("Walter's list");
    // In Walter's box, the task cannot move to Marco's list.
    await call(admin(), 'POST', `/workspaces/${wsId}/tasks/${t.id}/assign`, {
      boxId: 'box-walter',
    });
    const moved = await call(admin(), 'POST', `/workspaces/${wsId}/tasks/${t.id}`, {
      assigneeUserId: users.marco,
    });
    expect(moved.status).toBe(409);
  });

  it("lists the caller's own tasks with assigneeUserId=me", async () => {
    const mine = (await (
      await call({ userId: users.marco }, 'GET', `/workspaces/${wsId}/tasks?assigneeUserId=me`)
    ).json()) as { tasks: Task[] };
    expect(mine.tasks.length).toBeGreaterThan(0);
    expect(mine.tasks.every((t) => t.assigneeUserId === users.marco)).toBe(true);
    // A caller that is no person has every task.
    const all = (await (
      await call(
        { actor: 'api-key', role: 'owner' },
        'GET',
        `/workspaces/${wsId}/tasks?assigneeUserId=me`,
      )
    ).json()) as { tasks: Task[] };
    expect(all.tasks.length).toBeGreaterThan(mine.tasks.length);
  });
});

const { stampForTasks } = await import('../app/(workspaces)/lib/task-dispatch');

describe('a box created for tasks', () => {
  const backend = {
    getWorkspace: async () => ({ id: 'w' }),
    getTask: async (_ws: string, id: string) =>
      ({
        'T-1': { id: 'T-1', assigneeUserId: 'u-a', authorUserId: 'u-b' },
        'T-2': { id: 'T-2', assigneeUserId: 'u-a', authorUserId: 'u-a' },
        'T-3': { id: 'T-3', assigneeUserId: 'u-c', authorUserId: 'u-c' },
        'T-4': { id: 'T-4' },
      })[id] ?? null,
  } as never;

  it('records the author as the trigger when it is not the creator', async () => {
    const owner = { ownerUserId: 'u-a', createdByUserId: 'u-a' };
    expect(await stampForTasks(backend, { workspaceId: 'w', ids: ['T-2', 'T-1'] }, owner)).toEqual({
      triggeredByUserId: 'u-b',
    });
    expect(await stampForTasks(backend, { workspaceId: 'w', ids: ['T-2'] }, owner)).toEqual({});
  });

  it("refuses a task on another person's list, and an unknown one", async () => {
    const owner = { ownerUserId: 'u-a', createdByUserId: 'u-a' };
    await expect(
      stampForTasks(backend, { workspaceId: 'w', ids: ['T-1', 'T-3'] }, owner),
    ).rejects.toMatchObject({ code: 'conflict' });
    await expect(
      stampForTasks(backend, { workspaceId: 'w', ids: ['T-9'] }, owner),
    ).rejects.toMatchObject({ code: 'not_found' });
    // No person on either side: nothing to check.
    expect(await stampForTasks(backend, { workspaceId: 'w', ids: ['T-3', 'T-4'] }, {})).toEqual({
      triggeredByUserId: 'u-c',
    });
  });
});

describe('the box view names the trigger', () => {
  it('turns triggeredByUserId into triggeredBy', async () => {
    const { withOwnerViews } = await import('../app/(boxes)/lib/box-owner');
    const [row] = await withOwnerViews(
      [
        {
          id: 'b1',
          ownerUserId: users.owner,
          createdByUserId: users.owner,
          triggeredByUserId: users.walter,
        },
      ],
      { userId: users.owner! },
    );
    expect(row).toMatchObject({ triggeredBy: { id: users.walter, name: 'Walter' } });
    expect('triggeredByUserId' in row!).toBe(false);
  });
});
