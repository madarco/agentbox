import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  activateGitAccounts,
  deactivateGitAccounts,
  editGitAccounts,
  ghAccountSpawnEnv,
  ghForeignHost,
  findGitAccount,
  gitAccountEnv,
  gitAccountForRemote,
  gitAccountPin,
  gitAccountPinEnv,
  maskTokens,
  readGitAccountsSync,
  refreshGitAccountHelperEnv,
  type GitAccount,
} from '../src/git-accounts.js';
import { _resetGhReadyCacheForTests, resolveGhTarget, runHostGh } from '../src/gh.js';

// Made-up accounts only (this repo is public): `acme/*` belongs to the second
// login `second-user`; everything else uses the default token.
const SECOND_TOKEN = 'ghp_SECONDUSERtoken000000000000000000000';
const GHES_TOKEN = 'ghp_GHEStoken000000000000000000000000000';

function account(over: Partial<GitAccount> = {}): GitAccount {
  return {
    host: 'github.com',
    login: 'second-user',
    owners: ['acme'],
    token: SECOND_TOKEN,
    source: 'token',
    addedAt: '2026-11-30T00:00:00.000Z',
    ...over,
  };
}

let dir: string;
let env: NodeJS.ProcessEnv;

async function seed(accounts: GitAccount[]): Promise<string> {
  const file = join(dir, 'git-accounts.json');
  await editGitAccounts(file, () => ({ file: { version: 1, accounts }, result: null }));
  return file;
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'git-accounts-'));
  env = { PATH: process.env.PATH, HOME: dir };
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('store', () => {
  it('writes the file 0600 and reads it back', async () => {
    const file = await seed([account()]);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(readGitAccountsSync(file).accounts).toHaveLength(1);
  });

  it('matches owner case-insensitively, per host', () => {
    const accounts = [
      account(),
      account({ host: 'ghe.example.com', login: 'x', owners: ['acme'] }),
    ];
    expect(findGitAccount(accounts, 'GitHub.com', 'ACME')?.login).toBe('second-user');
    expect(findGitAccount(accounts, 'ghe.example.com', 'acme')?.login).toBe('x');
    expect(findGitAccount(accounts, 'github.com', 'other')).toBeNull();
  });

  it('a missing file is no accounts', () => {
    expect(readGitAccountsSync(join(dir, 'nope.json')).accounts).toEqual([]);
  });
});

