// Custody slots per person on the hub: the `/api/v1/custody` routes, the
// one-time upgrade of the old shared logins, and the worker's seeding by owner.
import { createHash } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// HOME first: the credential backup paths are resolved at module load.
const TEST_HOME = await mkdtemp(join(tmpdir(), 'agentbox-custody-slots-'));
const REAL_HOME = process.env['HOME'];
process.env['HOME'] = TEST_HOME;

let firstOwner: string | null = 'userA';
const marks = new Set<string>();
vi.mock('../app/(iam)/lib/people', () => ({
  firstOwnerId: () => Promise.resolve(firstOwner),
  authMarker: (key: string) => ({
    done: () => Promise.resolve(marks.has(key)),
    mark: () => {
      marks.add(key);
      return Promise.resolve();
    },
  }),
  userNames: (ids: string[]) => Promise.resolve(new Map(ids.map((id) => [id, `Name of ${id}`]))),
}));

const { FsCustodyStore } = await import('@agentbox/relay');
const { CUSTODY_SLOTS_MARKER, firstOwnerCustody, migrateCustodySlots } =
  await import('../app/(system)/lib/custody-slots');
const route = await import('../app/(system)/api/v1/custody/[...path]/route');
const blobRoute = await import('../app/(system)/api/v1/custody/blob/[...path]/route');
const { ownerBackupPath, refuseAnotherOwnersDefaultLogin, seedHostBackupsFromCustody } =
  await import('../lib/hub-worker');
const { STATE_DIR } = await import('@agentbox/sandbox-core');

const CRED = 'agents/claude/.credentials.json';
const ADMIN_TOKEN = 'admin-token-for-tests';
const sha = (b: Buffer | string) => createHash('sha256').update(b).digest('hex');
const claudeBlob = (expiresAt: number, token: string) =>
  JSON.stringify({ claudeAiOauth: { accessToken: token, refreshToken: 'r', expiresAt } });

let root: string;
let store: InstanceType<typeof FsCustodyStore>;
const env = { ...process.env };

async function storedFiles(): Promise<string[]> {
  return (await store.list()).map((e) => e.path).sort();
}

/** A request as the gate stamps it (proxy.ts) for `who`. */
function request(
  method: string,
  path: string,
  who: { user?: string; role?: string; actor?: string },
  data?: string,
): [Request, { params: Promise<{ path: string[] }> }] {
  const headers = new Headers({
    'x-agentbox-actor': who.actor ?? 'session',
    'x-agentbox-organization': 'org_default',
    'x-agentbox-role': who.role ?? 'member',
    'x-agentbox-admin-token': ADMIN_TOKEN,
    'content-type': 'application/json',
  });
  if (who.user) headers.set('x-agentbox-user', who.user);
  const req = new Request(`http://hub/api/v1/custody/${path}`, {
    method,
    headers,
    ...(data !== undefined
      ? { body: JSON.stringify({ data: Buffer.from(data).toString('base64') }) }
      : {}),
  });
  return [req, { params: Promise.resolve({ path: path.split('/') }) }];
}

const A = { user: 'userA' };
const B = { user: 'userB' };

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'custody-slots-store-'));
  store = new FsCustodyStore({ root });
  globalThis.__AGENTBOX_HUB_CUSTODY = store;
  process.env.AGENTBOX_HUB_PROFILE = 'hetzner';
  process.env.BETTER_AUTH_SECRET = 'x'.repeat(32);
  process.env.AGENTBOX_RELAY_ADMIN_TOKEN = ADMIN_TOKEN;
  firstOwner = 'userA';
  marks.clear();
  // The route-level upgrade ran in an earlier test's process state: mark it.
  marks.add(CUSTODY_SLOTS_MARKER);
});
afterEach(async () => {
  process.env = { ...env, HOME: TEST_HOME };
  globalThis.__AGENTBOX_HUB_CUSTODY = undefined;
  await rm(root, { recursive: true, force: true });
  await rm(join(TEST_HOME, '.agentbox'), { recursive: true, force: true });
});
afterAll(async () => {
  process.env['HOME'] = REAL_HOME;
  await rm(TEST_HOME, { recursive: true, force: true });
});

