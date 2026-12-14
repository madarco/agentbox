// What each removal step lists for a person, before anything runs.
import { describe, expect, it } from 'vitest';
import type { AccountsFile } from '@agentbox/core';
import { subscriptionsRemovalStep } from '../app/(subscriptions)/lib/subscription-removal';
import {
  boxLoginsRemovalStep,
  boxesRemovalStep,
  clearPendingLogins,
  consumersOfLogin,
  createBoxRemovalBackend,
  removalMarksAssignStep,
} from '../app/(boxes)/lib/box-removal';
import { githubRemovalStep } from '../app/(user)/lib/github-removal';
import { upsertGitAccount } from '../app/(system)/lib/git-accounts';
import type { RemovalTarget } from '../app/(iam)/lib/removal';

const target = (userId: string, firstOwnerId = 'u_first'): RemovalTarget => ({
  userId,
  memberId: `m-${userId}`,
  organizationId: 'org',
  name: userId,
  email: `${userId}@example.com`,
  firstOwnerId,
});

const accounts: AccountsFile = {
  version: 1,
  accounts: [
    { agent: 'claude', id: 'work', kind: 'login', createdAt: 'x' },
    {
      agent: 'claude',
      id: 'work_2',
      kind: 'login',
      createdAt: 'x',
      ownerUserId: 'u_b',
      name: 'work',
    },
    {
      agent: 'claude',
      id: 'b_default',
      kind: 'login',
      createdAt: 'x',
      ownerUserId: 'u_b',
      personalDefault: true,
    },
  ],
};

const subs = (backups: Record<string, string> = {}) =>
  subscriptionsRemovalStep({
    accounts: async () => accounts,
    removeAccount: async () => ({ ok: true }),
    defaultBackups: async () => backups,
    custodyList: async () => [],
    custodyDelete: async () => {},
    forgetChoices: async () => false,
    stateDir: '/x',
    removeFile: async () => {},
  });

describe('the subscriptions a removal deletes', () => {
  it("a member's own rows only", async () => {
    const ids = (await subs().plan(target('u_b'))).map((i) => i.id);
    expect(ids).toEqual([
      'account:claude/work_2',
      'account:claude/b_default',
      'custody',
      'choices',
      'copies',
    ]);
  });

  it('labels a suffixed row by its stored id, with the name its owner asked for', async () => {
    const labels = (await subs().plan(target('u_b'))).map((i) => i.label);
    expect(labels[0]).toBe('claude work_2 (asked for as work)');
  });

  it("the first owner's: the rows with no owner and the hub's default login too", async () => {
    const ids = (
      await subs({ claude: '/home/x/.agentbox/claude-credentials.json' }).plan(target('u_first'))
    ).map((i) => i.id);
    expect(ids).toEqual(['account:claude/work', 'default:claude', 'custody', 'choices', 'copies']);
  });

  it('nothing on a hub without users', async () => {
    expect(await subs().plan({ ...target('u_b'), firstOwnerId: null })).toEqual([]);
  });
});

describe('the boxes a removal touches', () => {
  const boxes = [
    {
      id: 'a',
      name: 'a',
      ownerUserId: 'u_b',
      agents: ['claude'],
      accounts: { claude: 'b_default' },
    },
    { id: 'b', name: 'b', ownerUserId: 'u_c', agents: ['claude'], accounts: { claude: 'work' } },
    { id: 'c', name: 'c', agents: ['claude'], accounts: {} },
  ];
  const deps = {
    boxes: async () => boxes,
    accounts: async () => accounts,
    hasCredential: (agent: string) => agent === 'claude',
  } as unknown as Parameters<typeof boxLoginsRemovalStep>[0];

  it("clears the logins of the person's accounts, whoever's box runs them", async () => {
    expect((await boxLoginsRemovalStep(deps).plan(target('u_b'))).map((i) => i.id)).toEqual([
      'login:a:claude',
    ]);
    // The first owner's `work` and `default` (a box naming no account runs it).
    expect((await boxLoginsRemovalStep(deps).plan(target('u_first'))).map((i) => i.id)).toEqual([
      'login:b:claude',
      'login:c:claude',
    ]);
  });

  it('stops and unassigns their own boxes only', async () => {
    expect((await boxesRemovalStep(deps).plan(target('u_b'))).map((i) => i.id)).toEqual(['box:a']);
  });
});