describe('gitAccountEnv / ghAccountSpawnEnv', () => {
  it('leaves the env alone when the feature is off', async () => {
    const base = { ...env, GH_TOKEN: 'default' };
    expect(gitAccountEnv(base, 'https://github.com/acme/widgets')).toBe(base);
    expect(gitAccountPinEnv('https://github.com/acme/widgets', base)).toEqual({});
    expect((await ghAccountSpawnEnv(base, 'https://github.com/acme/widgets')).env).toBe(base);
  });

  it('gives gh the account token host-bound in a throwaway hosts.yml, never in env', async () => {
    const file = await seed([account()]);
    const base = {
      ...env,
      AGENTBOX_GIT_ACCOUNTS_FILE: file,
      GH_TOKEN: 'default',
      GITHUB_TOKEN: 'x',
      GH_ENTERPRISE_TOKEN: 'y',
    };
    const acme = await ghAccountSpawnEnv(base, 'git@github.com:Acme/widgets.git');
    for (const v of [
      'GH_TOKEN',
      'GITHUB_TOKEN',
      'GH_ENTERPRISE_TOKEN',
      'GITHUB_ENTERPRISE_TOKEN',
    ]) {
      expect(acme.env[v], v).toBeUndefined();
    }
    expect(acme.env.AGENTBOX_GIT_ACCOUNT_PIN).toBe('github.com/acme');
    expect(acme.env.GH_HOST).toBe('github.com');
    const cfg = acme.env.GH_CONFIG_DIR!;
    expect(statSync(cfg).mode & 0o777).toBe(0o700);
    const hosts = readFileSync(join(cfg, 'hosts.yml'), 'utf8');
    expect(statSync(join(cfg, 'hosts.yml')).mode & 0o777).toBe(0o600);
    expect(hosts).toContain('"github.com":');
    expect(hosts).toContain(`oauth_token: "${SECOND_TOKEN}"`);
    expect(hosts).toContain('user: "second-user"');
    await acme.cleanup();
    expect(existsSync(cfg)).toBe(false);
    const other = await ghAccountSpawnEnv(base, 'https://github.com/someone/thing');
    expect(other.env.GH_TOKEN).toBe('default');
    expect(other.env.GH_CONFIG_DIR).toBeUndefined();
    expect(other.env.AGENTBOX_GIT_ACCOUNT_PIN).toBe('github.com/someone');
  });

  it('binds a GHES account to its host, with no enterprise token variable', async () => {
    const file = await seed([account({ host: 'ghe.example.com', login: 'e', token: GHES_TOKEN })]);
    const out = await ghAccountSpawnEnv(
      { ...env, AGENTBOX_GIT_ACCOUNTS_FILE: file, GH_ENTERPRISE_TOKEN: 'other' },
      'https://ghe.example.com:8443/acme/widgets.git',
    );
    expect(out.env.GH_ENTERPRISE_TOKEN).toBeUndefined();
    expect(out.env.GH_HOST).toBe('ghe.example.com');
    expect(readFileSync(join(out.env.GH_CONFIG_DIR!, 'hosts.yml'), 'utf8')).toMatch(
      /^"ghe\.example\.com":\n/,
    );
    await out.cleanup();
  });

  it('pins an unparseable or missing origin to the default', () => {
    expect(gitAccountPin(undefined)).toBe('-');
    expect(gitAccountPin('')).toBe('-');
    expect(gitAccountPin('not a url')).toBe('-');
  });
});

describe('helper env', () => {
  it('installs a reset + helper + useHttpPath per host with an account, keeping earlier entries', async () => {
    const e: NodeJS.ProcessEnv = {
      ...env,
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'core.pager',
      GIT_CONFIG_VALUE_0: 'cat',
    };
    const hubDir = join(dir, 'hub');
    const { file } = activateGitAccounts(hubDir, e);
    expect(e.GIT_CONFIG_COUNT).toBe('1');
    await editGitAccounts(file, () => ({
      file: { version: 1, accounts: [account()] },
      result: null,
    }));
    expect(refreshGitAccountHelperEnv(e)).toEqual(['github.com']);
    expect(e.GIT_CONFIG_COUNT).toBe('4');
    expect(e.GIT_CONFIG_KEY_0).toBe('core.pager');
    expect(e.GIT_CONFIG_KEY_1).toBe('credential.https://github.com.helper');
    expect(e.GIT_CONFIG_VALUE_1).toBe('');
    expect(e.GIT_CONFIG_VALUE_2).toContain('git-credential-agentbox.cjs');
    expect(e.GIT_CONFIG_VALUE_2).not.toContain(SECOND_TOKEN);
    expect(e.GIT_CONFIG_KEY_3).toBe('credential.https://github.com.useHttpPath');
    // Removing the last account drops the entries again.
    await editGitAccounts(file, () => ({ file: { version: 1, accounts: [] }, result: null }));
    refreshGitAccountHelperEnv(e);
    expect(e.GIT_CONFIG_COUNT).toBe('1');
    expect(e.GIT_CONFIG_KEY_1).toBeUndefined();
  });
});

