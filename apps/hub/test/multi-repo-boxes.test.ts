// Phase 6 of the multi-repo plan: boxes a hub builds for a multi-repo project.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { CreateJobRow } from '@agentbox/relay/control-plane';
import { parseCreateBox } from '../app/(boxes)/lib/input';
import { createBoxCreateBackend } from '../app/(boxes)/lib/create';
import { resolveCreateRepos } from '../app/(projects)/lib/multi-repo-create';
import { joinMultiRepoProjects } from '../app/(projects)/lib/multi-repo-join';
import {
  createMultiRepoStore,
  type MultiRepoProjectRecord,
} from '../app/(projects)/lib/multi-repo-store';
import { registrationProjectKey } from '../app/(projects)/lib/project-key';
import {
  isHubCheckpointScope,
  projectScopeInfo,
  repoSetScopeInfo,
} from '../app/(projects)/lib/checkpoints';
import type { Box, Project } from '../lib/boxes/types';

const API = 'git@github.com:acme/api.git';
const WEB = 'https://github.com/acme/web.git';
const ORG_A = { organizationId: 'org_a', teamId: null };
const ORG_B = { organizationId: 'org_b', teamId: null };
const MR = 'mr-00000000000000aa';

describe('parseCreateBox: projectId / repoUrl / repos', () => {
  const ok = (body: Record<string, unknown>) => parseCreateBox({ agent: 'none', ...body });

  it('takes repos alone, shape-checked', () => {
    const r = ok({ repos: [{ url: API }, { url: WEB, path: 'site', base: 'dev', primary: true }] });
    expect(r).toMatchObject({
      ok: true,
      value: { repos: [{ url: API }, { url: WEB, path: 'site', base: 'dev', primary: true }] },
    });
  });

  it('takes repos with a multi-repo projectId (a subset), never with a repo project', () => {
    expect(ok({ projectId: MR, repos: [{ url: API }] }).ok).toBe(true);
    expect(ok({ projectId: 'abc123', repos: [{ url: API }] })).toMatchObject({
      ok: false,
      message: expect.stringContaining('multi-repo project'),
    });
  });

  it('refuses repos with repoUrl, and no source at all', () => {
    expect(ok({ repoUrl: API, repos: [{ url: WEB }] })).toMatchObject({
      ok: false,
      message: 'send exactly one of repoUrl or repos, not both',
    });
    expect(ok({})).toMatchObject({
      ok: false,
      message: 'one of projectId, repoUrl or repos is required',
    });
  });

  it('keeps the requester on a repos body (its PC maps --account)', () => {
    const requester = { machineId: '0b6b1a52-6f0e-4d7a-9a51-0c1f2e3d4c5b', folder: '/home/u/shop' };
    expect(ok({ repos: [{ url: API }], requester })).toMatchObject({
      ok: true,
      value: { requester },
    });
  });

  it('takes config only as a string, with repos', () => {
    expect(ok({ repos: [{ url: API }], config: 'services: {}\n' })).toMatchObject({
      ok: true,
      value: { config: 'services: {}\n' },
    });
    expect(ok({ repoUrl: API, config: 'services: {}\n' }).ok).toBe(false);
    expect(ok({ repos: [{ url: API }], config: 7 }).ok).toBe(false);
  });

  it('refuses a bad repos shape', () => {
    expect(ok({ repos: [] }).ok).toBe(false);
    expect(ok({ repos: [{}] }).ok).toBe(false);
    expect(ok({ repos: [{ url: API, primary: 'yes' }] }).ok).toBe(false);
    // An option-looking base would reach `git clone --branch`.
    expect(ok({ repos: [{ url: API, base: '--upload-pack=x' }] }).ok).toBe(false);
    expect(ok({ repos: [{ url: API, base: 'a/../b' }] }).ok).toBe(false);
    expect(
      ok({ repos: Array.from({ length: 33 }, (_, i) => ({ url: `${API}${String(i)}` })) }).ok,
    ).toBe(false);
  });
});

function record(over: Partial<MultiRepoProjectRecord> = {}): MultiRepoProjectRecord {
  return {
    version: 1,
    id: MR,
    name: 'shop',
    repos: [
      { url: API, path: 'api' },
      { url: WEB, path: 'web', primary: true },
    ],
    hosts: {},
    organizationId: 'org_a',
    teamId: null,
    createdAt: '2026-12-02T10:00:00.000Z',
    updatedAt: '2026-12-02T10:00:00.000Z',
    ...over,
  };
}

