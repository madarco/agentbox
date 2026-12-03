import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  activeGitHubCredentials,
  ensureRepoTokenHelper,
  GIT_REPO_TOKENS_ENV,
  GitHubCredentialError,
  GitHubCredentials,
  hubGitEnv,
  installGitHubCredentials,
  repoRef,
  withOpenedFor,
  type GitHubCredentialDeps,
} from '../src/github-credentials.js';
import { GIT_ACCOUNTS_FILE_ENV, GIT_ACCOUNT_PIN_ENV } from '../src/git-accounts.js';

// Installation tokens are ~390 characters: nothing may assume a length.
const longToken = (tag: string): string => `ghs_${tag}${'x'.repeat(380)}`;

/** A leaser stub: `installed` maps `owner/repo` to the token it mints. */
function leaser(installed: Record<string, string>): GitHubCredentialDeps['leaser'] {
  return {
    isRepoInstalled: (o: string, r: string) =>
      Promise.resolve(`${o}/${r}`.toLowerCase() in installed),
    leaseRepoToken: (o: string, r: string) => {
      const token = installed[`${o}/${r}`.toLowerCase()];
      if (!token) return Promise.reject(new Error('not installed'));
      return Promise.resolve({ token, expiresAt: new Date(Date.now() + 3600e3).toISOString() });
    },
  };
}

const helperDir = mkdtempSync(join(tmpdir(), 'repo-helper-'));

function resolver(over: Partial<GitHubCredentialDeps> = {}): GitHubCredentials {
  return new GitHubCredentials({
    leaser: leaser({ 'org-a/api': longToken('A'), 'org-b/web': longToken('B') }),
    appHost: 'github.com',
    hasUsers: () => true,
    userLink: () => Promise.resolve(null),
    helperPath: () => ensureRepoTokenHelper(helperDir),
    env: {},
    ...over,
  });
}

/** The GIT_CONFIG_* entries of `env`, as key=value lines. */
function gitConfigEntries(env: NodeJS.ProcessEnv): string[] {
  const n = Number(env.GIT_CONFIG_COUNT ?? '0');
  return Array.from(
    { length: n },
    (_, i) => `${env[`GIT_CONFIG_KEY_${String(i)}`]}=${env[`GIT_CONFIG_VALUE_${String(i)}`]}`,
  );
}

/** Ask the real helper what it answers for `path` on `host`. */
function askHelper(env: NodeJS.ProcessEnv, host: string, path: string): string {
  const helper = ensureRepoTokenHelper(helperDir);
  const r = spawnSync(process.execPath, [helper, 'get'], {
    input: `protocol=https\nhost=${host}\npath=${path}\n\n`,
    env: { PATH: process.env.PATH, [GIT_REPO_TOKENS_ENV]: env[GIT_REPO_TOKENS_ENV] },
    encoding: 'utf8',
  });
  return r.stdout;
}

afterEach(() => installGitHubCredentials(null));

describe('repoRef', () => {
  it('reads host, owner and repo from every remote form', () => {
    expect(repoRef('https://github.com/Org-A/Api.git')).toEqual({
      host: 'github.com',
      owner: 'org-a',
      repo: 'api',
    });
    expect(repoRef('git@github.com:org-b/web.git')).toEqual({
      host: 'github.com',
      owner: 'org-b',
      repo: 'web',
    });
    expect(repoRef('/some/local/path')).toBeNull();
  });
});