describe('credential helper (run for real)', () => {
  let hubEnv: NodeJS.ProcessEnv;
  beforeEach(async () => {
    // The machine's own helper stands in for `gh auth setup-git`: it answers
    // DEFAULT for github.com, exactly as before the hub installed its helper.
    const gitconfig = join(dir, '.gitconfig');
    writeFileSync(
      gitconfig,
      '[credential "https://github.com"]\n\thelper = "!f() { echo username=x; echo password=DEFAULT; }; f"\n',
    );
    hubEnv = { ...env, GIT_CONFIG_GLOBAL: gitconfig, GIT_CONFIG_NOSYSTEM: '1' };
    const { file } = activateGitAccounts(join(dir, 'hub'), hubEnv);
    await editGitAccounts(file, () => ({
      file: { version: 1, accounts: [account()] },
      result: null,
    }));
    refreshGitAccountHelperEnv(hubEnv);
  });

  function fill(path: string, pin?: string): string {
    const r = spawnSync('git', ['credential', 'fill'], {
      input: `protocol=https\nhost=github.com\npath=${path}\n\n`,
      env: {
        ...hubEnv,
        ...(pin ? { AGENTBOX_GIT_ACCOUNT_PIN: pin } : {}),
        GIT_TERMINAL_PROMPT: '0',
      },
      encoding: 'utf8',
    });
    return /^password=(.*)$/m.exec(r.stdout)?.[1] ?? `<none: ${r.stderr.trim()}>`;
  }

  it('answers the account token for a pinned request of the same owner', () => {
    expect(fill('acme/widgets.git', 'github.com/acme')).toBe(SECOND_TOKEN);
    expect(fill('ACME/other.git', 'github.com/Acme')).toBe(SECOND_TOKEN);
  });

  it('falls back to the machine default with no pin (fails closed)', () => {
    expect(fill('acme/widgets.git')).toBe('DEFAULT');
  });

  it('a box on a default repo cannot reach the account by naming another URL', () => {
    expect(fill('acme/widgets.git', 'github.com/someone')).toBe('DEFAULT');
    expect(fill('acme/widgets.git', '-')).toBe('DEFAULT');
  });

  it("a box on an account repo gets the default for another owner's repo", () => {
    expect(fill('someone/thing.git', 'github.com/acme')).toBe('DEFAULT');
  });

  it("forwards the machine helper's other attributes, and its quit", () => {
    const cfg = join(dir, '.gitconfig');
    writeFileSync(
      cfg,
      '[credential "https://github.com"]\n\thelper = "!f() { cat >/dev/null; echo username=x; echo password=DEFAULT; ' +
        'echo password_expiry_utc=2000000000; echo oauth_refresh_token=REFRESH; }; f"\n',
    );
    // Our helper is first in git's list; ask it directly for what it hands back.
    const helper = join(dir, 'hub', 'git-credential-agentbox.cjs');
    const ask = (): string =>
      spawnSync(process.execPath, [helper, join(dir, 'hub', 'git-accounts.json'), 'get'], {
        input: 'protocol=https\nhost=github.com\npath=someone/thing.git\n',
        env: hubEnv,
        encoding: 'utf8',
      }).stdout;
    const out = ask();
    expect(out).toContain('password=DEFAULT');
    expect(out).toContain('password_expiry_utc=2000000000');
    expect(out).toContain('oauth_refresh_token=REFRESH');
    expect(out).not.toMatch(/^(protocol|host|path)=/m);
    writeFileSync(
      cfg,
      '[credential "https://github.com"]\n\thelper = "!f() { cat >/dev/null; echo quit=1; }; f"\n',
    );
    expect(ask()).toBe('quit=1\n');
  });

  it("passes the path to the machine's helpers, and forwards a default credential's erase", () => {
    const log = join(dir, 'machine.log');
    writeFileSync(
      join(dir, '.gitconfig'),
      `[credential "https://github.com"]\n\tuseHttpPath = true\n\thelper = "!f() { echo \\"$1 $(cat | tr '\\\\n' ' ')\\" >> ${log}; echo username=x; echo password=DEFAULT; }; f"\n`,
    );
    expect(fill('someone/thing.git')).toBe('DEFAULT');
    const run = (op: string, password: string): void => {
      spawnSync('git', ['credential', op], {
        input: `protocol=https\nhost=github.com\npath=someone/thing.git\nusername=x\npassword=${password}\n\n`,
        env: hubEnv,
        encoding: 'utf8',
      });
    };
    run('reject', 'DEFAULT');
    run('reject', SECOND_TOKEN);
    const seen = readFileSync(log, 'utf8');
    expect(seen).toContain('get protocol=https host=github.com path=someone/thing.git');
    expect(seen).toContain('erase protocol=https host=github.com path=someone/thing.git');
    // An account's token is never handed to the machine's helpers.
    expect(seen).not.toContain(SECOND_TOKEN);
  });
});

