// Subscriptions by owner on the hub: who may act on an account, a person's own
// default login, their import, the upgrade, and the reassign step that moves a
// box onto its new owner's subscriptions (and stops before anything changes
// when that person has none).
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const TEST_HOME = await mkdtemp(join(tmpdir(), 'agentbox-sub-owners-'));
const REAL_HOME = process.env['HOME'];
process.env['HOME'] = TEST_HOME;

vi.mock('../app/(iam)/lib/people', () => ({
  firstOwnerId: () => Promise.resolve('u-a'),
  userNames: (ids: string[]) =>
    Promise.resolve(new Map(ids.map((id) => [id, id === 'u-b' ? 'Bob' : 'Alice']))),
  authMarker: () => ({ done: () => Promise.resolve(false), mark: () => Promise.resolve() }),
  isMember: () => Promise.resolve(true),
}));

const owners = await import('../app/(subscriptions)/lib/account-owners');
const { readAccounts, readAccountSecret, upsertAccount, writeAccountSecret } =
  await import('@agentbox/sandbox-core');
const { assignSteps, createAssignBackend, registerAssignStep } =
  await import('../app/(boxes)/lib/assign');
const { subscriptionsAssignStep } =
  await import('../app/(subscriptions)/lib/subscription-reassign');

const login = (who: string, exp: number) =>
  JSON.stringify({
    claudeAiOauth: {
      accessToken: who,
      refreshToken: 'r',
      expiresAt: exp,
      accountUuid: `acct-${who}`,
      organizationUuid: `org-${who}`,
    },
  });
const row = (id: string, ownerUserId?: string, extra: Record<string, unknown> = {}) => ({
  agent: 'claude',
  id,
  kind: 'login' as const,
  createdAt: '2026-12-03T00:00:00.000Z',
  ...(ownerUserId ? { ownerUserId } : {}),
  ...extra,
});
const caller = (userId: string | null, admin = false) => ({ userId, admin, firstOwner: 'u-a' });

beforeEach(async () => {
  await rm(join(TEST_HOME, '.agentbox'), { recursive: true, force: true });
});
afterAll(async () => {
  process.env['HOME'] = REAL_HOME;
  await rm(TEST_HOME, { recursive: true, force: true });
});

describe('who may act on an account', () => {
  it('its owner or an admin; an unowned row is the first owner', async () => {
    await upsertAccount(row('work', 'u-a'));
    await upsertAccount(row('legacy'));
    expect(await owners.accountActionProblem(caller('u-a'), 'claude', 'work')).toBeNull();
    expect(await owners.accountActionProblem(caller('u-b'), 'claude', 'work')).toMatch(
      /another person/,
    );
    expect(await owners.accountActionProblem(caller('u-b', true), 'claude', 'work')).toBeNull();
    expect(await owners.accountActionProblem(caller('u-b'), 'claude', 'legacy')).toMatch(
      /another person/,
    );
    expect(await owners.accountActionProblem(caller('u-b'), 'claude', 'default')).toMatch(
      /another person/,
    );
    // No users: nothing is owned.
    expect(
      await owners.accountActionProblem(
        { userId: null, admin: false, firstOwner: null },
        'claude',
        'work',
      ),
    ).toBeNull();
  });

  it("files a second person's `work` as work_2, and finds it by name for them", async () => {
    await upsertAccount(row('work', 'u-a'));
    const f = await readAccounts();
    expect(owners.idForOwner(f, 'claude', 'work', 'u-b', 'u-a')).toEqual({
      id: 'work_2',
      name: 'work',
    });
    expect(owners.idForOwner(f, 'claude', 'work', 'u-a', 'u-a')).toMatchObject({ id: 'work' });
  });
});

