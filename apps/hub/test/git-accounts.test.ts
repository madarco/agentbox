import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import type { ChildProcess } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { GitAccount } from '@agentbox/relay';
import {
  createGitAccountsBackend,
  parseGitAccountInput,
  upsertGitAccount,
  type GitHubUserResult,
} from '../app/(system)/lib/git-accounts';
import {
  createGitAccountLoginBackend,
  ghLoginArgs,
  ghLoginEnv,
  gitLoginFolderExists,
  parseGhLoginOutput,
} from '../app/(system)/lib/git-account-login';

// Made-up names only: `acme` is the second account's owner, `second-user` its login.
const TOKEN = 'ghp_SECONDUSERtoken000000000000000000000';
const OTHER = 'ghp_OTHERtoken0000000000000000000000000';

let dir: string;
let file: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'hub-git-accounts-'));
  file = join(dir, 'git-accounts.json');
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function backend(
  over: {
    user?: (token: string) => GitHubUserResult;
    status?: (slug: string) => number;
    repos?: string[];
    active?: boolean;
  } = {},
) {
  let refreshed = 0;
  const b = createGitAccountsBackend({
    file: () => (over.active === false ? null : file),
    inactiveReason: async () => 'not a control box',
    githubUser: async (_host, token) =>
      over.user?.(token) ??
      (token === TOKEN
        ? { ok: true, login: 'second-user', scopes: ['repo'] }
        : token === OTHER
          ? { ok: true, login: 'other-user', scopes: ['repo', 'delete_repo'] }
          : { ok: false, rejected: true, error: '401' }),
    repoStatus: async (_host, _token, slug) => over.status?.(slug) ?? 200,
    knownRepoUrls: async () =>
      over.repos ?? ['https://github.com/acme/widgets.git', 'git@github.com:someone/thing.git'],
    refresh: () => {
      refreshed += 1;
    },
    now: () => Date.parse('2026-11-30T12:00:00Z'),
  });
  return { b, refreshed: () => refreshed };
}

describe('upsertGitAccount', () => {
  const base: GitAccount = {
    host: 'github.com',
    login: 'second-user',
    owners: ['acme'],
    token: TOKEN,
    source: 'token',
    addedAt: 'x',
  };

  it('refuses an owner another login holds unless replace moves it', () => {
    const next = { ...base, login: 'other-user', token: OTHER, owners: ['acme', 'beta'] };
    const refused = upsertGitAccount([base], next, false);
    expect(refused).toEqual({ ok: false, conflicts: [{ owner: 'acme', login: 'second-user' }] });
    const moved = upsertGitAccount([base], next, true);
    expect(moved.ok && moved.moved).toEqual([{ owner: 'acme', from: 'second-user' }]);
    // second-user lost its only owner, so it is gone.
    expect(moved.ok && moved.accounts.map((a) => a.login)).toEqual(['other-user']);
  });

  it('re-adding a login replaces its token and adds owners', () => {
    const r = upsertGitAccount([base], { ...base, token: 'new', owners: ['beta'] }, false);
    expect(r.ok && r.accounts).toEqual([{ ...base, token: 'new', owners: ['acme', 'beta'] }]);
  });

  it('the same owner on another host is not a conflict', () => {
    const r = upsertGitAccount([base], { ...base, host: 'ghe.example.com', login: 'x' }, false);
    expect(r.ok && r.accounts).toHaveLength(2);
  });
});

describe('parseGitAccountInput', () => {
  it('normalizes host and owners and refuses junk', () => {
    const ok = parseGitAccountInput(
      { owners: [' Acme ', 'acme'], token: TOKEN },
      { requireToken: true },
    );
    expect(ok).toEqual({
      ok: true,
      value: {
        host: 'github.com',
        owners: ['acme'],
        token: TOKEN,
        source: 'token',
        replace: false,
      },
    });
    expect(parseGitAccountInput({ owners: ['a/b'], token: TOKEN }, { requireToken: true }).ok).toBe(
      false,
    );
    expect(
      parseGitAccountInput({ owners: ['a'], token: 'two words' }, { requireToken: true }).ok,
    ).toBe(false);
    expect(parseGitAccountInput({ owners: ['a'] }, { requireToken: true }).ok).toBe(false);
    // `device` is only for the hub's own sign-in.
    expect(
      parseGitAccountInput(
        { owners: ['a'], token: TOKEN, source: 'device' },
        { requireToken: true },
      ).ok,
    ).toBe(false);
  });
});

