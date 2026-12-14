import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import type { MemberRole } from '../lib/permissions';
import {
  gateScope,
  requireOrg,
  stripGateHeaders,
  type SessionMembership,
} from '../lib/request-scope';
import { contextFromRequest } from '../lib/orpc';
import { proxy } from '../proxy';

// The gate resolves an organization, team and role for every caller, stamps
// them, and refuses a role below what the route needs (lib/access-policy.ts).
// These drive proxy() itself, with the session store's two endpoints stubbed.

const API_KEY = 'key-0123456789';
const HUB_TOKEN = 'hub-token-0123456789';
const saved = { ...process.env };

/** What `/api/auth/hub-scope` answers for the signed-in user; `error` is a 500. */
let membership: SessionMembership | null | 'error' | 'signed-out' = null;
let scopeCalls = 0;

beforeEach(() => {
  membership = null;
  scopeCalls = 0;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: URL | string) => {
      const path = new URL(String(url)).pathname;
      if (path === '/api/auth/get-session') {
        return Response.json({ session: { id: 's1' }, user: { id: 'u1' } });
      }
      if (path === '/api/auth/hub-scope') {
        scopeCalls++;
        if (membership === 'error') return new Response('boom', { status: 500 });
        if (membership === 'signed-out') return new Response(null, { status: 401 });
        return Response.json(membership);
      }
      return new Response('unexpected', { status: 599 });
    }),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  process.env = { ...saved };
});

function passwordHub(): void {
  process.env.AGENTBOX_HUB_PROFILE = 'hetzner';
  process.env.BETTER_AUTH_SECRET = 'test-secret-0123456789-0123456789';
  process.env.AGENTBOX_HUB_API_KEY = API_KEY;
  delete process.env.AGENTBOX_HUB_AUTH;
}

type Caller =
  | { as: 'session'; role: MemberRole }
  | { as: 'api-key' }
  | { as: 'device'; org?: string; team?: string; user?: string; role?: string }
  | { as: 'hub-token' }
  | { as: 'open' };

function request(
  caller: Caller,
  method: string,
  path: string,
  extra: Record<string, string> = {},
): NextRequest {
  const headers = new Headers(extra);
  if (caller.as === 'session') {
    passwordHub();
    membership = {
      userId: 'u1',
      organizationId: 'org_default',
      teamId: 'team_default',
      role: caller.role,
    };
    headers.set('cookie', 'better-auth.session_token=tok.sig');
    headers.set('sec-fetch-site', 'same-origin');
    if (method !== 'GET') headers.set('content-type', 'application/json');
  } else if (caller.as === 'api-key') {
    passwordHub();
    headers.set('authorization', `Bearer ${API_KEY}`);
  } else if (caller.as === 'device') {
    passwordHub();
    // What server.ts stamps after verifying the Bearer against the devices table.
    headers.set('x-agentbox-device-id', 'dev-1');
    if (caller.org) headers.set('x-agentbox-device-organization', caller.org);
    if (caller.team) headers.set('x-agentbox-device-team', caller.team);
    if (caller.user) headers.set('x-agentbox-device-user', caller.user);
    if (caller.role) headers.set('x-agentbox-device-role', caller.role);
  } else if (caller.as === 'hub-token') {
    process.env.AGENTBOX_HUB_PROFILE = 'localhost';
    process.env.AGENTBOX_HUB_TOKEN = HUB_TOKEN;
    delete process.env.AGENTBOX_HUB_AUTH;
    headers.set('authorization', `Bearer ${HUB_TOKEN}`);
  } else {
    process.env.AGENTBOX_HUB_PROFILE = 'localhost';
    delete process.env.AGENTBOX_HUB_TOKEN;
    delete process.env.AGENTBOX_HUB_AUTH;
  }
  return new NextRequest(`http://hub.test${path}`, { method, headers });
}

/** The headers proxy() forwarded to the route (Next carries them on the response). */
function forwarded(res: Response, name: string): string | null {
  return res.headers.get(`x-middleware-request-${name}`);
}

