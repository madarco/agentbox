import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { homedir, hostname, tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { getMachineId, hashProjectPath, repoKey } from '@agentbox/config';
import { assertTempHome } from '../../../scripts/test-home.js';
import {
  addWorkspace,
  canonicalWorkspaceRoot,
  findWorkspaceContaining,
  listWorkspaces,
  readWorkspace,
  removeWorkspace,
  repoMatchKey,
  repoProjectKey,
  renameWorkspace,
  scanWorkspaceProjects,
  toWorkspaceView,
  upgradeWorkspaceRecord,
  containerClones,
  isContainerFolder,
  isLinkableFolder,
  workspaceDir,
  workspaceFile,
  workspaceForBox,
  workspaceProjectId,
  workspaceProjectIds,
  type WorkspaceProjectInput,
  type WorkspaceRecord,
} from '../src/workspaces/index.js';
import { addTask, readTasks } from '../src/workspaces/task-store.js';

/** Registering into the real project registry is not what these assert. */
const noRegister = { register: async () => {} };

const HERE = hostname();
/** Where this machine's folders are keyed: its machine id, not its hostname. */
const ME = { id: getMachineId(), label: HERE };

// The temp HOME is per FILE, so the registry carries over between tests here.
beforeEach(async () => {
  await rm(join(assertTempHome(), '.agentbox', 'workspaces'), { recursive: true, force: true });
});

async function makeTree(): Promise<string> {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'agentbox-ws-')));
  // A repo whose .git is a FILE (worktree/submodule shape).
  await mkdir(join(root, 'a'), { recursive: true });
  await writeFile(join(root, 'a', '.git'), 'gitdir: /elsewhere\n');
  // A repo with a .git directory.
  await mkdir(join(root, 'b', '.git'), { recursive: true });
  // A project identified by agentbox.yaml alone.
  await mkdir(join(root, 'c'), { recursive: true });
  await writeFile(join(root, 'c', 'agentbox.yaml'), 'services: {}\n');
  // Not projects.
  await mkdir(join(root, 'plain'), { recursive: true });
  await mkdir(join(root, '.hidden', '.git'), { recursive: true });
  await mkdir(join(root, 'node_modules', 'pkg', '.git'), { recursive: true });
  return root;
}

/** What a client posts for a folder: the scan it ran, with each project's origin. */
function scanOf(root: string, names: string[], repo = true): WorkspaceProjectInput[] {
  return names.map((n) => ({
    path: join(root, n),
    name: n,
    ...(repo ? { repoUrl: `git@github.com:acme/${n}.git` } : {}),
  }));
}

function add(
  root: string,
  projects: WorkspaceProjectInput[],
  over: { host?: string; name?: string; id?: string } = {},
): Promise<WorkspaceRecord> {
  return addWorkspace({ host: over.host ?? HERE, root, projects, ...over }, noRegister);
}

