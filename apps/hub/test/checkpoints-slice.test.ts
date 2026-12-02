import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// The cloud checkpoint store lives under $HOME (read at module load), so the
// modules are imported after HOME points at a scratch dir.
const home = mkdtempSync(path.join(tmpdir(), 'ckpt-slice-'));
const origHome = process.env.HOME;
process.env.HOME = home;
process.env.AGENTBOX_HUB_CHECKPOINT_REPOS_FILE = path.join(home, 'checkpoint-repos.json');

type Slice = typeof import('../app/(projects)/lib/checkpoints');
type Cloud = typeof import('@agentbox/sandbox-cloud');
let slice: Slice;
let cloud: Cloud;
let normalizeConfig: (raw: string) => string | null;
let normalizeContract: (raw: string) => string | null;

beforeAll(async () => {
  vi.resetModules();
  slice = await import('../app/(projects)/lib/checkpoints');
  cloud = await import('@agentbox/sandbox-cloud');
  normalizeConfig = (await import('@agentbox/config')).normalizeProjectSubdir;
  normalizeContract = (await import('@agentbox/hub-api')).normalizeProjectSubdirLocal;
});
afterAll(() => {
  process.env.HOME = origHome;
  delete process.env.AGENTBOX_HUB_CHECKPOINT_REPOS_FILE;
  rmSync(home, { recursive: true, force: true });
});
beforeEach(() => {
  rmSync(path.join(home, '.agentbox'), { recursive: true, force: true });
  rmSync(path.join(home, 'checkpoint-repos.json'), { force: true });
});

async function capture(scope: string, backend: string, name: string, sourceBoxId = 'b1') {
  return cloud.writeCloudCheckpointManifest(scope, backend, name, {
    snapshotName: cloud.cloudSnapshotName(scope, name),
    sourceBoxId,
    sourceBoxName: 'widgets-1',
  });
}

describe('repo checkpoint scope', () => {
  it('is one key for every spelling of one repo', () => {
    const https = slice.repoCheckpointScope('https://github.com/acme/widgets');
    expect(https).toMatch(/^repo:[0-9a-f]{16}\/widgets$/);
    for (const url of [
      'https://github.com/acme/widgets.git',
      'git@github.com:acme/widgets.git',
      'ssh://git@github.com:22/acme/widgets/',
      'https://user@GitHub.com/Acme/Widgets',
    ]) {
      expect(slice.repoCheckpointScope(url)).toBe(https);
    }
  });

  it('never collides across hosts, owners or subfolders', () => {
    const scopes = new Set([
      slice.repoCheckpointScope('https://github.com/acme/widgets'),
      slice.repoCheckpointScope('https://gitlab.com/acme/widgets'),
      slice.repoCheckpointScope('https://github.com/other/widgets'),
      slice.repoCheckpointScope('https://github.com/acme/widgets', 'packages/api'),
      slice.repoCheckpointScope('https://github.com/acme/widgets', 'packages/web'),
    ]);
    expect(scopes.size).toBe(5);
    expect(slice.repoCheckpointScope('https://github.com/acme/widgets', 'packages/api')).toMatch(
      /\/widgets\/packages\/api$/,
    );
    // The repo root spelled as a subfolder is the repo root.
    expect(slice.repoCheckpointScope('https://github.com/acme/widgets', '')).toBe(
      slice.repoCheckpointScope('https://github.com/acme/widgets'),
    );
  });

  it('has no scope without a repo identity, and refuses a traversal', () => {
    expect(slice.repoCheckpointScope(undefined)).toBeUndefined();
    expect(slice.repoCheckpointScope('')).toBeUndefined();
    expect(() => slice.repoCheckpointScope('https://github.com/acme/widgets', '../x')).toThrow();
  });

  it('keeps the provider snapshot name inside the path-key bound', () => {
    const scope = slice.repoCheckpointScope(
      'https://github.com/acme/a-very-long-repository-name-that-keeps-going-on',
      'packages/some/deeply/nested/project-folder-name',
    )!;
    const name = cloud.cloudSnapshotName(scope, 'setup');
    const pathName = cloud.cloudSnapshotName(
      '/home/u/a-very-long-repository-name-that-keeps-going-on',
      'setup',
    );
    expect(name.length).toBeLessThanOrEqual(
      'agentbox-ckpt-'.length + 16 + 1 + 32 + 1 + 'setup'.length,
    );
    expect(name).toMatch(/^agentbox-ckpt-[0-9a-f]{16}_[a-z0-9_]{1,32}-setup$/);
    expect(name).not.toBe(pathName);
  });

  it('normalizes a subfolder the same in the hub route and in config', () => {
    for (const raw of ['', 'a', 'a/b/', '/a', 'a//b', 'a/./b', '../a', 'a\\b', 'x'.repeat(600)]) {
      expect(normalizeContract(raw)).toBe(normalizeConfig(raw));
    }
  });
});

