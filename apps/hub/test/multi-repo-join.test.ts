import { describe, expect, it } from 'vitest';
import { joinMultiRepoProjects } from '../app/(projects)/lib/multi-repo-join';
import type { MultiRepoProjectRecord } from '../app/(projects)/lib/multi-repo-store';
import type { Box, Project } from '../lib/boxes/types';

const HUB = 'aaaaaaaa-0000-4000-8000-000000000001';
const PC = 'bbbbbbbb-0000-4000-8000-000000000002';
const API = 'git@github.com:acme/api.git';
const WEB = 'git@github.com:acme/web.git';

function record(
  id: string,
  name: string,
  urls: string[],
  hosts: MultiRepoProjectRecord['hosts'],
): MultiRepoProjectRecord {
  return {
    version: 1,
    id,
    name,
    repos: urls.map((url, i) => ({
      url,
      path: url.split('/').pop()!.replace('.git', ''),
      ...(i === 0 ? { primary: true as const } : {}),
    })),
    hosts,
    organizationId: 'org_default',
    teamId: null,
    createdAt: '2026-12-02T10:00:00.000Z',
    updatedAt: '2026-12-02T10:00:00.000Z',
  };
}

function project(id: string, name: string, extra: Partial<Project> = {}): Project {
  return {
    id,
    name,
    repo: name,
    defaultBranch: 'main',
    provider: 'docker',
    createdAt: 1,
    ...extra,
  };
}

function box(id: string, projectId: string): Box {
  return { id, projectId, provider: 'docker' } as unknown as Box;
}

describe('joinMultiRepoProjects', () => {
  it('a repo in two projects keeps each project its own boxes', () => {
    // "api" alone is a repo project (a folder on the PC); "shop" = api + web is
    // a multi-repo project linked to the PC's container folder.
    const shop = record('mr-0000000000000001', 'shop', [API, WEB], {
      [PC]: { folder: '/home/u/shop', seenAt: 'x' },
    });
    const apiCard = project('hash-api', 'api', { originUrl: API });
    // The registered shop box came in grouped under its first clone's folder.
    const shopClone = project('hash-shop-api', 'api', { originUrl: API });
    const res = joinMultiRepoProjects({
      projects: [apiCard, shopClone],
      boxes: [box('b-api', 'hash-api'), box('b-shop', 'hash-shop-api')],
      records: [shop],
      boxKeys: new Map([
        ['b-api', { machineId: PC, folder: '/home/u/api' }],
        ['b-shop', { machineId: PC, folder: '/home/u/shop' }],
      ]),
      thisMachineId: HUB,
      localFolders: new Map(),
    });
    expect(res.boxes.find((b) => b.id === 'b-api')?.projectId).toBe('hash-api');
    expect(res.boxes.find((b) => b.id === 'b-shop')).toMatchObject({
      projectId: shop.id,
      projectName: 'shop',
    });
    // The card the shop box used to sit under is gone; api's stays.
    expect(res.projects.map((p) => p.id).sort()).toEqual(['hash-api', shop.id].sort());
    const card = res.projects.find((p) => p.id === shop.id)!;
    expect(card).toMatchObject({
      kind: 'multi-repo',
      repo: 'api',
      originUrl: API,
      repos: shop.repos,
      needsSetup: false,
    });
  });

  it("replaces this hub's own folder project with the record linked to it", () => {
    const shop = record('mr-0000000000000002', 'shop', [API, WEB], {
      [HUB]: { folder: '/srv/shop', seenAt: 'x' },
    });
    const res = joinMultiRepoProjects({
      projects: [project('hash-srv-shop', 'shop'), project('hash-other', 'other')],
      boxes: [box('b1', 'hash-srv-shop')],
      records: [shop],
      boxKeys: new Map([['b1', { machineId: HUB, folder: '/srv/shop' }]]),
      thisMachineId: HUB,
      localFolders: new Map([
        ['hash-srv-shop', '/srv/shop'],
        ['hash-other', '/srv/other'],
      ]),
      workspaceOf: (id) => (id === shop.id ? 'ws1' : undefined),
    });
    expect(res.projects.map((p) => p.id)).toEqual(['hash-other', shop.id]);
    expect(res.projects[1]).toMatchObject({ workspaceId: 'ws1' });
    expect(res.boxes[0]?.projectId).toBe(shop.id);
  });

  it('lists a record with no box, and leaves everything alone without records', () => {
    const empty = record('mr-0000000000000003', 'empty', [API], {});
    const input = {
      projects: [project('p', 'p')],
      boxes: [box('b', 'p')],
      boxKeys: new Map(),
      thisMachineId: HUB,
      localFolders: new Map(),
    };
    expect(joinMultiRepoProjects({ ...input, records: [] })).toEqual({
      projects: input.projects,
      boxes: input.boxes,
    });
    const res = joinMultiRepoProjects({ ...input, records: [empty] });
    expect(res.projects.map((p) => p.id)).toEqual(['p', empty.id]);
    expect(res.boxes[0]?.projectId).toBe('p');
  });

  it('keeps a folder this hub registered even when its last box moves away', () => {
    const shop = record('mr-0000000000000004', 'shop', [API], {
      [PC]: { folder: '/home/u/shop', seenAt: 'x' },
    });
    const res = joinMultiRepoProjects({
      projects: [project('hash-x', 'x')],
      boxes: [box('b', 'hash-x')],
      records: [shop],
      boxKeys: new Map([['b', { machineId: PC, folder: '/home/u/shop' }]]),
      thisMachineId: HUB,
      localFolders: new Map([['hash-x', '/srv/x']]),
    });
    expect(res.projects.map((p) => p.id)).toEqual(['hash-x', shop.id]);
  });
});
