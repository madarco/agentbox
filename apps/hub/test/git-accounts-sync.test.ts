/**
 * Per-owner GitHub accounts on the hub's own spawns (docs/hub-git-accounts-plan.md):
 * workspace PR sync, the activity PR sweep, the create worker's clone URL, the
 * boot gating and the sign-in's failure path. Made-up names only: `acme` is the
 * second account's owner, `o` an owner served by the default token.
 */
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { editGitAccounts, type GitAccount } from '@agentbox/relay';
import { workspaceAdd } from './_workspace-input';
import { assertTempHome } from '../../../scripts/test-home.js';
import { createWorkspaceBackend } from '../app/(workspaces)/lib/workspaces';
import {
  createGithubPrSync,
  defaultGhExec,
  REPO_MISS_TTL_MS,
} from '../app/(workspaces)/lib/github-prs';
import { createGitAccountLoginBackend } from '../app/(system)/lib/git-account-login';
import { createGitAccountsBackend } from '../app/(system)/lib/git-accounts';
import type { BackendDeps } from '../lib/backend/deps';
import { activateHubGitAccounts } from '../lib/git-auth';
import { hubCloneUrl } from '../lib/hub-worker';

const SECOND = 'ghp_SECONDUSERtoken000000000000000000000';

let dir: string;
let file: string;
let saved: NodeJS.ProcessEnv;

async function setAccount(token = SECOND, owners = ['acme']): Promise<void> {
  const account: GitAccount = {
    host: 'github.com',
    login: 'second-user',
    owners,
    token,
    source: 'token',
    addedAt: 'x',
  };
  await editGitAccounts(file, () => ({ file: { version: 1, accounts: [account] }, result: null }));
}

beforeEach(async () => {
  await rm(join(assertTempHome(), '.agentbox'), { recursive: true, force: true });
  saved = { ...process.env };
  dir = await mkdtemp(join(tmpdir(), 'hub-git-accounts-sync-'));
  file = join(dir, 'git-accounts.json');
  process.env.AGENTBOX_GIT_ACCOUNTS_FILE = file;
  process.env.GH_TOKEN = 'DEFAULT';
  await setAccount();
});
afterEach(async () => {
  process.env = saved;
  await rm(dir, { recursive: true, force: true });
});

function deps(gh: BackendDeps['ghExec']): BackendDeps {
  return {
    notify: vi.fn(),
    liveBoxIds: async () => new Set(),
    jobs: async () => [],
    hostname: () => 'laptop',
    isPidAlive: () => false,
    processStartTime: async () => undefined,
    managerExec: async () => ({ exitCode: 0 }),
    boxFacts: async () => [],
    boxFact: async () => undefined,
    boxDiffStat: async () => ({ filesChanged: 0, additions: 0, deletions: 0 }),
    pendingApprovalBoxIds: () => [],
    ghExec: gh,
  };
}

async function workspaceFor(repoUrl: string, d: BackendDeps) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'agentbox-hubga-')));
  await mkdir(join(root, '.git'), { recursive: true });
  const added = await createWorkspaceBackend(d).addWorkspace(
    await workspaceAdd(root, { host: 'laptop', repoUrl }),
  );
  if (!added.ok) throw new Error(added.error);
  const { readWorkspace } = await import('@agentbox/relay');
  return (await readWorkspace(added.workspace.id))!;
}