describe('git credentials per repo', () => {
  it("uses the repo's own installation token, through the helper, never the URL", async () => {
    const cred = await resolver().gitEnv({}, 'https://github.com/org-a/api.git');
    expect(cred.source).toBe('app');
    expect(JSON.parse(cred.env[GIT_REPO_TOKENS_ENV]!)).toEqual({
      'github.com/org-a/api': longToken('A'),
    });
    const entries = gitConfigEntries(cred.env);
    // The reset first, so no other helper for the host can answer.
    expect(entries[0]).toBe('credential.https://github.com.helper=');
    expect(entries[1]).toContain(helperDir);
    expect(entries[2]).toBe('credential.https://github.com.useHttpPath=true');
    expect(entries.join('\n')).not.toContain('ghs_');
  });

  it('the helper answers only the matching repo (two installations, one box)', async () => {
    const r = resolver();
    const a = await r.gitEnv({}, 'https://github.com/org-a/api.git');
    const b = await r.gitEnv({}, 'https://github.com/org-b/web.git');
    expect(askHelper(a.env, 'github.com', 'org-a/api.git')).toBe(
      `username=x-access-token\npassword=${longToken('A')}\n`,
    );
    expect(askHelper(a.env, 'github.com', 'org-b/web.git')).toBe('');
    expect(askHelper(b.env, 'github.com', 'org-b/web.git/info/lfs')).toContain(longToken('B'));
    expect(askHelper(b.env, 'github.com', 'org-a/api.git')).toBe('');
    expect(askHelper(a.env, 'evil.example', 'org-a/api.git')).toBe('');
    expect(statSync(ensureRepoTokenHelper(helperDir)).mode & 0o777).toBe(0o700);
  });

  it('keeps any GIT_CONFIG entries the process already had', async () => {
    const cred = await resolver().gitEnv(
      { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.x', GIT_CONFIG_VALUE_0: 'y' },
      'https://github.com/org-a/api.git',
    );
    expect(gitConfigEntries(cred.env)[0]).toBe('core.x=y');
    expect(cred.env.GIT_CONFIG_COUNT).toBe('4');
  });

  it('a repo with no installation uses its per-owner account', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'acct-'));
    const file = join(dir, 'git-accounts.json');
    writeFileSync(
      file,
      JSON.stringify({
        accounts: [{ host: 'github.com', login: 'bob', owners: ['solo'], token: 'ghp_bob' }],
      }),
    );
    const env = { [GIT_ACCOUNTS_FILE_ENV]: file };
    const cred = await resolver({ env }).gitEnv(env, 'https://github.com/solo/tool.git');
    expect(cred.source).toBe('account');
    expect(cred.env[GIT_ACCOUNT_PIN_ENV]).toBe('github.com/solo');
    expect(cred.env[GIT_REPO_TOKENS_ENV]).toBeUndefined();
  });

  it('the default credential serves only a hub without users', async () => {
    const noUsers = await resolver({ hasUsers: () => false }).gitEnv(
      { HOME: '/h' },
      'https://github.com/other/repo.git',
    );
    expect(noUsers).toEqual({ source: 'default', env: { HOME: '/h' } });
    await expect(resolver().gitEnv({}, 'https://github.com/other/repo.git')).rejects.toThrow(
      /no GitHub App installation or git account of this hub reaches github\.com\/other\/repo: install the hub's GitHub App on other/,
    );
  });

  it('the clone-reach check answers the same order, and names the repo', async () => {
    const r = resolver();
    expect(await r.reach('https://github.com/org-a/api.git')).toBe('app');
    const err = await r.reach('https://github.com/nobody/x.git').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GitHubCredentialError);
    expect((err as GitHubCredentialError).repo).toBe('github.com/nobody/x');
  });

  it('asks the adopt hook only when nothing serves the repo, and uses the account it fills', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'adopt-'));
    const file = join(dir, 'git-accounts.json');
    const write = (owners: string[]): void =>
      writeFileSync(
        file,
        JSON.stringify({
          accounts: [
            {
              host: 'github.com',
              login: 'dep',
              owners,
              token: 'ghp_DEFAULTtoken000000',
              source: 'hub-default',
            },
          ],
        }),
      );
    write(['dep']);
    const env = { [GIT_ACCOUNTS_FILE_ENV]: file };
    const asked: string[] = [];
    const r = resolver({
      env,
      adoptOwner: (ref) => {
        asked.push(`${ref.host}/${ref.owner}/${ref.repo}`);
        if (ref.owner !== 'newco')
          return Promise.resolve({ adopted: false, hint: 'one member only' });
        write(['dep', 'newco']);
        return Promise.resolve({ adopted: true });
      },
    });
    // Served by the App or by the account already: no question.
    expect((await r.gitEnv(env, 'https://github.com/org-a/api.git')).source).toBe('app');
    expect((await r.gitEnv(env, 'https://github.com/dep/tool.git')).source).toBe('account');
    expect(asked).toEqual([]);

    const cred = await r.gitEnv(env, 'https://github.com/newco/app.git');
    expect(cred.source).toBe('account');
    expect(cred.env[GIT_ACCOUNT_PIN_ENV]).toBe('github.com/newco');
    expect(await r.reach('https://github.com/newco/app.git')).toBe('account');

    const err = (await r
      .reach('https://github.com/closed/x.git')
      .catch((e: unknown) => e)) as Error;
    expect(err).toBeInstanceOf(GitHubCredentialError);
    expect(err.message).toMatch(/reaches github\.com\/closed\/x: .*\. one member only$/);
    expect(err.message).not.toContain('ghp_DEFAULT');
    expect(asked).toEqual(['github.com/newco/app', 'github.com/closed/x']);
  });

  it('a hook that says adopted while no account serves still fails, and a throwing hook is masked', async () => {
    const env = {};
    const lying = resolver({ env, adoptOwner: () => Promise.resolve({ adopted: true }) });
    await expect(lying.gitEnv(env, 'https://github.com/x/y.git')).rejects.toBeInstanceOf(
      GitHubCredentialError,
    );
    const throwing = resolver({
      env,
      adoptOwner: () => Promise.reject(new Error('boom ghp_LEAKEDtoken1234567')),
    });
    const err = (await throwing
      .reach('https://github.com/x/y.git')
      .catch((e: unknown) => e)) as Error;
    expect(err.message).toContain('boom ghp_***');
    expect(err.message).not.toContain('LEAKED');
  });

  it('with no resolver installed, spawns keep the old account pin path', async () => {
    expect(activeGitHubCredentials()).toBeNull();
    expect(await hubGitEnv({ A: '1' }, 'https://github.com/x/y')).toEqual({ A: '1' });
    installGitHubCredentials(resolver());
    expect((await hubGitEnv({}, 'https://github.com/org-a/api'))[GIT_REPO_TOKENS_ENV]).toContain(
      'org-a/api',
    );
  });
});

