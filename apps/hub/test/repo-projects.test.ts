// Repos registered by URL (`POST /projects/repo`, what `agentbox hub project
// push` calls): the control box lists one as a project before its first box,
// under the repo key a box of that repo groups under, per organization, and a
// create from its id clones the repo.
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ALL_ORGANIZATIONS, type TenantScope } from '@agentbox/core';
import { repoProjectKey, type BoxRegistration } from '@agentbox/relay';
import type { CreateJobRow } from '@agentbox/relay/control-plane';
import { createRepoProjectStore } from '../app/(projects)/lib/repo-project-store';
import { createDashboardState } from '../app/(boxes)/lib/dashboard-state';
import { createBoxCreateBackend } from '../app/(boxes)/lib/create';
import { createProjectCustodySlugs } from '../app/(projects)/lib/project-custody';

vi.mock('server-only', () => ({}));

const SHOP = 'git@github.com:acme/shop.git';
const ORG_A: TenantScope = { organizationId: 'org_a', teamId: null };
const ORG_B: TenantScope = { organizationId: 'org_b', teamId: null };

const store = () =>
  createRepoProjectStore({ file: join(mkdtempSync(join(tmpdir(), 'repo-projects-')), 'r.json') });

describe('repo project store', () => {
  it('registers once per organization, under the repo key, whatever the spelling', async () => {
    const s = store();
    const first = await s.register({ originUrl: SHOP, tenant: ORG_A });
    expect(first).toMatchObject({
      ok: true,
      value: {
        created: true,
        record: { id: repoProjectKey(SHOP), name: 'acme/shop', originUrl: SHOP },
      },
    });
    const again = await s.register({
      originUrl: 'https://github.com/acme/shop',
      tenant: ORG_A,
    });
    expect(again).toMatchObject({
      ok: true,
      value: { created: false, record: { id: repoProjectKey(SHOP) } },
    });
    // The newer spelling is kept: it is what the next create clones.
    expect((await s.get(repoProjectKey(SHOP)!, ORG_A))?.originUrl).toBe(
      'https://github.com/acme/shop',
    );
    expect(await s.list(ORG_A)).toHaveLength(1);
  });

  it("keeps organizations apart: one never sees or removes another's", async () => {
    const s = store();
    await s.register({ originUrl: SHOP, tenant: ORG_A });
    expect(await s.list(ORG_B)).toEqual([]);
    expect(await s.get(repoProjectKey(SHOP)!, ORG_B)).toBeNull();
    expect(await s.remove(repoProjectKey(SHOP)!, ORG_B)).toBe(false);
    await s.register({ originUrl: SHOP, tenant: ORG_B });
    expect(await s.list(ALL_ORGANIZATIONS)).toHaveLength(2);
    expect(await s.remove(repoProjectKey(SHOP)!, ORG_A)).toBe(true);
    expect(await s.list(ORG_A)).toEqual([]);
    expect(await s.list(ORG_B)).toHaveLength(1);
  });

  it('keeps a custom custody slug, and refuses an unsafe one', async () => {
    const s = store();
    expect(
      await s.register({ originUrl: SHOP, projectSlug: 'my-shop', tenant: ORG_A }),
    ).toMatchObject({ ok: true, value: { record: { projectSlug: 'my-shop' } } });
    expect(await s.register({ originUrl: SHOP, projectSlug: '../x', tenant: ORG_A })).toMatchObject(
      { ok: false },
    );
    // Re-registering without one drops it: the seed went back under the repo key.
    await s.register({ originUrl: SHOP, tenant: ORG_A });
    expect((await s.get(repoProjectKey(SHOP)!, ORG_A))?.projectSlug).toBeUndefined();
  });

  it('never overwrites a file it cannot read', async () => {
    const file = join(mkdtempSync(join(tmpdir(), 'repo-projects-')), 'r.json');
    writeFileSync(file, '{ not json');
    const s = createRepoProjectStore({ file });
    await expect(s.register({ originUrl: SHOP, tenant: ORG_A })).rejects.toThrow();
    expect(readFileSync(file, 'utf8')).toBe('{ not json');
  });

  it('refuses a URL carrying credentials, and a local path', async () => {
    const s = store();
    expect(
      await s.register({ originUrl: 'https://u:tok@github.com/acme/shop.git', tenant: ORG_A }),
    ).toMatchObject({ ok: false, error: expect.stringContaining('credentials') });
    expect(await s.register({ originUrl: '/srv/shop', tenant: ORG_A })).toMatchObject({
      ok: false,
    });
    expect(await s.list(ALL_ORGANIZATIONS)).toEqual([]);
  });
});

function registration(over: Partial<BoxRegistration> = {}): BoxRegistration {
  return {
    boxId: 'box-1',
    name: 'shop-1',
    token: 'tok',
    backend: 'hetzner',
    originUrl: SHOP,
    registeredAt: '2026-12-06T10:00:00.000Z',
    ...over,
  } as BoxRegistration;
}