describe('workspace PR sync', () => {
  it("asks gh for an account repo with that repo's URL, and its own login", async () => {
    const calls: { args: string[]; repoUrl?: string }[] = [];
    const gh = vi.fn(async (args: string[], opts?: { repoUrl?: string }) => {
      calls.push({ args, ...(opts?.repoUrl ? { repoUrl: opts.repoUrl } : {}) });
      if (args[0] === 'api') return { exitCode: 0, stdout: 'login\n', stderr: '' };
      if (args[0] === 'repo') {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            nameWithOwner: 'acme/widgets',
            url: 'https://github.com/acme/widgets',
          }),
          stderr: '',
        };
      }
      return { exitCode: 0, stdout: '[]', stderr: '' };
    });
    const d = deps(gh);
    const ws = await workspaceFor('git@github.com:acme/widgets.git', d);
    expect(await createGithubPrSync(d).syncNow(ws)).toBe('ok');
    const url = 'git@github.com:acme/widgets.git';
    expect(calls.find((c) => c.args[0] === 'repo')?.repoUrl).toBe(url);
    expect(calls.find((c) => c.args[0] === 'pr')?.repoUrl).toBe(url);
    // The default login, and the account's own login for its repos.
    expect(calls.filter((c) => c.args[0] === 'api').map((c) => c.repoUrl)).toEqual([
      undefined,
      url,
    ]);
  });

  it('remembers a definite miss per credential and for a while only; never a transient one', async () => {
    let clock = Date.parse('2026-11-30T12:00:00Z');
    let answer = { exitCode: 1, stdout: '', stderr: 'GraphQL: Could not resolve to a Repository' };
    const repoViews = vi.fn();
    const gh = vi.fn(async (args: string[]) => {
      if (args[0] === 'api') return { exitCode: 0, stdout: 'me\n', stderr: '' };
      if (args[0] === 'repo') {
        repoViews();
        return answer;
      }
      return { exitCode: 0, stdout: '[]', stderr: '' };
    });
    const d = deps(gh);
    const ws = await workspaceFor('git@github.com:acme/widgets.git', d);
    const sync = createGithubPrSync(d, { now: () => clock });
    await sync.syncNow(ws);
    await sync.syncNow(ws);
    expect(repoViews).toHaveBeenCalledTimes(1); // a definite miss is remembered
    await setAccount('ghp_REPLACEDtoken0000000000000000000000000');
    await sync.syncNow(ws);
    expect(repoViews).toHaveBeenCalledTimes(2); // a new token retries
    clock += REPO_MISS_TTL_MS + 1;
    await sync.syncNow(ws);
    expect(repoViews).toHaveBeenCalledTimes(3); // and so does time
    answer = { exitCode: 1, stdout: '', stderr: 'HTTP 502: Bad Gateway' };
    clock += REPO_MISS_TTL_MS + 1;
    await sync.syncNow(ws);
    await sync.syncNow(ws);
    expect(repoViews).toHaveBeenCalledTimes(5); // a transient failure is never cached
  });
});

describe('activity PR sweep', () => {
  it('passes the recorded repo URL so the account serves its repos', async () => {
    const { sweepActivityPrs } = await import('../app/(approvals)/lib/activity');
    const repoUrls: (string | undefined)[] = [];
    const ledger = {
      openBranches: async () => [
        {
          repoUrl: 'https://github.com/acme/widgets.git',
          branch: 'b',
          projectKey: 'k',
          boxId: 'x',
        },
      ],
    } as unknown as Parameters<typeof sweepActivityPrs>[0]['ledger'];
    await sweepActivityPrs({
      ledger,
      gh: async (_args, opts) => {
        repoUrls.push(opts?.repoUrl);
        return { exitCode: 0, stdout: '[]', stderr: '' };
      },
    });
    expect(repoUrls).toEqual(['https://github.com/acme/widgets.git']);
  });
});

describe('defaultGhExec', () => {
  it("gives gh an account repo's token host-bound, and the default otherwise", async () => {
    const bin = join(dir, 'bin');
    await mkdir(bin);
    await writeFile(
      join(bin, 'gh'),
      '#!/bin/sh\nh=none; [ -n "$GH_CONFIG_DIR" ] && h=$(grep -c "' +
        SECOND +
        '" "$GH_CONFIG_DIR/hosts.yml")\n' +
        'echo "token=${GH_TOKEN:-none} hosts=$h cfg=${GH_CONFIG_DIR:-none}"\n',
    );
    await chmod(join(bin, 'gh'), 0o755);
    process.env.PATH = `${bin}:${saved.PATH ?? ''}`;
    const acme = await defaultGhExec(['api', 'user'], { repoUrl: 'https://github.com/acme/w' });
    expect(acme.stdout).toMatch(/^token=none hosts=2 cfg=\S+/);
    // The throwaway config folder is gone once gh exits.
    expect(existsSync(acme.stdout.trim().split('cfg=')[1]!)).toBe(false);
    const other = await defaultGhExec(['api', 'user'], { repoUrl: 'https://github.com/o/r' });
    expect(other.stdout.trim()).toBe('token=DEFAULT hosts=none cfg=none');
  });
});