describe('git accounts backend', () => {
  it('stores a token 0600 and never returns it', async () => {
    const { b, refreshed } = backend();
    const r = await b.addGitAccount({ owners: ['acme'], token: TOKEN });
    expect(r.ok).toBe(true);
    expect(JSON.stringify(r)).not.toContain(TOKEN);
    const list = await b.listGitAccounts();
    expect(JSON.stringify(list)).not.toContain(TOKEN);
    expect(list.accounts).toEqual([
      expect.objectContaining({ host: 'github.com', login: 'second-user', owners: ['acme'] }),
    ]);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(readFileSync(file, 'utf8')).toContain(TOKEN);
    expect(refreshed()).toBe(1);
  });

  it('checks access to the known repos of the named owners only, and warns', async () => {
    const probed: string[] = [];
    const { b } = backend({
      status: (slug) => {
        probed.push(slug);
        return 404;
      },
    });
    const r = await b.addGitAccount({ owners: ['acme'], token: TOKEN });
    expect(probed).toEqual(['acme/widgets']);
    expect(r.ok && r.value.warnings.join(' ')).toContain('@second-user cannot read acme/widgets');
    expect(r.ok && r.value.account.lastCheck?.ok).toBe(false);
  });

  it('flags overbroad scopes', async () => {
    const { b } = backend();
    const r = await b.checkGitAccountToken({ owners: ['beta'], token: OTHER });
    expect(r.ok && r.value.overbroad).toEqual(['delete_repo']);
  });

  it('refuses a token GitHub rejects, without echoing it', async () => {
    const { b } = backend();
    const r = await b.addGitAccount({ owners: ['acme'], token: 'ghp_badbadbadbadbad' });
    expect(r).toEqual(expect.objectContaining({ ok: false, code: 'invalid_request' }));
    expect(JSON.stringify(r)).not.toContain('ghp_badbadbadbadbad');
    expect(existsSync(file)).toBe(false);
  });

  it('refuses a conflicting owner with 409, moves it with replace', async () => {
    const { b } = backend();
    await b.addGitAccount({ owners: ['acme'], token: TOKEN });
    const refused = await b.addGitAccount({ owners: ['acme'], token: OTHER });
    expect(refused).toEqual(expect.objectContaining({ ok: false, code: 'conflict' }));
    const moved = await b.addGitAccount({ owners: ['acme'], token: OTHER, replace: true });
    expect(moved.ok && moved.value.moved).toEqual([{ owner: 'acme', from: 'second-user' }]);
    expect((await b.listGitAccounts()).accounts.map((a) => a.login)).toEqual(['other-user']);
  });

  it('removes one owner, then the account with its last owner', async () => {
    const { b } = backend();
    await b.addGitAccount({ owners: ['acme', 'beta'], token: TOKEN });
    const one = await b.removeGitAccount('github.com', 'second-user', 'beta');
    expect(one.ok && one.value.accountRemoved).toBe(false);
    const all = await b.removeGitAccount('GitHub.com', 'Second-User');
    expect(all.ok && all.value.accountRemoved).toBe(true);
    expect((await b.listGitAccounts()).accounts).toEqual([]);
    expect((await b.removeGitAccount('github.com', 'second-user')).ok).toBe(false);
  });

  it('is unavailable off a control box in gh mode', async () => {
    const { b } = backend({ active: false });
    expect(await b.listGitAccounts()).toEqual({
      available: false,
      reason: 'not a control box',
      accounts: [],
    });
    const r = await b.addGitAccount({ owners: ['acme'], token: TOKEN });
    expect(r).toEqual({ ok: false, code: 'conflict', error: 'not a control box' });
  });
});

/** A fake `gh auth login` the test drives. */
class FakeGh extends EventEmitter {
  stdout = new PassThrough();
  stderr = new PassThrough();
  pid = 999_999;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  killed: NodeJS.Signals[] = [];
  kill(sig: NodeJS.Signals = 'SIGTERM'): boolean {
    this.killed.push(sig);
    this.signalCode = sig;
    this.emit('close', null);
    return true;
  }
  exit(code: number): void {
    this.exitCode = code;
    this.emit('close', code);
  }
}