describe('resolveCreateRepos', () => {
  it("takes the project's repos", () => {
    expect(resolveCreateRepos({ record: record() })).toEqual({
      ok: true,
      value: [
        { url: API, path: 'api' },
        { url: WEB, path: 'web', primary: true },
      ],
    });
  });

  it('a subset matches any spelling, keeps the record URL and folder, and its primary', () => {
    const r = resolveCreateRepos({
      record: record(),
      repos: [{ url: 'https://github.com/acme/web', base: 'dev' }],
    });
    expect(r).toEqual({ ok: true, value: [{ url: WEB, path: 'web', base: 'dev', primary: true }] });
  });

  it('a subset without the primary makes its first repo the primary', () => {
    const r = resolveCreateRepos({ record: record(), repos: [{ url: API }] });
    expect(r).toEqual({ ok: true, value: [{ url: API, path: 'api', primary: true }] });
  });

  it("refuses a repo the project doesn't list", () => {
    const r = resolveCreateRepos({
      record: record(),
      repos: [{ url: 'git@github.com:evil/other.git' }],
    });
    expect(r).toEqual({
      ok: false,
      error: 'git@github.com:evil/other.git is not a repo of project shop',
    });
  });

  it('checks every URL of a one-off list like a project list (row 26)', () => {
    expect(
      resolveCreateRepos({ repos: [{ url: API }, { url: 'https://u:tok@github.com/a/b.git' }] }),
    ).toMatchObject({
      ok: false,
      error: 'remove the credentials from the repo URL',
    });
    expect(resolveCreateRepos({ repos: [{ url: '/srv/api' }] })).toMatchObject({ ok: false });
    expect(
      resolveCreateRepos({ repos: [{ url: API }, { url: 'ssh://git@github.com/acme/api' }] }),
    ).toMatchObject({
      ok: false,
      error: expect.stringContaining('listed twice'),
    });
    expect(resolveCreateRepos({ repos: [{ url: API, path: '../x' }] })).toMatchObject({
      ok: false,
    });
  });
});

