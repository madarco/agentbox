import { describe, expect, it } from 'vitest';
import {
  custodyAddressProblem,
  custodyListPrefixes,
  custodyLogicalPath,
  custodyPathProblem,
  custodySegments,
  custodyStoragePath,
  isUnslottedAgentLogin,
  slotCustody,
  UNSLOTTED_CUSTODY_SCOPE,
  type CustodySlotScope,
  type SlotCustodyStore,
} from '../src/custody-slots.js';
import { DEFAULT_ORGANIZATION_ID } from '../src/tenant.js';

const A: CustodySlotScope = { userId: 'userA', organizationId: DEFAULT_ORGANIZATION_ID };
const B: CustodySlotScope = { userId: 'userB', organizationId: DEFAULT_ORGANIZATION_ID };
const OTHER_ORG: CustodySlotScope = { userId: 'userC', organizationId: 'org_2' };
const AGENTS = ['claude', 'codex'];

const problem = (path: string, prefix = false) =>
  custodyPathProblem(custodySegments(path), { agentIds: AGENTS, prefix });

/** A map-backed store, sorted like the filesystem one. */
function memoryStore(): SlotCustodyStore & { bytes: Map<string, string> } {
  const bytes = new Map<string, string>();
  const entry = (path: string) => ({ path, sha256: bytes.get(path) ?? '' });
  return {
    bytes,
    put: (path, data) => {
      bytes.set(path, String(data));
      return Promise.resolve(entry(path));
    },
    get: (path) =>
      Promise.resolve(bytes.has(path) ? { entry: entry(path), data: bytes.get(path) } : null),
    stat: (path) => Promise.resolve(bytes.has(path) ? entry(path) : null),
    list: (prefix) =>
      Promise.resolve(
        [...bytes.keys()]
          .filter((p) => !prefix || p === prefix || p.startsWith(`${prefix}/`))
          .sort()
          .map(entry),
      ),
    delete: (path) => Promise.resolve(bytes.delete(path)),
    putStream: (path, body) => {
      bytes.set(path, String(body));
      return Promise.resolve(entry(path));
    },
    getStream: (path) =>
      Promise.resolve(bytes.has(path) ? { entry: entry(path), data: bytes.get(path) } : null),
  };
}

describe('custody paths', () => {
  it('accepts the shapes clients send and the stored slots', () => {
    expect(problem('agents/claude/.credentials.json')).toBeNull();
    expect(problem('agents/claude/accounts/m1/work/.credentials.json')).toBeNull();
    expect(problem('users/userA/agents/claude/.credentials.json')).toBeNull();
    expect(problem('users/userA/agents/claude/nested/auth.json')).toBeNull();
    expect(problem('orgs/org_2/projects/acme__web/seed/env.tar.gz')).toBeNull();
    expect(problem('projects/acme__web/seed/env.tar.gz')).toBeNull();
  });

  it('refuses traversal, unknown agents and malformed slots', () => {
    expect(problem('users/userA/../userB/agents/claude/x')).toMatch(/illegal/);
    expect(problem('users/userA/agents/../x')).toMatch(/illegal/);
    expect(problem('users/user%2FB/agents/claude/x')).toMatch(/illegal/);
    expect(problem('users/userA/agents/nobody/x')).toMatch(/unknown agent/);
    expect(problem('agents/nobody/x')).toMatch(/unknown agent/);
    expect(problem('users/userA/boxes/b1/ssh/id')).toMatch(/agent logins only/);
    expect(problem('users/userA/agents')).toMatch(/person slot/);
    expect(problem('orgs/org_2/agents/claude/x/y')).toMatch(/project files only/);
    expect(problem(`orgs/${DEFAULT_ORGANIZATION_ID}/projects/a/b`)).toMatch(/default organization/);
    expect(problem('a/b')).toMatch(/unknown custody scope/);
    expect(problem('agents/claude/a/b/c/d/e/f/g')).toMatch(/too deep/);
    expect(problem(`agents/claude/${'x'.repeat(320)}`)).toMatch(/too long/);
  });

  // Named accounts are subscriptions: they move to owners with subscriptions by
  // owner (multi-user phase 6), not here.
  it('keeps named accounts out of person slots, shared by everyone', () => {
    const named = 'agents/claude/accounts/m1/work/.credentials.json';
    expect(problem('users/userA/agents/claude/accounts/m1/work/.credentials.json')).toMatch(
      /named accounts/,
    );
    expect(custodyStoragePath(named, A)).toBe(named);
    expect(custodyStoragePath(named, B)).toBe(named);
    expect(custodyStoragePath('agents/claude/accounts', A)).toBe('agents/claude/accounts');
    expect(isUnslottedAgentLogin(named)).toBe(false);
  });

  it('accepts listing prefixes down to a bare scope', () => {
    expect(problem('', true)).toBeNull();
    expect(problem('users', true)).toBeNull();
    expect(problem('users/userA', true)).toBeNull();
    expect(problem('orgs/org_2', true)).toBeNull();
    expect(problem('users/userA/boxes', true)).toMatch(/agent logins only/);
  });
});

