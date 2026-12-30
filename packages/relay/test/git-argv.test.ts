import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CloudBackend } from '@agentbox/core';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { boxRemoteRefusal, isPlainBranchArg } from '../src/git-argv.js';
import { executeCloudAction, setCloudBackendLoader } from '../src/host-actions.js';
import { startRelayServer, type RelayServerHandle } from '../src/server.js';

const BRANCH = 'agentbox/box-one';

let root: string;
let host: string;
let origin: string;
let other: string;
/** A file that exists only if git ran the command a box smuggled in. */
let marker: string;

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-C', cwd, '-c', 'commit.gpgsign=false', ...args], {
    encoding: 'utf8',
    stdio: 'pipe',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 't',
      GIT_AUTHOR_EMAIL: 't@t',
      GIT_COMMITTER_NAME: 't',
      GIT_COMMITTER_EMAIL: 't@t',
    },
  }).trim();
}

const branchesOf = (bare: string): string => git(bare, 'for-each-ref', '--format=%(refname:short)');

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'git-argv-'));
  host = join(root, 'host');
  origin = join(root, 'origin.git');
  other = join(root, 'other.git');
  marker = join(root, 'marker');
  await mkdir(host);
  git(root, 'init', '-q', '--bare', origin);
  git(root, 'init', '-q', '--bare', other);
  git(host, 'init', '-q', '-b', 'main');
  await writeFile(join(host, 'a'), 'a\n');
  git(host, 'add', 'a');
  git(host, 'commit', '-q', '-m', 'a');
  git(host, 'branch', BRANCH);
  git(host, 'remote', 'add', 'origin', origin);
  git(host, 'push', '-q', 'origin', 'main');
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

interface RpcResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}
type Rpc = (method: string, params: Record<string, unknown>) => Promise<RpcResult>;

/** What no box may do, whichever path runs its git. */
function refusals(rpc: () => Rpc): void {
  it('never reads the remote as a git option', async () => {
    for (const [method, flag] of [
      ['git.fetch', '--upload-pack'],
      ['git.push', '--receive-pack'],
    ] as const) {
      const r = await rpc()(method, { remote: `${flag}=touch ${marker};` });
      expect(existsSync(marker), method).toBe(false);
      expect(r.exitCode).toBe(64);
      expect(r.stderr).toContain('is not a git remote');
    }
  });

  it('refuses a fetch flag outside the allowlist', async () => {
    const r = await rpc()('git.fetch', { args: [`--upload-pack=touch ${marker};`] });
    expect(existsSync(marker)).toBe(false);
    expect(r.exitCode).toBe(2);
    expect(r.stderr).toContain('does not support');
  });

  it('refuses to push to a repository that is not a configured remote', async () => {
    for (const remote of [other, `file://${other}`, `ext::touch ${marker}`, '']) {
      const r = await rpc()('git.push', { remote });
      expect(r.exitCode, remote).toBe(64);
    }
    expect(branchesOf(other)).toBe('');
    expect(existsSync(marker)).toBe(false);
  });
}

