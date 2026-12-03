// What each removal step lists for a person, before anything runs.
import { describe, expect, it } from 'vitest';
import type { AccountsFile } from '@agentbox/core';
import { subscriptionsRemovalStep } from '../app/(subscriptions)/lib/subscription-removal';
import { boxLoginsRemovalStep, boxesRemovalStep } from '../app/(boxes)/lib/box-removal';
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
      'account:claude/work_2@x',
      'account:claude/b_default@x',
      'custody',
      'choices',
      'copies',
    ]);
  });

  it("the first owner's: the rows with no owner and the hub's default login too", async () => {
    const ids = (
      await subs({ claude: '/home/x/.agentbox/claude-credentials.json' }).plan(target('u_first'))
    ).map((i) => i.id);
    expect(ids).toEqual([
      'account:claude/work@x',
      'default:claude',
      'custody',
      'choices',
      'copies',
    ]);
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
    } as unknown as Parameters<typeof boxLoginsRemovalStep>[0];
    // The accounts come from the start's snapshot: the rows are already gone.
    const t = { ...target('u_b'), ownedAccounts: { claude: ['b_default'], codex: ['b_codex'] } };
    expect((await boxLoginsRemovalStep(deps).plan(t)).map((i) => i.id)).toEqual([
      'login:old:claude',
      'login:svc:codex',
    ]);
  });

  it('deletes only the very row that was theirs', async () => {
    const file: AccountsFile = {
      version: 1,
      accounts: [
        { agent: 'claude', id: 'work_2', kind: 'login', createdAt: 'later', ownerUserId: 'u_b' },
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
    // Planned when the row was created at `x`; it was deleted and made again since.
    const out = await step.run!(
      target('u_b'),
      { id: 'account:claude/work_2@x', label: '' },
      { wake: false },
    );
    expect(out).toMatchObject({ skipped: expect.stringMatching(/another account/) });
    expect(removed).toEqual([]);
  });
});