describe('boxCheckpointScope', () => {
  it('keeps the path key for every box not built by a worker', () => {
    expect(
      slice.boxCheckpointScope({
        projectRoot: '/home/u/widgets',
        originUrl: 'https://github.com/acme/widgets',
      }),
    ).toBe('/home/u/widgets');
    expect(slice.boxCheckpointScope({})).toBeUndefined();
  });

  it('prefers the recorded scope, else derives one for an older worker box', () => {
    const repo = slice.repoCheckpointScope('https://github.com/acme/widgets')!;
    expect(
      slice.boxCheckpointScope({
        projectRoot: '/tmp/agentbox-hub-worker-1',
        checkpointScope: 'repo:recorded',
      }),
    ).toBe('repo:recorded');
    expect(
      slice.boxCheckpointScope({
        projectRoot: '/tmp/agentbox-hub-worker-1',
        originUrl: 'https://github.com/acme/widgets.git',
      }),
    ).toBe(repo);
    // A worker box with no registered origin has nothing better than its path.
    expect(slice.boxCheckpointScope({ projectRoot: '/tmp/agentbox-hub-worker-1' })).toBe(
      '/tmp/agentbox-hub-worker-1',
    );
  });
});

describe('resolveWorkerCheckpoint', () => {
  const info = () => slice.repoScopeInfo('https://github.com/acme/widgets', 'packages/api')!;

  it('uses a requested checkpoint the repo has', async () => {
    await capture(info().scope, 'daytona', 'warm');
    const r = await slice.resolveWorkerCheckpoint({
      info: info(),
      provider: 'daytona',
      snapshot: 'warm',
      snapshotSource: 'flag',
    });
    expect(r).toMatchObject({ ok: true, ref: 'warm', required: true, warnings: [] });
  });

  it('fails an explicit ref it does not have, naming the repo and what exists', async () => {
    await capture(info().scope, 'daytona', 'setup');
    await capture(info().scope, 'daytona', 'deps');
    const r = await slice.resolveWorkerCheckpoint({
      info: info(),
      provider: 'daytona',
      snapshot: 'warm',
      snapshotSource: 'flag',
    });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.error).toContain("'warm'");
    expect(r.error).toContain('github.com/acme/widgets (packages/api)');
    // Listed by capture time; two captures in the same millisecond have no order.
    expect(r.error).toMatch(/available: (setup, deps|deps, setup)\b/);
  });

  it('falls back to the base with a warning for a missing default (and an older client)', async () => {
    for (const snapshotSource of ['default', undefined] as const) {
      const r = await slice.resolveWorkerCheckpoint({
        info: info(),
        provider: 'vercel',
        snapshot: 'gone',
        ...(snapshotSource ? { snapshotSource } : {}),
      });
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(r.ref).toBeUndefined();
      expect(r.required).toBe(false);
      expect(r.warnings[0]).toContain("default checkpoint 'gone' not found for vercel");
    }
  });

  it("uses the hub's repo default when nothing is requested, and warns when it is gone", async () => {
    await capture(info().scope, 'e2b', 'base-plus');
    await slice.setHubRepoDefault(info(), 'e2b', 'base-plus');
    const r = await slice.resolveWorkerCheckpoint({ info: info(), provider: 'e2b' });
    expect(r).toMatchObject({ ok: true, ref: 'base-plus', required: false, source: 'hub-default' });
    // Another provider's default does not leak.
    expect(
      await slice.resolveWorkerCheckpoint({ info: info(), provider: 'daytona' }),
    ).toMatchObject({ ok: true, warnings: [] });
    await slice.setHubRepoDefault(info(), 'e2b', 'removed-since');
    const gone = await slice.resolveWorkerCheckpoint({ info: info(), provider: 'e2b' });
    expect(gone.ok && gone.ref).toBeFalsy();
    expect(gone.ok && gone.warnings[0]).toContain("the hub's default checkpoint 'removed-since'");
  });

  it("falls through a missing PC default to the hub's repo default, saying so", async () => {
    await capture(info().scope, 'hetzner', 'hub-warm');
    await slice.setHubRepoDefault(info(), 'hetzner', 'hub-warm');
    const r = await slice.resolveWorkerCheckpoint({
      info: info(),
      provider: 'hetzner',
      snapshot: 'docker-only',
      snapshotSource: 'default',
    });
    expect(r).toMatchObject({ ok: true, ref: 'hub-warm', source: 'hub-default' });
    expect(r.ok && r.warnings[0]).toContain("default checkpoint 'docker-only' not found");
    expect(r.ok && r.warnings[0]).toContain("using the hub's default 'hub-warm'");
  });

  it('refuses a ref that is a path, before looking anything up', async () => {
    const r = await slice.resolveWorkerCheckpoint({
      info: info(),
      provider: 'daytona',
      snapshot: '../0123456789abcdef-other/warm',
      snapshotSource: 'default',
    });
    expect(r).toEqual({
      ok: false,
      error: 'not a checkpoint name: ../0123456789abcdef-other/warm',
    });
  });

  it('never sees another folder of the same repo', async () => {
    const web = slice.repoScopeInfo('https://github.com/acme/widgets', 'packages/web')!;
    await capture(web.scope, 'daytona', 'warm');
    const r = await slice.resolveWorkerCheckpoint({
      info: info(),
      provider: 'daytona',
      snapshot: 'warm',
      snapshotSource: 'flag',
    });
    expect(r.ok).toBe(false);
  });
});