describe('/api/v1/custody with users', () => {
  it('two members, same agent: each writes and reads their own slot', async () => {
    expect((await route.PUT(...request('PUT', CRED, A, 'login-A'))).status).toBe(200);
    const putB = await route.PUT(...request('PUT', CRED, B, 'login-B'));
    expect(putB.status).toBe(200);
    expect(((await putB.json()) as { path: string }).path).toBe(CRED);

    const readA = (await (await route.GET(...request('GET', CRED, A))).json()) as { data: string };
    const readB = (await (await route.GET(...request('GET', CRED, B))).json()) as { data: string };
    expect(sha(Buffer.from(readA.data, 'base64'))).toBe(sha('login-A'));
    expect(sha(Buffer.from(readB.data, 'base64'))).toBe(sha('login-B'));
    expect(await storedFiles()).toEqual([
      'users/userA/agents/claude/.credentials.json',
      'users/userB/agents/claude/.credentials.json',
    ]);
  });

  it("refuses another person's slot to an admin too (write, delete and read)", async () => {
    await route.PUT(...request('PUT', CRED, A, 'login-A'));
    const admin = { user: 'userB', role: 'admin' };
    const path = `users/userA/${CRED}`;
    expect((await route.PUT(...request('PUT', path, admin, 'evil'))).status).toBe(403);
    expect((await route.DELETE(...request('DELETE', path, admin))).status).toBe(403);
    expect((await route.GET(...request('GET', path, admin))).status).toBe(403);
    expect((await blobRoute.GET(...request('GET', path, admin))).status).toBe(403);
    // Traversal cannot reach it either.
    const sneaky = await route.GET(...request('GET', `users/userB/../userA/${CRED}`, admin));
    expect(sneaky.status).toBe(400);
    expect(await storedFiles()).toEqual(['users/userA/agents/claude/.credentials.json']);
  });

  it('lets a member write only their own login, and read what they need', async () => {
    const admin = { ...A, role: 'admin' };
    for (const path of [
      'boxes/b1/ssh/id',
      'prepared/hetzner.json',
      'projects/acme__web/seed/env.tar.gz',
      'skills/x/meta.json',
      'agents/claude/accounts/m1/work/.credentials.json',
    ]) {
      expect((await route.PUT(...request('PUT', path, A, 'x'))).status, path).toBe(403);
      expect((await route.PUT(...request('PUT', path, admin, 'x'))).status, path).toBe(200);
    }
    // Box keys, bake records and skills: a member reads them (any member works on any box).
    for (const path of ['boxes/b1/ssh/id', 'prepared/hetzner.json', 'skills/x/meta.json']) {
      expect((await route.GET(...request('GET', path, B))).status, path).toBe(200);
    }
    // Project secrets and shared accounts: an admin's.
    for (const path of [
      'projects/acme__web/seed/env.tar.gz',
      'agents/claude/accounts/m1/work/.credentials.json',
    ]) {
      expect((await route.GET(...request('GET', path, B))).status, path).toBe(403);
      expect((await blobRoute.GET(...request('GET', path, B))).status, path).toBe(403);
      expect((await route.GET(...request('GET', path, admin))).status, path).toBe(200);
    }
  });

  it('refuses a name that is too long once it is filed under the person', async () => {
    const long = `agents/claude/${'x'.repeat(300)}`;
    const r = await route.PUT(...request('PUT', long, A, 'x'));
    expect(r.status).toBe(400);
  });

  // Named accounts stay shared until subscriptions have owners (multi-user phase 6).
  it('keeps a named account in one entry both people read', async () => {
    const path = 'agents/claude/accounts/m1/work/.credentials.json';
    await route.PUT(...request('PUT', path, { ...A, role: 'admin' }, 'work'));
    const bAdmin = { ...B, role: 'admin' };
    const readB = (await (await route.GET(...request('GET', path, bAdmin))).json()) as {
      data: string;
    };
    expect(Buffer.from(readB.data, 'base64').toString()).toBe('work');
    expect(await storedFiles()).toEqual([path]);
  });

  it('the API key writes the first owner slot and may name any slot', async () => {
    const key = { actor: 'api-key', role: 'owner' };
    await route.PUT(...request('PUT', CRED, key, 'first'));
    expect(await storedFiles()).toEqual(['users/userA/agents/claude/.credentials.json']);
    await route.PUT(...request('PUT', CRED, B, 'login-B'));
    const r = await route.GET(...request('GET', `users/userB/${CRED}`, key));
    expect(r.status).toBe(200);
  });

  it('stores paths as named on a hub without users', async () => {
    process.env.AGENTBOX_HUB_PROFILE = 'localhost';
    process.env.AGENTBOX_HUB_TOKEN = 't';
    const [req, ctx] = request('PUT', CRED, { actor: 'hub-token', role: 'owner' }, 'local');
    expect((await route.PUT(req, ctx)).status).toBe(200);
    expect(await storedFiles()).toEqual([CRED]);
  });
});

