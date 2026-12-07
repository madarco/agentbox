// Custody slots per person on the hub: the `/api/v1/custody` routes, the
// one-time upgrade of the old shared logins, and the worker's seeding by owner.
import { createHash } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
const listRoute = await import('../app/(system)/api/v1/custody/route');
const blobRoute = await import('../app/(system)/api/v1/custody/blob/[...path]/route');
const { resolveOwnerWorkerAccounts, seedHostBackupsFromCustody } =
  await import('../lib/hub-worker');
const { personalDefaultOf } = await import('@agentbox/core');
const { readAccounts, readAccountSecret, upsertAccount, writeAccountSecret } =
  await import('@agentbox/sandbox-core');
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

  it('keeps the MCP library from members: no bytes, no listing (a member device token too)', async () => {
    const admin = { ...A, role: 'admin' };
    const device = { user: 'userB', role: 'member', actor: 'device' };
    for (const path of [
      'mcp/secrets/linear/LINEAR_API_KEY',
      'mcp/oauth/linear.json',
      'mcp/servers/linear.json',
    ]) {
      expect((await route.PUT(...request('PUT', path, admin, 'secret-value'))).status, path).toBe(
        200,
      );
      for (const who of [B, device]) {
        expect((await route.GET(...request('GET', path, who))).status, path).toBe(403);
        expect((await blobRoute.GET(...request('GET', path, who))).status, path).toBe(403);
      }
      expect((await route.GET(...request('GET', path, admin))).status, path).toBe(200);
    }
    const list = async (who: { user?: string; role?: string; actor?: string }, prefix?: string) => {
      const [req] = request('GET', '', who);
      const url = `http://hub/api/v1/custody${prefix ? `?prefix=${prefix}` : ''}`;
      const res = (await listRoute.GET(new Request(url, { headers: req.headers }))) as Response;
      expect(res.status).toBe(200);
      const body = (await res.json()) as { entries: { path: string }[] };
      return body.entries.map((e) => e.path);
    };
    for (const who of [B, device]) {
      expect(await list(who, 'mcp')).toEqual([]);
      expect((await list(who)).filter((p) => p.startsWith('mcp/'))).toEqual([]);
    }
    expect(await list(admin, 'mcp')).toContain('mcp/secrets/linear/LINEAR_API_KEY');
  });

  it('refuses a name that is too long once it is filed under the person', async () => {
    const long = `agents/claude/${'x'.repeat(300)}`;
    const r = await route.PUT(...request('PUT', long, A, 'x'));
    expect(r.status).toBe(400);
  });

  // A named account's copy is its owner's (subscriptions by owner): another
  // member is refused, an admin is not.
  it("keeps a named account's copy to its owner and admins", async () => {
    await upsertAccount({
      agent: 'claude',
      id: 'work',
      kind: 'login',
      createdAt: new Date().toISOString(),
      ownerUserId: 'userA',
    });
    const { getMachineId } = await import('@agentbox/config');
    const path = `agents/claude/accounts/${getMachineId()}/work/.credentials.json`;
    expect((await route.PUT(...request('PUT', path, A, 'work'))).status).toBe(200);
    // A PC's own copy of an account named `work` is not this hub's row: a
    // member reaches it through nobody's row, an admin still may.
    const pcCopy = 'agents/claude/accounts/pc-b/work/.credentials.json';
    expect((await route.PUT(...request('PUT', pcCopy, A, 'x'))).status).toBe(403);
    expect((await route.GET(...request('GET', pcCopy, A))).status).toBe(403);
    expect((await route.GET(...request('GET', path, B))).status).toBe(403);
    expect((await route.PUT(...request('PUT', path, B, 'evil'))).status).toBe(403);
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
  it("files its custody copy in the first owner's slot; named accounts keep their path", async () => {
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

  it("another owner's login goes to their own default login row, never the shared file", async () => {
    await store.put(`users/userA/${CRED}`, Buffer.from(claudeBlob(9_000_000_000_000, 'A')));
    await store.put(`users/userB/${CRED}`, Buffer.from(claudeBlob(9_000_000_000_000, 'B')));
    await seedHostBackupsFromCustody(custody(), () => {}, STATE_DIR, 'm1', {
      ownerUserId: 'userB',
      firstOwner: 'userA',
    });
    const row = personalDefaultOf(await readAccounts(), 'claude', 'userB');
    expect(row?.id).toBe('name_of_userb_default');
    expect(await readAccountSecret('claude', row!.id)).toContain('"accessToken":"B"');
    const files = await readdir(join(TEST_HOME, '.agentbox'));
    expect(files).not.toContain('claude-credentials.json');
  });

  it('reads the stored path as named on a hub without users', async () => {
    await store.put(CRED, Buffer.from(claudeBlob(9_000_000_000_000, 'L')));
    await seedHostBackupsFromCustody(custody(), () => {}, STATE_DIR, 'm1', {});
    const shared = await readFile(join(TEST_HOME, '.agentbox', 'claude-credentials.json'), 'utf8');
    expect(shared).toContain('"accessToken":"L"');
  });

  it("runs a box of another owner on that owner's accounts, never the hub default", async () => {
    const seed = { ownerUserId: 'userB', firstOwner: 'userA' };
    // No login of B's yet: refused, naming B and the fix.
    await expect(
      resolveOwnerWorkerAccounts({ agents: ['claude'], names: undefined, seedOwner: seed }),
    ).rejects.toThrow(/belongs to Name of userB.*hub credentials push/s);
    await store.put(`users/userB/${CRED}`, Buffer.from(claudeBlob(9_000_000_000_000, 'B')));
    await seedHostBackupsFromCustody(custody(), () => {}, STATE_DIR, 'm1', seed);
    expect(
      await resolveOwnerWorkerAccounts({ agents: ['claude'], names: undefined, seedOwner: seed }),
    ).toEqual({ claude: 'name_of_userb_default' });
    // A's `work` is not B's; B's own `work` (filed `work_2`) is.
    await upsertAccount({
      agent: 'claude',
      id: 'work',
      kind: 'login',
      createdAt: new Date().toISOString(),
      ownerUserId: 'userA',
    });
    await expect(
      resolveOwnerWorkerAccounts({
        agents: ['claude'],
        names: { claude: 'work' },
        seedOwner: seed,
      }),
    ).rejects.toThrow(/no claude account 'work'/);
    await upsertAccount({
      agent: 'claude',
      id: 'work_2',
      name: 'work',
      kind: 'login',
      createdAt: new Date().toISOString(),
      ownerUserId: 'userB',
    });
    await writeAccountSecret('claude', 'work_2', claudeBlob(9_000_000_000_000, 'B2'));
    expect(
      await resolveOwnerWorkerAccounts({
        agents: ['claude'],
        names: { claude: 'work' },
        seedOwner: seed,
      }),
    ).toEqual({ claude: 'work_2' });
    // The first owner, and a hub without users, keep today's resolution.
    expect(
      await resolveOwnerWorkerAccounts({
        agents: ['claude'],
        names: undefined,
        seedOwner: { ownerUserId: 'userA', firstOwner: 'userA' },
      }),
    ).toBeNull();
    expect(
      await resolveOwnerWorkerAccounts({
        agents: ['claude'],
        names: undefined,
        seedOwner: { ownerUserId: 'userB', firstOwner: null },
      }),
    ).toBeNull();
  });
});