describe('hub repo defaults', () => {
  it('set, replace, clear, and clear-on-remove by name', async () => {
    const i = slice.repoScopeInfo('git@github.com:acme/widgets.git')!;
    expect(await slice.setHubRepoDefault(i, 'daytona', 'a')).toEqual({});
    expect(await slice.setHubRepoDefault(i, 'daytona', 'b')).toEqual({ previous: 'a' });
    await slice.setHubRepoDefault(i, 'vercel', 'b');
    expect(await slice.clearHubDefaultsFor(i.scope, 'b', ['daytona'])).toEqual(['daytona']);
    expect(await slice.hubRepoDefault(i.scope, 'daytona')).toBeUndefined();
    expect(await slice.hubRepoDefault(i.scope, 'vercel')).toBe('b');
    expect(await slice.setHubRepoDefault(i, 'vercel', null)).toEqual({ previous: 'b' });
    expect(await slice.hubRepoDefault(i.scope, 'vercel')).toBeUndefined();
    const file = JSON.parse(readFileSync(slice.checkpointReposFile(), 'utf8')) as {
      scopes: Record<string, { repo: string }>;
    };
    expect(file.scopes[i.scope]?.repo).toBe('github.com/acme/widgets');
  });
});

describe('adoptWorkerCheckpoints', () => {
  const clone = '/tmp/agentbox-hub-worker-0f3c';
  const origin = 'https://github.com/acme/widgets.git';

  it('moves a path-keyed manifest of a registered worker box under its repo, keeping the snapshot', async () => {
    const old = await capture(clone, 'hetzner', 'setup', 'box-1');
    const findBox = (id: string) =>
      Promise.resolve(id === 'box-1' ? { id, projectRoot: clone, originUrl: origin } : null);
    expect(await slice.adoptWorkerCheckpoints({ findBox, backends: ['hetzner'] })).toBe(1);
    expect(existsSync(old.dir)).toBe(false);
    const scope = slice.repoCheckpointScope(origin)!;
    const adopted = await cloud.resolveCloudCheckpoint(scope, 'hetzner', 'setup');
    expect(adopted?.manifest.snapshotName).toBe(old.manifest.snapshotName);
    // Idempotent.
    expect(await slice.adoptWorkerCheckpoints({ findBox, backends: ['hetzner'] })).toBe(0);
    // And now labelled.
    const bySeg = await slice.repoScopesBySegment();
    expect(bySeg.get(cloud.cloudCheckpointSegment(scope))?.repo).toBe('github.com/acme/widgets');
  });

  it('leaves a manifest whose box is gone, or not a worker box, where it is', async () => {
    const orphan = await capture(clone, 'hetzner', 'a', 'gone');
    const local = await capture('/home/u/widgets', 'hetzner', 'b', 'box-2');
    const findBox = (id: string) =>
      Promise.resolve(
        id === 'box-2' ? { id, projectRoot: '/home/u/widgets', originUrl: origin } : null,
      );
    expect(await slice.adoptWorkerCheckpoints({ findBox, backends: ['hetzner'] })).toBe(0);
    expect(existsSync(orphan.dir)).toBe(true);
    expect(existsSync(local.dir)).toBe(true);
  });

  it('also adopts a box built by the control-plane worker (agentbox-cp-worker-*)', async () => {
    const cp = '/tmp/agentbox-cp-worker-77aa';
    await capture(cp, 'vercel', 'cp1', 'box-9');
    const findBox = (id: string) => Promise.resolve({ id, projectRoot: cp, originUrl: origin });
    expect(await slice.adoptWorkerCheckpoints({ findBox, backends: ['vercel'] })).toBe(1);
  });

  it('reports a manifest it cannot move and carries on with the rest', async () => {
    const findBox = (id: string) => Promise.resolve({ id, projectRoot: clone, originUrl: origin });
    await capture(clone, 'e2b', 'a', 'box-1');
    await capture(clone, 'e2b', 'b', 'box-1');
    // A target dir holding something that is not a manifest: rename fails.
    const scope = slice.repoCheckpointScope(origin)!;
    const blocked = path.join(
      cloud.CLOUD_CHECKPOINTS_ROOT,
      'e2b',
      cloud.cloudCheckpointSegment(scope),
      'a',
    );
    mkdirSync(path.join(blocked, 'junk'), { recursive: true });
    const errors: string[] = [];
    expect(
      await slice.adoptWorkerCheckpoints({
        findBox,
        backends: ['e2b'],
        onError: (l) => errors.push(l),
      }),
    ).toBe(1);
    expect(errors).toHaveLength(1);
    expect(await cloud.resolveCloudCheckpoint(scope, 'e2b', 'b')).not.toBeNull();
  });

  it('drops a duplicate already adopted, and keeps both on a real name clash', async () => {
    const scope = slice.repoCheckpointScope(origin)!;
    const findBox = (id: string) => Promise.resolve({ id, projectRoot: clone, originUrl: origin });
    const src = await capture(clone, 'daytona', 'x', 'box-1');
    // Same snapshot already at the target (a crash between rename and cleanup).
    const tgt = path.join(
      cloud.CLOUD_CHECKPOINTS_ROOT,
      'daytona',
      cloud.cloudCheckpointSegment(scope),
      'x',
    );
    mkdirSync(tgt, { recursive: true });
    writeFileSync(
      path.join(tgt, 'manifest.json'),
      readFileSync(path.join(src.dir, 'manifest.json')),
    );
    expect(await slice.adoptWorkerCheckpoints({ findBox, backends: ['daytona'] })).toBe(1);
    expect(existsSync(src.dir)).toBe(false);
    // A different snapshot under the same name: nothing moves.
    const clash = await capture(clone, 'daytona', 'x', 'box-1');
    writeFileSync(
      path.join(clash.dir, 'manifest.json'),
      JSON.stringify({ ...clash.manifest, snapshotName: 'agentbox-ckpt-other' }),
    );
    expect(await slice.adoptWorkerCheckpoints({ findBox, backends: ['daytona'] })).toBe(0);
    expect(existsSync(clash.dir)).toBe(true);
  });
});