describe('gh spawns pick the account from the registered origin only', () => {
  let saved: NodeJS.ProcessEnv;
  beforeEach(async () => {
    saved = { ...process.env };
    const bin = join(dir, 'bin');
    spawnSync('mkdir', ['-p', bin]);
    // A fake gh that reports which token it was given.
    writeFileSync(
      join(bin, 'gh'),
      '#!/bin/sh\nh=none; [ -n "$GH_CONFIG_DIR" ] && h=$(sed -n \'s/^    oauth_token: "\\(.*\\)"/\\1/p\' "$GH_CONFIG_DIR/hosts.yml")\n' +
        'echo "token=${GH_TOKEN:-none} hosts=$h pin=${AGENTBOX_GIT_ACCOUNT_PIN:-none}"\n',
    );
    chmodSync(join(bin, 'gh'), 0o755);
    const file = await seed([account()]);
    process.env.PATH = `${bin}:${saved.PATH ?? ''}`;
    process.env.GH_TOKEN = 'DEFAULT';
    process.env.AGENTBOX_GIT_ACCOUNTS_FILE = file;
    _resetGhReadyCacheForTests();
  });
  afterEach(() => {
    process.env = saved;
    _resetGhReadyCacheForTests();
  });

  it('a box registered on a default repo runs `gh api repos/acme/...` with the default token', async () => {
    const r = await runHostGh(['api', 'repos/acme/widgets'], dir, {
      accountFor: 'https://github.com/someone/thing.git',
    });
    expect(r.stdout.trim()).toBe('token=DEFAULT hosts=none pin=github.com/someone');
  });

  it('a box registered on acme/* gets the second account, whatever --repo says', async () => {
    const r = await runHostGh(['--repo', 'someone/thing', 'pr', 'list'], dir, {
      accountFor: 'git@github.com:acme/widgets.git',
    });
    expect(r.stdout.trim()).toBe(`token=none hosts=${SECOND_TOKEN} pin=github.com/acme`);
  });

  it('a box with no registered origin gets the default and a default-only pin', async () => {
    const r = await runHostGh(['api', 'user'], dir, { accountFor: '' });
    expect(r.stdout.trim()).toBe('token=DEFAULT hosts=none pin=-');
  });

  it('readiness for an account origin does not depend on the default login', async () => {
    delete process.env.GH_TOKEN;
    expect(gitAccountForRemote('https://github.com/acme/widgets')?.login).toBe('second-user');
    const target = await resolveGhTarget('https://github.com/acme/widgets');
    expect(target).toEqual({ host: null, error: null });
  });
});

describe('ghForeignHost', () => {
  const origin = 'https://github.com/acme/widgets.git';
  it('finds a host other than the registered origin in any spelling', () => {
    expect(ghForeignHost(['api', 'https://other.example/x'], origin)).toBe('other.example');
    expect(ghForeignHost(['api', '--hostname', 'other.example', 'user'], origin)).toBe(
      'other.example',
    );
    expect(ghForeignHost(['api', '--hostname=Other.Example', 'user'], origin)).toBe(
      'other.example',
    );
    expect(ghForeignHost(['-R', 'other.example/acme/w', 'pr', 'list'], origin)).toBe(
      'other.example',
    );
    expect(ghForeignHost(['--repo=other.example/acme/w', 'pr', 'list'], origin)).toBe(
      'other.example',
    );
    expect(ghForeignHost(['-Rother.example/acme/w', 'pr', 'list'], origin)).toBe('other.example');
    expect(ghForeignHost(['repo', 'clone', 'other.example/acme/w'], origin)).toBe('other.example');
    expect(ghForeignHost(['pr', 'view', 'https://x:y@other.example/acme/w/pull/1'], origin)).toBe(
      'other.example',
    );
  });
  it('lets through the origin host and ordinary arguments', () => {
    expect(ghForeignHost(['api', 'https://api.github.com/x'], origin)).toBeNull();
    expect(ghForeignHost(['api', 'https://uploads.github.com/x'], origin)).toBeNull();
    // A link in a flag's text is not a target.
    expect(
      ghForeignHost(
        ['pr', 'create', '--title', 'bump node.js/x/y', '--body', 'see https://sentry.io/issues/1'],
        origin,
      ),
    ).toBeNull();
    expect(
      ghForeignHost(['issue', 'comment', '1', '--body=https://docs.example/a'], origin),
    ).toBeNull();
    // No registered origin: no account can be at stake.
    expect(ghForeignHost(['api', 'https://other.example/x'], undefined)).toBeNull();
    expect(ghForeignHost(['pr', 'view', 'https://github.com/acme/w/pull/1'], origin)).toBeNull();
    expect(ghForeignHost(['-R', 'someone/thing', 'issue', 'list'], origin)).toBeNull();
    expect(
      ghForeignHost(['release', 'upload', 'v1', './dist/a/b.tgz', 'dist/x/y.zip'], origin),
    ).toBeNull();
    expect(ghForeignHost(['api', 'repos/acme/widgets/contents/docs/a.md'], origin)).toBeNull();
  });
});