describe('the boxes step says what the stop left', () => {
  const run = async (provider: string, after: string) => {
    let state = 'running';
    const step = boxesRemovalStep({
      boxes: async () => [{ id: 'a', name: 'a', ownerUserId: 'u_b' }],
      clearOwner: async () => {},
      record: async (id: string) => ({ id, name: id, provider }),
      probe: async () => state,
      stop: async () => {
        state = after;
        return { ok: true };
      },
    } as unknown as Parameters<typeof boxesRemovalStep>[0]);
    return step.run!(target('u_b'), { id: 'box:a', label: 'a' }, { wake: false });
  };

  it('stopped, where the box reads stopped after it', async () => {
    expect(await run('remote-docker', 'stopped')).toBe('stopped and unassigned');
  });

  it('names the paused state a provider shows for a stopped box', async () => {
    expect(await run('hetzner', 'paused')).toBe(
      'stopped and unassigned (hetzner shows a stopped box as paused)',
    );
  });
});

describe('the GitHub a removal drops', () => {
  it('their link and the git accounts they added; older ones listed, not deleted', async () => {
    const step = githubRemovalStep({
      hasLink: async () => true,
      removeLink: async () => true,
      gitAccounts: async () => [
        { host: 'github.com', login: 'bob', addedByUserId: 'u_b' },
        { host: 'github.com', login: 'carol', addedByUserId: 'u_c' },
        { host: 'github.com', login: 'old' },
      ],
      removeGitAccount: async () => ({ ok: true }),
    });
    const items = await step.plan(target('u_b'));
    expect(items.map((i) => [i.id, Boolean(i.skipped)])).toEqual([
      ['link', false],
      ['git:github.com/bob', false],
      ['git:github.com/old', true],
    ]);
    expect(step.notes?.join(' ')).toMatch(/client secret/);
  });

  it('a git account belongs to whoever gave it its token last', () => {
    const r = upsertGitAccount(
      [
        {
          host: 'github.com',
          login: 'bob',
          owners: ['acme'],
          token: 't1',
          source: 'token',
          addedAt: 'x',
          addedByUserId: 'u_b',
        },
      ],
      {
        host: 'github.com',
        login: 'bob',
        owners: ['other'],
        token: 't2',
        source: 'token',
        addedAt: 'y',
        addedByUserId: 'u_c',
      },
      false,
    );
    expect(r.ok && r.accounts[0]!.addedByUserId).toBe('u_c');
  });
});

describe('review fixes', () => {
  it('a box with no agents field runs every agent, and a borrowed login counts too', async () => {
    const boxes = [
      // From before per-agent selection: runs them all.
      { id: 'old', name: 'old', accounts: { claude: 'b_default' } },
      // Runs openclaw on codex's login (`--model-auth codex`).
      {
        id: 'svc',
        name: 'svc',
        agents: ['openclaw'],
        borrowed: ['codex'],
        accounts: { codex: 'b_codex' },
      },
    ];
    const deps = {
      boxes: async () => boxes,
      accounts: async () => ({ version: 1, accounts: [] }),
      hasCredential: (a: string) => a !== 'openclaw',
      credentialAgents: () => ['claude', 'codex'],
      allAgents: () => ['claude', 'codex'],
      consumersOf: () => [],
    } as unknown as Parameters<typeof boxLoginsRemovalStep>[0];
    // The accounts come from the start's snapshot: the rows are already gone.
    const t = { ...target('u_b'), ownedAccounts: { claude: ['b_default'], codex: ['b_codex'] } };
    expect((await boxLoginsRemovalStep(deps).plan(t)).map((i) => i.id)).toEqual([
      'login:old:claude',
      'login:svc:codex',
    ]);
  });

  it("deletes the row while it is theirs, a replaced token too; someone else's is left", async () => {
    const file: AccountsFile = {
      version: 1,
      accounts: [
        // An admin replaced the token since the plan: same row and owner, new createdAt.
        { agent: 'claude', id: 'work_2', kind: 'api-key', createdAt: 'later', ownerUserId: 'u_b' },
        { agent: 'claude', id: 'work_3', kind: 'api-key', createdAt: 'x', ownerUserId: 'u_c' },
      ],
    };
    const removed: string[] = [];
    const step = subscriptionsRemovalStep({
      accounts: async () => file,
      removeAccount: async (a, id) => (removed.push(`${a}/${id}`), { ok: true }),
      defaultBackups: async () => ({}),
      custodyList: async () => [],
      custodyDelete: async () => {},
      forgetChoices: async () => false,
      stateDir: '/x',
      removeFile: async () => {},
    });
    const opts = { wake: false };
    expect(await step.run!(target('u_b'), { id: 'account:claude/work_2', label: '' }, opts)).toBe(
      'deleted',
    );
    expect(
      await step.run!(target('u_b'), { id: 'account:claude/work_3', label: '' }, opts),
    ).toMatchObject({ skipped: expect.stringMatching(/someone else/) });
    expect(removed).toEqual(['claude/work_2']);
  });
});

