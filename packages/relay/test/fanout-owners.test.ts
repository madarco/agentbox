// Subscriptions by owner: a box's refreshed login lands only in an account its
// owner owns. Two people x two accounts each (default and named) x two boxes
// per account, plus a box reassigned while it runs.
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CredentialsFanout } from '../src/credentials-fanout.js';
import { registeredBoxAccounts, registeredBoxesOnAccount } from '../src/server.js';
import { MemoryStore } from '../src/store/memory-store.js';

const login = (who: string, exp: number) =>
  JSON.stringify({
    claudeAiOauth: {
      accessToken: `${who}-${String(exp)}`,
      refreshToken: 'r',
      expiresAt: exp,
      accountUuid: `acct-${who}`,
      organizationUuid: `org-${who}`,
    },
  });
const payload = (content: string) => ({
  schema: 1,
  agent: 'claude',
  contentBase64: Buffer.from(content).toString('base64'),
});

// Accounts: A's `default` (the first owner's), A's `work`, B's `bob_default`, B's `work_2`.
const ACCOUNT_OWNER: Record<string, string> = {
  default: 'A',
  work: 'A',
  bob_default: 'B',
  work_2: 'B',
};
// Each account's login is its own person-and-subscription.
const LOGIN_OF: Record<string, string> = {
  default: 'a1',
  work: 'a2',
  bob_default: 'b1',
  work_2: 'b2',
};

describe('fan-out by owner', () => {
  let dir: string;
  let boxOwner: Record<string, string>;
  let boxAccount: Record<string, string>;
  let runs: string[];
  let repushes: string[];
  let fanout: CredentialsFanout;
  const file = (account: string) => join(dir, `${account}.json`);

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'fanout-owners-'));
    boxOwner = {};
    boxAccount = {};
    // Two boxes on each account; docker-shaped and cloud-shaped boxes route the
    // same way here (the propagate run tells them apart).
    for (const [account, owner] of Object.entries(ACCOUNT_OWNER)) {
      for (const kind of ['docker', 'cloud']) {
        const id = `${kind}-${account}`;
        boxOwner[id] = owner;
        boxAccount[id] = account;
      }
      await writeFile(file(account), login(LOGIN_OF[account]!, 100));
    }
    runs = [];
    repushes = [];
    fanout = new CredentialsFanout({
      log: () => {},
      debounceMs: 60_000,
      runPropagate: async (agent, box, account) => void runs.push(`${box}:${account}`),
      runRepush: async (agent, box, account) => void repushes.push(`${box}:${account}`),
      lastSwitch: () => Promise.resolve(undefined),
      backupPathFor: () => file('default'),
      accountBackupPathFor: (_agent, account) => file(account),
      accountKindFor: () => Promise.resolve('login'),
      accountsLock: (fn) => fn(),
      boxAccountFor: (box) =>
        Promise.resolve(boxAccount[box] === 'default' ? undefined : boxAccount[box]),
      accountOwnership: (box, _agent, account) =>
        Promise.resolve(ACCOUNT_OWNER[account] === boxOwner[box] ? 'owned' : 'foreign'),
    });
  });
  afterEach(async () => {
    await fanout.flush();
    await rm(dir, { recursive: true, force: true });
  });

  const snapshot = async () =>
    Object.fromEntries(
      await Promise.all(
        Object.keys(ACCOUNT_OWNER).map(async (a) => [a, await readFile(file(a), 'utf8')] as const),
      ),
    );

  it("a refresh from each box lands in its own account only, never in another's", async () => {
    let exp = 1_000;
    for (const box of Object.keys(boxOwner)) {
      const account = boxAccount[box]!;
      const before = await snapshot();
      const next = login(LOGIN_OF[account]!, (exp += 10));
      const r = await fanout.handle(box, payload(next));
      expect([box, r]).toEqual([box, expect.objectContaining({ accepted: true })]);
      const after = await snapshot();
      for (const other of Object.keys(ACCOUNT_OWNER)) {
        if (other === account) expect(after[other]).toBe(next);
        else expect(after[other], `${box} touched ${other}`).toBe(before[other]);
      }
    }
  });

  it("refuses a box holding another person's login, puts its own back and flags it", async () => {
    const before = await snapshot();
    const r = await fanout.handle('docker-bob_default', payload(login('a1', 5_000)));
    expect(r.accepted).toBe(false);
    expect(await snapshot()).toEqual(before);
    expect(repushes).toEqual(['docker-bob_default:bob_default']);
    expect(fanout.loginMismatchesOf('docker-bob_default').map((m) => m.agent)).toEqual(['claude']);
    // Its own login again clears the flag.
    await fanout.handle('docker-bob_default', payload(login('b1', 6_000)));
    expect(fanout.loginMismatchesOf('docker-bob_default')).toEqual([]);
  });

  it('refuses a tampered login with the identity stripped', async () => {
    const before = await snapshot();
    const tampered = JSON.stringify({
      claudeAiOauth: { accessToken: 'x', refreshToken: 'r', expiresAt: 9_999 },
    });
    const r = await fanout.handle('cloud-work', payload(tampered));
    expect(r).toEqual({ accepted: false, reason: 'identity unverifiable' });
    expect(await snapshot()).toEqual(before);
    // Flagged, but not re-pushed: the stored copy may be the older one.
    expect(fanout.loginMismatchesOf('cloud-work').map((m) => m.agent)).toEqual(['claude']);
    expect(repushes).toEqual([]);
  });

  it("drops the refresh of a box reassigned mid-run that still runs on the old owner's account", async () => {
    // docker-work is reassigned A -> B; until its switch runs it is still on A's `work`.
    boxOwner['docker-work'] = 'B';
    const before = await snapshot();
    const r = await fanout.handle('docker-work', payload(login('a2', 7_000)));
    expect(r).toEqual({ accepted: false, reason: "account not the box owner's" });
    expect(await snapshot()).toEqual(before);
    expect(repushes).toEqual([]);
    // After the switch to B's `work_2`, its refreshes are B's.
    boxAccount['docker-work'] = 'work_2';
    expect((await fanout.handle('docker-work', payload(login('b2', 8_000)))).accepted).toBe(true);
    expect((await snapshot()).work_2).toBe(login('b2', 8_000));
    expect((await snapshot()).work).toBe(before.work);
  });
});

describe('registeredBoxesOnAccount', () => {
  it('lists the boxes whose registration names the account (default: none named)', async () => {
    const store = new MemoryStore();
    const reg = (boxId: string, accounts?: Record<string, string>) => ({
      boxId,
      token: `t-${boxId}`,
      name: boxId,
      ...(accounts ? { accounts } : {}),
    });
    await store.registerBox(reg('b1', { claude: 'work' }) as never);
    await store.registerBox(reg('b2', { claude: 'work' }) as never);
    await store.registerBox(reg('b3') as never);
    await store.registerBox(reg('b4', { codex: 'work' }) as never);
    expect((await registeredBoxesOnAccount(store, 'claude', 'work')).sort()).toEqual(['b1', 'b2']);
    expect((await registeredBoxesOnAccount(store, 'claude', 'default')).sort()).toEqual([
      'b3',
      'b4',
    ]);
    expect(await registeredBoxAccounts(store, 'claude')).toEqual({
      b1: 'work',
      b2: 'work',
      b3: 'default',
      b4: 'default',
    });
  });
});
