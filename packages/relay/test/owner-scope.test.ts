// On a hub with users: the propagate flags that keep a login to its owner's
// boxes, and the named-account owner check on /admin/custody.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const HOME = mkdtempSync(join(tmpdir(), 'owner-scope-'));
const REAL = process.env.HOME;
process.env.HOME = HOME;

const { getMachineId } = await import('@agentbox/config');
const { upsertAccount } = await import('@agentbox/sandbox-core');
const { MemoryStore } = await import('../src/store/memory-store.js');
const { namedAccountCustodyProblem, propagateOwnerArgs } = await import('../src/server.js');

const slots = { firstOwner: () => Promise.resolve('u-a') };
const at = '2026-12-03T00:00:00.000Z';

beforeAll(async () => {
  await upsertAccount({
    agent: 'claude',
    id: 'work',
    kind: 'login',
    createdAt: at,
    ownerUserId: 'u-a',
  });
  await upsertAccount({
    agent: 'claude',
    id: 'work_2',
    kind: 'login',
    createdAt: at,
    ownerUserId: 'u-b',
    name: 'work',
  });
});
afterAll(() => {
  process.env.HOME = REAL;
  rmSync(HOME, { recursive: true, force: true });
});

describe('propagateOwnerArgs', () => {
  it("names the account's owner, the first owner and each registration's owner", async () => {
    const store = new MemoryStore();
    await store.registerBox({ boxId: 'b1', token: 't1', name: 'b1', ownerUserId: 'u-b' } as never);
    await store.registerBox({ boxId: 'b2', token: 't2', name: 'b2' } as never);
    expect(await propagateOwnerArgs(store, slots, 'work_2', 'claude')).toEqual([
      '--first-owner',
      'u-a',
      '--account-owner',
      'u-b',
      '--box-owner',
      'b1=u-b',
    ]);
    expect((await propagateOwnerArgs(store, slots, 'default', 'claude')).slice(0, 4)).toEqual([
      '--first-owner',
      'u-a',
      '--account-owner',
      'u-a',
    ]);
    // A hub without users: no owner flags at all.
    expect(
      await propagateOwnerArgs(store, { firstOwner: () => Promise.resolve(null) }, 'work'),
    ).toEqual([]);
  });
});

describe('namedAccountCustodyProblem', () => {
  const check = namedAccountCustodyProblem(slots);
  const hub = getMachineId();
  const bob = { userId: 'u-b', organizationId: 'org_default' };

  it("lets a device reach its own person's account copy under this hub only", async () => {
    expect(await check(`agents/claude/accounts/${hub}/work_2/.credentials.json`, bob)).toBeNull();
    expect(await check(`agents/claude/accounts/${hub}/work/.credentials.json`, bob)).toMatch(
      /another person/,
    );
    // A PC's own copy of a `work`: not linkable to Bob's row.
    expect(await check('agents/claude/accounts/pc-a/work_2/.credentials.json', bob)).toMatch(
      /another machine/,
    );
    // Not a named-account path, or an operator: no opinion.
    expect(await check('agents/claude/.credentials.json', bob)).toBeNull();
    expect(
      await check(`agents/claude/accounts/${hub}/work/.credentials.json`, {
        ...bob,
        operator: true,
      }),
    ).toBeNull();
  });
});
