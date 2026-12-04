import { beforeEach, describe, expect, it, vi } from 'vitest';

const members = new Map<string, string>(); // userId -> organization
let users = true;
const names = new Map<string, string>();

vi.mock('../app/(iam)/lib/people', () => ({
  hasUsers: () => users,
  isMember: async (userId: string, org: string) => members.get(userId) === org,
  memberIdByEmail: async (email: string, org: string) => {
    const id = `u-${email.trim().toLowerCase().split('@')[0]}`;
    return members.get(id) === org ? id : null;
  },
  userNames: async (ids: Iterable<string>) =>
    new Map([...ids].filter((id) => names.has(id)).map((id) => [id, names.get(id)!])),
}));

const { accessFor, resolveCreateOwner, withOwnerViews } =
  await import('../app/(boxes)/lib/box-owner');
const { backfillOwners } = await import('../app/(boxes)/lib/owner-backfill');

const ORG = 'org_default';

beforeEach(() => {
  users = true;
  members.clear();
  names.clear();
  members.set('u-a', ORG);
  members.set('u-b', ORG);
  members.set('u-elsewhere', 'org_other');
  names.set('u-a', 'Ada');
  names.set('u-b', 'Bo');
});

describe('resolveCreateOwner', () => {
  it('defaults to the caller, who is also the creator', async () => {
    expect(await resolveCreateOwner({ caller: { userId: 'u-a', organizationId: ORG } })).toEqual({
      ownerUserId: 'u-a',
      createdByUserId: 'u-a',
    });
  });

  it('creates for another member, recording who asked', async () => {
    expect(
      await resolveCreateOwner({
        caller: { userId: 'u-b', organizationId: ORG },
        requested: 'u-a',
      }),
    ).toEqual({ ownerUserId: 'u-a', createdByUserId: 'u-b' });
  });

  it('takes the member by email, as `--owner a@example.com` sends it', async () => {
    expect(
      await resolveCreateOwner({
        caller: { userId: 'u-b', organizationId: ORG },
        requestedEmail: 'A@example.com',
      }),
    ).toEqual({ ownerUserId: 'u-a', createdByUserId: 'u-b' });
    await expect(
      resolveCreateOwner({
        caller: { userId: 'u-b', organizationId: ORG },
        requestedEmail: 'elsewhere@example.com',
      }),
    ).rejects.toThrow(/elsewhere@example.com is not a member of this organization/);
  });

  it('refuses a user who is not a member of the organization', async () => {
    await expect(
      resolveCreateOwner({
        caller: { userId: 'u-a', organizationId: ORG },
        requested: 'u-elsewhere',
      }),
    ).rejects.toThrow(/not a member of this organization/);
    await expect(
      resolveCreateOwner({ caller: { userId: 'u-a', organizationId: ORG }, requested: 'nobody' }),
    ).rejects.toThrow(/not a member/);
  });

  it("gives a box made from a source (clone, manager) to the source's owner", async () => {
    expect(
      await resolveCreateOwner({
        caller: { userId: 'u-b', organizationId: ORG },
        inherited: 'u-a',
      }),
    ).toEqual({ ownerUserId: 'u-a', createdByUserId: 'u-b' });
  });

  it("gives the box to the caller when the source's owner is not a member", async () => {
    expect(
      await resolveCreateOwner({
        caller: { userId: 'u-b', organizationId: ORG },
        inherited: 'u-elsewhere',
      }),
    ).toEqual({ ownerUserId: 'u-b', createdByUserId: 'u-b' });
  });

  it('says a hub without users has no owners', async () => {
    users = false;
    await expect(
      resolveCreateOwner({ caller: { userId: null, organizationId: ORG }, requested: 'u-a' }),
    ).rejects.toThrow(/no user accounts/);
  });

  it('stamps nothing for a caller without a user (operator key, localhost hub)', async () => {
    expect(await resolveCreateOwner({ caller: { userId: null, organizationId: ORG } })).toEqual({});
  });

  it('lets an operator key create for a member', async () => {
    expect(
      await resolveCreateOwner({ caller: { userId: null, organizationId: ORG }, requested: 'u-a' }),
    ).toEqual({ ownerUserId: 'u-a' });
  });
});