describe('where a path is stored', () => {
  it("files a person's default login in their slot", () => {
    expect(custodyStoragePath('agents/claude/.credentials.json', A)).toBe(
      'users/userA/agents/claude/.credentials.json',
    );
    expect(custodyStoragePath('agents/claude/.credentials.json', B)).toBe(
      'users/userB/agents/claude/.credentials.json',
    );
    expect(custodyStoragePath('agents', A)).toBe('users/userA/agents');
  });

  it('keeps the default organization projects unprefixed, keys any other', () => {
    expect(custodyStoragePath('projects/acme__web/seed/env.tar.gz', A)).toBe(
      'projects/acme__web/seed/env.tar.gz',
    );
    expect(custodyStoragePath('projects/acme__web/seed/env.tar.gz', OTHER_ORG)).toBe(
      'orgs/org_2/projects/acme__web/seed/env.tar.gz',
    );
  });

  it('keeps the box-keyed cp cache and outbox where the relay drains them', () => {
    for (const p of ['projects/acme__web/cp/abc.tar', 'projects/acme__web/cp-out/x.json']) {
      expect(custodyStoragePath(p, OTHER_ORG)).toBe(p);
      expect(custodyLogicalPath(p, OTHER_ORG)).toBe(p);
    }
  });

  it('hides another organization slot from a person, not from an operator', () => {
    expect(custodyLogicalPath('orgs/org_9/projects/p/seed/x', A)).toBeNull();
    expect(custodyLogicalPath('orgs/org_9/projects/p/seed/x', { ...A, operator: true })).toBe(
      'orgs/org_9/projects/p/seed/x',
    );
  });

  it('stores everything as named on a hub without users', () => {
    for (const p of ['agents/claude/.credentials.json', 'projects/x/seed/y', 'boxes/b/ssh/k']) {
      expect(custodyStoragePath(p, UNSLOTTED_CUSTODY_SCOPE)).toBe(p);
      expect(custodyLogicalPath(p, UNSLOTTED_CUSTODY_SCOPE)).toBe(p);
    }
  });

  it('leaves boxes, bake records and skills where they are', () => {
    for (const p of ['boxes/b1/ssh/id_ed25519', 'prepared/hetzner.json', 'skills/x/meta.json']) {
      expect(custodyStoragePath(p, A)).toBe(p);
      expect(custodyStoragePath(p, OTHER_ORG)).toBe(p);
    }
  });

  it('maps stored entries back to the names the caller uses', () => {
    expect(custodyLogicalPath('users/userA/agents/claude/x', A)).toBe('agents/claude/x');
    expect(custodyLogicalPath('users/userA/agents/claude/x', B)).toBe(
      'users/userA/agents/claude/x',
    );
    // An unmigrated shared login is nobody's name on a hub with users.
    expect(custodyLogicalPath('agents/claude/x', A)).toBeNull();
    expect(custodyLogicalPath('orgs/org_2/projects/p/seed/x', OTHER_ORG)).toBe('projects/p/seed/x');
    expect(custodyLogicalPath('projects/p/seed/x', OTHER_ORG)).toBeNull();
    expect(custodyListPrefixes('agents', A)).toEqual(['users/userA/agents', 'agents']);
    expect(custodyListPrefixes('boxes', A)).toEqual(['boxes']);
  });

  it("refuses another person's slot to everyone but an operator", () => {
    expect(custodyAddressProblem('users/userB/agents/claude/x', A)).toMatch(/another person/);
    expect(custodyAddressProblem('users/userA/agents/claude/x', A)).toBeNull();
    expect(custodyAddressProblem('orgs/org_2/projects/p/x', A)).toMatch(/organization/);
    expect(
      custodyAddressProblem('users/userB/agents/claude/x', { ...A, operator: true }),
    ).toBeNull();
  });
});