// An admin-only write: creating a box is a member's now (MEMBERS_CREATE_BOXES).
const WRITES = ['POST', 'PUT', 'PATCH', 'DELETE'];

describe('actor x role x method on /api/v1/boxes', () => {
  const callers: Array<{ caller: Caller; role: MemberRole }> = [
    { caller: { as: 'session', role: 'owner' }, role: 'owner' },
    { caller: { as: 'session', role: 'admin' }, role: 'admin' },
    { caller: { as: 'session', role: 'member' }, role: 'member' },
    { caller: { as: 'api-key' }, role: 'owner' },
    { caller: { as: 'device' }, role: 'admin' },
    { caller: { as: 'hub-token' }, role: 'owner' },
    { caller: { as: 'open' }, role: 'owner' },
  ];
  for (const { caller, role } of callers) {
    const name = caller.as === 'session' ? `session ${caller.role}` : caller.as;
    it(`${name} reads and stamps role ${role}`, async () => {
      const res = await proxy(request(caller, 'GET', '/api/v1/boxes'));
      expect(res.status).toBe(200);
      expect(forwarded(res, 'x-agentbox-role')).toBe(role);
      expect(forwarded(res, 'x-agentbox-organization')).toBe('org_default');
      expect(forwarded(res, 'x-agentbox-team')).toBe('team_default');
    });
    for (const m of WRITES) {
      it(`${name} ${m} is ${role === 'member' ? 'refused' : 'let through'}`, async () => {
        const res = await proxy(request(caller, m, '/api/v1/settings/git-identity'));
        if (role === 'member') {
          expect(res.status).toBe(403);
          expect(await res.json()).toMatchObject({ error: { code: 'forbidden' } });
        } else {
          expect(res.status).toBe(200);
        }
      });
    }
  }

  it('every member reaches device approval; only an owner clears every code', async () => {
    for (const role of ['owner', 'admin', 'member'] as const) {
      const res = await proxy(request({ as: 'session', role }, 'POST', '/api/v1/devices/approve'));
      expect(res.status).toBe(200);
    }
    for (const role of ['admin', 'member'] as const) {
      const res = await proxy(
        request({ as: 'session', role }, 'DELETE', '/api/v1/devices/pending'),
      );
      expect(res.status).toBe(403);
    }
    // The procedure refuses a device; the gate lets the call reach it as any member's.
    expect((await proxy(request({ as: 'device' }, 'POST', '/api/v1/devices/approve'))).status).toBe(
      200,
    );
  });

  it("a device acts with its owner's role, and as an admin when it has no owner", async () => {
    const member = await proxy(
      request(
        { as: 'device', org: 'org_default', user: 'u2', role: 'member' },
        'GET',
        '/api/v1/boxes',
      ),
    );
    expect(forwarded(member, 'x-agentbox-role')).toBe('member');
    expect(forwarded(member, 'x-agentbox-user')).toBe('u2');
    expect(
      (
        await proxy(
          request(
            { as: 'device', org: 'org_default', user: 'u2', role: 'member' },
            'POST',
            '/api/v1/settings/git-identity',
          ),
        )
      ).status,
    ).toBe(403);
    const owner = await proxy(
      request(
        { as: 'device', org: 'org_default', user: 'u1', role: 'owner' },
        'POST',
        '/api/v1/settings/git-identity',
      ),
    );
    expect(owner.status).toBe(200);
    expect(forwarded(owner, 'x-agentbox-role')).toBe('owner');
    // A role the server did not stamp in a known shape is ignored.
    const odd = await proxy(
      request({ as: 'device', org: 'org_default', role: 'root' }, 'GET', '/api/v1/boxes'),
    );
    expect(forwarded(odd, 'x-agentbox-role')).toBe('admin');
  });

  it('applies the table to /api/rpc and to server actions', async () => {
    const member = { as: 'session', role: 'member' } as const;
    expect((await proxy(request(member, 'POST', '/api/rpc/devices/list'))).status).toBe(200);
    const rpc = await proxy(request(member, 'POST', '/api/rpc/devices/clearPending'));
    expect(rpc.status).toBe(403);
    expect(await rpc.json()).toMatchObject({ json: { code: 'forbidden', status: 403 } });
    const action = await proxy(request(member, 'POST', '/', { 'next-action': 'abc' }));
    expect(action.status).toBe(403);
    expect(action.headers.get('content-type')).toContain('text/plain');
  });
});