describe('device sign-in', () => {
  function loginBackend(opts: { timeoutMs?: number } = {}) {
    const { b } = backend();
    const spawned: { args: string[]; env: NodeJS.ProcessEnv; gh: FakeGh }[] = [];
    const login = createGitAccountLoginBackend({
      save: (input, o) => b.saveGitAccount(input, o),
      file: () => file,
      inactiveReason: async () => 'off',
      spawnGh: (args, env) => {
        const gh = new FakeGh();
        spawned.push({ args, env, gh });
        // gh prints on stderr, like the real one without a TTY.
        setTimeout(() => {
          gh.stderr.write(
            '! First copy your one-time code: AB12-CD34\nOpen this URL to continue in your web browser: https://github.com/login/device\n',
          );
        }, 5);
        return gh as unknown as ChildProcess;
      },
      readToken: async () => TOKEN,
      isGhLogin: () => false,
      startWaitMs: 2_000,
      pollMs: 5,
      ...(opts.timeoutMs ? { timeoutMs: opts.timeoutMs } : {}),
    });
    return { login, spawned, b };
  }

  const until = async (cond: () => boolean): Promise<void> => {
    for (let i = 0; i < 200 && !cond(); i++) await new Promise((r) => setTimeout(r, 5));
  };

  it('parses the code and link gh prints', () => {
    expect(
      parseGhLoginOutput(
        '! First copy your one-time code: 57FE-7EFF\nOpen this URL to continue in your web browser: https://github.com/login/device\n',
      ),
    ).toEqual({ userCode: '57FE-7EFF', url: 'https://github.com/login/device' });
  });

  it('runs gh with no token, no browser and its own config', () => {
    const env = ghLoginEnv(
      {
        GH_TOKEN: 'a',
        GITHUB_TOKEN: 'b',
        GH_ENTERPRISE_TOKEN: 'c',
        PATH: '/bin',
      } as unknown as NodeJS.ProcessEnv,
      '/x/s',
    );
    expect(env.GH_TOKEN ?? env.GITHUB_TOKEN ?? env.GH_ENTERPRISE_TOKEN).toBeUndefined();
    expect(env.GH_CONFIG_DIR).toBe('/x/s');
    expect(env.GH_BROWSER).toBe('true');
    expect(env.GIT_CONFIG_GLOBAL).toBe('/x/s/gitconfig');
    expect(ghLoginArgs('github.com')).toEqual([
      'auth',
      'login',
      '--hostname',
      'github.com',
      '--git-protocol',
      'https',
      '--web',
      '--insecure-storage',
      '--skip-ssh-key',
    ]);
  });

  it('shows the code, stores the token on success and deletes the folder', async () => {
    const { login, spawned } = loginBackend();
    const start = await login.startGitAccountLogin({ owners: ['acme'] });
    expect(start.ok && start.value).toEqual(
      expect.objectContaining({
        state: 'waiting',
        userCode: 'AB12-CD34',
        url: 'https://github.com/login/device',
      }),
    );
    const session = start.ok ? start.value.session : '';
    expect(gitLoginFolderExists(file, session)).toBe(true);
    spawned[0]!.gh.exit(0);
    await until(() => !gitLoginFolderExists(file, session));
    let v = await login.getGitAccountLogin(session);
    await until(() => {
      void login.getGitAccountLogin(session).then((x) => (v = x));
      return v.ok && v.value.state === 'done';
    });
    expect(v.ok && v.value.state).toBe('done');
    expect(v.ok && v.value.result?.account.login).toBe('second-user');
    expect(JSON.stringify(v)).not.toContain(TOKEN);
    expect(gitLoginFolderExists(file, session)).toBe(false);
    expect(existsSync(join(dir, 'git-login', `${session}.pid`))).toBe(false);
  });

  it('a second start for the same owners joins the one in flight', async () => {
    const { login, spawned } = loginBackend();
    const a = await login.startGitAccountLogin({ owners: ['acme'] });
    const b = await login.startGitAccountLogin({ owners: ['ACME'] });
    expect(a.ok && b.ok && a.value.session === b.value.session).toBe(true);
    expect(spawned).toHaveLength(1);
  });

  it('refuses to join a sign-in in flight with a different --replace', async () => {
    const { login } = loginBackend();
    await login.startGitAccountLogin({ owners: ['acme'] });
    const r = await login.startGitAccountLogin({ owners: ['acme'], replace: true });
    expect(r).toEqual(expect.objectContaining({ ok: false, code: 'conflict' }));
  });

  it('cancel kills gh and deletes the folder', async () => {
    const { login, spawned } = loginBackend();
    const start = await login.startGitAccountLogin({ owners: ['acme'] });
    const session = start.ok ? start.value.session : '';
    const r = await login.cancelGitAccountLogin(session);
    expect(r.ok && r.value.state).toBe('cancelled');
    expect(spawned[0]!.gh.killed).toEqual(['SIGTERM']);
    expect(gitLoginFolderExists(file, session)).toBe(false);
    expect(existsSync(file)).toBe(false);
  });

  it('a failed sign-in is an error and cleans up', async () => {
    const { login, spawned } = loginBackend();
    const start = await login.startGitAccountLogin({ owners: ['acme'] });
    const session = start.ok ? start.value.session : '';
    spawned[0]!.gh.exit(1);
    await until(() => !gitLoginFolderExists(file, session));
    const v = await login.getGitAccountLogin(session);
    expect(v.ok && v.value.state).toBe('error');
    expect(existsSync(file)).toBe(false);
  });

  it('times out, kills gh and cleans up', async () => {
    const { login, spawned } = loginBackend({ timeoutMs: 50 });
    const start = await login.startGitAccountLogin({ owners: ['acme'] });
    const session = start.ok ? start.value.session : '';
    await until(() => spawned[0]!.gh.killed.length > 0);
    await until(() => !gitLoginFolderExists(file, session));
    const v = await login.getGitAccountLogin(session);
    expect(v.ok && v.value.state).toBe('error');
    expect(v.ok && v.value.error).toContain('expired');
  });

  it('a restart sweeps folders a previous hub left behind', async () => {
    const root = join(dir, 'git-login');
    mkdirSync(join(root, '0123456789abcdef'), { recursive: true });
    writeFileSync(join(root, '0123456789abcdef', 'hosts.yml'), 'oauth_token: leftover\n');
    writeFileSync(join(root, '0123456789abcdef.pid'), '999999\n');
    loginBackend();
    // The sweep deletes the two one after the other, in directory order.
    const left = (): string[] =>
      ['0123456789abcdef', '0123456789abcdef.pid'].filter((n) => existsSync(join(root, n)));
    await until(() => left().length === 0);
    expect(left()).toEqual([]);
  });
});
