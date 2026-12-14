import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createGitAccountsBackend, type GitHubUserResult } from '../app/(system)/lib/git-accounts';
import {
  defaultTokenMarkerKey,
  discoverDefaultOwners,
  repoPermissionViaApi,
  userOrgsViaApi,
  type UserOrgsAnswer,
} from '../app/(system)/lib/git-default-account';

// Made-up names only. `deployer` owns the hub's default token, `acme` is its org,
// `widgets-co` a repo owner it can read, `closed-co` one it cannot.
const TOKEN = 'ghp_DEPLOYERtoken0000000000000000000000';
const OTHER = 'ghp_OTHERtoken0000000000000000000000000';
// A second token of the same person (`hub setup` run again, a new `gh` token).
const TOKEN2 = 'ghp_DEPLOYERsecond00000000000000000000';
const BAD = 'ghp_REVOKEDtoken000000000000000000000000';

let dir: string;
let file: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'hub-git-default-'));
  file = join(dir, 'git-accounts.json');
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

interface Over {
  orgs?: UserOrgsAnswer | (() => UserOrgsAnswer);
  readable?: (slug: string) => number;
  repos?: string[];
  /** Box origins by owner, for a probe limited to one person's boxes. */
  reposOf?: Record<string, string[]>;
  hasUsers?: boolean;
  members?: number;
}

function harness(over: Over = {}) {
  const markers = new Set<string>();
  const logs: string[] = [];
  const probes: string[] = [];
  const scopes: (string | null)[] = [];
  const b = createGitAccountsBackend({
    file: () => file,
    inactiveReason: async () => 'off',
    githubUser: async (_host, token): Promise<GitHubUserResult> =>
      token === TOKEN || token === TOKEN2
        ? { ok: true, login: 'Deployer', scopes: ['repo'] }
        : token === OTHER
          ? { ok: true, login: 'other-user', scopes: ['repo'] }
          : { ok: false, rejected: true, error: 'GitHub refused the token (401 Bad credentials)' },
    userOrgs: async () =>
      over.orgs === undefined
        ? ['Acme']
        : typeof over.orgs === 'function'
          ? over.orgs()
          : over.orgs,
    repoStatus: async () => 200,
    repoPermission: async (_host, _token, slug) => {
      probes.push(slug);
      const status = over.readable?.(slug) ?? (slug.startsWith('closed-co/') ? 404 : 200);
      // `public-co` repos are public: every token reads them, none pushes.
      return {
        status,
        push: status === 200 && !slug.startsWith('public-co/'),
        transient: status >= 500,
      };
    },
    knownRepoUrls: async (scope) => {
      scopes.push(scope?.ownerUserId ?? null);
      if (scope) return over.reposOf?.[scope.ownerUserId] ?? [];
      return (
        over.repos ?? [
          'https://github.com/widgets-co/app.git',
          'git@github.com:closed-co/secret.git',
          'https://gitlab.com/elsewhere/thing.git',
        ]
      );
    },
    refresh: () => {},
    now: () => Date.parse('2026-12-03T12:00:00Z'),
    hasUsers: () => over.hasUsers ?? true,
    activeMembers: async () => over.members ?? 1,
    firstOwner: async () => 'user_first',
    marker: (key) => ({
      done: async () => markers.has(key),
      mark: async () => {
        markers.add(key);
      },
    }),
    log: (line) => logs.push(line),
  });
  return { b, markers, logs, probes, scopes };
}

const accounts = () =>
  (
    JSON.parse(readFileSync(file, 'utf8')) as {
      accounts: {
        login: string;
        owners: string[];
        source: string;
        token: string;
        addedByUserId?: string;
        removedOwners?: string[];
      }[];
    }
  ).accounts;

