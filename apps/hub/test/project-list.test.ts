import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { PROJECTS_DIR, STATE_DIR, hashProjectPath, registerProject } from '@agentbox/config';
import type { BoxRecord } from '@agentbox/core';
import type { ListedBox } from '@agentbox/sandbox-docker';
import { localFolderOf, registrationOfRecord } from '../app/(boxes)/lib/box-view';
import { registrationProjectKey } from '../app/(projects)/lib/project-key';
import { listProjects } from '../app/(projects)/lib/project-list';

const rec = (over: Partial<BoxRecord>): BoxRecord =>
  ({
    id: 'b1',
    name: 'fox',
    workspacePath: '/workspace',
    createdAt: '2026-01-01T00:00:00.000Z',
    ...over,
  }) as BoxRecord;
const cloud = { backend: 'e2b', sandboxId: 'sb' } as BoxRecord['cloud'];

describe('localFolderOf', () => {
  it('is nothing for an adopted box with no checkout, or a worker clone', () => {
    expect(localFolderOf(rec({ cloud }))).toBeUndefined();
    expect(
      localFolderOf(rec({ cloud, projectRoot: '/tmp/agentbox-hub-worker-1' })),
    ).toBeUndefined();
  });

  it('is the recorded folder otherwise, even one called /workspace', () => {
    expect(localFolderOf(rec({ cloud, projectRoot: '/workspace' }))).toBe('/workspace');
    expect(localFolderOf(rec({ workspacePath: '/workspace' }))).toBe('/workspace');
    expect(localFolderOf(rec({ projectRoot: '/u/app' }))).toBe('/u/app');
  });
});

it('groups an unregistered adopted box by the repo on its record', () => {
  const reg = registrationOfRecord(
    rec({ cloud, provider: 'e2b', originUrl: 'git@github.com:o/r.git' }),
  );
  expect(registrationProjectKey(reg)).toEqual(
    registrationProjectKey({ name: 'other', originUrl: 'https://github.com/o/r' }),
  );
});

describe('listProjects', () => {
  it('lists a registered folder, and never the lab folder', async () => {
    expect(PROJECTS_DIR.startsWith(STATE_DIR)).toBe(true);
    const app = mkdtempSync(path.join(tmpdir(), 'project-list-'));
    const lab = path.join(STATE_DIR, 'hub', 'bench-lab', 'project');
    mkdirSync(lab, { recursive: true });
    await registerProject(app);
    await registerProject(lab);
    const labBox = rec({ projectRoot: lab, workspacePath: lab }) as ListedBox;
    const { projects, folders } = await listProjects([labBox]);
    expect(projects.map((p) => p.id)).toEqual([hashProjectPath(app)]);
    expect(folders.get(hashProjectPath(app))).toBe(app);
  });
});
