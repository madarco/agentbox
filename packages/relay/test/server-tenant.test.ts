// The relay stamps a box's rows with the organization the box is registered
// under, and authenticates every organization's boxes.
import { mkdtempSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { DEFAULT_TENANT_SCOPE, type TenantScope } from '@agentbox/core';
import { startRelayServer, type RelayServerHandle } from '../src/server.js';

const OTHER: TenantScope = { organizationId: 'org_other', teamId: 'team_x' };
const home = process.env.HOME;
let dir: string;
let handle: RelayServerHandle;
let seen: Array<[string, TenantScope]>;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'relay-tenant-'));
  process.env.HOME = dir;
  seen = [];
  handle = await startRelayServer({
    port: 0,
    host: '127.0.0.1',
    onBoxStatus: (boxId, _snapshot, tenant) => seen.push([boxId, tenant]),
  });
});
afterEach(async () => {
  await handle.close();
  process.env.HOME = home;
  rmSync(dir, { recursive: true, force: true });
});

async function post(path: string, body: unknown, token?: string): Promise<number> {
  const { port } = handle.server.address() as AddressInfo;
  const res = await fetch(`http://127.0.0.1:${String(port)}${path}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  });
  return res.status;
}

it("stamps events and statuses with the box's organization", async () => {
  expect(await post('/admin/register-box', { boxId: 'mine', token: 't1', name: 'm' })).toBe(204);
  expect(
    await post('/admin/register-box', { boxId: 'theirs', token: 't2', name: 't', tenant: OTHER }),
  ).toBe(204);
  const status = (boxId: string) => ({
    type: 'box-status',
    payload: {
      schema: 1,
      boxId,
      daemon: { pid: 1, startedAt: 'x', uptimeMs: 1 },
      services: [],
      tasks: [],
      ports: [],
      agents: {},
      updatedAt: new Date().toISOString(),
    },
  });
  for (const [token, type, boxId] of [
    ['t1', 'a', 'mine'],
    ['t2', 'b', 'theirs'],
  ] as const) {
    expect(await post('/events', { type }, token)).toBe(202);
    expect(await post('/events', status(boxId), token)).toBe(202);
  }
  expect((await handle.store.listEvents(0)).map((e) => e.type)).toEqual(['a']);
  expect((await handle.store.listEvents(0, undefined, OTHER)).map((e) => e.type)).toEqual(['b']);
  expect((await handle.store.listStatuses()).map((s) => s.boxId)).toEqual(['mine']);
  expect((await handle.store.listStatuses(OTHER)).map((s) => s.boxId)).toEqual(['theirs']);
  expect(seen).toEqual([
    ['mine', DEFAULT_TENANT_SCOPE],
    ['theirs', OTHER],
  ]);
});
