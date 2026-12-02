import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CloudBackend } from '@agentbox/core';
import { executeCloudAction, setCloudBackendLoader } from '../src/host-actions.js';
import { isUnretryableFetchError, readBundlePrerequisites } from '../src/push-bundle.js';
import type { HostAction } from '../src/types.js';

/**
 * A box seeded by a shallow clone pushes from a control box, whose host side is
 * an empty scratch repo. A bundle made in a shallow repo stops at the shallow
 * boundary, so the scratch repo has to get the boundary from the origin before
 * it can take the bundle.
 */
describe('a push from a shallow box clone through a scratch repo', () => {
  const BRANCH = 'feature/x';
  let root: string;
  let bare: string;
  let box: string;
  let commands: string[];
  let shipped: string[][];

  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: 't',
    GIT_AUTHOR_EMAIL: 't@t',
    GIT_COMMITTER_NAME: 't',
    GIT_COMMITTER_EMAIL: 't@t',
  };
  const git = (cwd: string, ...args: string[]): string =>
    execFileSync('git', ['-C', cwd, '-c', 'commit.gpgsign=false', ...args], {
      encoding: 'utf8',
      env,
    }).trim();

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
            cloud: { sandboxId: 'sb1', workspaceBranch: BRANCH, sanctionedBranch: BRANCH },
          },
        ],
      }),
    );
  }

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'shallow-push-'));
    const seed = join(root, 'seed');
    bare = join(root, 'origin.git');
    box = join(root, 'box');
    await mkdir(seed);
    git(seed, 'init', '-q', '-b', 'main');
    for (let i = 0; i < 8; i++) await commit(seed, `c${String(i)}`);
    execFileSync('git', ['init', '-q', '--bare', '-b', 'main', bare]);
    git(seed, 'push', '-q', bare, 'main');
    // The box: a shallow clone, as `seedFromGitClone` makes it.
    execFileSync('git', ['clone', '-q', '--depth', '3', `file://${bare}`, box], { env });
    git(box, 'checkout', '-q', '-b', BRANCH);
    await commit(box, 'new');

    await writeState('');

    commands = [];
    shipped = [];
    const inBox = join(root, 'box-tmp');
    await mkdir(inBox);
    // Runs the relay's real in-box commands against the clone: `/workspace` is
    // the clone, the in-box bundle path a folder beside it.
    const local = (cmd: string): string =>
      cmd.replaceAll('/workspace', box).replaceAll('/tmp/agentbox-', `${inBox}/agentbox-`);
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
      async downloadFile(_h: unknown, remote: string, dest: string) {
        await copyFile(local(remote), dest);
        shipped.push(await readBundlePrerequisites(dest));
      },
    } as unknown as CloudBackend;
    setCloudBackendLoader({
      id: 'test',
      resolveBackend: async () => backend,
      loadCloudCp: () => Promise.reject(new Error('not used')),
    });
  });

  afterEach(() => {
    setCloudBackendLoader(undefined);
  });

  function push(): Promise<{ exitCode: number; stderr: string }> {
    const action: HostAction = {
      id: 'a1',
      boxId: 'box1',
      method: 'git.push',
      params: { path: '/workspace' },
      createdAt: new Date().toISOString(),
    };
    return executeCloudAction(action, {
      backendName: 'fake',
      boxId: 'box1',
      boxName: 'box-one',
      originUrl: bare,
      log: () => {},
    }) as Promise<{ exitCode: number; stderr: string }>;
  }

  it('lands the commit on the origin', async () => {
    expect(git(box, 'rev-parse', '--is-shallow-repository')).toBe('true');
    const tip = git(box, 'rev-parse', 'HEAD');
    const r = await push();
    expect(r.exitCode, r.stderr).toBe(0);
    expect(git(bare, 'rev-parse', BRANCH)).toBe(tip);
  });

  it('ships only what the origin lacks', async () => {
    const r = await push();
    expect(r.exitCode, r.stderr).toBe(0);
    // One bundle, based on the origin's tip rather than the shallow boundary.
    expect(shipped).toEqual([[git(bare, 'rev-parse', 'main')]]);
  });

  it('falls back to the shallow boundary when a remote-tracking ref is gone from the origin', async () => {
    // A ref the box thinks origin has, which origin never had.
    git(box, 'checkout', '-q', '-b', 'ghost', 'main');
    await commit(box, 'ghost');
    git(box, 'update-ref', 'refs/remotes/origin/ghost', 'HEAD');
    git(box, 'checkout', '-q', BRANCH);
    git(box, 'merge', '-q', '--no-edit', 'ghost');
    const tip = git(box, 'rev-parse', 'HEAD');
    const r = await push();
    expect(r.exitCode, r.stderr).toBe(0);
    expect(git(bare, 'rev-parse', BRANCH)).toBe(tip);
    expect(commands.filter((c) => c.includes('bundle create'))).toHaveLength(2);
  });

  it('pushes a branch that already sits on a remote-tracking ref', async () => {
    // Nothing new beyond origin/main: the thin bundle would be empty.
    git(box, 'checkout', '-q', '-B', BRANCH, 'origin/main');
    const r = await push();
    expect(r.exitCode, r.stderr).toBe(0);
    expect(git(bare, 'rev-parse', BRANCH)).toBe(git(bare, 'rev-parse', 'main'));
  });

  it('falls back to the full bundle when the tip is the shallow boundary, for a PC checkout', async () => {
    const pc = join(root, 'pc');
    execFileSync('git', ['clone', '-q', bare, pc], { env });
    await writeState(pc);
    // A depth-1 box on an untouched origin commit: nothing to exclude.
    execFileSync('rm', ['-rf', box]);
    execFileSync('git', ['clone', '-q', '--depth', '1', `file://${bare}`, box], { env });
    git(box, 'checkout', '-q', '-b', BRANCH);
    const r = await push();
    expect(r.exitCode, r.stderr).toBe(0);
    expect(git(bare, 'rev-parse', BRANCH)).toBe(git(bare, 'rev-parse', 'main'));
  });
});

describe('isUnretryableFetchError', () => {
  it('tells a credential or network failure from a missing commit', () => {
    expect(isUnretryableFetchError('fatal: Authentication failed for https://x')).toBe(true);
    expect(
      isUnretryableFetchError('fatal: unable to access https://x/: Could not resolve host'),
    ).toBe(true);
    expect(isUnretryableFetchError('fatal: remote error: upload-pack: not our ref abc')).toBe(
      false,
    );
  });
});