describe('slotCustody', () => {
  it('two people, same agent: the bytes never cross', async () => {
    const store = memoryStore();
    const a = slotCustody(store, A);
    const b = slotCustody(store, B);
    await a.put('agents/claude/.credentials.json', 'login-of-A');
    await b.put('agents/claude/.credentials.json', 'login-of-B');
    expect((await a.get('agents/claude/.credentials.json'))?.data).toBe('login-of-A');
    expect((await b.get('agents/claude/.credentials.json'))?.data).toBe('login-of-B');
    expect([...store.bytes.keys()].sort()).toEqual([
      'users/userA/agents/claude/.credentials.json',
      'users/userB/agents/claude/.credentials.json',
    ]);
    // A refresh of B's login leaves A's alone.
    await b.put('agents/claude/.credentials.json', 'login-of-B-2');
    expect((await a.get('agents/claude/.credentials.json'))?.data).toBe('login-of-A');
    expect(await b.delete('agents/claude/.credentials.json')).toBe(true);
    expect(await a.stat!('agents/claude/.credentials.json')).not.toBeNull();
  });

  it('two people, same named account: one shared entry', async () => {
    const store = memoryStore();
    const path = 'agents/claude/accounts/m1/work/.credentials.json';
    await slotCustody(store, A).put(path, 'work-login');
    expect((await slotCustody(store, B).get(path))?.data).toBe('work-login');
    expect([...store.bytes.keys()]).toEqual([path]);
  });

  it('lists the own slot under the names the client uses, beside the shared accounts', async () => {
    const store = memoryStore();
    await slotCustody(store, A).put('agents/claude/.credentials.json', 'a');
    await slotCustody(store, B).put('agents/claude/.credentials.json', 'b');
    await slotCustody(store, A).put('agents/claude/accounts/m1/work/.credentials.json', 'w');
    await slotCustody(store, A).put('boxes/b1/ssh/id', 'k');
    const listA = (await slotCustody(store, A).list('agents')).map((e) => e.path);
    expect(listA).toEqual([
      'agents/claude/.credentials.json',
      'agents/claude/accounts/m1/work/.credentials.json',
    ]);
    const all = (await slotCustody(store, A).list()).map((e) => e.path);
    expect(all).toEqual([
      'agents/claude/.credentials.json',
      'agents/claude/accounts/m1/work/.credentials.json',
      'boxes/b1/ssh/id',
      'users/userB/agents/claude/.credentials.json',
    ]);
    // B's own login is B's under the plain name, and A's shows as A's slot.
    expect((await slotCustody(store, B).list('agents/claude')).map((e) => e.path)).toEqual([
      'agents/claude/.credentials.json',
      'agents/claude/accounts/m1/work/.credentials.json',
    ]);
  });

  it("keeps one organization's project seeds from another's", async () => {
    const store = memoryStore();
    await slotCustody(store, A).put('projects/p/seed/env.tar.gz', 'default-org');
    await slotCustody(store, OTHER_ORG).put('projects/p/seed/env.tar.gz', 'org-2');
    expect((await slotCustody(store, A).get('projects/p/seed/env.tar.gz'))?.data).toBe(
      'default-org',
    );
    expect((await slotCustody(store, OTHER_ORG).get('projects/p/seed/env.tar.gz'))?.data).toBe(
      'org-2',
    );
    expect((await slotCustody(store, OTHER_ORG).list('projects')).map((e) => e.path)).toEqual([
      'projects/p/seed/env.tar.gz',
    ]);
  });
});