describe('a device acts in the organization it was enrolled in', () => {
  it('stamps the stored organization and team', async () => {
    const res = await proxy(
      request({ as: 'device', org: 'org_other', team: 'team_x' }, 'GET', '/api/v1/boxes'),
    );
    expect(forwarded(res, 'x-agentbox-organization')).toBe('org_other');
    expect(forwarded(res, 'x-agentbox-team')).toBe('team_x');
    expect(forwarded(res, 'x-agentbox-role')).toBe('admin');
  });

  it('ignores the device stamps on vercel, which has no server.ts to set them', async () => {
    const req = request({ as: 'api-key' }, 'GET', '/api/v1/boxes', {
      'x-agentbox-device-organization': 'org_evil',
    });
    process.env.AGENTBOX_HUB_PROFILE = 'vercel';
    const res = await proxy(req);
    expect(forwarded(res, 'x-agentbox-organization')).toBe('org_default');
  });
});

describe('spoofed headers', () => {
  it('overwrites a client-sent role, organization and team', async () => {
    const res = await proxy(
      request({ as: 'session', role: 'member' }, 'GET', '/api/v1/boxes', {
        'x-agentbox-role': 'owner',
        'x-agentbox-organization': 'org_evil',
        'x-agentbox-team': 'team_evil',
        'x-agentbox-actor': 'api-key',
      }),
    );
    expect(forwarded(res, 'x-agentbox-role')).toBe('member');
    expect(forwarded(res, 'x-agentbox-organization')).toBe('org_default');
    expect(forwarded(res, 'x-agentbox-team')).toBe('team_default');
    expect(forwarded(res, 'x-agentbox-actor')).toBe('session');
  });

  it('a client-sent owner role does not let a member write', async () => {
    const res = await proxy(
      request({ as: 'session', role: 'member' }, 'POST', '/api/v1/settings/git-identity', {
        'x-agentbox-role': 'owner',
      }),
    );
    expect(res.status).toBe(403);
  });

  it('drops a client-sent team when the caller has none', async () => {
    const req = request({ as: 'session', role: 'admin' }, 'GET', '/api/v1/boxes', {
      'x-agentbox-team': 'team_evil',
    });
    membership = { organizationId: 'org_default', teamId: null, role: 'admin' };
    const res = await proxy(req);
    expect(forwarded(res, 'x-agentbox-team')).toBeNull();
    expect(res.headers.get('x-middleware-override-headers')).not.toContain('x-agentbox-team,');
  });
});