describe('deactivateGitAccounts', () => {
  it("removes the hub's helper entries and variables and keeps everyone else's", async () => {
    const e: NodeJS.ProcessEnv = {
      ...env,
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'core.pager',
      GIT_CONFIG_VALUE_0: 'cat',
    };
    const { file } = activateGitAccounts(join(dir, 'hub'), e);
    await editGitAccounts(file, () => ({
      file: { version: 1, accounts: [account()] },
      result: null,
    }));
    refreshGitAccountHelperEnv(e);
    e.GIT_CONFIG_KEY_4 = 'user.name';
    e.GIT_CONFIG_VALUE_4 = 'later';
    e.GIT_CONFIG_COUNT = '5';
    // As if inherited: the base marker is gone, the entries are found by the helper name.
    delete e.AGENTBOX_GIT_CONFIG_BASE;
    deactivateGitAccounts(e);
    expect(e.GIT_CONFIG_COUNT).toBe('2');
    expect([e.GIT_CONFIG_KEY_0, e.GIT_CONFIG_KEY_1]).toEqual(['core.pager', 'user.name']);
    expect(e.GIT_CONFIG_KEY_2).toBeUndefined();
    expect(e.AGENTBOX_GIT_ACCOUNTS_FILE).toBeUndefined();
    expect(e.AGENTBOX_GIT_CREDENTIAL_HELPER).toBeUndefined();
  });
});

describe('maskTokens', () => {
  it('masks token shapes, URL userinfo and exact secrets', () => {
    expect(maskTokens(`fatal: ${SECOND_TOKEN} https://x:abc@github.com/a/b`)).toBe(
      'fatal: ghp_*** https://***@github.com/a/b',
    );
    expect(maskTokens('a plainsecretvalue b', ['plainsecretvalue'])).toBe('a *** b');
  });
});

describe('gitAccountPinEnvForRepo', () => {
  it("pins only the hub's own clone; any other checkout gets the default", async () => {
    const { gitAccountPinEnvForRepo } = await import('@agentbox/sandbox-core');
    const e = { ...env, AGENTBOX_GIT_ACCOUNTS_FILE: join(dir, 'f.json') };
    const make = (name: string): string => {
      const repo = join(dir, name);
      spawnSync('git', ['init', '-q', repo]);
      spawnSync('git', [
        '-C',
        repo,
        'remote',
        'add',
        'origin',
        'https://github.com/acme/widgets.git',
      ]);
      return repo;
    };
    expect(await gitAccountPinEnvForRepo(make('agentbox-hub-worker-job1'), e)).toEqual({
      AGENTBOX_GIT_ACCOUNT_PIN: 'github.com/acme',
    });
    // A project folder (whose .git a docker box may share and rewrite).
    expect(await gitAccountPinEnvForRepo(make('project'), e)).toEqual({
      AGENTBOX_GIT_ACCOUNT_PIN: '-',
    });
    expect(await gitAccountPinEnvForRepo(make('off'), env)).toEqual({});
  });
});
