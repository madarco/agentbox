/**
 * The main property of per-owner GitHub accounts, driven through the real call
 * sites (docs/hub-git-accounts-plan.md): the account a git or gh spawn may use
 * comes from the box's REGISTERED origin, never from the box's params. Each box
 * here asks for another owner's repo in its params; a handler that derived the
 * account from params, or forgot to pass the registered origin, fails a test.
 *
 * Made-up names only: `acme` is the second account's owner (`second-user`),
 * `someone` an owner served by the default token.
 */
import { execFileSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { BOX_REAL_GIT, resolveRealGit, type CloudBackend } from '@agentbox/core';
import { cloneRepoWithLfs } from '../src/create-worker.js';
import { _resetGhReadyCacheForTests } from '../src/gh.js';
import { editGitAccounts } from '../src/git-accounts.js';
import { executeCloudAction, setCloudBackendLoader } from '../src/host-actions.js';
import { startRelayServer, type RelayServerHandle } from '../src/server.js';
import type { HostAction } from '../src/types.js';

const SECOND = 'ghp_SECONDUSERtoken000000000000000000000';
const ACME = 'https://github.com/acme/widgets.git';
const SOMEONE = 'https://github.com/someone/thing.git';
const BRANCH = 'feature/x';

let root: string;
let gitLog: string;
let saved: NodeJS.ProcessEnv;

// Resolved before the stub below lands on PATH, and never the box's git shim.
const realGit = resolveRealGit(process.env);
const git = (cwd: string, ...args: string[]): string =>
  execFileSync(realGit, ['-C', cwd, '-c', 'commit.gpgsign=false', ...args], {
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 't',
      GIT_AUTHOR_EMAIL: 't@t',
      GIT_COMMITTER_NAME: 't',
      GIT_COMMITTER_EMAIL: 't@t',
    },
  }).trim();

/** Every git spawn's pin, as `PIN=<pin> <argv>` lines. */
async function gitCalls(): Promise<string[]> {
  return (await readFile(gitLog, 'utf8').catch(() => '')).split('\n').filter(Boolean);
}

beforeEach(async () => {
  saved = { ...process.env };
  root = await mkdtemp(join(tmpdir(), 'git-accounts-paths-'));
  const bin = join(root, 'bin');
  await mkdir(bin);
  gitLog = join(root, 'git.log');
  // git: log the pin, refuse the network (a test must never reach GitHub), run.
  await writeFile(
    join(bin, 'git'),
    `#!/bin/sh\necho "PIN=\${AGENTBOX_GIT_ACCOUNT_PIN:-none} $*" >> ${gitLog}\n` +
      `case "$*" in *https://*) echo "fatal: no network in tests" >&2; exit 128;; esac\n` +
      `exec ${realGit} "$@"\n`,
  );
  // gh: report every credential it was given.
  await writeFile(
    join(bin, 'gh'),
    '#!/bin/sh\ncase "$1" in --version) echo "gh version 2.106.0"; exit 0;; esac\n' +
      'hosts=""; [ -n "$GH_CONFIG_DIR" ] && [ -f "$GH_CONFIG_DIR/hosts.yml" ] && hosts=$(tr "\\n" " " < "$GH_CONFIG_DIR/hosts.yml")\n' +
      'echo "GH_TOKEN=${GH_TOKEN:-} GH_ENTERPRISE_TOKEN=${GH_ENTERPRISE_TOKEN:-} GH_HOST=${GH_HOST:-} PIN=${AGENTBOX_GIT_ACCOUNT_PIN:-} HOSTS=$hosts"\n',
  );
  await chmod(join(bin, 'git'), 0o755);
  await chmod(join(bin, 'gh'), 0o755);
  const file = join(root, 'git-accounts.json');
  await editGitAccounts(file, () => ({
    file: {
      version: 1,
      accounts: [
        {
          host: 'github.com',
          login: 'second-user',
          owners: ['acme'],
          token: SECOND,
          source: 'token',
          addedAt: 'x',
        },
      ],
    },
    result: null,
  }));
  process.env.PATH = `${bin}:${saved.PATH ?? ''}`;
  process.env.GH_TOKEN = 'DEFAULT';
  process.env.AGENTBOX_GIT_ACCOUNTS_FILE = file;
  delete process.env.AGENTBOX_PROMPT;
  _resetGhReadyCacheForTests();
});

