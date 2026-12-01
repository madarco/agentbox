import { afterEach, describe, expect, it, vi } from 'vitest';
import { hubApiClient, hubCall } from '../src/control-plane/hub-contract-client.js';

function answer(status: number, body: string, type = 'application/json'): Response {
  return new Response(body, { status, headers: { 'content-type': type } });
}

describe('hub contract client', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('calls the REST path with the Bearer and admin token, and returns the body', async () => {
    const seen: Request[] = [];
    vi.stubGlobal('fetch', async (req: Request) => {
      seen.push(req);
      return answer(200, JSON.stringify({ ok: true }));
    });
    const res = await hubCall(
      hubApiClient('https://hub.example/', { token: 'tok', adminToken: 'adm' }).devices.rename({
        id: 'a b',
        label: 'x',
      }),
    );
    expect(res).toEqual({ ok: true, data: { ok: true } });
    expect(seen[0]?.method).toBe('PATCH');
    expect(seen[0]?.url).toBe('https://hub.example/api/v1/devices/a%20b');
    expect(seen[0]?.headers.get('authorization')).toBe('Bearer tok');
    expect(seen[0]?.headers.get('x-agentbox-admin-token')).toBe('adm');
    expect(await seen[0]?.json()).toEqual({ label: 'x' });
  });

  it('reads the error envelope into status, code and message', async () => {
    vi.stubGlobal('fetch', async () =>
      answer(400, JSON.stringify({ error: { code: 'authorization_pending', message: 'wait' } })),
    );
    expect(await hubCall(hubApiClient('http://h').devices.token({ deviceCode: 'c' }))).toEqual({
      ok: false,
      status: 400,
      code: 'authorization_pending',
      message: 'wait',
    });
  });

  it('keeps the status of a non-envelope error page', async () => {
    vi.stubGlobal('fetch', async () => answer(502, '<html>bad gateway</html>', 'text/html'));
    const res = await hubCall(hubApiClient('http://h').devices.list());
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.status).toBe(502);
  });

  it('still throws when there is no answer at all', async () => {
    vi.stubGlobal('fetch', async () => {
      throw new TypeError('fetch failed');
    });
    await expect(hubCall(hubApiClient('http://h').devices.list())).rejects.toThrow('fetch failed');
  });
});