describe('discoverDefaultOwners', () => {
  it('takes the login, the orgs and the owners of known repos the token reads', async () => {
    const probes: string[] = [];
    const owners = await discoverDefaultOwners(
      {
        userOrgs: async () => ['Acme'],
        repoPermission: async (_h, _t, slug) => {
          probes.push(slug);
          if (slug === 'widgets-co/gone') return { status: 404, push: false };
          if (slug === 'widgets-co/app') return { status: 200, push: true };
          if (slug === 'public-co/lib') return { status: 200, push: false };
          return { status: 404, push: false };
        },
        knownRepoUrls: async () => [
          'https://github.com/widgets-co/gone.git',
          'https://github.com/widgets-co/app.git',
          'https://github.com/widgets-co/third.git',
          'https://github.com/public-co/lib.git',
          'https://github.com/closed-co/secret',
          'https://github.com/acme/already.git',
          'https://gitlab.com/elsewhere/thing.git',
        ],
      },
      'github.com',
      TOKEN,
      'Deployer',
    );
    // A public repo the token only reads does not make its owner the token's.
    expect(owners).toEqual({
      owners: ['acme', 'deployer', 'widgets-co'],
      complete: true,
      unchecked: [],
    });
    // A deleted first repo does not lose the owner; no probe once it is found,
    // none for owners already known, none for another host.
    expect(probes.sort()).toEqual([
      'closed-co/secret',
      'public-co/lib',
      'widgets-co/app',
      'widgets-co/gone',
    ]);
  });

  it('a token GitHub will not list orgs for (no read:org) still gets its login and readable repos', async () => {
    const owners = await discoverDefaultOwners(
      {
        userOrgs: async () => null,
        repoPermission: async () => ({ status: 200, push: true }),
        knownRepoUrls: async () => ['https://github.com/widgets-co/app.git'],
      },
      'github.com',
      TOKEN,
      'deployer',
    );
    expect(owners.owners).toEqual(['deployer', 'widgets-co']);
    expect(owners.complete).toBe(true);
  });

  it('is incomplete when GitHub did not answer, and complete after a plain refusal', async () => {
    const run = (orgs: UserOrgsAnswer, status: number) =>
      discoverDefaultOwners(
        {
          userOrgs: async () => orgs,
          repoPermission: async () => ({ status, push: false, transient: status >= 500 }),
          knownRepoUrls: async () => ['https://github.com/widgets-co/app.git'],
        },
        'github.com',
        TOKEN,
        'deployer',
      );
    expect((await run('retry', 404)).complete).toBe(false);
    expect((await run(['acme'], 503)).complete).toBe(false);
    expect((await run(null, 404)).complete).toBe(true);
    expect((await run(['acme'], 403)).complete).toBe(true);
  });

  it('names the owners past the probe limit instead of dropping them silently', async () => {
    const urls = Array.from(
      { length: 25 },
      (_, i) => `https://github.com/owner${String(i).padStart(2, '0')}/r.git`,
    );
    const r = await discoverDefaultOwners(
      {
        userOrgs: async () => [],
        repoPermission: async () => ({ status: 404, push: false }),
        knownRepoUrls: async () => urls,
      },
      'github.com',
      TOKEN,
      'deployer',
    );
    expect(r.unchecked).toEqual(['owner20', 'owner21', 'owner22', 'owner23', 'owner24']);
  });

  it('does not probe owners it was told to skip', async () => {
    const probes: string[] = [];
    await discoverDefaultOwners(
      {
        userOrgs: async () => [],
        repoPermission: async (_h, _t, slug) => {
          probes.push(slug);
          return { status: 200, push: true };
        },
        knownRepoUrls: async () => [
          'https://github.com/taken-co/a.git',
          'https://github.com/widgets-co/app.git',
        ],
      },
      'github.com',
      TOKEN,
      'deployer',
      new Set(['taken-co']),
    );
    expect(probes).toEqual(['widgets-co/app']);
  });
});

describe('userOrgsViaApi', () => {
  it('pages the org list and answers null on a refusal', async () => {
    const page1 = Array.from({ length: 100 }, (_, i) => ({ login: `org${String(i)}` }));
    const calls: string[] = [];
    const ok = await userOrgsViaApi('https://api.example', TOKEN, (async (url: string) => {
      calls.push(url);
      return new Response(JSON.stringify(/[?&]page=1$/.test(url) ? page1 : [{ login: 'last' }]));
    }) as unknown as typeof fetch);
    expect(ok).toHaveLength(101);
    expect(calls).toHaveLength(2);
    const refused = await userOrgsViaApi(
      'https://api.example',
      TOKEN,
      (async () => new Response('{}', { status: 403 })) as unknown as typeof fetch,
    );
    expect(refused).toBeNull();
  });

  it('answers retry when GitHub fails, rate-limits or does not answer', async () => {
    const answer = (res: () => Response) =>
      userOrgsViaApi('https://api.example', TOKEN, (async () => res()) as unknown as typeof fetch);
    expect(await answer(() => new Response('{}', { status: 502 }))).toBe('retry');
    expect(await answer(() => new Response('{}', { status: 429 }))).toBe('retry');
    expect(
      await answer(
        () => new Response('{}', { status: 403, headers: { 'x-ratelimit-remaining': '0' } }),
      ),
    ).toBe('retry');
    expect(
      await userOrgsViaApi('https://api.example', TOKEN, (async () => {
        throw new Error('ECONNRESET');
      }) as unknown as typeof fetch),
    ).toBe('retry');
  });
});