describe('hubCloneUrl', () => {
  const app = { appId: '1', privateKey: 'k' } as never;
  it('clones an account repo through the account even with an App configured', async () => {
    const lease = vi.fn(async () => 'APP-TOKEN');
    expect(
      await hubCloneUrl('git@github.com:acme/widgets.git', {
        appConfig: () => app,
        leaseToken: lease,
      }),
    ).toBe('https://github.com/acme/widgets.git');
    expect(lease).not.toHaveBeenCalled();
  });
  it('keeps leasing from the App for other repos, and when accounts are off', async () => {
    const lease = vi.fn(async () => 'APP-TOKEN');
    expect(
      await hubCloneUrl('git@github.com:o/r.git', { appConfig: () => app, leaseToken: lease }),
    ).toContain('APP-TOKEN@github.com/o/r');
    delete process.env.AGENTBOX_GIT_ACCOUNTS_FILE;
    expect(
      await hubCloneUrl('git@github.com:acme/widgets.git', {
        appConfig: () => app,
        leaseToken: lease,
      }),
    ).toContain('APP-TOKEN@github.com/acme/widgets');
  });
});

describe('activateHubGitAccounts', () => {
  async function inherited(): Promise<NodeJS.ProcessEnv> {
    const env = { PATH: process.env.PATH } as unknown as NodeJS.ProcessEnv;
    await activateHubGitAccounts(() => {}, {
      env,
      isControlBox: () => true,
      gitAuthMode: async () => 'gh',
      dir,
    });
    expect(env.GIT_CONFIG_COUNT).toBe('3');
    return env;
  }

  it('is on for a control box in gh mode', async () => {
    const env = await inherited();
    expect(env.AGENTBOX_GIT_ACCOUNTS_FILE).toBe(file);
  });

  it('is off, and clears an inherited setup, off a control box or in app mode', async () => {
    for (const gate of [
      { isControlBox: () => false, gitAuthMode: async () => 'gh' as const },
      { isControlBox: () => true, gitAuthMode: async () => 'app' as const },
    ]) {
      const env = await inherited();
      expect(await activateHubGitAccounts(() => {}, { env, dir, ...gate })).toBe('off');
      expect(env.AGENTBOX_GIT_ACCOUNTS_FILE).toBeUndefined();
      expect(env.AGENTBOX_GIT_CREDENTIAL_HELPER).toBeUndefined();
      expect(env.AGENTBOX_GIT_CONFIG_BASE).toBeUndefined();
      expect(env.GIT_CONFIG_COUNT).toBeUndefined();
      expect(env.GIT_CONFIG_KEY_0).toBeUndefined();
    }
  });
});

describe('device sign-in setup failure', () => {
  it('fails the session, stops gh and cleans up when the folder cannot be made', async () => {
    // The sign-in root is a FILE, so creating the session folder under it fails.
    await writeFile(join(dir, 'git-login'), 'not a dir');
    const accounts = createGitAccountsBackend({ knownRepoUrls: async () => [], file: () => file });
    const spawnGh = vi.fn((): never => {
      throw new Error('gh is not installed');
    });
    const login = createGitAccountLoginBackend({
      save: (i, o) => accounts.saveGitAccount(i, o),
      file: () => file,
      inactiveReason: async () => 'off',
      spawnGh,
      isGhLogin: () => false,
      startWaitMs: 200,
      pollMs: 5,
    });
    const r = await login.startGitAccountLogin({ owners: ['acme'] });
    expect(r.ok && r.value.state).toBe('error');
    expect(spawnGh).not.toHaveBeenCalled();
    // Not left in flight: a new start is a new session, not a join.
    await rm(join(dir, 'git-login'));
    const again = await login.startGitAccountLogin({ owners: ['acme'] });
    expect(again.ok && r.ok && again.value.session).not.toBe(r.ok ? r.value.session : '');
    expect(await readFile(file, 'utf8')).toContain('second-user');
  });
});