describe('origin credentials', () => {
  const secret = 'https://user:ghp_s3cret@github.com/acme/widgets.git';

  it('give the same scope with or without them', async () => {
    const { stripRepoUrlCredentials } = await import('@agentbox/config');
    expect(slice.repoCheckpointScope(secret, 'packages/api')).toBe(
      slice.repoCheckpointScope(stripRepoUrlCredentials(secret), 'packages/api'),
    );
  });

  it('never appear in an error', async () => {
    const ops = slice.createRepoCheckpoints(fakeDeps());
    const bad = 'https://user:ghp_s3cret@nohost';
    const rm = await ops.remove({ repo: bad }, 'warm');
    const def = await ops.setDefault({ repo: bad, provider: 'daytona', ref: 'warm' });
    const listed = await ops.list(bad, undefined).catch((e: Error) => e.message);
    for (const msg of [rm.ok ? '' : rm.error, def.ok ? '' : def.error, String(listed)]) {
      expect(msg).toContain('not a repo URL');
      expect(msg).not.toContain('ghp_s3cret');
      expect(msg).not.toContain('user:');
    }
  });
});

function fakeDeps(over: Partial<Parameters<Slice['createRepoCheckpoints']>[0]> = {}) {
  const removed: string[] = [];
  const deleted: string[] = [];
  return Object.assign(
    {
      listBoxes: () => Promise.resolve([]),
      backends: () => Promise.resolve(['daytona', 'vercel']),
      checkpointRemover: (backend: string) =>
        Promise.resolve(async (scope: string, ref: string) => {
          removed.push(`${backend}:${ref}`);
          await cloud.removeCloudCheckpointDir(scope, backend, ref);
        }),
      deleteSnapshot: (_b: string, name: string) => {
        deleted.push(name);
        return Promise.resolve();
      },
      projectHashes: () => Promise.resolve(['aaaaaaaaaaaaaaaa']),
      warn: () => {},
      removed,
      deleted,
    },
    over,
  );
}