describe('accessFor', () => {
  it('lets the owner attach, and any person reassign (the owner to hand it over)', () => {
    expect(accessFor({ userId: 'u-a' }, 'u-a')).toEqual({ attach: true, reassign: true });
    expect(accessFor({ userId: 'u-b' }, 'u-a')).toEqual({ attach: false, reassign: true });
  });
  it('lets anyone attach to a box with no owner, and an operator key attach to any', () => {
    expect(accessFor({ userId: 'u-b' }, undefined)).toEqual({ attach: true, reassign: true });
    expect(accessFor({ userId: null }, 'u-a')).toEqual({ attach: true, reassign: false });
  });
});

describe("accessFor with the caller's actor and role", () => {
  const member = (userId: string) => ({
    actor: { kind: 'session' } as const,
    role: 'member' as const,
    userId,
    organizationId: ORG,
  });
  it('lets a member work on any box and attach only to their own', () => {
    expect(accessFor(member('u-b'), 'u-a')).toEqual({
      attach: false,
      reassign: true,
      manage: true,
      push: true,
      destroy: true,
    });
    expect(accessFor(member('u-a'), 'u-a')).toMatchObject({ attach: true, reassign: true });
  });
  it('says only attach and reassign without a role', () => {
    expect(Object.keys(accessFor({ userId: 'u-b' }, 'u-a')).sort()).toEqual(['attach', 'reassign']);
  });
});

describe('withOwnerViews', () => {
  it('names the owner and creator and drops the raw ids', async () => {
    const [view] = await withOwnerViews(
      [{ id: 'b1', ownerUserId: 'u-a', createdByUserId: 'u-b' }],
      { userId: 'u-b' },
      { access: true },
    );
    expect(view).toEqual({
      id: 'b1',
      owner: { id: 'u-a', name: 'Ada' },
      createdBy: { id: 'u-b', name: 'Bo' },
      access: { attach: false, reassign: true },
    });
  });

  it('falls back to the id for a user it cannot name', async () => {
    const [view] = await withOwnerViews([{ id: 'b1', ownerUserId: 'u-gone' }], { userId: null });
    expect(view?.owner).toEqual({ id: 'u-gone', name: 'u-gone' });
  });

  it('leaves a row unchanged when neither it nor the caller has a user', async () => {
    const rows: { id: string; status: string; ownerUserId?: string }[] = [
      { id: 'b1', status: 'running' },
    ];
    expect(await withOwnerViews(rows, { userId: null }, { access: true })).toEqual(rows);
  });
});

describe('backfillOwners', () => {
  const deps = (over: Partial<Parameters<typeof backfillOwners>[0]> = {}) => {
    let marked = false;
    const calls: string[] = [];
    return {
      calls,
      marked: () => marked,
      deps: {
        firstOwner: async () => 'u-a',
        marker: { done: async () => marked, mark: async () => void (marked = true) },
        records: async (u: string) => (calls.push(`records:${u}`), 1),
        store: async (u: string) => (calls.push(`store:${u}`), { boxes: 2, jobs: 0, prompts: 0 }),
        managers: async (u: string) => (calls.push(`managers:${u}`), 0),
        log: () => {},
        ...over,
      },
    };
  };

  it('gives every unowned row to the first owner, once', async () => {
    const d = deps();
    expect(await backfillOwners(d.deps)).toBe('u-a');
    expect(d.calls).toEqual(['records:u-a', 'store:u-a', 'managers:u-a']);
    expect(d.marked()).toBe(true);
    expect(await backfillOwners(d.deps)).toBeNull();
    expect(d.calls).toHaveLength(3);
  });

  it('waits for an owner before marking anything', async () => {
    const d = deps({ firstOwner: async () => null });
    expect(await backfillOwners(d.deps)).toBeNull();
    expect(d.calls).toEqual([]);
    expect(d.marked()).toBe(false);
  });
});