describe("a person's own import", () => {
  it('puts their default into their own default login and their names into their own rows', async () => {
    await upsertAccount(row('work', 'u-a'));
    await writeAccountSecret('claude', 'work', login('a2', 100));
    const results = await owners.importForPerson(
      'u-b',
      [
        { agent: 'claude', id: 'default', kind: 'login', secret: login('b1', 100), machine: 'm-b' },
        { agent: 'claude', id: 'work', kind: 'login', secret: login('b2', 100), machine: 'm-b' },
      ],
      'u-a',
    );
    expect(results.map((r) => [r.id, r.hubId, r.action])).toEqual([
      ['default', 'bob_default', 'updated'],
      ['work', 'work_2', 'created'],
    ]);
    const f = await readAccounts();
    expect(f.accounts.find((a) => a.id === 'bob_default')).toMatchObject({
      ownerUserId: 'u-b',
      personalDefault: true,
    });
    expect(f.accounts.find((a) => a.id === 'work_2')).toMatchObject({
      ownerUserId: 'u-b',
      name: 'work',
    });
    // A's `work` is untouched.
    expect(await readAccountSecret('claude', 'work')).toBe(login('a2', 100));
    // An older copy of B's login is kept out.
    const again = await owners.importForPerson(
      'u-b',
      [{ agent: 'claude', id: 'default', kind: 'login', secret: login('b1', 50), machine: 'm-b' }],
      'u-a',
    );
    expect(again[0]!.action).toBe('kept');
  });

  it("keeps a person's choice for their own new boxes", async () => {
    const path = join(TEST_HOME, '.agentbox', 'hub', 'choices.json');
    expect(await owners.setPersonalChoice('u-b', 'claude', 'work_2', path)).toEqual({
      claude: 'work_2',
    });
    expect(await owners.personalChoices('u-b', path)).toEqual({ claude: 'work_2' });
    expect(await owners.personalChoices('u-a', path)).toEqual({});
    expect(await owners.setPersonalChoice('u-b', 'claude', null, path)).toEqual({});
  });
});

describe('the owner upgrade', () => {
  it('gives every named account from before owners to the first owner, once', async () => {
    await upsertAccount(row('work'));
    await upsertAccount(row('mine', 'u-b'));
    let marked = false;
    const deps = {
      firstOwner: () => Promise.resolve('u-a'),
      marker: { done: () => Promise.resolve(marked), mark: async () => void (marked = true) },
      log: () => {},
    };
    expect(await owners.backfillAccountOwners(deps)).toBe(1);
    const f = await readAccounts();
    expect(f.accounts.find((a) => a.id === 'work')?.ownerUserId).toBe('u-a');
    expect(f.accounts.find((a) => a.id === 'mine')?.ownerUserId).toBe('u-b');
    expect(await owners.backfillAccountOwners(deps)).toBeNull();
  });
});

