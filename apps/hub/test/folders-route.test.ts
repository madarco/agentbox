// GET /api/v1/folders: who may list the hub machine's folders. The requests skip
// proxy.ts, so this holds on the procedure alone.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { HubBackend } from '../lib/boxes/backend-types';

vi.mock('server-only', () => ({}));

const { GET } = await import('../app/(projects)/api/v1/folders/route');
const { POST: rpc } = await import('../app/api/rpc/[[...rest]]/route');

const listing = { ok: true as const, path: '/home/u', parent: null, entries: [] };
const browseDir = vi.fn<HubBackend['browseDir']>();

beforeEach(() => {
  browseDir.mockReset().mockResolvedValue(listing);
  globalThis.__AGENTBOX_HUB_BACKEND = { browseDir } as unknown as HubBackend;
});
afterEach(() => {
  globalThis.__AGENTBOX_HUB_BACKEND = undefined;
});

const stamps = (actor: string | null, role: string): Record<string, string> => ({
  ...(actor ? { 'x-agentbox-actor': actor } : {}),
  'x-agentbox-organization': 'org_default',
  'x-agentbox-role': role,
});
const get = (actor: string | null, role: string, path?: string): Promise<Response> =>
  Promise.resolve(
    GET(
      new Request(`http://hub/api/v1/folders${path ? `?path=${encodeURIComponent(path)}` : ''}`, {
        headers: stamps(actor, role),
      }),
      { params: Promise.resolve({}) } as never,
    ) as Response | Promise<Response>,
  );

describe('GET /folders', () => {
  it.each([
    ['session', 'owner', true],
    ['session', 'admin', false],
    ['api-key', 'owner', true],
    ['hub-token', 'owner', true],
    ['open', 'owner', true],
  ])('answers a %s with the %s role (outside home: %s)', async (actor, role, outsideHome) => {
    const res = await get(actor, role, '/srv');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ path: '/home/u', parent: null, entries: [] });
    expect(browseDir).toHaveBeenCalledWith('/srv', { outsideHome });
  });

  it.each([
    ['device:abc', 'admin'],
    ['device:abc', 'owner'],
    ['session', 'member'],
    [null, 'owner'],
  ])('refuses actor %s with the %s role', async (actor, role) => {
    const res = await get(actor, role);
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ error: { code: 'forbidden' } });
    expect(browseDir).not.toHaveBeenCalled();
  });

  it('refuses a device over /api/rpc too', async () => {
    const res = await rpc(
      new Request('http://hub/api/rpc/projects/browse', {
        method: 'POST',
        headers: { ...stamps('device:abc', 'admin'), 'content-type': 'application/json' },
        body: JSON.stringify({ json: {} }),
      }),
    );
    expect(res.status).toBe(403);
    expect(browseDir).not.toHaveBeenCalled();
  });

  it('answers a refused path 403 and a bad one 400', async () => {
    browseDir.mockResolvedValueOnce({ ok: false, error: 'hidden', forbidden: true });
    expect((await get('session', 'admin', '/home/u/.ssh')).status).toBe(403);
    browseDir.mockResolvedValueOnce({ ok: false, error: 'not a directory: /x' });
    expect((await get('session', 'admin', '/x')).status).toBe(400);
  });
});