describe('repoPermissionViaApi', () => {
  it('marks a failure GitHub may answer later as transient, a 404 not', async () => {
    const perm = (res: () => Response) =>
      repoPermissionViaApi('https://api.example', TOKEN, 'o/r', (async () =>
        res()) as unknown as typeof fetch);
    expect((await perm(() => new Response('{}', { status: 404 }))).transient).toBe(false);
    expect((await perm(() => new Response('{}', { status: 503 }))).transient).toBe(true);
    expect(
      (await perm(() => new Response('{}', { status: 403, headers: { 'retry-after': '60' } })))
        .transient,
    ).toBe(true);
    expect(await perm(() => new Response(JSON.stringify({ permissions: { push: true } })))).toEqual(
      { status: 200, push: true },
    );
  });
});

describe('migrateDefaultGitToken', () => {
  it('turns the default token into a hub-default account of the first owner, once', async () => {
    const h = harness();
    expect(await h.b.migrateDefaultGitToken(TOKEN, 'github.com')).toBe('added');
    const [a] = accounts();
    expect(a).toMatchObject({
      login: 'Deployer',
      owners: ['acme', 'deployer', 'widgets-co'],
      source: 'hub-default',
      addedByUserId: 'user_first',
    });
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(h.markers.has(defaultTokenMarkerKey('github.com', 'deployer'))).toBe(true);
    expect(h.logs).toHaveLength(1);
    expect(h.logs[0]).toContain('@Deployer on github.com (owners: acme, deployer, widgets-co)');
    expect(h.logs.join('\n')).not.toContain(TOKEN);
    // The view never carries the token.
    expect(JSON.stringify(await h.b.listGitAccounts())).not.toContain(TOKEN);

    // A restart: nothing changes, nothing logged.
    const before = readFileSync(file, 'utf8');
    expect(await h.b.migrateDefaultGitToken(TOKEN, 'github.com')).toBe('already-done');
    expect(readFileSync(file, 'utf8')).toBe(before);
    expect(h.logs).toHaveLength(1);
  });

  it('is never re-added after git-account rm', async () => {
    const h = harness();
    await h.b.migrateDefaultGitToken(TOKEN, 'github.com');
    const rm = await h.b.removeGitAccount('github.com', 'deployer');
    expect(rm.ok).toBe(true);
    expect(await h.b.migrateDefaultGitToken(TOKEN, 'github.com')).toBe('already-done');
    expect(accounts()).toEqual([]);
  });

  it('never takes an owner another account serves', async () => {
    const h = harness();
    const added = await h.b.addGitAccount({ owners: ['acme'], token: OTHER });
    expect(added.ok).toBe(true);
    expect(await h.b.migrateDefaultGitToken(TOKEN, 'github.com')).toBe('added');
    const byLogin = Object.fromEntries(accounts().map((a) => [a.login, a.owners]));
    expect(byLogin).toEqual({ 'other-user': ['acme'], Deployer: ['deployer', 'widgets-co'] });
  });

  it('settles when other accounts already serve every owner it would take', async () => {
    const h = harness({ orgs: [], repos: [] });
    await h.b.addGitAccount({ owners: ['deployer'], token: OTHER });
    expect(await h.b.migrateDefaultGitToken(TOKEN, 'github.com')).toBe('already-done');
    expect(h.markers.has(defaultTokenMarkerKey('github.com', 'deployer'))).toBe(true);
    expect(await h.b.migrateDefaultGitToken(TOKEN, 'github.com')).toBe('already-done');
    expect(h.logs).toHaveLength(1);
  });

  it('leaves an account the login already has alone', async () => {
    const h = harness();
    await h.b.addGitAccount({ owners: ['solo'], token: TOKEN, source: 'gh-user' });
    const before = readFileSync(file, 'utf8');
    expect(await h.b.migrateDefaultGitToken(TOKEN, 'github.com')).toBe('account-exists');
    expect(readFileSync(file, 'utf8')).toBe(before);
    expect(h.markers.size).toBe(1);
  });

  it('a refused token adds nothing and leaves no marker, so a later start tries again', async () => {
    const h = harness();
    expect(await h.b.migrateDefaultGitToken(BAD, 'github.com')).toBe('retry');
    expect(h.markers.size).toBe(0);
    expect(h.logs[0]).toContain('401');
    expect(h.logs.join('\n')).not.toContain(BAD);
  });

  it('does nothing on a hub without users, or with no token', async () => {
    expect(await harness({ hasUsers: false }).b.migrateDefaultGitToken(TOKEN, 'github.com')).toBe(
      'off',
    );
    expect(await harness().b.migrateDefaultGitToken(undefined, 'github.com')).toBe('no-token');
    expect(() => statSync(file)).toThrow();
  });
});