describe('createRepoCheckpoints', () => {
  const url = 'git@github.com:acme/widgets.git';
  const info = () => slice.repoScopeInfo(url)!;

  it('lists, sets a default, and removes by repo (clearing that default)', async () => {
    await capture(info().scope, 'daytona', 'warm');
    const deps = fakeDeps();
    const ops = slice.createRepoCheckpoints(deps);
    expect(await ops.setDefault({ repo: url, provider: 'daytona', ref: 'warm' })).toMatchObject({
      ok: true,
      repo: 'github.com/acme/widgets',
    });
    const listed = await ops.list('https://github.com/acme/widgets', undefined);
    expect(listed.items).toEqual([expect.objectContaining({ name: 'warm', isDefault: true })]);
    expect(await ops.setDefault({ repo: url, provider: 'daytona', ref: 'nope' })).toMatchObject({
      ok: false,
    });
    expect(await ops.remove({ repo: url }, 'warm')).toEqual({
      ok: true,
      removed: ['daytona'],
      clearedKeys: [],
      warnedKeys: [],
      clearedHubDefaults: ['daytona'],
    });
    expect(deps.removed).toEqual(['daytona:warm']);
  });

  it('removes an unmatched segment only, deleting its snapshot', async () => {
    const orphan = await capture('/tmp/agentbox-hub-worker-gone', 'vercel', 'old', 'gone');
    const seg = cloud.cloudCheckpointSegment('/tmp/agentbox-hub-worker-gone');
    const deps = fakeDeps();
    const ops = slice.createRepoCheckpoints(deps);
    expect(await ops.remove({ segment: 'aaaaaaaaaaaaaaaa-proj' }, 'x')).toMatchObject({
      ok: false,
    });
    expect(await ops.remove({ segment: '../x' }, 'x')).toMatchObject({ ok: false });
    expect(await ops.remove({ segment: seg }, 'old')).toMatchObject({
      ok: true,
      removed: ['vercel'],
    });
    expect(deps.deleted).toEqual([orphan.manifest.snapshotName]);
    expect(existsSync(orphan.dir)).toBe(false);
  });

  it("captures a multi-repo project's box under the project, removed by segment", async () => {
    const info = slice.projectScopeInfo(
      { id: 'mr-00000000000000aa', name: 'shop', organizationId: 'org_a' },
      [{ url: 'git@github.com:acme/api.git', path: 'api' }],
    )!;
    const ops = slice.createRepoCheckpoints(fakeDeps());
    const box = { id: 'b9', checkpointScope: info.scope };
    await slice.rememberRepoScope(info);
    const got = await ops.captureWorkerBox(box, 'daytona', true, async (b) => {
      await capture(b.checkpointScope, 'daytona', 'proj-warm');
      return { ref: 'proj-warm' };
    });
    expect(got).toMatchObject({ ref: 'proj-warm', defaultStore: 'hub', repo: 'shop' });
    expect(await slice.hubRepoDefault(info.scope, 'daytona')).toBe('proj-warm');
    const seg = cloud.cloudCheckpointSegment(info.scope);
    // Another organization neither lists nor removes it.
    const ORG_B = { organizationId: 'org_b', teamId: null };
    const groupsForB = await ops.repoGroups(ORG_B);
    expect(groupsForB(seg, [])).toBe('hidden');
    expect(
      (await ops.repoGroups({ organizationId: 'org_a', teamId: null }))(seg, []),
    ).toMatchObject({
      label: 'shop',
    });
    expect(await ops.remove({ segment: seg }, 'proj-warm', undefined, ORG_B)).toEqual({
      ok: false,
      error: 'checkpoint not found: proj-warm',
    });
    expect(await slice.hubRepoDefault(info.scope, 'daytona')).toBe('proj-warm');
    expect(await ops.remove({ segment: seg }, 'proj-warm')).toMatchObject({
      ok: true,
      removed: ['daytona'],
      clearedHubDefaults: ['daytona'],
    });
    expect(await slice.hubRepoDefault(info.scope, 'daytona')).toBeUndefined();
  });

  it('captures a worker box under its repo and leaves any other box to the caller', async () => {
    const ops = slice.createRepoCheckpoints(fakeDeps());
    const seen: (string | undefined)[] = [];
    const create = (b: { checkpointScope: string }) => {
      seen.push(b.checkpointScope);
      return Promise.resolve({ ref: 'cap' });
    };
    expect(
      await ops.captureWorkerBox(
        { id: 'b', projectRoot: '/tmp/agentbox-hub-worker-9', originUrl: url },
        'daytona',
        true,
        create,
      ),
    ).toEqual({ ref: 'cap', defaultStore: 'hub', repo: 'github.com/acme/widgets' });
    expect(seen).toEqual([info().scope]);
    expect(await slice.hubRepoDefault(info().scope, 'daytona')).toBe('cap');
    expect(
      await ops.captureWorkerBox(
        { id: 'c', projectRoot: '/home/u/widgets' },
        'daytona',
        true,
        create,
      ),
    ).toBeUndefined();
  });
});