describe('container folders (multi-repo projects)', () => {
  it('only an agentbox.yaml with repos: or include: makes a container', async () => {
    const root = await makeTree();
    const clones = async (dir: string) => {
      await mkdir(join(dir, 'api', '.git'), { recursive: true });
      await mkdir(join(dir, 'web', '.git'), { recursive: true });
    };
    await clones(join(root, 'grouping'));
    await mkdir(join(root, 'listed'), { recursive: true });
    await writeFile(join(root, 'listed', 'agentbox.yaml'), 'repos:\n  - url: x\n');
    await clones(join(root, 'included'));
    await writeFile(join(root, 'included', 'agentbox.yaml'), 'include:\n  - api/agentbox.yaml\n');
    expect(await isContainerFolder(join(root, 'grouping'))).toBe(false);
    expect(await isContainerFolder(join(root, 'listed'))).toBe(true);
    expect(await isContainerFolder(join(root, 'included'))).toBe(true);
    expect(await isContainerFolder(join(root, 'b'))).toBe(false);
    // The explicit link takes any folder of two or more clones, never a repo or a worktree pair.
    expect(await isLinkableFolder(join(root, 'grouping'))).toBe(true);
    expect(await isLinkableFolder(join(root, 'b'))).toBe(false);
    await mkdir(join(root, 'wt', 'api', '.git'), { recursive: true });
    await mkdir(join(root, 'wt', 'api-wt'), { recursive: true });
    await writeFile(join(root, 'wt', 'api-wt', '.git'), 'gitdir: ../api/.git/worktrees/x\n');
    expect(await isLinkableFolder(join(root, 'wt'))).toBe(false);
    expect(await containerClones(join(root, 'grouping'))).toEqual([
      join(root, 'grouping', 'api'),
      join(root, 'grouping', 'web'),
    ]);
  });

  it('a subfolder of unrelated clones (~/Projects/AgentBox) is not a project', async () => {
    const root = await makeTree();
    await mkdir(join(root, 'grouping', 'api', '.git'), { recursive: true });
    await mkdir(join(root, 'grouping', 'web', '.git'), { recursive: true });
    const found = await scanWorkspaceProjects(root);
    expect(found).not.toContain(join(root, 'grouping'));
    expect(found).not.toContain(join(root, 'grouping', 'api'));
  });

  it('a subfolder whose agentbox.yaml lists repos: is one project, its clones are not listed', async () => {
    const root = await makeTree();
    await mkdir(join(root, 'shop', 'api', '.git'), { recursive: true });
    await writeFile(join(root, 'shop', 'agentbox.yaml'), 'repos:\n  - url: x\n');
    const found = await scanWorkspaceProjects(root);
    expect(found).toContain(join(root, 'shop'));
    expect(found).not.toContain(join(root, 'shop', 'api'));
  });

  it('a workspace root with a shared agentbox.yaml keeps its per-repo projects', async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'agentbox-ws-')));
    await mkdir(join(root, 'api', '.git'), { recursive: true });
    await mkdir(join(root, 'web', '.git'), { recursive: true });
    await writeFile(join(root, 'agentbox.yaml'), 'services: {}\n');
    expect(await scanWorkspaceProjects(root)).toEqual([root, join(root, 'api'), join(root, 'web')]);
    // A root of clones with no file at all: the clones.
    await rm(join(root, 'agentbox.yaml'));
    expect(await scanWorkspaceProjects(root)).toEqual([join(root, 'api'), join(root, 'web')]);
    // Only repos: makes the root itself the one project.
    await writeFile(join(root, 'agentbox.yaml'), 'repos:\n  - url: x\n');
    expect(await scanWorkspaceProjects(root)).toEqual([root]);
  });

  it('a linked container is listed under its project id, kept across a rescan', async () => {
    const root = await makeTree();
    const MR = 'mr-00000000000000aa';
    const ws = await add(root, [
      ...scanOf(root, ['a']),
      { path: join(root, 'shop'), name: 'shop', projectId: MR },
    ]);
    const shop = ws.projects.find((p) => p.name === 'shop');
    expect(shop).toEqual({ id: MR, name: 'shop', projectId: MR });
    expect(toWorkspaceView(ws, ME).projectIds).toContain(MR);
    const again = await add(root, [{ path: join(root, 'shop'), name: 'shop', projectId: MR }], {
      id: ws.id,
    });
    expect(again.projects.map((p) => p.id)).toContain(MR);
  });

  it("a second machine's workspace of the same container merges by its project id", async () => {
    const root = await makeTree();
    const MR = 'mr-00000000000000bb';
    const shop = { path: join(root, 'shop'), name: 'shop', projectId: MR };
    const mine = await add(root, [shop]);
    const theirs = await addWorkspace(
      {
        host: 'other-pc',
        machineId: '99999999-0000-4000-8000-000000000009',
        root: '/Users/x/ws',
        projects: [{ path: '/Users/x/ws/shop', name: 'shop', projectId: MR }],
      },
      noRegister,
    );
    expect(theirs.id).toBe(mine.id);
    expect(Object.keys(theirs.hosts)).toHaveLength(2);
  });

  it('workspaceForBox joins a multi-repo project by its id before the repo', () => {
    const a = {
      projects: [{ repoUrl: 'git@github.com:acme/api.git' }],
      hosts: {},
    };
    const b = { projects: [{ projectId: 'mr-1' }], hosts: {} };
    // By repo, the api box would land in a (which lists api alone).
    expect(workspaceForBox([a, b], { originUrl: 'git@github.com:acme/api.git' })).toBe(a);
    expect(
      workspaceForBox([a, b], { projectId: 'mr-1', originUrl: 'git@github.com:acme/api.git' }),
    ).toBe(b);
    // A project id no workspace lists falls through to the other keys.
    expect(
      workspaceForBox([a, b], { projectId: 'hash', originUrl: 'git@github.com:acme/api.git' }),
    ).toBe(a);
  });
});