describe('POST /settings/git-accounts with source hub-default (hub setup)', () => {
  it('counts as the upgrade: a removal right after it survives the next start', async () => {
    const h = harness();
    expect((await h.b.addGitAccount({ token: TOKEN, source: 'hub-default' })).ok).toBe(true);
    await h.b.removeGitAccount('github.com', 'deployer');
    expect(await h.b.migrateDefaultGitToken(TOKEN, 'github.com')).toBe('already-done');
    expect(accounts()).toEqual([]);
  });

  it('needs no owners and fills them in', async () => {
    const h = harness();
    const r = await h.b.addGitAccount({ token: TOKEN, source: 'hub-default' });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value.account).toMatchObject({
      login: 'Deployer',
      source: 'hub-default',
      owners: ['acme', 'deployer', 'widgets-co'],
    });
    expect(JSON.stringify(r.value)).not.toContain(TOKEN);
    expect(accounts()[0]?.addedByUserId).toBe('user_first');
  });

  it('skips owners another account holds instead of refusing', async () => {
    const h = harness();
    await h.b.addGitAccount({ owners: ['acme', 'deployer', 'widgets-co'], token: OTHER });
    const r = await h.b.addGitAccount({ token: TOKEN, source: 'hub-default', replace: true });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.code).toBe('conflict');
    expect(accounts().map((a) => a.login)).toEqual(['other-user']);
  });

  it('keeps the source of an account the login already has', async () => {
    const h = harness();
    await h.b.addGitAccount({ owners: ['solo'], token: TOKEN, source: 'gh-user' });
    const r = await h.b.addGitAccount({ token: TOKEN, source: 'hub-default' });
    expect(r.ok && r.value.account.source).toBe('gh-user');
    expect(accounts()[0]?.owners).toEqual(['acme', 'deployer', 'solo', 'widgets-co']);
  });

  it('a person who signed in is the account holder', async () => {
    const h = harness();
    await h.b.addGitAccount({ token: TOKEN, source: 'hub-default' }, 'user_second');
    expect(accounts()[0]?.addedByUserId).toBe('user_second');
  });
});