describe("the hub's default login (account import)", () => {
  it("files its custody copy in the first owner's slot, named accounts shared", async () => {
    const view = firstOwnerCustody(store);
    await view.put(CRED, Buffer.from('hub-default'));
    await view.put('agents/claude/accounts/m1/work/.credentials.json', Buffer.from('w'));
    expect(await storedFiles()).toEqual([
      'agents/claude/accounts/m1/work/.credentials.json',
      'users/userA/agents/claude/.credentials.json',
    ]);
  });
});

describe('the one-time upgrade of the shared logins', () => {
  const deps = (log: string[] = []) => ({
    store,
    firstOwner: () => Promise.resolve(firstOwner),
    marker: {
      done: () => Promise.resolve(marks.has('m')),
      mark: () => {
        marks.add('m');
        return Promise.resolve();
      },
    },
    log: (l: string) => log.push(l),
  });

  it("moves each agent's default login into the first owner slot, once", async () => {
    await store.put(CRED, Buffer.from('old-claude'));
    await store.put('agents/codex/auth.json', Buffer.from('old-codex'));
    await store.put('agents/claude/accounts/m1/work/.credentials.json', Buffer.from('work'));
    await store.put('boxes/b1/ssh/id', Buffer.from('k'));
    expect(await migrateCustodySlots(deps())).toBe(true);
    expect(await storedFiles()).toEqual([
      'agents/claude/accounts/m1/work/.credentials.json',
      'boxes/b1/ssh/id',
      'users/userA/agents/claude/.credentials.json',
      'users/userA/agents/codex/auth.json',
    ]);
    expect((await store.get(`users/userA/${CRED}`))!.data.toString()).toBe('old-claude');
    // Once: a later shared entry is not moved.
    await store.put(CRED, Buffer.from('late'));
    expect(await migrateCustodySlots(deps())).toBe(true);
    expect((await store.get(CRED))!.data.toString()).toBe('late');
  });

  it('repeats an interrupted run, and keeps the older login beside a slot that differs', async () => {
    await store.put(CRED, Buffer.from('same'));
    await store.put(`users/userA/${CRED}`, Buffer.from('same'));
    await store.put('agents/codex/auth.json', Buffer.from('old'));
    await store.put('users/userA/agents/codex/auth.json', Buffer.from('newer'));
    const log: string[] = [];
    expect(await migrateCustodySlots(deps(log))).toBe(true);
    expect(await storedFiles()).toEqual([
      'users/userA/agents/claude/.credentials.json',
      'users/userA/agents/codex/auth.json',
      'users/userA/agents/codex/auth.json.unslotted',
    ]);
    expect((await store.get('users/userA/agents/codex/auth.json'))!.data.toString()).toBe('newer');
    expect((await store.get('users/userA/agents/codex/auth.json.unslotted'))!.data.toString()).toBe(
      'old',
    );
    expect(log.join('\n')).toMatch(/kept users\/userA\/agents\/codex\/auth.json/);
    expect(log.join('\n')).not.toMatch(/newer|\bold\b/);
  });

  it('logs a failing entry, moves the rest, and leaves the marker for a later run', async () => {
    await store.put(CRED, Buffer.from('claude'));
    await store.put('agents/codex/auth.json', Buffer.from('codex'));
    const log: string[] = [];
    const flaky = {
      ...store,
      list: store.list.bind(store),
      get: store.get.bind(store),
      delete: store.delete.bind(store),
      put: (path: string, data: Buffer) =>
        path.includes('codex') ? Promise.reject(new Error('disk full')) : store.put(path, data),
    };
    expect(await migrateCustodySlots({ ...deps(log), store: flaky })).toBe(false);
    expect(marks.has('m')).toBe(false);
    expect(log.join('\n')).toMatch(/could not move agents\/codex\/auth.json/);
    expect(await storedFiles()).toEqual([
      'agents/codex/auth.json',
      'users/userA/agents/claude/.credentials.json',
    ]);
    expect(await migrateCustodySlots(deps())).toBe(true);
    expect(await storedFiles()).toEqual([
      'users/userA/agents/claude/.credentials.json',
      'users/userA/agents/codex/auth.json',
    ]);
  });

  it('does nothing on a hub with no owner yet, and leaves no marker', async () => {
    firstOwner = null;
    await store.put(CRED, Buffer.from('x'));
    expect(await migrateCustodySlots(deps())).toBe(false);
    expect(marks.has('m')).toBe(false);
    expect(await storedFiles()).toEqual([CRED]);
  });
});