describe('scanWorkspaceProjects', () => {
  it('finds depth-1 projects and skips dot-dirs, node_modules and plain folders', async () => {
    const root = await makeTree();
    expect(await scanWorkspaceProjects(root)).toEqual([
      join(root, 'a'),
      join(root, 'b'),
      join(root, 'c'),
    ]);
  });

  it('includes the root itself when the root is a project', async () => {
    const root = await makeTree();
    await mkdir(join(root, '.git'), { recursive: true });
    const found = await scanWorkspaceProjects(root);
    expect(found[0]).toBe(root);
    expect(found).toHaveLength(4);
  });
});

describe('repoKey (through the workspace layer)', () => {
  it('collapses ssh, https and .git spellings of one repo to a single key', () => {
    const key = 'github.com/acme/app';
    for (const url of [
      'git@github.com:acme/app.git',
      'git@github.com:acme/app',
      'https://github.com/acme/app',
      'https://github.com/acme/app.git',
      'https://github.com/acme/app/',
      'ssh://git@github.com/acme/app.git',
      'ssh://git@github.com:22/acme/app',
      'https://user:token@github.com/acme/APP.git',
    ]) {
      expect(repoKey(url), url).toBe(key);
    }
  });

  it('keeps different repos apart, and answers undefined for nothing usable', () => {
    expect(repoKey('git@github.com:acme/other.git')).toBe('github.com/acme/other');
    expect(repoKey('git@gitlab.com:acme/app.git')).toBe('gitlab.com/acme/app');
    expect(repoKey('')).toBeUndefined();
    expect(repoKey(undefined)).toBeUndefined();
  });

  it('keeps a local-path project id as it was before repoKey', () => {
    // Workspace records (and their tasks) already name such projects by the
    // hash of the lowercased path; the id must not move.
    expect(repoProjectKey('/srv/Repos/app.git')).toBe(hashProjectPath('/srv/repos/app'));
  });

  it('keys project ids exactly as the pre-repoKey normaliser did', () => {
    // These shapes are where repoKey spells a remote differently; a project id
    // that moved would orphan every task filed under it.
    for (const [url, old] of [
      ['user@server:/srv/git/repo.git', 'server//srv/git/repo'],
      ['https://example.com/o/re%20po.git', 'example.com/o/re%20po'],
      ['https://github.com/acme/App.GIT', 'github.com/acme/app.git'],
      ['https://host:/o/r', 'host:/o/r'],
      ['git@github.com:Acme/App.git', 'github.com/acme/app'],
    ] as const) {
      expect(repoMatchKey(url), url).toBe(old);
      expect(repoProjectKey(url), url).toBe(hashProjectPath(old));
    }
  });

  it('still joins a box to a workspace by a local-path remote', () => {
    const ws = {
      projects: [{ repoUrl: '/srv/git/App.git' }],
      hosts: {},
    };
    expect(workspaceForBox([ws], { originUrl: '/srv/git/app' })).toBe(ws);
  });
});