describe('the subscriptions step of a reassign', () => {
  let switches: string[];
  let hasLogin: (account: string) => boolean;
  let choices: Record<string, string>;
  let clearProblem: string | null;
  const TENANT = { organizationId: 'org_default', teamId: null };

  if (!assignSteps().some((s) => s.name === 'subscriptions')) {
    registerAssignStep(
      subscriptionsAssignStep(() => ({
        firstOwner: () => Promise.resolve('u-a'),
        accounts: () => readAccounts(),
        choices: () => Promise.resolve(choices),
        hasLogin: (_agent, account) => Promise.resolve(hasLogin(account)),
        agentSpec: (agent) => (agent === 'claude' ? ({ credential: {} } as never) : undefined),
        switchAccount: async (boxId, req) => {
          switches.push(`${boxId}:${req.agent ?? ''}:${req.account}`);
          return { kind: 'ok', boxId, agent: req.agent ?? 'claude' } as never;
        },
        personName: (id) => Promise.resolve(id === 'u-b' ? 'Bob' : 'Alice'),
        loginClearProblem: () => Promise.resolve(clearProblem),
        clearLoginFile: (boxId, agent, opts) => {
          switches.push(`${boxId}:${agent}:cleared${opts.stopSession ? '+stopped' : ''}`);
          return Promise.resolve('cleared' as const);
        },
      })),
    );
  }

  function world() {
    let owner = 'u-a';
    const deps = {
      getRegistration: async () =>
        ({ boxId: 'b1', token: 't', name: 'b1', ownerUserId: owner, agents: ['claude'] }) as never,
      putRegistration: async (r: { ownerUserId?: string }) => void (owner = r.ownerUserId ?? owner),
      getRecord: async () =>
        ({
          id: 'b1',
          name: 'b1',
          ownerUserId: owner,
          agents: ['claude'],
          accounts: { claude: 'work' },
        }) as never,
      setRecordOwner: async (_id: string, u: string) => void (owner = u),
      recordAssigned: async () => undefined,
      notify: () => undefined,
      detachClients: async () => 0,
      isMember: async () => true,
    };
    return { deps, owner: () => owner };
  }

  beforeEach(() => {
    switches = [];
    hasLogin = () => true;
    choices = {};
    clearProblem = null;
  });
  afterEach(() => undefined);

  it("moves the box onto the new owner's own default login", async () => {
    await upsertAccount(row('work', 'u-a'));
    await upsertAccount(row('bob_default', 'u-b', { personalDefault: true }));
    const w = world();
    const backend = createAssignBackend(w.deps);
    await backend.assignBox('b1', { userId: 'u-b' }, { userId: 'u-a', tenant: TENANT });
    await backend.settled('b1');
    const job = backend.assignStatus('b1')!;
    expect(job.status).toBe('done');
    expect(w.owner()).toBe('u-b');
    expect(switches).toEqual(['b1:claude:bob_default']);
  });

  it("deletes the previous owner's login file once the box is on the token account", async () => {
    await upsertAccount(row('work', 'u-a'));
    await upsertAccount(row('bob_key', 'u-b', { kind: 'api-key' }));
    choices = { claude: 'bob_key' };
    const w = world();
    const backend = createAssignBackend(w.deps);
    await backend.assignBox('b1', { userId: 'u-b' }, { userId: 'u-a', tenant: TENANT });
    await backend.settled('b1');
    expect(backend.assignStatus('b1')!.status).toBe('done');
    // After the switch, so a failed switch keeps the box on a login it still has.
    // The fake switch reports no restart, so the session ends with the file.
    expect(switches).toEqual(['b1:claude:bob_key', 'b1:claude:cleared+stopped']);
  });

  it('treats a previous account the store no longer has as a login', async () => {
    await upsertAccount(row('bob_key', 'u-b', { kind: 'api-key' }));
    choices = { claude: 'bob_key' };
    const w = world();
    const backend = createAssignBackend(w.deps);
    await backend.assignBox('b1', { userId: 'u-b' }, { userId: 'u-a', tenant: TENANT });
    await backend.settled('b1');
    expect(switches).toContain('b1:claude:cleared+stopped');
  });

  it('stops before the owner changes when the login cannot be deleted', async () => {
    await upsertAccount(row('work', 'u-a'));
    await upsertAccount(row('bob_key', 'u-b', { kind: 'api-key' }));
    choices = { claude: 'bob_key' };
    clearProblem = 'the box is not running';
    const w = world();
    const backend = createAssignBackend(w.deps);
    await backend.assignBox('b1', { userId: 'u-b' }, { userId: 'u-a', tenant: TENANT });
    await backend.settled('b1');
    const job = backend.assignStatus('b1')!;
    expect(job.status).toBe('failed');
    expect(job.error).toMatch(/claude: the box is not running/);
    expect(w.owner()).toBe('u-a');
    expect(switches).toEqual([]);
  });

  it('leaves the login file alone when moving onto another login', async () => {
    await upsertAccount(row('work', 'u-a'));
    await upsertAccount(row('bob_work', 'u-b'));
    choices = { claude: 'bob_work' };
    const w = world();
    const backend = createAssignBackend(w.deps);
    await backend.assignBox('b1', { userId: 'u-b' }, { userId: 'u-a', tenant: TENANT });
    await backend.settled('b1');
    expect(switches).toEqual(['b1:claude:bob_work']);
  });

  it('stops before the owner changes when the new owner has no login', async () => {
    await upsertAccount(row('work', 'u-a'));
    const w = world();
    const backend = createAssignBackend(w.deps);
    await backend.assignBox('b1', { userId: 'u-b' }, { userId: 'u-a', tenant: TENANT });
    await backend.settled('b1');
    const job = backend.assignStatus('b1')!;
    expect(job.status).toBe('failed');
    expect(job.error).toMatch(/Bob has no claude login.*hub credentials push/);
    expect(w.owner()).toBe('u-a');
    expect(switches).toEqual([]);
    // A row with no stored login counts as none.
    await upsertAccount(row('bob_default', 'u-b', { personalDefault: true }));
    hasLogin = (account) => account !== 'bob_default';
    const again = createAssignBackend(w.deps);
    await again.assignBox('b1', { userId: 'u-b' }, { userId: 'u-a', tenant: TENANT });
    await again.settled('b1');
    expect(again.assignStatus('b1')!.status).toBe('failed');
    expect(w.owner()).toBe('u-a');
  });
});