describe('adoptGitAccountOwner', () => {
  async function migrated(over: Over = {}) {
    const h = harness(over);
    await h.b.migrateDefaultGitToken(TOKEN, 'github.com');
    h.probes.length = 0;
    return h;
  }
  const ref = { host: 'github.com', owner: 'newco', repo: 'app' };

  it('on a hub with one member, adds the owner when the token reads the repo', async () => {
    const h = await migrated();
    expect(await h.b.adoptGitAccountOwner(ref)).toEqual({ adopted: true });
    expect(accounts()[0]?.owners).toContain('newco');
    expect(h.probes).toEqual(['newco/app']);
    expect(h.logs.at(-1)).toContain('now serves newco');
  });

  it('a public repo the token can only read is not adopted', async () => {
    const h = await migrated();
    const r = await h.b.adoptGitAccountOwner({
      host: 'github.com',
      owner: 'public-co',
      repo: 'lib',
    });
    expect(r.adopted).toBe(false);
    expect(r.hint).toContain('read only');
  });

  it('tries every hub-default account of the host', async () => {
    const h = await migrated();
    // A second default account, listed first, whose token cannot push there.
    writeFileSync(
      file,
      JSON.stringify({
        version: 1,
        accounts: [
          { host: 'github.com', login: 'old', owners: ['old'], token: BAD, source: 'hub-default' },
          ...accounts().map((a) => ({ ...a, token: TOKEN, host: 'github.com' })),
        ],
      }),
    );
    const seen: string[] = [];
    const b = createGitAccountsBackend({
      file: () => file,
      inactiveReason: async () => 'off',
      githubUser: async () => ({ ok: false, rejected: true, error: '401' }),
      userOrgs: async () => null,
      repoStatus: async () => 200,
      repoPermission: async (_h, token) => {
        seen.push(token === BAD ? 'old' : 'deployer');
        return token === BAD ? { status: 401, push: false } : { status: 200, push: true };
      },
      knownRepoUrls: async () => [],
      refresh: () => {},
      now: () => 0,
      hasUsers: () => true,
      activeMembers: async () => 1,
      firstOwner: async () => null,
      marker: () => ({ done: async () => false, mark: async () => {} }),
      log: () => {},
    });
    expect(await b.adoptGitAccountOwner(ref)).toEqual({ adopted: true });
    expect(seen).toEqual(['old', 'deployer']);
    expect(accounts().find((a) => a.login === 'Deployer')?.owners).toContain('newco');
    expect(accounts().find((a) => a.login === 'old')?.owners).toEqual(['old']);
  });

  it('a repo the token cannot read is refused, and not asked again for a while', async () => {
    const h = await migrated({ readable: (slug) => (slug === 'newco/app' ? 404 : 200) });
    const r = await h.b.adoptGitAccountOwner(ref);
    expect(r.adopted).toBe(false);
    expect(r.hint).toContain('cannot push to newco/app');
    expect(accounts()[0]?.owners).not.toContain('newco');
    await h.b.adoptGitAccountOwner(ref);
    expect(h.probes).toEqual(['newco/app']);
  });

  it('on a hub with several members never asks GitHub', async () => {
    const h = await migrated({ members: 2 });
    const r = await h.b.adoptGitAccountOwner(ref);
    expect(r.adopted).toBe(false);
    expect(r.hint).toContain('only on a hub with one member');
    expect(h.probes).toEqual([]);
  });

  it('only a hub-default account adopts', async () => {
    const h = harness();
    await h.b.addGitAccount({ owners: ['solo'], token: OTHER });
    expect(await h.b.adoptGitAccountOwner(ref)).toEqual({ adopted: false });
    expect(h.probes).not.toContain('newco/app');
  });

  it('an owner already served elsewhere is not added twice', async () => {
    const h = await migrated();
    writeFileSync(
      file,
      JSON.stringify({
        version: 1,
        accounts: [
          ...accounts().map((a) => ({ ...a, token: TOKEN, host: 'github.com' })),
          { host: 'github.com', login: 'other-user', owners: ['newco'], token: OTHER },
        ],
      }),
    );
    expect(await h.b.adoptGitAccountOwner(ref)).toEqual({ adopted: true });
    expect(accounts().find((a) => a.login === 'Deployer')?.owners).not.toContain('newco');
  });
});

