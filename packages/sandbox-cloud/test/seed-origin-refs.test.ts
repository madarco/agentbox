import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { realGit } from '@agentbox/core';
import { seedCloudWorkspace } from '../src/sync/workspace-seed.js';

/**
 * A new cloud box's `origin/*` are the host's `origin/*`, not the host's local
 * branches: the box must not claim the remote has the host's unpushed commits,
 * nor a branch only the host has.
 */
describe('workspace seed origin refs', () => {
  let root: string;
  let host: string;
  let bare: string;

  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: 't',
    GIT_AUTHOR_EMAIL: 't@example.com',
    GIT_COMMITTER_NAME: 't',
    GIT_COMMITTER_EMAIL: 't@example.com',
  };
  const git = (cwd: string, ...a: string[]): string =>
    execFileSync(realGit(), ['-C', cwd, '-c', 'commit.gpgsign=false', ...a], {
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
  const commit = (dir: string, n: string): string => {
    writeFileSync(join(dir, 'f'), n);
    git(dir, 'add', '-A');
    git(dir, 'commit', '-qm', n);
    return git(dir, 'rev-parse', 'HEAD');
  };

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'seed-origin-'));
    const src = join(root, 'src');
    bare = join(root, 'origin.git');
    host = join(root, 'host');
    mkdirSync(src);
    git(src, 'init', '-q', '-b', 'main');
    commit(src, 'one');
    execFileSync(realGit(), ['init', '-q', '--bare', '-b', 'main', bare]);
    git(src, 'push', '-q', bare, 'main');
    execFileSync(realGit(), ['clone', '-q', bare, host], { env });
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  /** Seed, and return the `.git` the box would receive, extracted. */
  async function seed(fromBranch?: string): Promise<string> {
    const boxDir = join(root, 'box');
    mkdirSync(boxDir);
    const tar = join(root, 'shipped.tar.gz');
    const backend = {
      exec: () => Promise.resolve({ exitCode: 0, stdout: '', stderr: '' }),
      uploadFile: (_h: unknown, local: string, remote: string) => {
        if (remote === '/tmp/agentbox-workspace.tar.gz') copyFileSync(local, tar);
        return Promise.resolve();
      },
    };
    await seedCloudWorkspace({
      backend: backend as never,
      handle: {} as never,
      workspacePath: host,
      branch: 'agentbox/b',
      skipCarryOver: true,
      ...(fromBranch ? { fromBranch } : {}),
    });
    execFileSync('tar', ['-C', boxDir, '-xzf', tar]);
    return boxDir;
  }

  it("gives the box the host's origin/main, not the host's unpushed main", async () => {
    const upstream = git(host, 'rev-parse', 'origin/main');
    const unpushed = commit(host, 'two');
    const box = await seed();
    expect(ref(box, 'refs/heads/main')).toBe(unpushed);
    expect(ref(box, 'refs/remotes/origin/main')).toBe(upstream);
  });

  it('brings origin/main the host fetched but has not merged', async () => {
    const src = join(root, 'src');
    const ahead = commit(src, 'upstream');
    git(src, 'push', '-q', bare, 'main');
    git(host, 'fetch', '-q', 'origin');
    const box = await seed();
    expect(ref(box, 'refs/remotes/origin/main')).toBe(ahead);
  });

  it('names no origin branch for a branch only the host has', async () => {
    git(host, 'checkout', '-q', '-b', 'host-only');
    const local = commit(host, 'mine');
    // No --branch: the clone follows the host's HEAD and points origin/HEAD at it.
    const box = await seed();
    expect(ref(box, 'refs/heads/host-only')).toBe(local);
    expect(ref(box, 'refs/remotes/origin/host-only')).toBeNull();
    // origin/HEAD names the remote's default branch, which the box now has.
    expect(git(box, 'symbolic-ref', 'refs/remotes/origin/HEAD')).toBe('refs/remotes/origin/main');
    expect(ref(box, 'refs/remotes/origin/main')).toBe(git(host, 'rev-parse', 'origin/main'));
  });

  it('leaves no origin/HEAD pointing nowhere when the host knows no default', async () => {
    git(host, 'symbolic-ref', '--delete', 'refs/remotes/origin/HEAD');
    git(host, 'checkout', '-q', '-b', 'host-only');
    commit(host, 'mine');
    const box = await seed();
    expect(() => git(box, 'symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD')).toThrow();
  });
});