describe('addWorkspace', () => {
  it('keys projects by repo, records this host’s folders, and mints a random id', async () => {
    const root = await makeTree();
    const ws = await add(root, scanOf(root, ['a', 'b', 'c']));
    expect(ws.version).toBe(2);
    expect(ws.id).toMatch(/^[0-9a-f]{16}$/);
    // NOT a hash of the root: the same workspace is a different folder elsewhere.
    expect(ws.id).not.toBe(hashProjectPath(root));
    expect(ws.name).toBe(basename(root));
    expect(ws.projects.map((p) => p.id)).toEqual(
      ['a', 'b', 'c'].map((n) => hashProjectPath(`github.com/acme/${n}`)),
    );
    expect(ws.hosts[ME.id]?.root).toBe(root);
    expect(ws.hosts[ME.id]?.projectRoots[ws.projects[0]!.id]).toBe(join(root, 'a'));
    expect(ws.taskCounter).toBe(0);
  });

  it('re-keys a project whose origin is now sent alias-expanded, tasks included', async () => {
    const root = await makeTree();
    const aliased = [{ path: join(root, 'a'), repoUrl: 'git@github-second:acme/a.git' }];
    const before = await add(root, aliased);
    const oldId = before.projects[0]!.id;
    await addTask(before.id, { title: 'on the alias', projectId: oldId });
    await addTask(before.id, { title: 'unscoped' });
    const after = await add(root, [
      { path: join(root, 'a'), repoUrl: 'git@github.com:acme/a.git' },
    ]);
    const newId = repoProjectKey('git@github.com:acme/a.git')!;
    expect(after.id).toBe(before.id);
    expect(after.projects.map((p) => p.id)).toEqual([newId]);
    expect(after.hosts[ME.id]?.projectRoots).toEqual({ [newId]: join(root, 'a') });
    const tasks = await readTasks(before.id);
    expect(tasks.find((t) => t.title === 'on the alias')?.projectId).toBe(newId);
    expect(tasks.find((t) => t.title === 'unscoped')?.projectId).toBeUndefined();
  });

  it('leaves the tasks on an old id another machine still maps', async () => {
    const root = await makeTree();
    const aliased = [{ path: join(root, 'a'), repoUrl: 'git@github-second:acme/a.git' }];
    const before = await add(root, aliased);
    const oldId = before.projects[0]!.id;
    await addWorkspace(
      {
        host: 'other',
        machineId: '11111111-2222-4333-8444-555555555555',
        root: '/home/other/work',
        projects: [{ path: '/home/other/work/a', repoUrl: 'git@github-second:acme/a.git' }],
        id: before.id,
      },
      noRegister,
    );
    await addTask(before.id, { title: 'old', projectId: oldId });
    const after = await add(root, [
      { path: join(root, 'a'), repoUrl: 'git@github.com:acme/a.git' },
    ]);
    expect(after.projects.map((p) => p.id).sort()).toEqual(
      [oldId, repoProjectKey('git@github.com:acme/a.git')!].sort(),
    );
    expect((await readTasks(before.id))[0]?.projectId).toBe(oldId);
  });

  it('keys a project with no remote by host and folder', async () => {
    const root = await makeTree();
    const ws = await add(root, scanOf(root, ['a'], false));
    expect(ws.projects[0]!.id).toBe(workspaceProjectId(ME, join(root, 'a')));
    expect(ws.projects[0]!.repoUrl).toBeUndefined();
  });

  it('registers each project folder on this hub, and none from another host', async () => {
    const root = await makeTree();
    const mine: string[] = [];
    const register = { register: async (p: string) => void mine.push(p) };
    await addWorkspace(
      { host: HERE, root, projects: scanOf(root, ['a', 'b']) },
      { ...register, hostname: () => HERE },
    );
    expect(mine).toEqual([join(root, 'a'), join(root, 'b')]);
    mine.length = 0;
    await addWorkspace(
      { host: 'laptop', root: '/elsewhere', projects: [{ path: '/elsewhere/x' }] },
      { ...register, hostname: () => HERE },
    );
    expect(mine).toEqual([]);
  });

  it('is idempotent on (host, root): rescans, keeps createdAt, name and the counter', async () => {
    const root = await makeTree();
    const first = await add(root, scanOf(root, ['a', 'b', 'c']), { name: 'kept' });
    const again = await add(root, scanOf(root, ['a', 'b', 'c', 'd']));
    expect(again.id).toBe(first.id);
    expect(again.name).toBe('kept');
    expect(again.createdAt).toBe(first.createdAt);
    expect(again.projects).toHaveLength(4);
    expect(await listWorkspaces()).toHaveLength(1);
  });

  it('merges a second machine holding the same repos into one record', async () => {
    const root = await makeTree();
    const mine = await add(root, scanOf(root, ['a', 'b']));
    const theirs = await addWorkspace(
      {
        host: 'laptop',
        // Their clone lives somewhere else, and only the https spelling is known there.
        root: '/home/dev/work',
        projects: [{ path: '/home/dev/work/a', repoUrl: 'https://github.com/acme/a' }],
      },
      noRegister,
    );
    expect(theirs.id).toBe(mine.id);
    expect(theirs.hosts[ME.id]?.root).toBe(root);
    expect(theirs.hosts['laptop']?.root).toBe('/home/dev/work');
    // `b` is only on this machine, and a scan from another host does not drop it.
    expect(theirs.projects).toHaveLength(2);
    expect(await listWorkspaces()).toHaveLength(1);
  });

  it('never hijacks a workspace that already has a folder on this machine', async () => {
    const one = await makeTree();
    const two = await makeTree();
    // Two working copies of the same repos, side by side on one machine.
    const first = await add(one, scanOf(one, ['a']));
    const second = await add(two, scanOf(two, ['a']));
    expect(second.id).not.toBe(first.id);
    expect((await readWorkspace(first.id))?.hosts[ME.id]?.root).toBe(one);
    expect(await listWorkspaces()).toHaveLength(2);
  });

  it('targets the record an id names, whatever its folder', async () => {
    const root = await makeTree();
    const first = await add(root, scanOf(root, ['a']));
    const elsewhere = await makeTree();
    const moved = await add(elsewhere, [], { id: first.id });
    expect(moved.id).toBe(first.id);
    expect(moved.hosts[ME.id]?.root).toBe(elsewhere);
  });

  it('keeps two unrelated folders apart', async () => {
    const one = await makeTree();
    const two = await makeTree();
    await add(one, scanOf(one, ['a'], false));
    await add(two, scanOf(two, ['a'], false));
    expect(await listWorkspaces()).toHaveLength(2);
  });

  it('refuses an id that names nothing instead of minting a new record', async () => {
    const root = await makeTree();
    await expect(add(root, scanOf(root, ['a']), { id: 'deadbeefdeadbeef' })).rejects.toThrow(
      /unknown workspace deadbeefdeadbeef/,
    );
    expect(await listWorkspaces()).toEqual([]);
  });

  it('mints ONE workspace when two adds for the same new folder interleave', async () => {
    const root = await makeTree();
    const projects = scanOf(root, ['a']);
    const [first, second] = await Promise.all([add(root, projects), add(root, projects)]);
    expect(second.id).toBe(first.id);
    expect(await listWorkspaces()).toHaveLength(1);
  });
});