describe('review fixes', () => {
  it('a GitHub outage during discovery leaves no marker; the next start adds what it missed', async () => {
    let orgs: UserOrgsAnswer = 'retry';
    const h = harness({
      orgs: () => orgs,
      readable: (slug) =>
        slug.startsWith('closed-co/')
          ? 404
          : slug === 'widgets-co/app' && orgs === 'retry'
            ? 503
            : 200,
    });
    expect(await h.b.migrateDefaultGitToken(TOKEN, 'github.com')).toBe('retry');
    expect(h.markers.size).toBe(0);
    // The login is served meanwhile.
    expect(accounts()[0]?.owners).toEqual(['deployer']);
    expect(h.logs.at(-1)).toContain('tried again at the next start');

    orgs = ['Acme'];
    expect(await h.b.migrateDefaultGitToken(TOKEN, 'github.com')).toBe('account-exists');
    expect(accounts()[0]?.owners).toEqual(['acme', 'deployer', 'widgets-co']);
    expect(h.markers.has(defaultTokenMarkerKey('github.com', 'deployer'))).toBe(true);
  });

  it('logs the owners past the probe limit', async () => {
    const repos = Array.from(
      { length: 22 },
      (_, i) => `https://github.com/owner${String(i).padStart(2, '0')}/r.git`,
    );
    const h = harness({ repos, readable: () => 404 });
    await h.b.migrateDefaultGitToken(TOKEN, 'github.com');
    expect(h.logs.join('\n')).toContain('2 owner(s) of known repos were not checked');
    expect(h.logs.join('\n')).toContain('owner20, owner21');
  });

  it('rm --owner on the default account is not undone by the adopt or a later discovery', async () => {
    const h = harness();
    await h.b.migrateDefaultGitToken(TOKEN, 'github.com');
    expect((await h.b.removeGitAccount('github.com', 'deployer', 'widgets-co')).ok).toBe(true);
    expect(accounts()[0]).toMatchObject({
      owners: ['acme', 'deployer'],
      removedOwners: ['widgets-co'],
    });
    h.probes.length = 0;
    const r = await h.b.adoptGitAccountOwner({
      host: 'github.com',
      owner: 'widgets-co',
      repo: 'app',
    });
    expect(r.adopted).toBe(false);
    expect(r.hint).toContain('removed from @Deployer');
    expect(h.probes).toEqual([]);
    // `hub setup` again: discovery skips it too.
    await h.b.addGitAccount({ token: TOKEN, source: 'hub-default' });
    expect(accounts()[0]?.owners).toEqual(['acme', 'deployer']);
    expect(h.probes).not.toContain('widgets-co/app');
    // Named by hand, it comes back and is no longer marked removed.
    await h.b.addGitAccount({ owners: ['widgets-co'], token: TOKEN, source: 'gh-user' });
    expect(accounts()[0]?.owners).toContain('widgets-co');
    expect(accounts()[0]?.removedOwners).toBeUndefined();
  });

  it('removing the whole default account is final even before discovery finished', async () => {
    const h = harness({ orgs: 'retry' });
    expect(await h.b.migrateDefaultGitToken(TOKEN, 'github.com')).toBe('retry');
    await h.b.removeGitAccount('github.com', 'deployer');
    expect(await h.b.migrateDefaultGitToken(TOKEN, 'github.com')).toBe('already-done');
    expect(accounts()).toEqual([]);
  });

  it('refuses source hub-default on a hub without users', async () => {
    const h = harness({ hasUsers: false });
    const r = await h.b.addGitAccount({ token: TOKEN, source: 'hub-default' });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.code).toBe('conflict');
    expect(r.error).toContain('has no users');
    expect(() => statSync(file)).toThrow();
    expect(h.probes).toEqual([]);
  });

  it('on a hub with several members probes only the boxes of the account holder', async () => {
    const h = harness({
      members: 2,
      reposOf: { user_first: ['https://github.com/mine-co/app.git'] },
    });
    expect(await h.b.migrateDefaultGitToken(TOKEN, 'github.com')).toBe('added');
    expect(h.scopes).toContain('user_first');
    expect(h.scopes).not.toContain(null);
    // widgets-co and closed-co are only in the hub-wide list: never asked about.
    expect(h.probes).toEqual(['mine-co/app']);
    expect(accounts()[0]?.owners).toEqual(['acme', 'deployer', 'mine-co']);
  });

  it('keeps all known repos on a one-member hub', async () => {
    const h = harness({ members: 1 });
    await h.b.migrateDefaultGitToken(TOKEN, 'github.com');
    expect(h.scopes.length).toBeGreaterThan(0);
    expect(h.scopes.every((x) => x === null)).toBe(true);
  });

  it('sending hub-default again keeps the stored token and only adds owners', async () => {
    const h = harness();
    await h.b.addGitAccount({ owners: ['solo'], token: TOKEN, source: 'gh-user' }, 'user_a');
    const r = await h.b.addGitAccount({ token: TOKEN2, source: 'hub-default' }, 'user_b');
    expect(r.ok).toBe(true);
    const [a] = accounts();
    expect(a?.token).toBe(TOKEN);
    expect(a?.addedByUserId).toBe('user_a');
    expect(a?.owners).toEqual(['acme', 'deployer', 'solo', 'widgets-co']);
    expect(JSON.stringify(r)).not.toContain(TOKEN2);
  });

  it('hub setup again with a new token of the same login rotates the default account', async () => {
    const h = harness();
    await h.b.migrateDefaultGitToken(TOKEN, 'github.com');
    await h.b.removeGitAccount('github.com', 'deployer', 'widgets-co');
    const before = accounts()[0]!;
    const r = await h.b.addGitAccount({ token: TOKEN2, source: 'hub-default' }, 'user_b');
    expect(r.ok).toBe(true);
    const a = accounts()[0]!;
    expect(a.token).toBe(TOKEN2);
    expect(a.source).toBe('hub-default');
    expect(a.addedByUserId).toBe(before.addedByUserId);
    // Owners removed by hand stay removed across a rotation.
    expect(a.owners).toEqual(['acme', 'deployer']);
    expect(a.removedOwners).toEqual(['widgets-co']);
    expect(h.logs.at(-1)).toContain(
      "@Deployer (the hub's default token) on github.com now uses the new token",
    );
    expect(h.logs.join('\n')).not.toContain(TOKEN2);
    expect(JSON.stringify(r)).not.toContain(TOKEN2);
  });
});
