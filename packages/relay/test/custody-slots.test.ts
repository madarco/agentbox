// `/admin/custody` on a hub with users: each enrolled device reads and writes its
// owner's slot under the paths an old CLI already sends (`agents/<agent>/...`).
import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import type { AddressInfo } from 'node:net';
import { DEFAULT_ORGANIZATION_ID } from '@agentbox/core';
import { FsCustodyStore } from '../src/custody/fs-store.js';
import { fanoutCustody, startRelayServer, type RelayServerHandle } from '../src/server.js';

const ADMIN = 'admin-secret';
const DEVICES: Record<string, { id: string; userId: string | null }> = {
  'tok-a': { id: 'dev-a', userId: 'userA' },
  'tok-b': { id: 'dev-b', userId: 'userB' },
  'tok-none': { id: 'dev-none', userId: null },
};
const CRED = 'agents/claude/.credentials.json';
const sha = (s: string) => createHash('sha256').update(s).digest('hex');

async function storedFiles(root: string): Promise<string[]> {
  const out: string[] = [];
  const walk = async (dir: string): Promise<void> => {
    for (const e of await readdir(dir, { withFileTypes: true })) {
      const p = join(dir, e.name);
      if (e.isDirectory()) await walk(p);
      else if (!e.name.endsWith('.meta.json')) out.push(relative(root, p));
    }
  };
  await walk(root);
  return out.sort();
}