describe('the account a caller means', () => {
  it("their own row by id or by the name they gave it; another person's only for an admin", async () => {
    await upsertAccount(row('work', 'u-a'));
    await upsertAccount(row('work_2', 'u-b', { name: 'work' }));
    await upsertAccount(row('bob_default', 'u-b', { personalDefault: true }));
    const f = await readAccounts();
    expect(owners.accountMeant(caller('u-b'), f, 'claude', 'work')).toEqual({
      id: 'work_2',
      existing: true,
    });
    expect(owners.accountMeant(caller('u-a'), f, 'claude', 'work')).toEqual({
      id: 'work',
      existing: true,
    });
    expect(owners.accountMeant(caller('u-b'), f, 'claude', 'default')).toEqual({
      id: 'bob_default',
      existing: true,
    });
    expect(owners.accountMeant(caller('u-c'), f, 'claude', 'work_2')).toMatchObject({
      problem: expect.stringMatching(/another person/),
    });
    expect(owners.accountMeant(caller('u-c', true), f, 'claude', 'work_2')).toEqual({
      id: 'work_2',
      existing: true,
    });
    // A name nobody has: a new row of theirs.
    expect(owners.accountMeant(caller('u-b'), f, 'claude', 'home')).toEqual({
      id: 'home',
      create: true,
    });
    // A name someone else has: a suffixed row of theirs.
    expect(owners.accountMeant(caller('u-c'), f, 'claude', 'work')).toMatchObject({
      problem: expect.stringMatching(/another person/),
    });
  });
});

describe('hub-built boxes and the accounts they get', () => {
  it("never gives the first owner's box another person's account by id", async () => {
    const { firstOwnersOwnAccounts } = await import('../lib/hub-worker');
    await upsertAccount(row('work', 'u-b'));
    await upsertAccount(row('work_2', 'u-a', { name: 'work' }));
    const seed = { ownerUserId: 'u-a', firstOwner: 'u-a' };
    expect(await firstOwnersOwnAccounts({ claude: 'work' }, seed)).toEqual({ claude: 'work_2' });
    expect(await firstOwnersOwnAccounts({ claude: 'default' }, seed)).toEqual({
      claude: 'default',
    });
    await upsertAccount(row('home', 'u-b'));
    await expect(firstOwnersOwnAccounts({ claude: 'home' }, seed)).rejects.toThrow(
      /belongs to another person/,
    );
    // No users: unchanged.
    expect(
      await firstOwnersOwnAccounts({ claude: 'home' }, { ownerUserId: null, firstOwner: null }),
    ).toEqual({ claude: 'home' });
  });

  it('lets a cold create, or one with an env key, run on a member without a stored login', async () => {
    const { resolveOwnerWorkerAccounts } = await import('../lib/hub-worker');
    const seed = { ownerUserId: 'u-b', firstOwner: 'u-a' };
    await expect(
      resolveOwnerWorkerAccounts({ agents: ['claude'], names: undefined, seedOwner: seed }),
    ).rejects.toThrow(/Bob has no claude login/);
    const cold = await resolveOwnerWorkerAccounts({
      agents: ['claude'],
      names: undefined,
      seedOwner: seed,
      startsSession: false,
    });
    expect(cold).toEqual({ claude: 'bob_default' });
    expect(
      await resolveOwnerWorkerAccounts({
        agents: ['claude'],
        names: undefined,
        seedOwner: seed,
        envAuth: true,
      }),
    ).toEqual({ claude: 'bob_default' });
  });

  it("refuses a bad item in a person's import instead of storing it", async () => {
    const results = await owners.importForPerson(
      'u-b',
      [
        { agent: 'claude', id: 'default', kind: 'login', secret: 'garbage', machine: 'm-b' },
        { agent: 'claude', id: 'Bad Id!', kind: 'login', secret: login('b', 1), machine: 'm-b' },
      ],
      'u-a',
    );
    expect(results.map((r) => r.action)).toEqual(['refused', 'refused']);
    expect((await readAccounts()).accounts.some((a) => a.ownerUserId === 'u-b')).toBe(false);
  });
});