describe('gh credentials per box owner', () => {
  const links: Record<string, { login: string; token?: string }> = {
    alice: { login: 'alice-gh', token: 'ghu_alice_token' },
    bob: { login: 'bob-gh', token: 'ghu_bob_token' },
    carol: { login: 'carol-gh' }, // linked, but needs re-authorization
  };
  const r = (): GitHubCredentials =>
    resolver({
      userLink: (id) => Promise.resolve(links[id] ?? null),
      userName: (id) => Promise.resolve(id === 'dave' ? 'Dave Doe' : null),
    });

  function hostsYml(env: NodeJS.ProcessEnv): string {
    return readFileSync(join(env.GH_CONFIG_DIR!, 'hosts.yml'), 'utf8');
  }

  it("runs as the box owner's user token, bound to the host, and no one else's", async () => {
    const a = await r().ghEnv({ GH_TOKEN: 'ghp_hub' }, 'https://github.com/org-a/api', 'alice');
    const b = await r().ghEnv({ GH_TOKEN: 'ghp_hub' }, 'https://github.com/org-a/api', 'bob');
    try {
      expect(a.source).toBe('user');
      expect(a.env.GH_TOKEN).toBeUndefined();
      expect(a.env.GH_HOST).toBe('github.com');
      expect(hostsYml(a.env)).toContain('ghu_alice_token');
      expect(hostsYml(a.env)).not.toContain('ghu_bob_token');
      expect(hostsYml(b.env)).toContain('ghu_bob_token');
      expect(hostsYml(b.env)).not.toContain('ghu_alice_token');
      expect(JSON.stringify(a.env)).not.toContain('ghu_bob_token');
      expect(a.openedFor).toBeUndefined();
    } finally {
      await a.cleanup();
      await b.cleanup();
    }
  });

  it('an owner with no usable user token gets the App, credited in the PR', async () => {
    const c = await r().ghEnv({}, 'https://github.com/org-a/api', 'carol');
    const d = await r().ghEnv({}, 'https://github.com/org-a/api', 'dave');
    try {
      expect(c.source).toBe('app');
      expect(c.openedFor).toBe('@carol-gh');
      expect(hostsYml(c.env)).toContain(longToken('A'));
      expect(d.openedFor).toBe('Dave Doe');
    } finally {
      await c.cleanup();
      await d.cleanup();
    }
  });

  it('never borrows another person: no installation and no account fails', async () => {
    await expect(r().ghEnv({}, 'https://github.com/nobody/x', 'carol')).rejects.toThrow(
      GitHubCredentialError,
    );
  });

  it('a user token is never used for another host', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'acct-'));
    const file = join(dir, 'git-accounts.json');
    writeFileSync(
      file,
      JSON.stringify({
        accounts: [{ host: 'ghe.acme.io', login: 'svc', owners: ['team'], token: 'ghp_svc' }],
      }),
    );
    const env = { [GIT_ACCOUNTS_FILE_ENV]: file };
    const cred = await r().ghEnv(env, 'https://ghe.acme.io/team/repo', 'alice');
    try {
      expect(cred.source).toBe('account');
      expect(hostsYml(cred.env)).not.toContain('ghu_alice_token');
    } finally {
      await cred.cleanup();
    }
  });

  it('a linked owner on a repo the App does not reach uses the account, not their token', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'acct-'));
    const file = join(dir, 'git-accounts.json');
    writeFileSync(
      file,
      JSON.stringify({
        accounts: [{ host: 'github.com', login: 'svc', owners: ['solo'], token: 'ghp_svc' }],
      }),
    );
    const env = { [GIT_ACCOUNTS_FILE_ENV]: file };
    const cred = await r().ghEnv(env, 'https://github.com/solo/tool', 'alice');
    try {
      expect(cred.source).toBe('account');
      expect(hostsYml(cred.env)).toContain('ghp_svc');
      expect(hostsYml(cred.env)).not.toContain('ghu_alice_token');
    } finally {
      await cred.cleanup();
    }
  });

  it('a GitHub failure falls back to an account, and is masked otherwise', async () => {
    const broken: GitHubCredentialDeps['leaser'] = {
      isRepoInstalled: () => Promise.reject(new Error('502 from https://x:ghs_secret123@api')),
      leaseRepoToken: () => Promise.reject(new Error('unused')),
    };
    const err = await resolver({ leaser: broken })
      .gitEnv({}, 'https://github.com/org-a/api')
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GitHubCredentialError);
    expect(String(err)).not.toContain('ghs_secret123');
    const dir = mkdtempSync(join(tmpdir(), 'acct-'));
    const file = join(dir, 'git-accounts.json');
    writeFileSync(
      file,
      JSON.stringify({
        accounts: [{ host: 'github.com', login: 'svc', owners: ['org-a'], token: 'ghp_svc' }],
      }),
    );
    const env = { [GIT_ACCOUNTS_FILE_ENV]: file };
    expect(
      (await resolver({ leaser: broken, env }).gitEnv(env, 'https://github.com/org-a/api')).source,
    ).toBe('account');
  });

  it('a box with no hosted repo: git keeps its env, gh refuses on a hub with users', async () => {
    expect((await r().gitEnv({ A: '1' }, '/local/path')).env).toEqual({ A: '1' });
    await expect(r().ghEnv({}, '', 'alice')).rejects.toThrow(/no registered GitHub repo/);
    const d = await resolver({ hasUsers: () => false }).ghEnv({ GH_TOKEN: 't' }, '', undefined);
    expect(d.source).toBe('default');
  });

  it('a hub without users keeps the default', async () => {
    const cred = await resolver({ hasUsers: () => false }).ghEnv(
      { GH_TOKEN: 'ghp_hub' },
      'https://github.com/other/repo',
      undefined,
    );
    expect(cred.source).toBe('default');
    expect(cred.env.GH_TOKEN).toBe('ghp_hub');
  });
});