describe('capture scope of a several-repo box after its record is refreshed', () => {
  // A PC that shares the hub's HOME (`hub expose`) re-adopts the box over the
  // hub's own record. The refresh is rebuilt from the registration, which never
  // carries the scope: it must keep the one the box was created with, or the
  // capture falls back to the primary repo's scope (the box's projectRoot is a
  // worker clone) and the checkpoint is filed where no create from the project
  // or the set looks.
  const api = 'https://github.com/acme/api.git';
  const repos = [
    { url: api, path: 'api' },
    { url: 'https://github.com/acme/web.git', path: 'web' },
  ];

  async function captureAfterRefresh(scope: string): Promise<string[]> {
    const { registrationToBoxRecord } = await import('@agentbox/relay');
    const hubRecord = {
      id: 'box-mr',
      name: 'shop-1',
      provider: 'hetzner',
      container: 'cloud:sb-mr',
      image: '',
      workspacePath: '/tmp/agentbox-hub-worker-1234',
      projectRoot: '/tmp/agentbox-hub-worker-1234',
      checkpointScope: scope,
      originUrl: api,
      relayToken: 't',
      createdAt: '2026-12-01T00:00:00.000Z',
    } as Parameters<typeof registrationToBoxRecord>[1]['existing'];
    const refreshed = registrationToBoxRecord(
      {
        boxId: 'box-mr',
        token: 't',
        name: 'shop-1',
        registeredAt: '2026-12-01T00:00:00.000Z',
        kind: 'cloud',
        backend: 'hetzner',
        sandboxId: 'sb-mr',
        originUrl: api,
      },
      {
        existing: hubRecord,
        projectRoot: hubRecord!.projectRoot,
        controlPlaneUrl: 'http://hub.test',
        freshToken: () => 'fresh',
      },
    );
    const seen: string[] = [];
    const ops = slice.createRepoCheckpoints(fakeDeps());
    await ops.captureWorkerBox(refreshed, 'hetzner', false, (b) => {
      seen.push(b.checkpointScope);
      return Promise.resolve({ ref: 'ck' });
    });
    return seen;
  }

  it("a project box captures under the project's scope", async () => {
    const info = slice.projectScopeInfo({ id: 'mr-00000000000000cc', name: 'shop' }, repos)!;
    await slice.rememberRepoScope(info);
    expect(await captureAfterRefresh(info.scope)).toEqual([info.scope]);
    expect(info.scope).not.toBe(slice.repoCheckpointScope(api));
  });

  it("a repo-set box captures under the set's scope", async () => {
    const info = slice.repoSetScopeInfo(repos)!;
    await slice.rememberRepoScope(info);
    expect(await captureAfterRefresh(info.scope)).toEqual([info.scope]);
  });
});