describe('the accounts routes act on the account the caller means', () => {
  const env = { ...process.env };
  const calls: string[] = [];
  beforeEach(() => {
    calls.length = 0;
    process.env.AGENTBOX_HUB_PROFILE = 'hetzner';
    process.env.BETTER_AUTH_SECRET = 'x'.repeat(32);
    const record = (op: string) => async (agent: string, id: string) => {
      calls.push(`${op} ${agent}/${id}`);
      return { ok: true, value: { pushed: 0, failed: 0, output: [], volumeRemoved: false } };
    };
    globalThis.__AGENTBOX_HUB_BACKEND = {
      removeAccount: record('remove'),
      renewAccount: record('renew'),
      startAccountLogin: record('login'),
    } as never;
  });
  afterEach(() => {
    process.env = { ...env, HOME: TEST_HOME };
    globalThis.__AGENTBOX_HUB_BACKEND = undefined;
  });

  const as = (user: string, method: string, path: string) =>
    new Request(`http://hub.test/api/v1${path}`, {
      method,
      headers: {
        'x-agentbox-actor': 'session',
        'x-agentbox-organization': 'org_default',
        'x-agentbox-role': 'member',
        'x-agentbox-user': user,
        'content-type': 'application/json',
      },
      ...(method === 'GET' || method === 'DELETE' ? {} : { body: '{}' }),
    });

  it("never removes, renews or signs in another person's account by its id", async () => {
    const { dispatchAccounts } = await import('./_accounts-dispatch');
    await upsertAccount(row('work', 'u-a'));
    await upsertAccount(row('work_2', 'u-b', { name: 'work' }));
    expect((await dispatchAccounts(as('u-b', 'DELETE', '/accounts/claude/work'))).status).toBe(200);
    expect((await dispatchAccounts(as('u-b', 'POST', '/accounts/claude/work/renew'))).status).toBe(
      200,
    );
    expect((await dispatchAccounts(as('u-b', 'POST', '/accounts/claude/work/login'))).status).toBe(
      200,
    );
    expect(calls).toEqual(['remove claude/work_2', 'renew claude/work_2', 'login claude/work_2']);
    // Someone with no account of that name is refused, not handed alice's.
    expect((await dispatchAccounts(as('u-c', 'DELETE', '/accounts/claude/work'))).status).toBe(403);
    expect(calls).toHaveLength(3);
  });

  it("creates a member's new sign-in as their own row", async () => {
    const { dispatchAccounts } = await import('./_accounts-dispatch');
    await upsertAccount(row('work', 'u-a'));
    expect((await dispatchAccounts(as('u-b', 'POST', '/accounts/claude/work/login'))).status).toBe(
      200,
    );
    expect(calls).toEqual(['login claude/work_2']);
    const created = (await readAccounts()).accounts.find((a) => a.id === 'work_2');
    expect(created).toMatchObject({ ownerUserId: 'u-b', name: 'work' });
  });
});

