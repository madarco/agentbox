import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { AddressInfo } from 'node:net';
import { startRelayServer, type RelayServerHandle } from '../src/server.js';

/**
 * A cloud box reaching the host relay directly: an executor that throws (here,
 * a box missing from state.json) answers its message, not a bare 500.
 */
describe('cloud git rpc on the direct path', () => {
  let handle: RelayServerHandle;
  const post = (path: string, token: string, body: unknown): Promise<Response> =>
    fetch(`http://127.0.0.1:${String((handle.server.address() as AddressInfo).port)}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify(body),
    });

  beforeEach(async () => {
    handle = await startRelayServer({ port: 0, host: '127.0.0.1', adminToken: 'admin' });
    await post('/admin/register-box', 'admin', {
      boxId: 'nobox',
      token: 'tok',
      name: 'nobox',
      kind: 'cloud',
      backend: 'hetzner',
    });
  });
  afterEach(async () => {
    await handle.close();
  });

  it('answers the executor error to the box', async () => {
    const res = await post('/rpc', 'tok', { method: 'git.fetch', params: { path: '/workspace' } });
    const body = (await res.json()) as { exitCode?: number; stderr?: string; error?: string };
    expect(body.error).toBeUndefined();
    expect(body.exitCode).toBe(1);
    expect(body.stderr).toContain('nobox');
  });
});