describe('withOpenedFor', () => {
  it('appends the credit to --body, --body= and -b', () => {
    expect(withOpenedFor(['pr', 'create', '--title', 't', '--body', 'b'], '@x')).toEqual([
      'pr',
      'create',
      '--title',
      't',
      '--body',
      'b\n\nOpened for @x by agentbox.',
    ]);
    expect(withOpenedFor(['--repo', 'o/r', 'pr', 'create', '--body=b'], '@x')).toEqual([
      '--repo',
      'o/r',
      'pr',
      'create',
      '--body=b\n\nOpened for @x by agentbox.',
    ]);
    expect(withOpenedFor(['pr', 'create', '-b', ''], '@x')[3]).toBe('Opened for @x by agentbox.');
  });

  it('adds a body when there is none, leaves a body file and other calls alone', () => {
    expect(withOpenedFor(['pr', 'create', '--title', 't'], '@x')).toEqual([
      'pr',
      'create',
      '--title',
      't',
      '--body',
      'Opened for @x by agentbox.',
    ]);
    expect(withOpenedFor(['pr', 'create', '--body-file', 'f'], '@x')).toEqual([
      'pr',
      'create',
      '--body-file',
      'f',
    ]);
    expect(withOpenedFor(['pr', 'comment', '1', '--body', 'b'], '@x')).toEqual([
      'pr',
      'comment',
      '1',
      '--body',
      'b',
    ]);
  });
});

describe('a real git clone through the helper', () => {
  it('git asks the helper with the repo path and gets the repo token', async () => {
    // `git credential fill` exercises exactly what clone/push do with the env.
    const cred = await resolver().gitEnv(
      { PATH: process.env.PATH, HOME: mkdtempSync(join(tmpdir(), 'h-')) },
      'https://github.com/org-a/api.git',
    );
    const out = execFileSync('git', ['credential', 'fill'], {
      input: 'protocol=https\nhost=github.com\npath=org-a/api.git\n\n',
      env: cred.env,
      encoding: 'utf8',
    });
    expect(out).toContain(`password=${longToken('A')}`);
    const other = spawnSync('git', ['credential', 'fill'], {
      input: 'protocol=https\nhost=github.com\npath=org-b/web.git\n\n',
      env: cred.env,
      encoding: 'utf8',
    });
    expect(other.stdout).not.toContain('password=');
  });
});
