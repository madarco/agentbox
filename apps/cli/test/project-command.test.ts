import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { linkedProjectFor } from '../src/commands/project.js';
import type { HubApiProject } from '../src/control-plane/hub-api-client.js';
import { scanContainerFolder } from '../src/lib/container-folder.js';

const ME = 'aaaaaaaa-0000-4000-8000-000000000001';

describe('linkedProjectFor', () => {
  const projects: HubApiProject[] = [
    { id: 'hash', name: 'api' },
    {
      id: 'mr-1',
      name: 'shop',
      kind: 'multi-repo',
      hosts: { [ME]: { folder: '/home/u/shop', seenAt: 'x' } },
    },
    {
      id: 'mr-2',
      name: 'inner',
      kind: 'multi-repo',
      hosts: { [ME]: { folder: '/home/u/shop/inner', seenAt: 'x' } },
    },
    {
      id: 'mr-3',
      name: 'elsewhere',
      kind: 'multi-repo',
      hosts: { other: { folder: '/home/u/x', seenAt: 'x' } },
    },
  ];

  it('finds the project linked to the cwd on this machine, longest folder first', () => {
    expect(linkedProjectFor(projects, '/home/u/shop', ME)?.id).toBe('mr-1');
    expect(linkedProjectFor(projects, '/home/u/shop/api/src', ME)?.id).toBe('mr-1');
    expect(linkedProjectFor(projects, '/home/u/shop/inner/web', ME)?.id).toBe('mr-2');
    expect(linkedProjectFor(projects, '/home/u/shopping', ME)).toBeNull();
    expect(linkedProjectFor(projects, '/home/u/x', ME)).toBeNull();
  });
});

describe('scanContainerFolder', () => {
  async function clone(dir: string, origin?: string) {
    await mkdir(dir, { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: dir });
    if (origin) execFileSync('git', ['remote', 'add', 'origin', origin], { cwd: dir });
  }

  it("reads the clones' origins, and leaves out a clone with none", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'shop-')));
    await clone(join(root, 'api'), 'https://github.com/acme/api.git');
    await clone(join(root, 'web'), 'https://github.com/acme/web.git');
    await clone(join(root, 'scratch'));
    // A workspace scan does not take clones alone; `project link` does.
    expect(await scanContainerFolder(root)).toBeNull();
    const scan = await scanContainerFolder(root, { explicit: true });
    expect(scan?.folder).toBe(root);
    expect(scan?.repos).toEqual([
      { url: 'https://github.com/acme/api.git', path: 'api' },
      { url: 'https://github.com/acme/web.git', path: 'web' },
    ]);
    expect(scan?.skipped).toEqual(['scratch (no origin remote)']);
  });

  it('prefers the repos: its agentbox.yaml lists, and refuses a plain repo', async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'shop-')));
    await writeFile(
      join(root, 'agentbox.yaml'),
      'repos:\n  - url: git@github.com:acme/api.git\n    primary: true\n  - url: git@github.com:acme/web.git\n    path: site\n',
    );
    expect((await scanContainerFolder(root))?.repos).toEqual([
      { url: 'git@github.com:acme/api.git', primary: true },
      { url: 'git@github.com:acme/web.git', path: 'site' },
    ]);
    const repo = await realpath(await mkdtemp(join(tmpdir(), 'repo-')));
    await clone(repo, 'https://github.com/acme/api.git');
    expect(await scanContainerFolder(repo, { explicit: true })).toBeNull();
  });
});
