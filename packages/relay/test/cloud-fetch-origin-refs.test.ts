import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { BOX_REAL_GIT, realGit, type CloudBackend } from '@agentbox/core';
import { executeCloudAction, setCloudBackendLoader } from '../src/host-actions.js';
import { planFetch } from '../src/fetch-bundle.js';
import type { HostAction } from '../src/types.js';

/**
 * A cloud box's `git fetch` makes the box's `origin/*` mirror the HOST's
 * `origin/*` (what the host just fetched), never the host's local branches,
 * and never writes the box's own branches. Driven through `executeCloudAction`
 * with the relay's real in-box commands run against a shallow box clone.
 */
describe('cloud git.fetch mirrors the host origin view', () => {
  const BOX_BRANCH = 'agentbox/b';
  let root: string;
  let bare: string;
  let seed: string;
  let host: string;
  let box: string;
  let commands: string[];
  let uploads: string[];

  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: 't',
    GIT_AUTHOR_EMAIL: 't@example.com',
    GIT_COMMITTER_NAME: 't',
    GIT_COMMITTER_EMAIL: 't@example.com',
  };
  const git = (cwd: string, ...args: string[]): string =>
    execFileSync(realGit(), ['-C', cwd, '-c', 'commit.gpgsign=false', ...args], {
      encoding: 'utf8',
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  const ref = (dir: string, name: string): string | null => {
    try {
      return git(dir, 'rev-parse', '--verify', '--quiet', name);
    } catch {
      return null;
    }
  };

  async function commit(dir: string, file: string): Promise<string> {
    await writeFile(join(dir, file), `${file}\n`);
    git(dir, 'add', file);
    git(dir, 'commit', '-q', '-m', file);
    return git(dir, 'rev-parse', 'HEAD');
  }

  async function writeState(workspacePath: string): Promise<void> {
    await mkdir(join(homedir(), '.agentbox'), { recursive: true });
    await writeFile(
      join(homedir(), '.agentbox', 'state.json'),
      JSON.stringify({
        version: 1,
        boxes: [
          {
            id: 'box1',
            name: 'box-one',
            provider: 'daytona',
            // '' = no host checkout: a control box's scratch repo against the origin.
            workspacePath,
            cloud: { sandboxId: 'sb1', workspaceBranch: BOX_BRANCH, sanctionedBranch: BOX_BRANCH },
          },
        ],
      }),
    );
  }

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'cloud-fetch-'));
    seed = join(root, 'seed');
    bare = join(root, 'origin.git');
    host = join(root, 'host');
    box = join(root, 'box');
    await mkdir(seed);
    git(seed, 'init', '-q', '-b', 'main');
    await commit(seed, 'c0');
    git(seed, 'branch', 'old');
    for (let i = 1; i < 6; i++) await commit(seed, `c${String(i)}`);
    execFileSync(realGit(), ['init', '-q', '--bare', '-b', 'main', bare]);
    git(seed, 'push', '-q', bare, 'main', 'old');
    execFileSync(realGit(), ['clone', '-q', bare, host], { env });
    // A branch only the host has.
    git(host, 'branch', 'host-only');
    // The box: a shallow clone, as the workspace seed makes it, on its own branch.
    execFileSync(realGit(), ['clone', '-q', '--depth', '2', `file://${bare}`, box], { env });
    git(box, 'checkout', '-q', '-b', BOX_BRANCH);
    await commit(box, 'box-work');
    await writeState(host);

    commands = [];
    uploads = [];
    const inBox = join(root, 'box-tmp');
    await mkdir(inBox);
    const local = (cmd: string): string =>
      cmd
        .replaceAll('/workspace', box)
        .replaceAll('/tmp/agentbox-', `${inBox}/agentbox-`)
        .replaceAll(BOX_REAL_GIT, realGit());
    const backend = {
      name: 'fake',
      async exec(_h: unknown, cmd: string) {
        commands.push(cmd);
        try {
          const stdout = execFileSync('sh', ['-c', local(cmd)], {
            encoding: 'utf8',
            env,
            stdio: ['ignore', 'pipe', 'pipe'],
          });
          return { exitCode: 0, stdout, stderr: '' };
        } catch (err) {
          const e = err as { status?: number; stdout?: string; stderr?: string };
          return { exitCode: e.status ?? 1, stdout: e.stdout ?? '', stderr: e.stderr ?? '' };
        }
      },
      async uploadFile(_h: unknown, src: string, remote: string) {
        uploads.push(remote);
        await copyFile(src, local(remote));
      },
    } as unknown as CloudBackend;
    setCloudBackendLoader({
      id: 'test',
      resolveBackend: async () => backend,
      loadCloudCp: () => Promise.reject(new Error('not used')),
    });
  });

  afterEach(async () => {
    setCloudBackendLoader(undefined);
    await rm(root, { recursive: true, force: true });
  });

  function fetch(
    args: string[] = [],
  ): Promise<{ exitCode: number; stdout: string; stderr: string }> {
    const action: HostAction = {
      id: 'a1',
      boxId: 'box1',
      method: 'git.fetch',
      params: { path: '/workspace', ...(args.length > 0 ? { args } : {}) },
      createdAt: new Date().toISOString(),
    };
    return executeCloudAction(action, {
      backendName: 'fake',
      boxId: 'box1',
      boxName: 'box-one',
      originUrl: bare,
      log: () => {},
    }) as Promise<{ exitCode: number; stdout: string; stderr: string }>;
  }

  it("brings a commit that is only in the host's origin/main into the box's origin/main", async () => {
    const tip = await commit(seed, 'upstream');
    git(seed, 'push', '-q', bare, 'main');
    const hostLocalMain = git(host, 'rev-parse', 'main');
    const r = await fetch();
    expect(r.exitCode, r.stderr).toBe(0);
    expect(git(host, 'rev-parse', 'main')).toBe(hostLocalMain); // the host's own branch did not move
    expect(ref(box, 'refs/remotes/origin/main')).toBe(tip);
  });

  it("never shows a host-only branch as origin's, nor writes the box's branches", async () => {
    const boxHead = git(box, 'rev-parse', 'HEAD');
    const boxMain = git(box, 'rev-parse', 'refs/heads/main');
    const r = await fetch();
    expect(r.exitCode, r.stderr).toBe(0);
    expect(ref(box, 'refs/remotes/origin/host-only')).toBeNull();
    expect(git(box, 'rev-parse', 'HEAD')).toBe(boxHead);
    expect(git(box, 'symbolic-ref', '--short', 'HEAD')).toBe(BOX_BRANCH);
    expect(git(box, 'rev-parse', 'refs/heads/main')).toBe(boxMain);
  });

  it('delivers a branch whose tip is older than the shallow box history', async () => {
    const old = git(bare, 'rev-parse', 'old');
    const r = await fetch();
    expect(r.exitCode, r.stderr).toBe(0);
    expect(ref(box, 'refs/remotes/origin/old')).toBe(old);
  });

  it("prunes the box's origin refs to the host's view", async () => {
    expect((await fetch()).exitCode).toBe(0);
    expect(ref(box, 'refs/remotes/origin/old')).not.toBeNull();
    git(bare, 'branch', '-D', 'old');
    const r = await fetch(['--prune']);
    expect(r.exitCode, r.stderr).toBe(0);
    expect(ref(box, 'refs/remotes/origin/old')).toBeNull();
    expect(ref(box, 'refs/remotes/origin/main')).not.toBeNull();
  });

  it('auto-follows a new tag and never moves an existing one', async () => {
    const tip = await commit(seed, 'tagged');
    git(seed, 'tag', '-a', '-m', 'v2', 'v2');
    git(seed, 'push', '-q', bare, 'main', 'v2');
    git(box, 'tag', 'mine', 'HEAD');
    git(host, 'tag', 'mine', 'main');
    const r = await fetch();
    expect(r.exitCode, r.stderr).toBe(0);
    expect(git(box, 'rev-parse', 'v2^{commit}')).toBe(tip);
    expect(git(box, 'rev-parse', 'mine')).toBe(git(box, 'rev-parse', BOX_BRANCH));
  });

  it('ships only what the box lacks, and no bundle when it lacks nothing', async () => {
    expect((await fetch()).exitCode).toBe(0);
    uploads.length = 0;
    const r = await fetch();
    expect(r.exitCode, r.stderr).toBe(0);
    expect(uploads.some((u) => u.endsWith('.bundle'))).toBe(false);
  });

  it("works from a control box's scratch repo, which has no local branches", async () => {
    await writeState('');
    const tip = await commit(seed, 'upstream');
    git(seed, 'push', '-q', bare, 'main');
    const r = await fetch();
    expect(r.exitCode, r.stderr).toBe(0);
    expect(ref(box, 'refs/remotes/origin/main')).toBe(tip);
    expect(ref(box, 'refs/remotes/origin/old')).toBe(git(bare, 'rev-parse', 'old'));
  });

  it('stays thin on a shallow box when an old tag sits below its history', async () => {
    // No branch or tag pointing into history the shallow box lacks, except v0.
    git(bare, 'branch', '-D', 'old');
    git(host, 'fetch', '-q', '--prune', 'origin');
    git(seed, 'tag', '-a', '-m', 'v0', 'v0', 'main~5');
    git(seed, 'push', '-q', bare, 'v0');
    const tip = await commit(seed, 'upstream');
    git(seed, 'push', '-q', bare, 'main');
    const r = await fetch();
    expect(r.exitCode, r.stderr).toBe(0);
    expect(ref(box, 'refs/remotes/origin/main')).toBe(tip);
    // One bundle: the old tag did not sink the thin one into a full retry.
    expect(uploads.filter((u) => u.endsWith('.bundle'))).toHaveLength(1);
    expect(ref(box, 'refs/tags/v0')).toBeNull();
  });

  it('never ships a tag that only the host has', async () => {
    git(host, 'checkout', '-q', 'host-only');
    await commit(host, 'local');
    git(host, 'tag', 'local-only');
    const r = await fetch();
    expect(r.exitCode, r.stderr).toBe(0);
    expect(ref(box, 'refs/tags/local-only')).toBeNull();
  });

  it("keeps a box ref the host's fetch refspec cannot produce", async () => {
    // A single-branch host never holds origin/feature, so its absence there is
    // no reason to drop the upstream a push set in the box.
    git(host, 'config', 'remote.origin.fetch', '+refs/heads/main:refs/remotes/origin/main');
    const pushed = git(box, 'rev-parse', 'HEAD');
    git(box, 'update-ref', 'refs/remotes/origin/feature', pushed);
    const r = await fetch(['--prune']);
    expect(r.exitCode, r.stderr).toBe(0);
    expect(ref(box, 'refs/remotes/origin/feature')).toBe(pushed);
  });

  it('drops a remote HEAD left pointing at a pruned branch, and leaves no temp refs', async () => {
    expect((await fetch()).exitCode).toBe(0);
    git(box, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/old');
    git(bare, 'branch', '-D', 'old');
    const r = await fetch(['--prune']);
    expect(r.exitCode, r.stderr).toBe(0);
    expect(() => git(box, 'symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD')).toThrow();
    expect(git(box, 'for-each-ref', 'refs/agentbox-fetch/')).toBe('');
  });

  it("runs the fetch's in-box git through the real binary, never the shim", async () => {
    await fetch();
    const own = commands.filter(
      (c) => c.includes('for-each-ref') || c.includes('agentbox-rpc-fetch'),
    );
    expect(own.length).toBeGreaterThan(0);
    expect(own.join('\n')).not.toMatch(/(^|[\s;&|{(])git /m);
  });
});

describe('planFetch', () => {
  const A = 'a'.repeat(40);
  const B = 'b'.repeat(40);
  const C = 'c'.repeat(40);

  it('updates, creates and deletes only the remote namespace, and leaves its HEAD', () => {
    const plan = planFetch({
      remoteName: 'origin',
      host: {
        remote: [
          { sha: B, ref: 'refs/remotes/origin/main' },
          { sha: C, ref: 'refs/remotes/origin/new' },
        ],
        tags: [{ sha: C, ref: 'refs/tags/v1' }],
      },
      box: [
        { sha: A, ref: 'refs/remotes/origin/main' },
        { sha: A, ref: 'refs/remotes/origin/HEAD' },
        { sha: A, ref: 'refs/remotes/origin/gone' },
        { sha: A, ref: 'HEAD' },
      ],
    });
    expect(plan.updates.sort()).toEqual(
      [
        `update refs/remotes/origin/main ${B}`,
        `update refs/remotes/origin/new ${C}`,
        'delete refs/remotes/origin/gone',
      ].sort(),
    );
    expect(plan.required.sort()).toEqual([B, C].sort());
    expect(plan.tags).toEqual([{ sha: C, ref: 'refs/tags/v1' }]);
    expect(plan.boxShas).toEqual([A]);
  });

  it('does not re-create a tag the box already has under that name', () => {
    const plan = planFetch({
      remoteName: 'origin',
      host: { remote: [], tags: [{ sha: B, ref: 'refs/tags/v1' }] },
      box: [{ sha: A, ref: 'refs/tags/v1' }],
    });
    expect(plan.tags).toEqual([]);
    expect(plan.tips).toEqual([]);
  });
});