describe('create backend: a multi-repo project goes to the clone queue', () => {
  const prevWorker = process.env.AGENTBOX_HUB_WORKER;
  beforeEach(() => {
    process.env.AGENTBOX_HUB_WORKER = 'on';
  });
  afterEach(() => {
    if (prevWorker === undefined) delete process.env.AGENTBOX_HUB_WORKER;
    else process.env.AGENTBOX_HUB_WORKER = prevWorker;
  });

  async function setup() {
    const store = createMultiRepoStore({ dir: mkdtempSync(join(tmpdir(), 'mr-boxes-')) });
    const rec = await store.create({
      name: 'shop',
      repos: [
        { url: API, path: 'api' },
        { url: WEB, path: 'web', primary: true },
      ],
      tenant: ORG_A,
    });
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
    const backend = createBoxCreateBackend({ handle, multiRepoStore: store });
    return { backend, rec, jobs };
  }

  it('enqueues the repos, the project and the primary as repoUrl', async () => {
    const { backend, rec, jobs } = await setup();
    const res = await backend.create(
      { projectId: rec.id, agent: 'none', provider: 'hetzner' },
      undefined as never,
      ORG_A,
    );
    expect(res.ok).toBe(true);
    expect(jobs[0]?.request).toMatchObject({
      repoUrl: WEB,
      projectId: rec.id,
      repos: [
        { url: API, path: 'api' },
        { url: WEB, path: 'web', primary: true },
      ],
    });
  });

  it('carries the requester to the worker on a repos create', async () => {
    const { backend, rec, jobs } = await setup();
    const requester = { machineId: '0b6b1a52-6f0e-4d7a-9a51-0c1f2e3d4c5b' };
    const res = await backend.create(
      {
        projectId: rec.id,
        repos: [{ url: API }, { url: WEB }],
        requester,
        agent: 'none',
        provider: 'hetzner',
      },
      undefined as never,
      ORG_A,
    );
    expect(res.ok).toBe(true);
    expect(jobs[0]?.request).toMatchObject({ requester });
  });

  it("carries the folder's agentbox.yaml (config), checked like a stored file", async () => {
    const { backend, rec, jobs } = await setup();
    const repos = [
      { url: API, path: 'api' },
      { url: WEB, path: 'web', primary: true },
    ];
    const ok = await backend.create(
      { projectId: rec.id, repos, config: 'services: {}\n', agent: 'none', provider: 'hetzner' },
      undefined as never,
      ORG_A,
    );
    expect(ok.ok).toBe(true);
    expect(jobs[0]?.request.config).toBe('services: {}\n');
    const bad = await backend.create(
      { repos, config: '- not a mapping\n', agent: 'none', provider: 'hetzner' },
      undefined as never,
      ORG_A,
    );
    expect(bad).toMatchObject({ ok: false, error: expect.stringContaining('mapping') });
  });

  it("refuses another organization's project as not found", async () => {
    const { backend, rec, jobs } = await setup();
    const res = await backend.create(
      { projectId: rec.id, agent: 'none', provider: 'hetzner' },
      undefined as never,
      ORG_B,
    );
    expect(res).toEqual({ ok: false, error: `project not found: ${rec.id}` });
    expect(jobs).toEqual([]);
  });

  it('refuses a subset naming a foreign repo, a credential URL and useBranch', async () => {
    const { backend, rec, jobs } = await setup();
    const create = (input: Record<string, unknown>) =>
      backend.create(
        { agent: 'none', provider: 'hetzner', ...input } as never,
        undefined as never,
        ORG_A,
      );
    expect(
      await create({ projectId: rec.id, repos: [{ url: 'git@github.com:x/y.git' }] }),
    ).toMatchObject({
      ok: false,
    });
    expect(await create({ repos: [{ url: 'https://u:p@github.com/a/b.git' }] })).toMatchObject({
      ok: false,
    });
    expect(await create({ projectId: rec.id, opts: { useBranch: 'feat' } })).toMatchObject({
      ok: false,
      error: expect.stringContaining('useBranch'),
    });
    expect(jobs).toEqual([]);
  });

  it('a subset keeps the project', async () => {
    const { backend, rec, jobs } = await setup();
    await backend.create(
      { projectId: rec.id, repos: [{ url: API }], agent: 'none', provider: 'hetzner' },
      undefined as never,
      ORG_A,
    );
    expect(jobs[0]?.request).toMatchObject({
      repoUrl: API,
      projectId: rec.id,
      projectSubset: true,
      repos: [{ url: API, path: 'api', primary: true }],
    });
  });

  it('is a subset only when the list differs from the project, decided at enqueue', async () => {
    const { backend, rec, jobs } = await setup();
    await backend.create(
      {
        projectId: rec.id,
        repos: [{ url: WEB }, { url: API }],
        agent: 'none',
        provider: 'hetzner',
      },
      undefined as never,
      ORG_A,
    );
    expect(jobs[0]?.request.projectSubset).toBeUndefined();
    await backend.create(
      { projectId: rec.id, agent: 'none', provider: 'hetzner' },
      undefined as never,
      ORG_A,
    );
    expect(jobs[1]?.request.projectSubset).toBeUndefined();
  });
});

describe('the project id a hub-built box carries', () => {
  it('names its project card, before its repo or folder', () => {
    const reg = {
      name: 'b',
      originUrl: WEB,
      projectId: MR,
      worktrees: [{ hostMainRepo: '/tmp/agentbox-hub-worker-1/web' }],
    };
    expect(registrationProjectKey(reg)).toEqual({ id: MR, repo: 'acme/web' });
    // Anything but a multi-repo id is ignored: the repo decides as before.
    expect(registrationProjectKey({ ...reg, projectId: 'abc' }).id).not.toBe('abc');
  });

  it("gets the record's card in place of the card minted from its registration", () => {
    const rec = record();
    const minted: Project = {
      id: MR,
      name: 'web',
      repo: 'web',
      defaultBranch: 'main',
      provider: 'hetzner',
      createdAt: 1,
    };
    const box = { id: 'b1', projectId: MR, provider: 'hetzner' } as unknown as Box;
    const res = joinMultiRepoProjects({
      projects: [minted],
      boxes: [box],
      records: [rec],
      boxKeys: new Map(),
      thisMachineId: 'hub',
      localFolders: new Map(),
    });
    expect(res.projects).toHaveLength(1);
    expect(res.projects[0]).toMatchObject({
      id: MR,
      name: 'shop',
      kind: 'multi-repo',
      provider: 'hetzner',
    });
    expect(res.boxes[0]).toMatchObject({ projectId: MR, projectName: 'shop' });
  });
});