afterEach(async () => {
  process.env = saved;
  _resetGhReadyCacheForTests();
  await rm(root, { recursive: true, force: true });
});

/** A host checkout on BRANCH whose `origin` is a local bare repo. */
async function checkout(): Promise<{ host: string; bare: string }> {
  const src = join(root, 'src');
  const bare = join(root, 'origin.git');
  const host = join(root, 'host');
  await mkdir(src);
  git(src, 'init', '-q', '-b', 'main');
  await writeFile(join(src, 'a'), 'a\n');
  git(src, 'add', 'a');
  git(src, 'commit', '-q', '-m', 'a');
  git(src, 'checkout', '-q', '-b', BRANCH);
  execFileSync(realGit, ['init', '-q', '--bare', bare]);
  git(src, 'push', '-q', bare, 'main', BRANCH);
  execFileSync(realGit, ['clone', '-q', bare, host]);
  // A local branch, not checked out: the cloud push lands the bundle into it.
  git(host, 'branch', BRANCH, `origin/${BRANCH}`);
  // Remotes of other owners: a box may name one, and its account must not follow.
  git(host, 'remote', 'add', 'acme-fork', ACME);
  git(host, 'remote', 'add', 'someone-fork', SOMEONE);
  return { host, bare };
}

describe('docker /rpc', () => {
  let handle: RelayServerHandle;

  beforeEach(async () => {
    handle = await startRelayServer({ port: 0, host: '127.0.0.1' });
  });
  afterEach(async () => {
    await handle.close();
  });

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

  async function register(boxId: string, originUrl: string, hostMainRepo: string): Promise<void> {
    const r = await post('/admin/register-box', {
      boxId,
      token: `tok-${boxId}`,
      name: boxId,
      originUrl,
      autoApproveHostActions: true,
      worktrees: [{ containerPath: '/workspace', hostMainRepo, branch: BRANCH }],
    });
    expect(r.status).toBe(204);
  }

  async function rpc(boxId: string, method: string, params: unknown) {
    const r = await post('/rpc', { method, params }, `tok-${boxId}`);
    return (await r.json()) as { exitCode: number; stdout: string; stderr: string };
  }

  it("handleGitRpc pins the registered origin's owner, not the remote the box names", async () => {
    const { host } = await checkout();
    await register('dflt', SOMEONE, host);
    await register('acme', ACME, host);
    await rpc('dflt', 'git.push', { path: '/workspace', remote: 'acme-fork' });
    await rpc('acme', 'git.push', { path: '/workspace', remote: 'someone-fork' });
    await rpc('acme', 'git.fetch', { path: '/workspace' });
    const calls = await gitCalls();
    const push = (remote: string) => calls.find((c) => c.includes(`push ${remote}`));
    expect(push('acme-fork')).toMatch(/^PIN=github\.com\/someone /);
    expect(push('someone-fork')).toMatch(/^PIN=github\.com\/acme /);
    expect(calls.find((c) => c.includes(' fetch origin'))).toMatch(/^PIN=github\.com\/acme /);
  });

  it('handleGhExecRpc gives gh the registered account, host-bound, whatever the args say', async () => {
    const { host } = await checkout();
    await register('dflt', SOMEONE, host);
    await register('acme', ACME, host);
    const d = await rpc('dflt', 'gh.exec', {
      path: '/workspace',
      args: ['api', 'repos/acme/widgets'],
    });
    expect(d.stdout).not.toContain(SECOND);
    expect(d.stdout).toContain('GH_TOKEN=DEFAULT');
    expect(d.stdout).toContain('PIN=github.com/someone');
    const a = await rpc('acme', 'gh.exec', {
      path: '/workspace',
      args: ['--repo', 'someone/thing', 'issue', 'list'],
    });
    // The token is in the host-scoped hosts.yml, never in a token variable.
    expect(a.stdout).toContain('GH_TOKEN= GH_ENTERPRISE_TOKEN= GH_HOST=github.com');
    expect(a.stdout).toMatch(/HOSTS="github\.com":.*oauth_token: "ghp_SECOND/);
  });

  it('refuses a gh call that names another host', async () => {
    const { host } = await checkout();
    await register('acme', ACME, host);
    for (const args of [
      ['api', 'https://other.example/x'],
      ['api', '--hostname', 'other.example', 'user'],
      ['-R', 'other.example/acme/widgets', 'issue', 'list'],
    ]) {
      const r = await rpc('acme', 'gh.exec', { path: '/workspace', args });
      expect(r.exitCode, args.join(' ')).toBe(65);
      expect(r.stdout).toBe('');
    }
  });
});

describe('cloud executeCloudAction', () => {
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

  let boxExecs: string[];

  beforeEach(async () => {
    const { host } = await checkout();
    await writeState(host);
    boxExecs = [];
    const backend = {
      name: 'fake',
      async exec(_h: unknown, cmd: string) {
        boxExecs.push(cmd);
        if (cmd.includes('rev-parse --abbrev-ref HEAD')) {
          return { exitCode: 0, stdout: `${BRANCH}\n`, stderr: '' };
        }
        return { exitCode: 0, stdout: '', stderr: '' };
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

  function run(method: string, params: Record<string, unknown>, originUrl: string) {
    const action: HostAction = {
      id: 'a1',
      boxId: 'box1',
      method,
      params: { path: '/workspace', ...params },
      createdAt: new Date().toISOString(),
    };
    return executeCloudAction(action, {
      backendName: 'fake',
      boxId: 'box1',
      boxName: 'box-one',
      originUrl,
      log: () => {},
    }) as Promise<{ exitCode: number; stdout: string; stderr: string }>;
  }

  it('runGitRpc push and fetch pin the registered origin, not the remote param', async () => {
    await run('git.push', { remote: 'acme-fork' }, SOMEONE);
    await run('git.fetch', { remote: 'acme-fork' }, SOMEONE);
    await run('git.push', {}, ACME);
    const calls = await gitCalls();
    expect(calls.find((c) => c.includes('push acme-fork'))).toMatch(/^PIN=github\.com\/someone /);
    expect(calls.find((c) => c.includes('fetch acme-fork'))).toMatch(/^PIN=github\.com\/someone /);
    expect(calls.find((c) => c.includes(`push origin ${BRANCH}`))).toMatch(
      /^PIN=github\.com\/acme /,
    );
  });

  it('fetches the bundle in the box with the real git, not the git shim on PATH', async () => {
    // The box's git shim refuses a positional bundle path, so a bare `git`
    // here made every cloud `agentbox-ctl git fetch` fail.
    const r = await run('git.fetch', {}, SOMEONE);
    expect(r.exitCode).toBe(0);
    const fetch = boxExecs.find((c) => c.includes('/tmp/agentbox-rpc-fetch-'));
    expect(fetch).toContain(`${BOX_REAL_GIT} fetch --quiet --no-tags`);
  });

  it('runGhExecRpc gives gh the registered account only', async () => {
    const d = await run('gh.exec', { args: ['api', 'repos/acme/widgets'] }, SOMEONE);
    expect(d.stdout).not.toContain(SECOND);
    expect(d.stdout).toContain('GH_TOKEN=DEFAULT');
    const a = await run('gh.exec', { args: ['issue', 'list'] }, ACME);
    expect(a.stdout).toContain('GH_TOKEN= GH_ENTERPRISE_TOKEN=');
    expect(a.stdout).toContain('oauth_token: "ghp_SECOND');
    const foreign = await run('gh.exec', { args: ['api', 'https://other.example/x'] }, ACME);
    expect(foreign.exitCode).toBe(65);
  });
});

describe('cloneRepoWithLfs', () => {
  it('pins the clone and the LFS pull to the repo being cloned', async () => {
    const envs: (Record<string, string> | undefined)[] = [];
    await cloneRepoWithLfs(
      async (_args, env) => {
        envs.push(env);
      },
      ACME,
      ACME,
      join(root, 'dest'),
    );
    expect(envs[0]?.AGENTBOX_GIT_ACCOUNT_PIN).toBe('github.com/acme');
    expect(envs[1]?.AGENTBOX_GIT_ACCOUNT_PIN).toBe('github.com/acme');
  });
});