describe('workspace registry', () => {
  it('renames, reads back and removes', async () => {
    const root = await makeTree();
    const ws = await add(root, scanOf(root, ['a']));
    expect((await renameWorkspace(ws.id, 'storefront'))?.name).toBe('storefront');
    expect((await readWorkspace(ws.id))?.name).toBe('storefront');
    expect(await removeWorkspace(ws.id)).toBe(true);
    expect(await readWorkspace(ws.id)).toBeNull();
    expect(await removeWorkspace(ws.id)).toBe(false);
  });

  it('skips a malformed record instead of throwing', async () => {
    const root = await makeTree();
    const good = await add(root, scanOf(root, ['a']));
    const junkDir = join(homedir(), '.agentbox', 'workspaces', '0123456789abcdef-junk');
    await mkdir(junkDir, { recursive: true });
    await writeFile(join(junkDir, 'workspace.json'), '{ not json');
    const all = await listWorkspaces();
    expect(all.map((w) => w.id)).toEqual([good.id]);
  });

  it('the API view drops the counter and answers for the reading host', async () => {
    const root = await makeTree();
    const ws = await add(root, scanOf(root, ['a']));
    const view = toWorkspaceView(ws, ME);
    expect(view).not.toHaveProperty('taskCounter');
    expect(view.root).toBe(root);
    // A box and the project registry key by folder, so both ids answer.
    expect(view.projectIds).toContain(ws.projects[0]!.id);
    expect(view.projectIds).toContain(hashProjectPath(join(root, 'a')));
    // Read from a machine with no checkout: no root, and no path-hash ids.
    const elsewhere = toWorkspaceView(ws, 'vps');
    expect(elsewhere.root).toBeUndefined();
    expect(elsewhere.projectIds).toEqual([ws.projects[0]!.id]);
  });
});

