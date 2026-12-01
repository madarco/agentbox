import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Next's `server-only` marker is not installed outside the Next build.
vi.mock('server-only', () => ({}));

import * as list from '../app/(boxes)/api/v1/boxes/route';
import * as one from '../app/(boxes)/api/v1/boxes/[id]/route';
import * as webApi from '../app/(boxes)/api/v1/boxes/[id]/web/route';
import { handleRpc } from '../lib/orpc-handlers';
import * as webPage from '../app/(boxes)/boxes/[id]/web/route';

// The routes a member reads boxes through: no VNC password, no preview tokens,
// no service sign-in token. An admin, and a non-user actor, get today's bytes.

const VNC = 'http://127.0.0.1:6080/vnc.html?autoconnect=1&password=s3cret';
const SIGN_IN = 'http://127.0.0.1:3000/#token=gw-secret';
const box = {
  id: 'b1',
  name: 'b1',
  status: 'running',
  vncUrl: VNC,
  webUrl: 'http://127.0.0.1:3000/',
  previewUrls: { 8080: 'https://8080-tok.proxy.example/' },
};

beforeEach(() => {
  globalThis.__AGENTBOX_HUB_BACKEND = {
    getData: async () => ({
      user: { login: 'u', name: 'u' },
      projects: [],
      workspaces: [],
      boxes: [box],
      approvals: [],
      providers: [],
      controlPlane: null,
    }),
    boxInOrganization: async () => true,
    webUrl: async () => ({
      ok: true,
      url: 'http://127.0.0.1:3000/',
      signInUrl: SIGN_IN,
      signInPending: false,
    }),
  } as unknown as typeof globalThis.__AGENTBOX_HUB_BACKEND;
});
afterEach(() => {
  delete globalThis.__AGENTBOX_HUB_BACKEND;
});

function as(actor: string, role?: string, path = '/api/v1/boxes'): Request {
  const headers: Record<string, string> = { 'x-agentbox-actor': actor };
  if (role) {
    headers['x-agentbox-organization'] = 'org_default';
    headers['x-agentbox-role'] = role;
  }
  return new Request(`http://hub.test${path}`, { headers });
}
const params = { params: Promise.resolve({ id: 'b1' }) };

describe('box payload below admin', () => {
  it('a member gets no VNC password or preview token, list and one', async () => {
    const l = await (await list.GET(as('session', 'member'))).text();
    const o = await (await one.GET(as('session', 'member'), params)).text();
    const r = await (await list.GET(as('session', 'member', '/api/v1/boxes?ref=b1'))).text();
    for (const body of [l, o, r]) {
      expect(body).not.toContain('s3cret');
      expect(body).not.toContain('tok.proxy');
    }
    expect(JSON.parse(o)).toMatchObject({ vncUrl: null, webUrl: 'http://127.0.0.1:3000/' });
  });

  it('an admin and every non-user actor keep the payload', async () => {
    for (const req of [as('session', 'admin'), as('api-key'), as('device:d1'), as('hub-token')]) {
      expect(await (await list.GET(req)).text()).toContain('s3cret');
    }
  });
});

/** The same procedures over /api/rpc. */
async function rpc(procedure: string, role: string, input?: unknown): Promise<string> {
  const res = await handleRpc(
    new Request(`http://hub.test/api/rpc/boxes/${procedure}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-agentbox-actor': 'session',
        'x-agentbox-organization': 'org_default',
        'x-agentbox-role': role,
      },
      body: JSON.stringify({ json: input ?? {} }),
    }),
  );
  expect(res.status).toBe(200);
  return res.text();
}

describe('over RPC', () => {
  const one = { params: { id: 'b1' } };

  it('a member gets no VNC password, preview token or sign-in token', async () => {
    for (const body of [
      await rpc('list', 'member'),
      await rpc('list', 'member', { query: { ref: 'b1' } }),
      await rpc('get', 'member', one),
      await rpc('web', 'member', one),
    ]) {
      expect(body).not.toContain('s3cret');
      expect(body).not.toContain('tok.proxy');
      expect(body).not.toContain('gw-secret');
    }
    expect(JSON.parse(await rpc('get', 'member', one))).toMatchObject({ json: { vncUrl: null } });
  });

  it('an admin gets them', async () => {
    expect(await rpc('list', 'admin')).toContain('s3cret');
    expect(await rpc('get', 'admin', one)).toContain('tok.proxy');
    expect(await rpc('web', 'admin', one)).toContain('gw-secret');
  });
});

describe('the web link below admin', () => {
  it('a member gets the plain URL, never the sign-in token', async () => {
    const api = await webApi.GET(as('session', 'member'), params);
    expect(await api.json()).toEqual({
      url: 'http://127.0.0.1:3000/',
      signInUrl: null,
      signInPending: false,
    });
    const page = await webPage.GET(as('session', 'member', '/boxes/b1/web'), params);
    expect(page.status).toBe(302);
    expect(page.headers.get('location')).toBe('http://127.0.0.1:3000/');
  });

  it('an admin is signed in', async () => {
    const api = await webApi.GET(as('session', 'admin'), params);
    expect(await api.json()).toMatchObject({ signInUrl: SIGN_IN });
    const page = await webPage.GET(as('api-key', undefined, '/boxes/b1/web'), params);
    expect(page.headers.get('location')).toBe(SIGN_IN);
  });
});
