// A re-register that omits `accounts` (a start or resume from an older record)
// keeps the box on the account it runs on; one that carries them replaces them.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { ALL_ORGANIZATIONS } from '@agentbox/core';
import { startRelayServer, type RelayServerHandle } from '../src/server.js';

const ADMIN = 'admin-secret';
let handle: RelayServerHandle;
let base: string;
let dir: string;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'register-accounts-'));
  handle = await startRelayServer({
    port: 0,
    host: '127.0.0.1',
    adminToken: ADMIN,
    githubApp: null,
  });
  base = `http://127.0.0.1:${String((handle.server.address() as AddressInfo).port)}`;
});
afterEach(async () => {
  await handle.close();
  rmSync(dir, { recursive: true, force: true });
});

const register = (body: Record<string, unknown>) =>
  fetch(`${base}/admin/register-box`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${ADMIN}`, 'content-type': 'application/json' },
    body: JSON.stringify({ boxId: 'b1', token: 't1', name: 'b1', ...body }),
  });
const accounts = async () => (await handle.store.getBox('b1', ALL_ORGANIZATIONS))?.accounts;

it('keeps the stored accounts when a re-register omits them', async () => {
  expect((await register({ accounts: { claude: 'work' } })).status).toBe(204);
  expect(await accounts()).toEqual({ claude: 'work' });
  // A start or resume from an older record: no `accounts` field.
  expect((await register({})).status).toBe(204);
  expect(await accounts()).toEqual({ claude: 'work' });
});

it('replaces them when the body carries them, a switch back to default included', async () => {
  await register({ accounts: { claude: 'work' } });
  await register({ accounts: { claude: 'home' } });
  expect(await accounts()).toEqual({ claude: 'home' });
  await register({ accounts: {} });
  expect(await accounts()).toBeUndefined();
});