describe('the v1 upgrade', () => {
  const v1 = {
    id: '0123456789abcdef',
    name: 'work',
    root: '/home/dev/work',
    projectIds: [hashProjectPath('/home/dev/work/app'), hashProjectPath('/home/dev/work/api')],
    taskCounter: 7,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-02-01T00:00:00.000Z',
  };
  const registry = [
    {
      hash: hashProjectPath('/home/dev/work/app'),
      originalPath: '/home/dev/work/app',
      originUrl: 'git@github.com:acme/app.git',
    },
    { hash: hashProjectPath('/home/dev/work/api'), originalPath: '/home/dev/work/api' },
  ];

  it('keeps the id and the counter, and maps the folders under this host', () => {
    const up = upgradeWorkspaceRecord(v1, 'pc', registry);
    expect(up.version).toBe(2);
    // The id is what tasks, managers and the timeline are stored under.
    expect(up.id).toBe(v1.id);
    expect(up.taskCounter).toBe(7);
    expect(up.createdAt).toBe(v1.createdAt);
    expect(up.hosts['pc']?.root).toBe('/home/dev/work');
    expect(up.projects.map((p) => p.repoUrl)).toEqual(['git@github.com:acme/app.git', undefined]);
    expect(up.projects[0]!.id).toBe(hashProjectPath('github.com/acme/app'));
    // No remote: keyed by host and folder.
    expect(up.projects[1]!.id).toBe(workspaceProjectId('pc', '/home/dev/work/api'));
    expect(up.hosts['pc']?.projectRoots[up.projects[0]!.id]).toBe('/home/dev/work/app');
  });

  it('keeps a project the registry no longer knows, with no folder or repo', () => {
    // A path hash cannot be inverted, but the upgrade is PERSISTED: dropping the
    // project here would shrink the record for good.
    const up = upgradeWorkspaceRecord(v1, 'pc', [registry[0]!]);
    expect(up.projects).toHaveLength(2);
    const orphan = up.projects[1]!;
    expect(orphan.id).toBe(v1.projectIds[1]);
    expect(orphan.repoUrl).toBeUndefined();
    expect(up.hosts['pc']?.projectRoots[orphan.id]).toBeUndefined();
  });

  it('reads a version-less record off disk as v2', async () => {
    const root = await canonicalWorkspaceRoot(join(homedir(), 'legacy'));
    const dir = workspaceDir(v1.id, root);
    await mkdir(dir, { recursive: true });
    await writeFile(workspaceFile(dir), JSON.stringify({ ...v1, root }));
    const read = await readWorkspace(v1.id);
    expect(read?.version).toBe(2);
    expect(read?.hosts[ME.id]?.root).toBe(root);
    expect((await listWorkspaces()).map((w) => w.id)).toEqual([v1.id]);
  });

  it('writes the upgrade back on the first read, so it is derived once', async () => {
    const root = await canonicalWorkspaceRoot(join(homedir(), 'legacy'));
    const dir = workspaceDir(v1.id, root);
    await mkdir(dir, { recursive: true });
    await writeFile(workspaceFile(dir), JSON.stringify({ ...v1, root }));
    await readWorkspace(v1.id);
    const stored = JSON.parse(await readFile(workspaceFile(dir), 'utf8')) as {
      version?: number;
      taskCounter?: number;
      projects?: unknown[];
    };
    expect(stored.version).toBe(2);
    expect(stored.taskCounter).toBe(7);
    // Both projects survive the write, registry or no registry.
    expect(stored.projects).toHaveLength(2);
  });
});

describe('repoProjectKey', () => {
  it('is the id a workspace gives that repo, whatever the spelling', async () => {
    const root = await makeTree();
    const ws = await add(root, scanOf(root, ['a']));
    const key = repoProjectKey('https://github.com/acme/a.git');
    expect(key).toBe(ws.projects[0]!.id);
    // The id a box registration keys its project card by is the SAME hash, so it
    // is contained in the workspace's project ids and every join through it hits.
    expect(workspaceProjectIds(ws, 'vps')).toContain(key);
  });

  it('is undefined for a url with no repo in it', () => {
    expect(repoProjectKey('')).toBeUndefined();
  });
});

describe('findWorkspaceContaining', () => {
  const on = (host: string, root: string): WorkspaceRecord['hosts'] => ({
    [host]: { root, projectRoots: {}, seenAt: '' },
  });
  const records = [
    { hosts: on('pc', '/a/foo') },
    { hosts: on('pc', '/a/foo/inner') },
    { hosts: on('pc', '/a/foobar') },
    { hosts: on('vps', '/a/remote') },
  ];

  it('matches the workspace root itself', () => {
    expect(findWorkspaceContaining(records, '/a/foo', 'pc')?.hosts['pc']?.root).toBe('/a/foo');
  });

  it('prefers the longest (most specific) root', () => {
    expect(findWorkspaceContaining(records, '/a/foo/inner/pkg', 'pc')?.hosts['pc']?.root).toBe(
      '/a/foo/inner',
    );
  });

  it('respects path-segment boundaries', () => {
    expect(findWorkspaceContaining(records, '/a/foobar/x', 'pc')?.hosts['pc']?.root).toBe(
      '/a/foobar',
    );
  });

  it('only matches roots on the host asked for', () => {
    expect(findWorkspaceContaining(records, '/a/remote/x', 'pc')).toBeNull();
    expect(findWorkspaceContaining(records, '/a/remote/x', 'vps')?.hosts['vps']?.root).toBe(
      '/a/remote',
    );
  });

  it('returns null when nothing contains the path', () => {
    expect(findWorkspaceContaining(records, '/b/other', 'pc')).toBeNull();
  });
});

