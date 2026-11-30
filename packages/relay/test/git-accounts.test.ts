import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  activateGitAccounts,
  editGitAccounts,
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

describe('gitAccountEnv', () => {
  it('leaves the env alone when the feature is off', () => {
    const base = { ...env, GH_TOKEN: 'default' };
    expect(gitAccountEnv(base, 'https://github.com/acme/widgets', { gh: true })).toBe(base);
    expect(gitAccountPinEnv('https://github.com/acme/widgets', base)).toEqual({});
  });

  it('gives gh the account token only for the registered owner', async () => {
    const file = await seed([account()]);
    const base = {
      ...env,
      AGENTBOX_GIT_ACCOUNTS_FILE: file,
      GH_TOKEN: 'default',
      GITHUB_TOKEN: 'x',
    };
    const acme = gitAccountEnv(base, 'git@github.com:Acme/widgets.git', { gh: true });
    expect(acme.GH_TOKEN).toBe(SECOND_TOKEN);
    expect(acme.GITHUB_TOKEN).toBeUndefined();
    expect(acme.AGENTBOX_GIT_ACCOUNT_PIN).toBe('github.com/acme');
    const other = gitAccountEnv(base, 'https://github.com/someone/thing', { gh: true });
    expect(other.GH_TOKEN).toBe('default');
    expect(other.AGENTBOX_GIT_ACCOUNT_PIN).toBe('github.com/someone');
  });

  it('uses GH_ENTERPRISE_TOKEN on a GHES host', async () => {
    const file = await seed([account({ host: 'ghe.example.com', login: 'e', token: GHES_TOKEN })]);
    const out = gitAccountEnv(
      { ...env, AGENTBOX_GIT_ACCOUNTS_FILE: file },
      'https://ghe.example.com:8443/acme/widgets.git',
      { gh: true },
    );
    expect(out.GH_ENTERPRISE_TOKEN).toBe(GHES_TOKEN);
    expect(out.GH_TOKEN).toBeUndefined();
    expect(out.GH_HOST).toBe('ghe.example.com');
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
      '#!/bin/sh\necho "token=${GH_TOKEN:-none} pin=${AGENTBOX_GIT_ACCOUNT_PIN:-none}"\n',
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
    expect(r.stdout.trim()).toBe('token=DEFAULT pin=github.com/someone');
  });

  it('a box registered on acme/* gets the second account, whatever --repo says', async () => {
    const r = await runHostGh(['--repo', 'someone/thing', 'pr', 'list'], dir, {
      accountFor: 'git@github.com:acme/widgets.git',
    });
    expect(r.stdout.trim()).toBe(`token=${SECOND_TOKEN} pin=github.com/acme`);
  });

  it('a box with no registered origin gets the default and a default-only pin', async () => {
    const r = await runHostGh(['api', 'user'], dir, { accountFor: '' });
    expect(r.stdout.trim()).toBe('token=DEFAULT pin=-');
  });

  it('readiness for an account origin does not depend on the default login', async () => {
    delete process.env.GH_TOKEN;
    expect(gitAccountForRemote('https://github.com/acme/widgets')?.login).toBe('second-user');
    const target = await resolveGhTarget('https://github.com/acme/widgets');
    expect(target).toEqual({ host: null, error: null });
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