const AT = (url: string, path: string) => ({ url, path });

describe('checkpoints of a multi-repo project', () => {
  it('are keyed by the project and its repo set, labelled by its name and organization', () => {
    const rec = record();
    const info = projectScopeInfo(rec, rec.repos)!;
    expect(info.scope).toMatch(new RegExp(`^project:${MR}/[0-9a-f]{16}$`));
    expect(info).toMatchObject({ repo: 'shop', organizationId: 'org_a' });
    // Any order, any spelling of a URL: the same set.
    expect(
      projectScopeInfo(rec, [AT('https://github.com/acme/web', 'web'), AT(API, 'api')])!.scope,
    ).toBe(info.scope);
  });

  it('a different folder layout is a different scope', () => {
    const rec = record();
    expect(projectScopeInfo(rec, [AT(API, 'backend'), AT(WEB, 'web')])!.scope).not.toBe(
      projectScopeInfo(rec, rec.repos)!.scope,
    );
  });

  it("follows the project's current list: an edit starts a new scope, so no old default", () => {
    const before = record();
    const after = record({
      repos: [...before.repos, { url: 'git@github.com:acme/docs.git', path: 'docs' }],
    });
    expect(projectScopeInfo(after, after.repos)!.scope).not.toBe(
      projectScopeInfo(before, before.repos)!.scope,
    );
  });

  it('a subset is labelled as one (decided at enqueue), under the project', () => {
    const sub = projectScopeInfo(record(), [AT(API, 'api')], true)!;
    expect(sub.scope).toMatch(new RegExp(`^project:${MR}/[0-9a-f]{16}$`));
    expect(sub.repo).toBe('shop (api)');
    expect(isHubCheckpointScope(sub.scope)).toBe(true);
  });
});

describe('boxFactOf', () => {
  it("gives a hub-built box its project's id, from the record", async () => {
    const { boxFactOf } = await import('../app/(boxes)/lib/box-facts');
    const fact = boxFactOf({
      id: 'b1',
      name: 'shop-1',
      provider: 'hetzner',
      projectRoot: '/tmp/agentbox-hub-worker-0f0f',
      workspacePath: '/tmp/agentbox-hub-worker-0f0f',
      originUrl: WEB,
      projectId: MR,
    } as never);
    expect(fact.projectId).toBe(MR);
  });
});

describe('checkpoints of a one-off set of repos', () => {
  it('are keyed by the set and folders, in any order and spelling, never by a member repo', () => {
    const a = repoSetScopeInfo([AT(API, 'api'), AT(WEB, 'web')], 'org_a');
    const b = repoSetScopeInfo([
      AT('https://github.com/acme/web', 'web'),
      AT('ssh://git@github.com/acme/api.git', 'api'),
    ]);
    expect(a?.scope).toMatch(/^repos:[0-9a-f]{16}$/);
    expect(b?.scope).toBe(a?.scope);
    expect(a).toMatchObject({ repo: 'api+web', organizationId: 'org_a' });
    expect(repoSetScopeInfo([AT(API, 'api')])?.scope).not.toBe(a?.scope);
    expect(repoSetScopeInfo([AT(API, 'x'), AT(WEB, 'web')])?.scope).not.toBe(a?.scope);
  });

  it('every hub scope is a worker scope; a folder path is not', () => {
    expect(isHubCheckpointScope(`project:${MR}/0123456789abcdef`)).toBe(true);
    expect(isHubCheckpointScope(repoSetScopeInfo([AT(API, 'api')])!.scope)).toBe(true);
    expect(isHubCheckpointScope('repo:0123456789abcdef/api')).toBe(true);
    expect(isHubCheckpointScope('/home/u/api')).toBe(false);
  });
});

describe('boxNameSlug', () => {
  it('turns a project name into a box name basis', async () => {
    const { boxNameSlug } = await import('../lib/hub-worker');
    expect(boxNameSlug('My Shop')).toBe('my-shop');
    expect(boxNameSlug('Frontend/API  v2')).toBe('frontend-api-v2');
    expect(boxNameSlug('***')).toBeNull();
    expect(boxNameSlug('x'.repeat(60))).toHaveLength(40);
  });
});