describe('custody slots over /admin/custody', () => {
  let root: string;
  let handle: RelayServerHandle;
  let base: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'custody-slots-'));
    handle = await startRelayServer({
      port: 0,
      host: '127.0.0.1',
      custody: new FsCustodyStore({ root }),
      adminToken: ADMIN,
      githubApp: null,
      deviceAuth: {
        verify: (token) => {
          const d = DEVICES[token];
          return d
            ? {
                id: d.id,
                label: d.id,
                tenant: { organizationId: DEFAULT_ORGANIZATION_ID, teamId: null },
                userId: d.userId,
              }
            : null;
        },
        onRevoked: () => () => {},
      },
      custodySlots: { firstOwner: () => Promise.resolve('userA') },
    });
    const { port } = handle.server.address() as AddressInfo;
    base = `http://127.0.0.1:${String(port)}`;
  });
  afterEach(async () => {
    await handle.close();
    await rm(root, { recursive: true, force: true });
  });

  async function call(method: string, path: string, bearer: string, data?: string) {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: { Authorization: `Bearer ${bearer}`, 'Content-Type': 'application/json' },
      body:
        data !== undefined
          ? JSON.stringify({ data: Buffer.from(data).toString('base64') })
          : undefined,
    });
    const text = await res.text();
    return {
      status: res.status,
      body: (text ? JSON.parse(text) : null) as Record<string, unknown>,
    };
  }
  const read = async (bearer: string, path = CRED) => {
    const r = await call('GET', `/admin/custody/${path}`, bearer);
    return r.status === 200 ? Buffer.from(r.body.data as string, 'base64').toString() : null;
  };

  it('two users, same agent: each device reads and writes only its own slot', async () => {
    expect((await call('PUT', `/admin/custody/${CRED}`, 'tok-a', 'login-A')).status).toBe(200);
    const putB = await call('PUT', `/admin/custody/${CRED}`, 'tok-b', 'login-B');
    expect(putB.status).toBe(200);
    // The client sees the path it sent, not the slot.
    expect(putB.body.path).toBe(CRED);
    expect(putB.body.sha256).toBe(sha('login-B'));

    expect(sha((await read('tok-a'))!)).toBe(sha('login-A'));
    expect(sha((await read('tok-b'))!)).toBe(sha('login-B'));
    expect(await storedFiles(root)).toEqual([
      'users/userA/agents/claude/.credentials.json',
      'users/userB/agents/claude/.credentials.json',
    ]);

    // A refresh by B never touches A's bytes.
    await call('PUT', `/admin/custody/${CRED}`, 'tok-b', 'login-B-2');
    expect(sha((await read('tok-a'))!)).toBe(sha('login-A'));
  });

  it('lists the own slot under the plain names, as an old CLI expects', async () => {
    await call('PUT', `/admin/custody/${CRED}`, 'tok-a', 'login-A');
    await call('PUT', `/admin/custody/${CRED}`, 'tok-b', 'login-B');
    const listB = await call('GET', '/admin/custody?prefix=agents', 'tok-b');
    const entries = listB.body.entries as { path: string; sha256: string }[];
    expect(entries).toEqual([expect.objectContaining({ path: CRED, sha256: sha('login-B') })]);
  });

  it("refuses another person's slot by its stored path, and traversal into it", async () => {
    await call('PUT', `/admin/custody/${CRED}`, 'tok-a', 'login-A');
    const direct = await call('GET', `/admin/custody/users/userA/${CRED}`, 'tok-b');
    expect(direct.status).toBe(403);
    const write = await call('PUT', `/admin/custody/users/userA/${CRED}`, 'tok-b', 'evil');
    expect(write.status).toBe(403);
    for (const path of [
      `users/userB/../userA/${CRED}`,
      `users/userB/agents/claude/..%2F..%2F..%2FuserA%2F${CRED.replace(/\//g, '%2F')}`,
    ]) {
      const r = await call('GET', `/admin/custody/${path}`, 'tok-b');
      expect([400, 403, 404]).toContain(r.status);
    }
    expect(sha((await read('tok-a'))!)).toBe(sha('login-A'));
  });

  it('the shared admin token and an ownerless device use the first owner slot', async () => {
    await call('PUT', `/admin/custody/${CRED}`, ADMIN, 'login-first');
    expect(await read('tok-a')).toBe('login-first');
    expect(await read('tok-none')).toBe('login-first');
    // The operator may name any slot.
    await call('PUT', `/admin/custody/${CRED}`, 'tok-b', 'login-B');
    expect(await read(ADMIN, `users/userB/${CRED}`)).toBe('login-B');
  });

  // Named accounts stay shared until subscriptions have owners (multi-user phase 6).
  // A named account's copy is its owner's (subscriptions by owner). One filed
  // under another machine's id (a PC's own account of that name) is not linkable
  // to anyone's row: only the admin token reaches it on this wire.
  it('keeps a PC-keyed named account copy to the admin token', async () => {
    const path = 'agents/claude/accounts/m1/work/.credentials.json';
    expect((await call('PUT', `/admin/custody/${path}`, 'tok-a', 'work')).status).toBe(403);
    expect((await call('PUT', `/admin/custody/${path}`, ADMIN, 'work')).status).toBe(200);
    expect(await read('tok-b', path)).toBeNull();
    expect(await read(ADMIN, path)).toBe('work');
    expect(await storedFiles(root)).toEqual([path]);
  });

  it("refuses to list another person's slot by its stored prefix", async () => {
    const r = await call('GET', '/admin/custody?prefix=users/userA', 'tok-b');
    expect(r.status).toBe(403);
  });

  it('stores paths as named without custody slots (a hub without users)', async () => {
    const bare = await startRelayServer({
      port: 0,
      host: '127.0.0.1',
      custody: new FsCustodyStore({ root }),
      adminToken: ADMIN,
      githubApp: null,
    });
    try {
      const { port } = bare.server.address() as AddressInfo;
      await fetch(`http://127.0.0.1:${String(port)}/admin/custody/${CRED}`, {
        method: 'PUT',
        headers: { Authorization: `Bearer ${ADMIN}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ data: Buffer.from('x').toString('base64') }),
      });
      expect(await storedFiles(root)).toEqual([CRED]);
    } finally {
      await bare.close();
    }
  });
});

describe('the credential fan-out mirror on a hub with users', () => {
  const custody = () => {
    const puts: string[] = [];
    return {
      puts,
      store: {
        put: (path: string) => {
          puts.push(path);
          return Promise.resolve({ path });
        },
      } as never,
    };
  };
  const slots = { firstOwner: () => Promise.resolve('userA') };
  const owners: Record<string, string> = { boxA: 'userA', boxB: 'userB' };
  const ownerOf = (id: string) => Promise.resolve(owners[id]);

  it("files a first owner's box refresh in the first owner slot", async () => {
    const c = custody();
    await fanoutCustody(c.store, slots, ownerOf, () => {})!.put(CRED, Buffer.from('x'), 'boxA');
    expect(c.puts).toEqual([`users/userA/${CRED}`]);
  });

  it("never files another owner's box refresh in someone else's slot", async () => {
    const c = custody();
    const log: string[] = [];
    await fanoutCustody(c.store, slots, ownerOf, (l) => log.push(l))!.put(
      CRED,
      Buffer.from('x'),
      'boxB',
    );
    expect(c.puts).toEqual([]);
    expect(log.join('\n')).toMatch(/not recording box boxB/);
  });

  it('mirrors a shared named account as before, and stores as named without users', async () => {
    const named = 'agents/claude/accounts/m1/work/.credentials.json';
    const c = custody();
    await fanoutCustody(c.store, slots, ownerOf, () => {})!.put(named, Buffer.from('x'), 'boxB');
    expect(c.puts).toEqual([named]);
    const bare = custody();
    await fanoutCustody(bare.store, undefined, ownerOf, () => {})!.put(CRED, Buffer.from('x'));
    expect(bare.puts).toEqual([CRED]);
  });
});