describe('docker /rpc', () => {
  let handle: RelayServerHandle;

  async function post(path: string, body: unknown, token?: string): Promise<Response> {
    const port = (handle.server.address() as AddressInfo).port;
    return fetch(`http://127.0.0.1:${String(port)}${path}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify(body),
    });
  }

  async function register(branch = BRANCH): Promise<void> {
    const r = await post('/admin/register-box', {
      boxId: 'b1',
      token: 't1',
      name: 'box-one',
      worktrees: [{ containerPath: '/workspace', hostMainRepo: host, branch }],
    });
    expect(r.status).toBe(204);
  }

  const rpc: Rpc = async (method, params) =>
    (await (
      await post('/rpc', { method, params: { path: '/workspace', ...params } }, 't1')
    ).json()) as RpcResult;

  beforeEach(async () => {
    handle = await startRelayServer({ port: 0, host: '127.0.0.1' });
    await register();
  });
  afterEach(async () => {
    await handle.close();
  });

  refusals(() => rpc);

  it('refuses a bad remote before asking for approval', async () => {
    const r = await rpc('git.push', { remote: other, args: ['--delete', 'main'] });
    expect(r.exitCode).toBe(64);
    expect(handle.prompts.forBox('b1')).toHaveLength(0);
  });

  it('pushes to a second configured remote and fetches with the usual flags', async () => {
    git(host, 'remote', 'add', 'fork', other);
    const push = await rpc('git.push', { remote: 'fork' });
    expect(push.exitCode, push.stderr).toBe(0);
    expect(branchesOf(other)).toBe(BRANCH);
    expect((await rpc('git.push', {})).exitCode).toBe(0);
    const fetched = await rpc('git.fetch', { args: ['--prune', '--tags', '-q'] });
    expect(fetched.exitCode, fetched.stderr).toBe(0);
  });

  it('refuses a registered branch that git would read as an option', async () => {
    await register(`--receive-pack=touch ${marker};`);
    for (const params of [{}, { hostOnly: true, as: 'landed' }]) {
      expect((await rpc('git.push', params)).exitCode).toBe(64);
    }
    expect(existsSync(marker)).toBe(false);
  });
});

describe('cloud executeCloudAction', () => {
  let boxBranch: string;

  async function writeState(workspacePath: string): Promise<void> {
    const dir = join(homedir(), '.agentbox');
    await mkdir(dir, { recursive: true });
    await writeFile(
      join(dir, 'state.json'),
      JSON.stringify({
        version: 1,
        boxes: [
          {
            id: 'box1',
            name: 'box-one',
            provider: 'daytona',
            workspacePath,
            cloud: { sandboxId: 'sb1', workspaceBranch: BRANCH, sanctionedBranch: BRANCH },
          },
        ],
      }),
    );
  }

  beforeEach(async () => {
    boxBranch = BRANCH;
    await writeState(host);
    const backend = {
      name: 'fake',
      async exec(_h: unknown, cmd: string) {
        const stdout = cmd.includes('rev-parse --abbrev-ref HEAD') ? `${boxBranch}\n` : '';
        return { exitCode: 0, stdout, stderr: '' };
      },
      async downloadFile(_h: unknown, _remote: string, local: string) {
        git(host, 'bundle', 'create', local, BRANCH);
      },
      async uploadFile() {},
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

  const rpc: Rpc = async (method, params) =>
    (await executeCloudAction(
      {
        id: 'a1',
        boxId: 'box1',
        method,
        params: { path: '/workspace', ...params },
        createdAt: new Date().toISOString(),
      },
      {
        backendName: 'fake',
        boxId: 'box1',
        boxName: 'box-one',
        originUrl: origin,
        log: () => {},
      },
    )) as RpcResult;

  refusals(() => rpc);

  it('does not trust the branch the box answers', async () => {
    for (const evil of [`--receive-pack=touch ${marker};`, '+main', ':main']) {
      boxBranch = evil;
      for (const params of [{}, { hostOnly: true, as: 'landed' }]) {
        expect((await rpc('git.push', params)).exitCode, evil).toBe(64);
      }
    }
    expect(existsSync(marker)).toBe(false);
    expect(branchesOf(origin)).toBe('main');
  });

  it('pushes to a second configured remote', async () => {
    git(host, 'remote', 'add', 'fork', other);
    const push = await rpc('git.push', { remote: 'fork' });
    expect(push.exitCode, push.stderr).toBe(0);
    expect(branchesOf(other)).toBe(BRANCH);
  });

  it('with no host checkout, takes a remote name and refuses a URL', async () => {
    await writeState('');
    expect((await rpc('git.push', { remote: other })).exitCode).toBe(64);
    const push = await rpc('git.push', { remote: 'origin' });
    expect(push.exitCode, push.stderr).toBe(0);
    expect(branchesOf(origin)).toContain(BRANCH);
    expect(branchesOf(other)).toBe('');
  });
});

describe('boxRemoteRefusal', () => {
  it('takes no remote, and refuses what is not a string', async () => {
    expect(await boxRemoteRefusal(host, undefined)).toBeNull();
    expect(await boxRemoteRefusal(host, 'origin')).toBeNull();
    expect(await boxRemoteRefusal(host, ['origin'])).toContain('must be a name');
  });

  it("passes on git's own error when the remotes cannot be read", async () => {
    await rm(join(host, '.git'), { recursive: true });
    expect(await boxRemoteRefusal(host, 'origin')).toMatch(/could not list.*not a git repo/);
  });

  it('refuses an option even when the repo config names a remote like it', async () => {
    const name = '--upload-pack=x';
    git(host, 'config', `remote.${name}.url`, other);
    expect(git(host, 'remote')).toContain(name);
    expect(await boxRemoteRefusal(host, name)).toContain('is not a git remote');
  });
});

describe('isPlainBranchArg', () => {
  it('takes the branch names git allows', () => {
    for (const b of ['main', 'agentbox/box-1', 'fix/#12', 'user@feature', 'a+b', 'è']) {
      expect(isPlainBranchArg(b), b).toBe(true);
    }
  });
  it('refuses options, refspecs and expressions', () => {
    for (const b of ['', '-d', '--all', '+main', ':main', 'a:b', 'a b', 'a..b', 'HEAD@{1}', 'a^']) {
      expect(isPlainBranchArg(b), b).toBe(false);
    }
  });
});