describe('workspaceForBox', () => {
  const ws = {
    id: 'w1',
    projects: [{ repoUrl: 'git@github.com:acme/app.git' }],
    hosts: { pc: { root: '/home/dev/work', projectRoots: {}, seenAt: '' } },
  };
  const other = {
    id: 'w2',
    projects: [{ repoUrl: 'https://github.com/acme/other' }],
    hosts: { pc: { root: '/home/dev/other', projectRoots: {}, seenAt: '' } },
  };
  const records = [ws, other];

  it('matches a host checkout by folder', () => {
    expect(workspaceForBox(records, { host: 'pc', projectRoot: '/home/dev/work/app' })?.id).toBe(
      'w1',
    );
  });

  it('matches by repo whatever the spelling, as the fallback', () => {
    expect(workspaceForBox(records, { originUrl: 'https://github.com/acme/app' })?.id).toBe('w1');
    expect(workspaceForBox(records, { originUrl: 'git@github.com:acme/other.git' })?.id).toBe('w2');
  });

  it('prefers the folder: a repo two workspaces list would pick one by luck', () => {
    // The same repo registered on its own AND inside a parent workspace.
    const parent = {
      id: 'parent',
      projects: [{ repoUrl: 'git@github.com:acme/app.git' }],
      hosts: { pc: { root: '/home/dev', projectRoots: {}, seenAt: '' } },
    };
    const own = {
      id: 'own',
      projects: [{ repoUrl: 'git@github.com:acme/app.git' }],
      hosts: { pc: { root: '/home/dev/work/app', projectRoots: {}, seenAt: '' } },
    };
    const both = [parent, own];
    expect(
      workspaceForBox(both, {
        originUrl: 'git@github.com:acme/app.git',
        host: 'pc',
        projectRoot: '/home/dev/work/app',
      })?.id,
    ).toBe('own');
    // With no folder of its own, the repo still finds a workspace.
    expect(
      workspaceForBox(both, { originUrl: 'git@github.com:acme/app.git', projectRoot: '/workspace' })
        ?.id,
    ).toBe('parent');
  });

  it("matches a cloud box whose folder is the box's own /workspace", () => {
    expect(
      workspaceForBox(records, {
        originUrl: 'git@github.com:acme/app.git',
        host: 'box',
        projectRoot: '/workspace',
      })?.id,
    ).toBe('w1');
  });

  it("matches a control box's throwaway clone by its repo", () => {
    expect(
      workspaceForBox(records, {
        originUrl: 'git@github.com:acme/app.git',
        host: 'vps',
        projectRoot: '/tmp/agentbox-hub-worker-abc123/app',
      })?.id,
    ).toBe('w1');
  });

  it('matches one workspace from either machine that has it', () => {
    const shared = [
      {
        id: 'w3',
        projects: [{ repoUrl: 'git@github.com:acme/app.git' }],
        hosts: {
          pc: { root: '/home/dev/work', projectRoots: {}, seenAt: '' },
          vps: { root: '/opt/work', projectRoots: {}, seenAt: '' },
        },
      },
    ];
    expect(workspaceForBox(shared, { host: 'pc', projectRoot: '/home/dev/work/x' })?.id).toBe('w3');
    expect(workspaceForBox(shared, { host: 'vps', projectRoot: '/opt/work/x' })?.id).toBe('w3');
  });

  it('answers null when neither key matches', () => {
    expect(workspaceForBox(records, { originUrl: 'git@github.com:acme/nope.git' })).toBeNull();
    expect(workspaceForBox(records, { host: 'pc', projectRoot: '/somewhere/else' })).toBeNull();
    expect(workspaceForBox(records, {})).toBeNull();
  });
});

describe('canonicalWorkspaceRoot', () => {
  it('strips a trailing slash', async () => {
    const root = await makeTree();
    expect(await canonicalWorkspaceRoot(`${root}/`)).toBe(root);
  });
});