describe('seeding a hub-built box from its owner slot', () => {
  const custody = () => store as never;

  it("the first owner's login lands in the shared backup file", async () => {
    await store.put(`users/userA/${CRED}`, Buffer.from(claudeBlob(9_000_000_000_000, 'A')));
    await store.put(`users/userB/${CRED}`, Buffer.from(claudeBlob(9_000_000_000_000, 'B')));
    await seedHostBackupsFromCustody(custody(), () => {}, STATE_DIR, 'm1', {
      ownerUserId: 'userA',
      firstOwner: 'userA',
    });
    const shared = await readFile(join(TEST_HOME, '.agentbox', 'claude-credentials.json'), 'utf8');
    expect(shared).toContain('"accessToken":"A"');
  });

  it("another owner's login goes to their own file, never the shared one", async () => {
    await store.put(`users/userA/${CRED}`, Buffer.from(claudeBlob(9_000_000_000_000, 'A')));
    await store.put(`users/userB/${CRED}`, Buffer.from(claudeBlob(9_000_000_000_000, 'B')));
    await seedHostBackupsFromCustody(custody(), () => {}, STATE_DIR, 'm1', {
      ownerUserId: 'userB',
      firstOwner: 'userA',
    });
    const own = await readFile(ownerBackupPath(STATE_DIR, 'userB', 'claude'), 'utf8');
    expect(own).toContain('"accessToken":"B"');
    const files = await readdir(join(TEST_HOME, '.agentbox'));
    expect(files).not.toContain('claude-credentials.json');
    expect(
      relative(join(TEST_HOME, '.agentbox'), ownerBackupPath(STATE_DIR, 'userB', 'claude')),
    ).toBe('users/userB/credentials/claude.json');
  });

  it('reads the stored path as named on a hub without users', async () => {
    await store.put(CRED, Buffer.from(claudeBlob(9_000_000_000_000, 'L')));
    await seedHostBackupsFromCustody(custody(), () => {}, STATE_DIR, 'm1', {});
    const shared = await readFile(join(TEST_HOME, '.agentbox', 'claude-credentials.json'), 'utf8');
    expect(shared).toContain('"accessToken":"L"');
  });

  it('refuses a box of another owner on the default login, naming the owner', async () => {
    const seed = { ownerUserId: 'userB', firstOwner: 'userA' };
    await expect(refuseAnotherOwnersDefaultLogin('claude', {}, seed)).rejects.toThrow(
      /belongs to Name of userB.*--local.*--account claude=/s,
    );
    // A named account (shared for now), the first owner, and a hub without users pass.
    await expect(
      refuseAnotherOwnersDefaultLogin('claude', { claude: 'work' }, seed),
    ).resolves.toBeUndefined();
    await expect(
      refuseAnotherOwnersDefaultLogin('claude', {}, { ownerUserId: 'userA', firstOwner: 'userA' }),
    ).resolves.toBeUndefined();
    await expect(
      refuseAnotherOwnersDefaultLogin('claude', {}, { ownerUserId: 'userB', firstOwner: null }),
    ).resolves.toBeUndefined();
  });
});