function dashboard(opts: {
  repoProjects: ReturnType<typeof store>;
  registrations?: BoxRegistration[];
}) {
  const handle = {
    store: { listBoxes: () => Promise.resolve(opts.registrations ?? []) },
    prompts: { all: () => [] },
  };
  return createDashboardState({
    handle: handle as never,
    boxScope: { visible: () => Promise.resolve(new Set<string>()) } as never,
    workspaces: {
      listWorkspaces: () => Promise.resolve([]),
      workspaceIdByProject: () => Promise.resolve(new Map()),
      taskSummaries: () => Promise.resolve({ byBox: new Map(), byJob: new Map() }),
    } as never,
    managers: { managerByBox: () => Promise.resolve(new Map()) } as never,
    boxPrs: { resolver: () => Promise.resolve(() => undefined) } as never,
    custodySlugs: createProjectCustodySlugs({ repoKeyOf: () => Promise.resolve(undefined) }),
    liveStatus: { apply: (b: unknown) => Promise.resolve(b) } as never,
    repoProjects: opts.repoProjects,
  });
}

describe('GET /projects on a hub with no folder and no box for the repo', () => {
  it('lists a registered repo as a project with its id, name and origin', async () => {
    const repoProjects = store();
    await repoProjects.register({ originUrl: SHOP, tenant: ORG_A });
    const { projects } = await dashboard({ repoProjects }).getData({ tenant: ORG_A });
    expect(projects).toEqual([
      expect.objectContaining({
        id: repoProjectKey(SHOP),
        name: 'acme/shop',
        repo: 'acme/shop',
        originUrl: SHOP,
        provider: 'cloud',
        custodySlugs: expect.arrayContaining(['github.com__acme__shop']),
      }),
    ]);
  });

  it('names the custody slug its seed was pushed under', async () => {
    const repoProjects = store();
    await repoProjects.register({ originUrl: SHOP, projectSlug: 'my-shop', tenant: ORG_A });
    const { projects } = await dashboard({ repoProjects }).getData({ tenant: ORG_A });
    expect(projects[0]?.custodySlugs).toContain('my-shop');
  });

  it("is scoped to the caller's organization", async () => {
    const repoProjects = store();
    await repoProjects.register({ originUrl: SHOP, tenant: ORG_A });
    const { projects } = await dashboard({ repoProjects }).getData({ tenant: ORG_B });
    expect(projects).toEqual([]);
  });

  it("gives way to a PC folder's box of the same repo: the repo is listed once", async () => {
    const repoProjects = store();
    await repoProjects.register({ originUrl: SHOP, tenant: ORG_A });
    const { projects, boxes } = await dashboard({
      repoProjects,
      registrations: [registration({ worktrees: [{ hostMainRepo: '/home/u/shop' }] } as never)],
    }).getData({ tenant: ORG_A });
    expect(projects).toHaveLength(1);
    expect(projects[0]?.id).not.toBe(repoProjectKey(SHOP));
    expect(boxes.map((b) => b.projectId)).toEqual([projects[0]?.id]);
  });

  it('is the same card a box of the repo lands on: one project, the box under it', async () => {
    const repoProjects = store();
    await repoProjects.register({ originUrl: SHOP, tenant: ORG_A });
    const { projects, boxes } = await dashboard({
      repoProjects,
      registrations: [registration()],
    }).getData({ tenant: ORG_A });
    expect(projects.map((p) => p.id)).toEqual([repoProjectKey(SHOP)]);
    expect(boxes.map((b) => b.projectId)).toEqual([repoProjectKey(SHOP)]);
  });
});

describe('create from a registered repo project id', () => {
  const prevWorker = process.env.AGENTBOX_HUB_WORKER;
  beforeEach(() => {
    process.env.AGENTBOX_HUB_WORKER = 'on';
  });
  afterEach(() => {
    if (prevWorker === undefined) delete process.env.AGENTBOX_HUB_WORKER;
    else process.env.AGENTBOX_HUB_WORKER = prevWorker;
  });

  function setup(repoProjects: ReturnType<typeof store>) {
    const jobs: CreateJobRow[] = [];
    const handle = {
      store: {
        enqueueCreateJob: (row: CreateJobRow) => {
          jobs.push(row);
          return Promise.resolve();
        },
        listBoxes: () => Promise.resolve([]),
      },
    } as never;
    return { backend: createBoxCreateBackend({ handle, repoProjects }), jobs };
  }

  it('clones the registered origin through the control-plane queue', async () => {
    const repoProjects = store();
    await repoProjects.register({ originUrl: SHOP, tenant: ORG_A });
    const { backend, jobs } = setup(repoProjects);
    const res = await backend.create(
      { projectId: repoProjectKey(SHOP)!, agent: 'none', provider: 'hetzner' },
      undefined as never,
      ORG_A,
    );
    expect(res).toMatchObject({ ok: true });
    expect(jobs[0]?.request).toMatchObject({ repoUrl: SHOP });
  });

  it("another organization's id has no repo to clone", async () => {
    const repoProjects = store();
    await repoProjects.register({ originUrl: SHOP, tenant: ORG_A });
    const { backend, jobs } = setup(repoProjects);
    const res = await backend.create(
      { projectId: repoProjectKey(SHOP)!, agent: 'none', provider: 'hetzner' },
      undefined as never,
      ORG_B,
    );
    expect(res).toMatchObject({ ok: false, error: expect.stringContaining('has no repo URL') });
    expect(jobs).toEqual([]);
  });

  it('the create preflight treats it as a repo the hub clones (carry is unavailable)', async () => {
    const repoProjects = store();
    await repoProjects.register({ originUrl: SHOP, tenant: ORG_A });
    const { backend } = setup(repoProjects);
    const pre = await backend.createPreflight(
      { projectId: repoProjectKey(SHOP)!, agent: 'claude' },
      ORG_A,
    );
    expect(pre.unavailable.map((u) => u.topic)).toEqual(['carry', 'model-auth']);
  });
});
