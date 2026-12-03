// A box marked to lose a removed person's login: the mark file, and the
// fan-out, which never stores what such a box posts and asks for the login to
// be deleted now (the post shows the box is running).
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CredentialsFanout } from '../src/credentials-fanout.js';
import {
  dropLoginClear,
  loginClearMarks,
  loginClearOf,
  markLoginClear,
} from '../src/login-clear.js';

const login = (exp: number) =>
  JSON.stringify({
    claudeAiOauth: {
      accessToken: `t-${String(exp)}`,
      refreshToken: 'r',
      expiresAt: exp,
      accountUuid: 'acct-b',
      organizationUuid: 'org-b',
    },
  });
const payload = (content: string) => ({
  schema: 1,
  agent: 'claude',
  contentBase64: Buffer.from(content).toString('base64'),
});

describe('login-clear marks', () => {
  let dir: string;
  let path: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'login-clear-'));
    path = join(dir, 'hub', 'login-clear.json');
  });
  afterEach(() => rm(dir, { recursive: true, force: true }));

  it('adds, lists and drops per agent', async () => {
    expect(await loginClearOf('b1', path)).toEqual([]);
    await Promise.all([markLoginClear('b1', 'claude', path), markLoginClear('b1', 'codex', path)]);
    await markLoginClear('b1', 'claude', path);
    expect((await loginClearOf('b1', path)).sort()).toEqual(['claude', 'codex']);
    await dropLoginClear('b1', 'claude', path);
    expect(await loginClearOf('b1', path)).toEqual(['codex']);
    await dropLoginClear('b1', undefined, path);
    expect(await loginClearMarks(path)).toEqual({});
  });
});

describe('the fan-out and a marked box', () => {
  let dir: string;
  const runs: string[] = [];
  const cleared: string[] = [];
  let fanout: CredentialsFanout;
  const file = (a: string) => join(dir, `${a}.json`);

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'login-clear-fanout-'));
    await writeFile(file('bob_default'), login(100));
    runs.length = 0;
    cleared.length = 0;
    fanout = new CredentialsFanout({
      log: () => {},
      debounceMs: 60_000,
      runPropagate: async (_agent, box, account) => void runs.push(`${box}:${account}`),
      runRepush: async () => {},
      lastSwitch: () => Promise.resolve(undefined),
      backupPathFor: () => file('default'),
      accountBackupPathFor: (_agent, account) => file(account),
      accountKindFor: () => Promise.resolve('login'),
      accountsLock: (fn) => fn(),
      boxAccountFor: () => Promise.resolve('bob_default'),
      accountOwnership: () => Promise.resolve('owned'),
      pendingLoginClear: (box) => Promise.resolve(box === 'marked'),
      onPendingLoginClear: (box, agent) => void cleared.push(`${box}/${agent}`),
    });
  });
  afterEach(async () => {
    await fanout.flush();
    await rm(dir, { recursive: true, force: true });
  });

  it('never stores the login of a marked box, and asks for it to be deleted', async () => {
    const r = await fanout.handle('marked', payload(login(500)));
    expect(r).toEqual({ accepted: false, reason: 'login being removed' });
    expect(cleared).toEqual(['marked/claude']);
    expect(await readFile(file('bob_default'), 'utf8')).toBe(login(100));
    expect(runs).toEqual([]);
  });

  it('an unmarked box goes on as before', async () => {
    const r = await fanout.handle('other', payload(login(500)));
    expect(r.accepted).toBe(true);
    expect(cleared).toEqual([]);
  });
});