describe('an agent that imported a borrowed login', () => {
  const specs: Record<string, { modelAuth?: { sources: { kind: string; agent?: string }[] } }> = {
    openclaw: { modelAuth: { sources: [{ kind: 'agent', agent: 'codex' }] } },
    codex: {},
  };
  const marks = new Map<string, string[]>();
  const stopped: string[] = [];
  const deps = {
    boxes: async () => [
      {
        id: 'svc',
        name: 'svc',
        agents: ['openclaw'],
        borrowed: ['codex'],
        accounts: { codex: 'b_codex' },
      },
    ],
    accounts: async () => ({ version: 1, accounts: [] }),
    hasCredential: (a: string) => a === 'codex',
    credentialAgents: () => ['codex'],
    allAgents: () => ['codex', 'openclaw'],
    consumersOf: (lender: string, agents: readonly string[]) =>
      consumersOfLogin((a) => specs[a], lender, agents),
    stopAgent: async (_p: unknown, _r: unknown, a: string) => void stopped.push(a),
    record: async (id: string) => ({ id, name: id, provider: 'e2b' }),
    provider: async () => ({}),
    probe: async () => 'running',
    marks: {
      of: async (id: string) => marks.get(id) ?? [],
      add: async (id: string, a: string) => void marks.set(id, [...(marks.get(id) ?? []), a]),
      drop: async (id: string, a: string) =>
        void marks.set(
          id,
          (marks.get(id) ?? []).filter((x) => x !== a),
        ),
    },
  } as unknown as Parameters<typeof boxLoginsRemovalStep>[0];
  const t = { ...target('u_b'), ownedAccounts: { codex: ['b_codex'] } };

  it('is stopped, and kept from running until the box is destroyed', async () => {
    const step = boxLoginsRemovalStep(deps);
    const items = await step.plan(t);
    expect(items.map((i) => i.id)).toEqual(['login:svc:codex', 'consumer:svc:openclaw']);
    const out = await step.run!(t, items[1]!, { wake: false });
    expect(out).toMatch(/^stopped; .*recreate the box/);
    expect(stopped).toEqual(['openclaw']);
    expect(marks.get('svc')).toEqual(['consumer:openclaw']);
    // The next start stops it again and keeps the mark.
    await clearPendingLogins({ id: 'svc', name: 'svc' } as never, {} as never, deps);
    expect(stopped).toEqual(['openclaw', 'openclaw']);
    expect(marks.get('svc')).toEqual(['consumer:openclaw']);
    // And nobody attaches to it.
    const attach = await createBoxRemovalBackend({
      start: async () => ({ ok: true }),
      marks: deps.marks,
    }).clearLoginsBeforeAttach('svc');
    expect(attach).toMatchObject({ ok: false, error: expect.stringMatching(/Recreate the box/) });
  });
});

describe('the consumer mark and a reassign', () => {
  it('a box that names no agents is checked for every agent, service agents too', async () => {
    const specs: Record<string, { modelAuth?: { sources: { kind: string; agent?: string }[] } }> = {
      openclaw: { modelAuth: { sources: [{ kind: 'agent', agent: 'codex' }] } },
    };
    const deps = {
      boxes: async () => [
        { id: 'old', name: 'old', borrowed: ['codex'], accounts: { codex: 'b_codex' } },
      ],
      accounts: async () => ({ version: 1, accounts: [] }),
      hasCredential: (a: string) => a === 'codex',
      credentialAgents: () => ['codex'],
      allAgents: () => ['codex', 'openclaw'],
      consumersOf: (lender: string, agents: readonly string[]) =>
        consumersOfLogin((a) => specs[a], lender, agents),
    } as unknown as Parameters<typeof boxLoginsRemovalStep>[0];
    const t = { ...target('u_b'), ownedAccounts: { codex: ['b_codex'] } };
    expect((await boxLoginsRemovalStep(deps).plan(t)).map((i) => i.id)).toEqual([
      'login:old:codex',
      'consumer:old:openclaw',
    ]);
  });

  it('drops only the marks of the logins the reassign replaced', async () => {
    const marks = new Map([['svc', ['claude', 'codex', 'consumer:openclaw']]]);
    const step = removalMarksAssignStep({
      of: async (id) => marks.get(id) ?? [],
      drop: async (id, a) =>
        void marks.set(
          id,
          (marks.get(id) ?? []).filter((x) => x !== a),
        ),
    });
    // The box runs claude and openclaw; codex is only borrowed.
    const note = await step.run({ boxId: 'svc', record: { agents: ['claude', 'openclaw'] } });
    expect(marks.get('svc')).toEqual(['codex', 'consumer:openclaw']);
    expect(note).toMatch(/still marked: codex, consumer:openclaw/);
    // Reassigning again (to the same owner, or anyone) never lets the blocked agent run.
    await step.run({ boxId: 'svc', record: { agents: ['claude', 'openclaw'] } });
    expect(marks.get('svc')).toEqual(['codex', 'consumer:openclaw']);
  });
});