describe('membership is read on every request', () => {
  it('refuses a removed member at once, reads included', async () => {
    const req = request({ as: 'session', role: 'member' }, 'GET', '/api/v1/boxes');
    membership = null;
    const res = await proxy(req);
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ error: { code: 'forbidden' } });
  });

  it('a demoted admin loses writes on the next request', async () => {
    const first = request(
      { as: 'session', role: 'admin' },
      'POST',
      '/api/v1/settings/git-identity',
    );
    expect((await proxy(first)).status).toBe(200);
    const second = request(
      { as: 'session', role: 'member' },
      'POST',
      '/api/v1/settings/git-identity',
    );
    expect((await proxy(second)).status).toBe(403);
    expect(scopeCalls).toBe(2);
  });

  it('answers 503 (never lets through) when the session store cannot answer', async () => {
    const api = request({ as: 'session', role: 'owner' }, 'GET', '/api/v1/boxes');
    membership = 'error';
    const res = await proxy(api);
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ error: { code: 'backend_unavailable' } });

    const page = request({ as: 'session', role: 'owner' }, 'GET', '/boxes/b1');
    membership = 'error';
    const p = await proxy(page);
    expect(p.status).toBe(503);
    expect(p.headers.get('content-type')).toContain('text/plain');

    const rpc = request({ as: 'session', role: 'owner' }, 'POST', '/api/rpc/devices/list');
    membership = 'error';
    const r = await proxy(rpc);
    expect(r.status).toBe(503);
    expect(await r.json()).toMatchObject({ json: { code: 'backend_unavailable', status: 503 } });
  });

  it('denies a session the store no longer knows like a signed-out one', async () => {
    const api = request({ as: 'session', role: 'owner' }, 'GET', '/api/v1/boxes');
    membership = 'signed-out';
    expect((await proxy(api)).status).toBe(401);
    const page = request({ as: 'session', role: 'owner' }, 'GET', '/boxes/b1');
    membership = 'signed-out';
    const p = await proxy(page);
    expect(p.status).toBe(307);
    expect(p.headers.get('location')).toContain('/signin');
  });

  it('does not look a session up on a public path', async () => {
    const res = await proxy(request({ as: 'session', role: 'member' }, 'GET', '/api/v1/health'));
    expect(res.status).toBe(200);
    expect(scopeCalls).toBe(0);
  });

  it('never looks anything up for a Bearer caller', async () => {
    await proxy(request({ as: 'api-key' }, 'POST', '/api/v1/settings/git-identity'));
    await proxy(request({ as: 'device' }, 'POST', '/api/v1/settings/git-identity'));
    expect(scopeCalls).toBe(0);
  });
});

describe('HEAD is held to the GET rules', () => {
  it('refuses a member HEAD on every admin-only read', async () => {
    const member = { as: 'session', role: 'member' } as const;
    for (const path of ['/api/v1/settings/git-accounts/login/s1']) {
      expect((await proxy(request(member, 'HEAD', path))).status, path).toBe(403);
    }
    // Custody is member level: each person reads their own slot (custody-slots.ts).
    expect((await proxy(request(member, 'HEAD', '/api/v1/custody'))).status).toBe(200);
    expect((await proxy(request(member, 'HEAD', '/api/v1/boxes'))).status).toBe(200);
  });
});

describe('server.ts strips what only the gate may set', () => {
  it('deletes the actor and the scope headers', () => {
    const headers: Record<string, unknown> = {
      'x-agentbox-actor': 'api-key',
      'x-agentbox-organization': 'org_evil',
      'x-agentbox-team': 'team_evil',
      'x-agentbox-role': 'owner',
      'x-agentbox-user': 'u_evil',
      host: 'hub.test',
    };
    stripGateHeaders(headers);
    expect(headers).toEqual({ host: 'hub.test' });
  });
});

describe('requireOrg', () => {
  it('reads the stamped scope', () => {
    const req = new Request('http://hub.test/api/v1/boxes', {
      headers: {
        'x-agentbox-actor': 'session',
        'x-agentbox-organization': 'org_x',
        'x-agentbox-team': 'team_y',
        'x-agentbox-role': 'admin',
        'x-agentbox-user': 'u1',
      },
    });
    expect(requireOrg(req)).toEqual({
      actor: { kind: 'session' },
      organizationId: 'org_x',
      teamId: 'team_y',
      role: 'admin',
      userId: 'u1',
    });
  });

  it('falls back to the default organization, a session to the least role', () => {
    const at = (actor: string) =>
      requireOrg(new Request('http://hub.test/', { headers: { 'x-agentbox-actor': actor } }));
    expect(at('session').role).toBe('member');
    expect(at('api-key').role).toBe('owner');
    expect(at('device:d1').role).toBe('admin');
    expect(at('session').organizationId).toBe('org_default');
    expect(at('session').userId).toBeNull();
  });

  it('ignores a user header that came without the gate scope', () => {
    const req = new Request('http://hub.test/', {
      headers: { 'x-agentbox-actor': 'session', 'x-agentbox-user': 'u_evil' },
    });
    expect(requireOrg(req).userId).toBeNull();
  });

  it('gateScope refuses a session without a membership', () => {
    expect(gateScope({ actor: 'session', membership: null })).toBeNull();
    expect(gateScope({ actor: 'hub-token' })).toMatchObject({ role: 'owner' });
  });
});