describe("a multi-repo project's checkpoint listing", () => {
  it('lists one group per repo set of the project, for its organization only', async () => {
    const rec = { id: 'mr-00000000000000dd', name: 'shop', organizationId: 'org_a' };
    const whole = slice.projectScopeInfo(rec, [
      { url: 'https://github.com/acme/api', path: 'api' },
      { url: 'https://github.com/acme/web', path: 'web' },
    ])!;
    const sub = slice.projectScopeInfo(
      rec,
      [{ url: 'https://github.com/acme/api', path: 'api' }],
      true,
    )!;
    const other = slice.projectScopeInfo({ ...rec, id: 'mr-00000000000000ee' }, [
      { url: 'https://github.com/acme/api', path: 'api' },
    ])!;
    for (const i of [whole, sub, other]) await slice.rememberRepoScope(i);
    await capture(whole.scope, 'daytona', 'warm');
    await capture(sub.scope, 'daytona', 'api-only');
    await capture(other.scope, 'daytona', 'elsewhere');
    const ops = slice.createRepoCheckpoints(fakeDeps());
    const groups = await ops.listProject(rec.id, { organizationId: 'org_a', teamId: null });
    expect(groups.map((g) => [g.label, g.items.map((c) => c.name)])).toEqual([
      ['shop', ['warm']],
      ['shop (api)', ['api-only']],
    ]);
    expect(await ops.listProject(rec.id, { organizationId: 'org_b', teamId: null })).toEqual([]);
  });
});
