import { describe, expect, it } from 'vitest';
import { handleStoreRpcRequest } from '../src/store/store-rpc-routes.js';
import { MemoryStore } from '../src/store/memory-store.js';

const ADMIN = 'admin-secret';

function req(over: Partial<Parameters<typeof handleStoreRpcRequest>[0]>) {
  return { method: 'POST', path: '/admin/store', bearer: ADMIN, bodyText: '', ...over };
}

describe('handleStoreRpcRequest', () => {
  it('returns null for non-store paths (router falls through)', async () => {
    const res = await handleStoreRpcRequest(req({ path: '/events' }), { store: new MemoryStore(), adminToken: ADMIN });
    expect(res).toBeNull();
  });

  it('fail-closes 503 when the admin token is unset', async () => {
    const res = await handleStoreRpcRequest(req({ bearer: '' }), { store: new MemoryStore(), adminToken: '' });
    expect(res?.status).toBe(503);
  });

  it('401s a wrong bearer', async () => {
    const res = await handleStoreRpcRequest(req({ bearer: 'nope' }), { store: new MemoryStore(), adminToken: ADMIN });
    expect(res?.status).toBe(401);
  });

  it('405s a non-POST', async () => {
    const res = await handleStoreRpcRequest(req({ method: 'GET' }), { store: new MemoryStore(), adminToken: ADMIN });
    expect(res?.status).toBe(405);
  });

  it('400s a malformed body', async () => {
    const res = await handleStoreRpcRequest(
      req({ bodyText: JSON.stringify({ method: 'listBoxes' }) }),
      { store: new MemoryStore(), adminToken: ADMIN },
    );
    expect(res?.status).toBe(400);
  });

  it('400s an unknown store op (allow-list)', async () => {
    const res = await handleStoreRpcRequest(
      req({ bodyText: JSON.stringify({ method: 'dropTables', args: [] }) }),
      { store: new MemoryStore(), adminToken: ADMIN },
    );
    expect(res?.status).toBe(400);
  });

  it('dispatches an allow-listed op and returns its result', async () => {
    const store = new MemoryStore();
    await store.registerBox({ boxId: 'b1', token: 't', name: 'b1', registeredAt: new Date().toISOString() });
    const res = await handleStoreRpcRequest(
      req({ bodyText: JSON.stringify({ method: 'listBoxes', args: [] }) }),
      { store, adminToken: ADMIN },
    );
    expect(res?.status).toBe(200);
    const result = (res?.body as { result: Array<{ boxId: string }> }).result;
    expect(result.map((b) => b.boxId)).toEqual(['b1']);
  });

  it('hands a setStatus snapshot to onSetStatus (a PC relay writing through RemoteStore)', async () => {
    const { mkdtemp, rm } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const home = await mkdtemp(join(tmpdir(), 'store-rpc-status-'));
    const originalHome = process.env['HOME'];
    process.env['HOME'] = home;
    try {
      const seen: Array<[string, unknown]> = [];
      const snapshot = { schema: 1, boxId: 'b1', services: [], tasks: [], resources: { v: 1 } };
      const body = JSON.stringify({ method: 'setStatus', args: ['b1', 'b1', null, snapshot] });
      const res = await handleStoreRpcRequest(req({ bodyText: body }), {
        store: new MemoryStore(),
        adminToken: ADMIN,
        onSetStatus: (id, s) => seen.push([id, s.resources]),
      });
      expect(res?.status).toBe(200);
      expect(seen).toEqual([['b1', { v: 1 }]]);
    } finally {
      process.env['HOME'] = originalHome;
      await rm(home, { recursive: true, force: true });
    }
  });

  it('dispatches listStatuses (promoted to the interface)', async () => {
    const store = new MemoryStore();
    await store.setStatus('b1', 'b1', 1, { schema: 1, boxId: 'b1', phase: 'ready' });
    const res = await handleStoreRpcRequest(
      req({ bodyText: JSON.stringify({ method: 'listStatuses', args: [] }) }),
      { store, adminToken: ADMIN },
    );
    expect(res?.status).toBe(200);
    const result = (res?.body as { result: Array<{ boxId: string }> }).result;
    expect(result.map((s) => s.boxId)).toEqual(['b1']);
  });
});