describe('more of the accounts routes', () => {
  const env = { ...process.env };
  const calls: string[] = [];
  beforeEach(() => {
    calls.length = 0;
    process.env.AGENTBOX_HUB_PROFILE = 'hetzner';
    process.env.BETTER_AUTH_SECRET = 'x'.repeat(32);
  });
  afterEach(() => {
    process.env = { ...env, HOME: TEST_HOME };
    globalThis.__AGENTBOX_HUB_BACKEND = undefined;
  });
  const as = (user: string, role: string, method: string, path: string, body?: unknown) =>
    new Request(`http://hub.test/api/v1${path}`, {
      method,
      headers: {
        'x-agentbox-actor': 'session',
        'x-agentbox-organization': 'org_default',
        'x-agentbox-role': role,
        'x-agentbox-user': user,
        'content-type': 'application/json',
      },
      body: JSON.stringify(body ?? {}),
    });

  it("an admin replacing a member's token keeps the member's row and owner", async () => {
    const { dispatchAccounts } = await import('./_accounts-dispatch');
    const { createAccountBackend } = await import('../app/(subscriptions)/lib/accounts');
    globalThis.__AGENTBOX_HUB_BACKEND = createAccountBackend({
      boxes: () => Promise.resolve([]),
    }) as never;
    await upsertAccount({ ...row('ci', 'u-b'), kind: 'setup-token' });
    const token = 'sk-ant-oat01-' + 'z'.repeat(80);
    const r = await dispatchAccounts(
      as('u-c', 'admin', 'POST', '/accounts', {
        agent: 'claude',
        id: 'ci',
        kind: 'setup-token',
        token,
        replace: true,
      }),
    );
    expect(r.status).toBe(200);
    const rows = (await readAccounts()).accounts.filter((a) => a.agent === 'claude');
    expect(rows.map((a) => [a.id, a.ownerUserId])).toEqual([['ci', 'u-b']]);
  });

  it("a member cannot replace another member's token under any case of its name; the owner can", async () => {
    const { dispatchAccounts } = await import('./_accounts-dispatch');
    const { createAccountBackend } = await import('../app/(subscriptions)/lib/accounts');
    const { readAccountSecret } = await import('@agentbox/sandbox-core');
    const applied: string[] = [];
    globalThis.__AGENTBOX_HUB_BACKEND = createAccountBackend({
      boxes: () => Promise.resolve([]),
      applyToken: async (req) => {
        applied.push(`${req.agent}/${req.account}`);
        return { pushed: 0, failed: 0, output: [] };
      },
    }) as never;
    await upsertAccount({ ...row('work', 'u-b'), kind: 'api-key' });
    const bobs = 'sk-ant-api03-' + 'b'.repeat(48);
    const { writeAccountSecret, encodePastedSecret } = await import('@agentbox/sandbox-core');
    await writeAccountSecret(
      'claude',
      'work',
      encodePastedSecret({ kind: 'api-key', token: bobs }),
    );
    const hers = 'sk-ant-api03-' + 'm'.repeat(48);
    for (const id of ['Work', 'work', 'WORK', ' work ']) {
      const r = await dispatchAccounts(
        as('u-m', 'member', 'POST', '/accounts', {
          agent: 'claude',
          id,
          kind: 'api-key',
          token: hers,
          replace: true,
        }),
      );
      expect([403, 404], `${JSON.stringify(id)} answered ${String(r.status)}`).toContain(r.status);
    }
    expect(await readAccountSecret('claude', 'work')).toContain(bobs);
    expect(applied).toEqual([]);
    const own = await dispatchAccounts(
      as('u-b', 'member', 'POST', '/accounts', {
        agent: 'claude',
        id: 'work',
        kind: 'api-key',
        token: 'sk-ant-api03-' + 'n'.repeat(48),
        replace: true,
      }),
    );
    expect(own.status).toBe(200);
    expect(applied).toEqual(['claude/work']);
  });

  it("a replace that reaches past the route still never touches another person's row", async () => {
    const { createAccountBackend } = await import('../app/(subscriptions)/lib/accounts');
    const b = createAccountBackend({ boxes: () => Promise.resolve([]) });
    await upsertAccount({ ...row('work', 'u-b'), kind: 'api-key' });
    const r = await b.addPastedAccount(
      {
        agent: 'claude',
        id: 'Work',
        kind: 'api-key',
        token: 'sk-ant-api03-' + 'm'.repeat(48),
        replace: true,
      },
      { userId: 'u-m', firstOwner: 'u-a' },
    );
    expect(!r.ok && r.code).toBe('forbidden');
  });

  it('a member with no default login yet signs in `default` into their own row', async () => {
    const { dispatchAccounts } = await import('./_accounts-dispatch');
    globalThis.__AGENTBOX_HUB_BACKEND = {
      startAccountLogin: async (agent: string, id: string) => {
        calls.push(`login ${agent}/${id}`);
        return { ok: true, value: {} };
      },
    } as never;
    const r = await dispatchAccounts(as('u-b', 'member', 'POST', '/accounts/claude/default/login'));
    expect(r.status).toBe(200);
    expect(calls).toEqual(['login claude/bob_default']);
    expect((await readAccounts()).accounts.find((a) => a.id === 'bob_default')).toMatchObject({
      ownerUserId: 'u-b',
      personalDefault: true,
    });
  });
});