describe('the person on the request', () => {
  const table: Array<{ name: string; caller: Caller; userId: string | null }> = [
    { name: 'a session', caller: { as: 'session', role: 'member' }, userId: 'u1' },
    {
      name: 'a device with a user',
      caller: { as: 'device', org: 'org_default', user: 'u2' },
      userId: 'u2',
    },
    { name: 'a device without one', caller: { as: 'device' }, userId: null },
    { name: 'the API key', caller: { as: 'api-key' }, userId: null },
    { name: 'the hub token', caller: { as: 'hub-token' }, userId: null },
    { name: 'a hub without auth', caller: { as: 'open' }, userId: null },
  ];
  for (const { name, caller, userId } of table) {
    it(`${name} is stamped ${userId ?? 'with no user'}, whatever the client sent`, async () => {
      const res = await proxy(
        request(caller, 'GET', '/api/v1/boxes', { 'x-agentbox-user': 'u_evil' }),
      );
      expect(res.status).toBe(200);
      expect(forwarded(res, 'x-agentbox-user')).toBe(userId);
    });
  }

  it('a forged user header on a write is replaced too', async () => {
    const res = await proxy(
      request({ as: 'session', role: 'admin' }, 'POST', '/api/v1/settings/git-identity', {
        'x-agentbox-user': 'u_evil',
      }),
    );
    expect(res.status).toBe(200);
    expect(forwarded(res, 'x-agentbox-user')).toBe('u1');
  });

  it('a hub-scope answer without a user id stamps none', async () => {
    const req = request({ as: 'session', role: 'admin' }, 'GET', '/api/v1/boxes', {
      'x-agentbox-user': 'u_evil',
    });
    membership = { organizationId: 'org_default', teamId: 'team_default', role: 'admin' };
    const res = await proxy(req);
    expect(res.status).toBe(200);
    expect(forwarded(res, 'x-agentbox-user')).toBeNull();
  });

  it('a removed user is refused, never let through without a person', async () => {
    const req = request({ as: 'session', role: 'member' }, 'GET', '/api/v1/boxes');
    membership = null;
    const res = await proxy(req);
    expect(res.status).toBe(403);
    expect(forwarded(res, 'x-agentbox-user')).toBeNull();
  });

  it('ignores the device user stamp on vercel', async () => {
    const req = request({ as: 'api-key' }, 'GET', '/api/v1/boxes', {
      'x-agentbox-device-organization': 'org_default',
      'x-agentbox-device-user': 'u_evil',
    });
    process.env.AGENTBOX_HUB_PROFILE = 'vercel';
    const res = await proxy(req);
    expect(forwarded(res, 'x-agentbox-user')).toBeNull();
  });

  it('gateScope carries the user of a session and of a device', () => {
    expect(
      gateScope({
        actor: 'session',
        membership: { userId: 'u1', organizationId: 'o', teamId: null, role: 'member' },
      }),
    ).toMatchObject({ userId: 'u1' });
    expect(
      gateScope({
        actor: 'device:d1',
        device: { organizationId: 'o', teamId: null, userId: 'u2' },
      }),
    ).toMatchObject({ userId: 'u2', role: 'admin' });
    expect(gateScope({ actor: 'api-key' })).toMatchObject({ userId: null });
  });
});

describe('every procedure reads context.userId', () => {
  it('from the gate stamp, and null without one', () => {
    const stamped = new Request('http://hub.test/api/v1/boxes', {
      headers: {
        'x-agentbox-actor': 'session',
        'x-agentbox-organization': 'org_default',
        'x-agentbox-role': 'member',
        'x-agentbox-user': 'u1',
      },
    });
    expect(contextFromRequest(stamped).userId).toBe('u1');
    const key = new Request('http://hub.test/api/v1/boxes', {
      headers: {
        'x-agentbox-actor': 'api-key',
        'x-agentbox-organization': 'org_default',
        'x-agentbox-role': 'owner',
      },
    });
    expect(contextFromRequest(key).userId).toBeNull();
  });
});
