// A device enrolled for another organization reaches that organization's boxes
// on the relay's admin surfaces, and nothing else. The admin token reaches all.
import { mkdtempSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { TenantScope } from '@agentbox/core';
import { startRelayServer, type RelayServerHandle } from '../src/server.js';
import { SqliteStore } from '../src/store/sqlite-store.js';

// This machine's box records, which the state file would hold.
const state = vi.hoisted(() => ({ boxes: [] as unknown[] }));
vi.mock('@agentbox/sandbox-core', async (actual) => ({
  ...(await actual<typeof import('@agentbox/sandbox-core')>()),
  readState: async () => ({ version: 1, boxes: state.boxes }),
}));

const ADMIN = 'admin-token';
const DEVICE = 'device-of-other';
/** A device of a person (Bo), in the same organization as DEVICE. */
const BO_DEVICE = 'device-of-bo';
const OTHER: TenantScope = { organizationId: 'org_other', teamId: 'team_x' };
const home = process.env.HOME;
let dir: string;
let handle: RelayServerHandle;

beforeEach(async () => {
  state.boxes = [];
  dir = mkdtempSync(join(tmpdir(), 'device-tenant-'));
  process.env.HOME = dir;
  handle = await startRelayServer({
    port: 0,
    host: '127.0.0.1',
    controlPlane: true,
    adminToken: ADMIN,
    store: new SqliteStore({ path: ':memory:' }),
    deviceAuth: {
      verify: (t) =>
        t === DEVICE
          ? { id: 'd1', label: 'pc', tenant: OTHER }
          : t === BO_DEVICE
            ? { id: 'd2', label: 'bo-pc', tenant: OTHER, userId: 'u-bo' }
            : null,
      onRevoked: () => () => {},
    },
  });
  await call('POST', '/admin/register-box', ADMIN, { boxId: 'mine', token: 't1', name: 'm' });
});
afterEach(async () => {
  handle.hostReach?.stop();
  await handle.close();
  process.env.HOME = home;
  rmSync(dir, { recursive: true, force: true });
});

// `x-forwarded-for` makes the request not local end to end, as behind a proxy.
async function call(
  method: string,
  path: string,
  token: string,
  body?: unknown,
): Promise<{ status: number; body: unknown }> {
  const { port } = handle.server.address() as AddressInfo;
  const res = await fetch(`http://127.0.0.1:${String(port)}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      'x-forwarded-for': '203.0.113.9',
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}
const ids = (r: { body: unknown }) =>
  ((r.body as { boxes: Array<{ boxId: string }> }).boxes ?? []).map((b) => b.boxId).sort();

it('registers for its own organization, whatever the body says', async () => {
  const tenant = { organizationId: 'org_default', teamId: null };
  const r = await call('POST', '/admin/register-box', DEVICE, {
    boxId: 'theirs',
    token: 't2',
    name: 't',
    tenant,
  });
  expect(r.status).toBe(204);
  expect(await handle.store.boxTenant?.('theirs')).toEqual(OTHER);
  expect(ids(await call('GET', '/admin/registry', DEVICE))).toEqual(['theirs']);
  expect(ids(await call('GET', '/admin/registry', ADMIN))).toEqual(['mine', 'theirs']);
});

it("gives a device's box to the device's person, never to the body's", async () => {
  const owned = { ownerUserId: 'u-a', createdByUserId: 'u-b' };
  await call('POST', '/admin/register-box', BO_DEVICE, {
    boxId: 'bo',
    token: 'tb',
    name: 'b',
    ...owned,
  });
  expect(await handle.store.getBox('bo', 'all-organizations')).toMatchObject({
    ownerUserId: 'u-bo',
    createdByUserId: 'u-bo',
  });
  // A re-register keeps it, from the same organization's other device too.
  await call('POST', '/admin/register-box', DEVICE, { boxId: 'bo', token: 'tb2', name: 'b' });
  expect((await handle.store.getBox('bo', 'all-organizations'))?.ownerUserId).toBe('u-bo');
});

it('does not take an owner from a device, only from the admin token', async () => {
  const owned = { ownerUserId: 'u-a', createdByUserId: 'u-b' };
  // A device of nobody stamps nobody.
  await call('POST', '/admin/register-box', DEVICE, {
    boxId: 'pc',
    token: 'tp',
    name: 'p',
    ...owned,
  });
  const pc = await handle.store.getBox('pc', 'all-organizations');
  expect(pc?.ownerUserId).toBeUndefined();
  expect(pc?.createdByUserId).toBeUndefined();
  await call('POST', '/admin/register-box', ADMIN, {
    boxId: 'hub',
    token: 'th',
    name: 'h',
    ...owned,
  });
  expect(await handle.store.getBox('hub', 'all-organizations')).toMatchObject(owned);
});

it("cannot register over, forget, or read another organization's box", async () => {
  const over = { boxId: 'mine', token: 'stolen', name: 'm' };
  expect((await call('POST', '/admin/register-box', DEVICE, over)).status).toBe(403);
  expect((await call('POST', '/admin/forget-box', DEVICE, { boxId: 'mine' })).status).toBe(204);
  expect((await call('DELETE', '/remote/boxes/mine', DEVICE)).status).toBe(404);
  expect((await call('GET', '/admin/prompts?boxId=mine', DEVICE)).status).toBe(404);
  expect((await handle.store.getBox('mine'))?.token).toBe('t1');
});

it('cannot claim a box this machine has a record of and no registration', async () => {
  state.boxes = [{ id: 'recorded' }, { id: 'own', tenant: OTHER }];
  const reg = (boxId: string) => ({ boxId, token: 'x', name: 'n' });
  const rpc = (boxId: string) =>
    call('POST', '/admin/store', DEVICE, {
      method: 'registerBox',
      args: [{ ...reg(boxId), registeredAt: new Date().toISOString() }],
    });
  expect((await call('POST', '/admin/register-box', DEVICE, reg('recorded'))).status).toBe(403);
  expect((await rpc('recorded')).status).toBe(403);
  expect((await rpc('mine')).status).toBe(403);
  expect(await handle.store.boxTenant?.('recorded')).toBeUndefined();
  // Its own record, and a box nobody has, are its to register.
  expect((await call('POST', '/admin/register-box', DEVICE, reg('own'))).status).toBe(204);
  expect((await rpc('new')).status).toBe(200);
  expect(await handle.store.boxTenant?.('new')).toEqual(OTHER);
});

it("sees its organization's rows over the store RPC, whatever filter it names", async () => {
  const rpc = async (method: string, args: unknown[], token = DEVICE) =>
    (await call('POST', '/admin/store', token, { method, args })).body as { result: unknown };
  expect((await rpc('listBoxes', ['all-organizations'])).result).toEqual([]);
  expect((await rpc('getBox', ['mine', 'all-organizations'])).result ?? null).toBeNull();
  expect((await rpc('listBoxes', ['all-organizations'], ADMIN)).result).toHaveLength(1);
});

it('enqueues and lists create jobs in its organization; the admin token reads them all', async () => {
  const job = { repoUrl: 'https://github.com/o/r', provider: 'e2b' };
  await call('POST', '/remote/boxes', ADMIN, job);
  const mine = (await call('POST', '/remote/boxes', DEVICE, job)).body as { jobId: string };
  const list = async (token: string) =>
    ((await call('GET', '/remote/boxes', token)).body as { jobs: Array<{ id: string }> }).jobs;
  expect((await list(DEVICE)).map((j) => j.id)).toEqual([mine.jobId]);
  expect(await list(ADMIN)).toHaveLength(2);
  expect((await call('GET', `/remote/boxes/${mine.jobId}`, ADMIN)).status).toBe(200);
});

it('is refused the admin routes that drive the hub itself', async () => {
  const r = await call('POST', '/admin/host-initiated/mint', DEVICE, {});
  expect(r.status).toBe(403);
});

it("an admin's delete reaps another organization's registration", async () => {
  await call('POST', '/admin/register-box', DEVICE, { boxId: 'theirs', token: 't2', name: 't' });
  expect((await call('DELETE', '/remote/boxes/theirs', ADMIN)).status).toBe(200);
  expect(await handle.store.boxTenant?.('theirs')).toBeUndefined();
});

it("sees and answers a create job's approval by the organization it is tagged with", async () => {
  const ev = {
    id: 'p-job',
    kind: 'confirm' as const,
    message: 'Clone?',
    defaultAnswer: 'n' as const,
  };
  const settled = handle.prompts.add('job-1', ev, { organizationId: OTHER.organizationId });
  // No box record has the job id; the tag decides, not the default organization.
  const listed = await call('GET', '/admin/prompts?boxId=job-1', DEVICE);
  expect(listed.status).toBe(200);
  expect((listed.body as { prompts: Array<{ id: string }> }).prompts.map((p) => p.id)).toEqual([
    'p-job',
  ]);
  const ans = await call('POST', '/admin/prompts/answer', DEVICE, { id: 'p-job', answer: 'y' });
  expect(ans.status).toBe(204);
  expect((await settled).answer).toBe('y');
});

it("does not see another organization's job approval", async () => {
  const ev = {
    id: 'p-def',
    kind: 'confirm' as const,
    message: 'Clone?',
    defaultAnswer: 'n' as const,
  };
  void handle.prompts.add('job-2', ev, { organizationId: 'org_default' });
  expect((await call('GET', '/admin/prompts?boxId=job-2', DEVICE)).status).toBe(404);
  expect(
    (await call('POST', '/admin/prompts/answer', DEVICE, { id: 'p-def', answer: 'y' })).status,
  ).toBe(404);
  handle.prompts.resolve('p-def', 'n', true);
});
