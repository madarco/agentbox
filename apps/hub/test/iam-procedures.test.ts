import { createHmac } from 'node:crypto';
import { beforeAll, describe, expect, it, vi } from 'vitest';

// The (iam) and (user) procedures over REST, signed in as real better-auth
// sessions: invitations end to end, the role rules (the last owner stays, an
// admin makes no owners), removal ending the removed member's sessions, the
// organization's two-factor requirement, and sign-up staying off.

process.env.AGENTBOX_HUB_PROFILE = 'hetzner';
process.env.BETTER_AUTH_SECRET = 'test-secret-for-iam-procedures-0123456789';
process.env.AGENTBOX_HUB_ADMIN_EMAIL = 'owner@example.com';
process.env.AGENTBOX_HUB_ADMIN_PASSWORD = 'owner-password-123';

const { ensureAuthReady, getAuth } = await import('../lib/auth');
const { getAuthDb } = await import('../lib/db/index');
const { handleRest } = await import('../lib/orpc-handlers');
const { proxy } = await import('../proxy');
const { NextRequest } = await import('next/server');

// The gate asks the session store over loopback (/api/auth/get-session and
// /api/auth/hub-scope): answer it with this test's own better-auth.
vi.stubGlobal('fetch', async (input: URL | string, init?: RequestInit) => {
  const u = new URL(String(input));
  if (!u.pathname.startsWith('/api/auth/')) throw new Error(`unexpected fetch ${u.href}`);
  return (await getAuth()).handler(new Request(u, init));
});

const ORIGIN = 'http://localhost:3000';

async function signIn(email: string, password: string): Promise<string> {
  const auth = await getAuth();
  const res = await auth.api.signInEmail({ body: { email, password }, asResponse: true });
  expect(res.status).toBe(200);
  return res.headers
    .getSetCookie()
    .map((c) => c.split(';')[0])
    .join('; ');
}

/**
 * One request as a browser makes it: through the real gate (proxy.ts), whose
 * calls to the session store reach this test's better-auth, then, when the gate
 * lets it through, to the route with the actor and scope the gate stamped.
 */
async function api(
  cookie: string | null,
  method: string,
  path: string,
  body?: unknown,
  extra: Record<string, string> = {},
): Promise<{ status: number; body: Record<string, unknown> }> {
  const url = `${ORIGIN}/api/v1${path}`;
  const headers: Record<string, string> = {
    ...extra,
    ...(cookie ? { cookie } : {}),
    origin: ORIGIN,
    'sec-fetch-site': 'same-origin',
    host: new URL(ORIGIN).host,
    ...(body === undefined ? {} : { 'content-type': 'application/json' }),
  };
  const payload = body === undefined ? undefined : JSON.stringify(body);
  if (payload) headers['content-length'] = String(Buffer.byteLength(payload));
  const gated = await proxy(new NextRequest(url, { method, headers, body: payload }));
  if (!gated.headers.get('x-middleware-next')) {
    const text = await gated.text();
    return {
      status: gated.status,
      body: text ? (JSON.parse(text) as Record<string, unknown>) : {},
    };
  }
  const forwarded = new Headers(headers);
  for (const name of (gated.headers.get('x-middleware-override-headers') ?? '').split(',')) {
    const v = gated.headers.get(`x-middleware-request-${name}`);
    if (name && v !== null) forwarded.set(name, v);
  }
  const res = await handleRest(new Request(url, { method, headers: forwarded, body: payload }));
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

/** The secret from an invitation link (`/invite/<token>`). */
const tokenOf = (r: { body: Record<string, unknown> }) =>
  decodeURIComponent(String(r.body.path).replace('/invite/', ''));

const errorCode = (r: { body: Record<string, unknown> }) =>
  (r.body.error as { code?: string } | undefined)?.code;

/** Invite `email`, register them from the link, and sign them in. */
async function onboard(
  inviter: string,
  email: string,
  role: 'owner' | 'admin' | 'member',
): Promise<string> {
  const inv = await api(inviter, 'POST', '/invitations', { email, role });
  expect(inv.status).toBe(201);
  const reg = await api(null, 'POST', '/invitations/register', {
    token: tokenOf(inv),
    name: email.split('@')[0],
    password: `${role}-password-123`,
  });
  expect(reg.status).toBe(201);
  return signIn(email, `${role}-password-123`);
}

async function memberId(cookie: string, email: string): Promise<string> {
  const res = await api(cookie, 'GET', '/members');
  const m = (res.body.members as { id: string; email: string }[]).find((x) => x.email === email);
  if (!m) throw new Error(`no member ${email}`);
  return m.id;
}

let owner = '';

beforeAll(async () => {
  await ensureAuthReady();
  owner = await signIn('owner@example.com', 'owner-password-123');
});

describe('invitations', () => {
  it('turns a copied link into an account and a membership', async () => {
    const inv = await api(owner, 'POST', '/invitations', {
      email: 'Bob@Example.com',
      role: 'member',
      expiresInDays: 1,
    });
    expect(inv.status).toBe(201);
    const invitation = inv.body.invitation as { id: string; email: string };
    expect(invitation.email).toBe('bob@example.com');
    const token = tokenOf(inv);
    // The id is a handle: nothing in the link, the listing or the hub's rows gives the token back.
    expect(token).not.toContain(invitation.id);
    const listed = await api(owner, 'GET', '/invitations');
    expect(JSON.stringify(listed.body)).not.toContain(token);
    expect((listed.body.invitations as { id: string }[]).map((i) => i.id)).toContain(invitation.id);
    const { db, t } = await getAuthDb();
    const { eq } = await import('drizzle-orm');
    expect(
      JSON.stringify(
        await db.select().from(t.invitation).where(eq(t.invitation.id, invitation.id)),
      ),
    ).not.toContain(token);
    expect(
      (
        await api(null, 'POST', '/invitations/register', {
          token: invitation.id,
          name: 'x',
          password: 'x-password-123',
        })
      ).status,
    ).toBe(404);

    const again = await api(owner, 'POST', '/invitations', {
      email: 'bob@example.com',
      role: 'member',
    });
    expect(again.status).toBe(409);

    const preview = await api(null, 'POST', '/invitations/lookup', {
      token,
    });
    expect(preview.status).toBe(200);
    expect(preview.body.invitation).toMatchObject({
      email: 'bob@example.com',
      role: 'member',
      organizationName: 'Default',
      accountExists: false,
    });

    const reg = await api(null, 'POST', '/invitations/register', {
      token,
      name: 'Bob',
      password: 'bob-password-123',
    });
    expect(reg.status).toBe(201);

    const used = await api(null, 'POST', '/invitations/register', {
      token,
      name: 'Bob',
      password: 'bob-password-123',
    });
    expect(used.status).toBe(404);

    const bob = await signIn('bob@example.com', 'bob-password-123');
    const me = await api(bob, 'GET', '/me');
    expect(me.status).toBe(200);
    expect(me.body).toMatchObject({ role: 'member', user: { name: 'Bob' } });
    expect(me.body.teamIds).toEqual(['team_default']);

    // A member reads, and invites nobody.
    expect((await api(bob, 'GET', '/members')).status).toBe(200);
    expect(
      (await api(bob, 'POST', '/invitations', { email: 'x@example.com', role: 'member' })).status,
    ).toBe(403);
  });

  it('stops a revoked link and refuses an unknown one', async () => {
    const inv = await api(owner, 'POST', '/invitations', {
      email: 'gone@example.com',
      role: 'member',
    });
    const id = (inv.body.invitation as { id: string }).id;
    const token = tokenOf(inv);
    expect((await api(owner, 'POST', `/invitations/${id}/revoke`)).status).toBe(200);
    expect((await api(null, 'POST', '/invitations/lookup', { token })).status).toBe(404);
    expect(
      (await api(null, 'POST', '/invitations/lookup', { token: 'nope-nope-nope-nope-nope' }))
        .status,
    ).toBe(404);
    expect((await api(owner, 'POST', `/invitations/${id}/revoke`)).status).toBe(409);
  });

  it('lets a signed-in user accept only an invitation for their own address', async () => {
    const carol = await onboard(owner, 'carol@example.com', 'member');
    const inv = await api(owner, 'POST', '/invitations', {
      email: 'dave@example.com',
      role: 'member',
    });
    const res = await api(carol, 'POST', '/invitations/accept', { token: tokenOf(inv) });
    expect(res.status).toBe(403);
    expect(errorCode(res)).toBe('forbidden');
  });
});

describe('roles', () => {
  it('keeps an admin from making owners or changing roles', async () => {
    const admin = await onboard(owner, 'admin@example.com', 'admin');
    expect(
      (await api(admin, 'POST', '/invitations', { email: 'o2@example.com', role: 'owner' })).status,
    ).toBe(403);
    const carolId = await memberId(owner, 'carol@example.com');
    expect((await api(admin, 'PATCH', `/members/${carolId}`, { role: 'admin' })).status).toBe(403);
    const list = await api(admin, 'GET', '/members');
    expect(list.body.assignableRoles).toEqual(['admin', 'member']);
  });

  it('keeps the last owner: no demotion, removal or leaving', async () => {
    const self = await memberId(owner, 'owner@example.com');
    expect((await api(owner, 'POST', '/members/leave')).status).toBe(409);
    expect((await api(owner, 'PATCH', `/members/${self}`, { role: 'admin' })).status).toBe(403);
    expect((await api(owner, 'DELETE', `/members/${self}`)).status).toBe(400);

    const admin = await signIn('admin@example.com', 'admin-password-123');
    expect((await api(admin, 'DELETE', `/members/${self}`)).status).toBe(403);
  });

  it('changes a role, then removes the member and ends their session', async () => {
    const bob = await signIn('bob@example.com', 'bob-password-123');
    const bobId = await memberId(owner, 'bob@example.com');
    const promoted = await api(owner, 'PATCH', `/members/${bobId}`, { role: 'admin' });
    expect(promoted.status).toBe(200);
    expect((promoted.body.member as { role: string }).role).toBe('admin');
    expect(((await api(bob, 'GET', '/me')).body as { role: string }).role).toBe('admin');

    expect((await api(owner, 'DELETE', `/members/${bobId}`)).status).toBe(200);
    // The gate reads the session and the membership from the store on every
    // request: the ended session is refused at once, with no cookie-cache window.
    const after = await api(bob, 'GET', '/me');
    expect(after.status).toBe(401);
    const page = await proxy(
      new NextRequest(`${ORIGIN}/settings/members`, { headers: { cookie: bob } }),
    );
    expect(page.status).toBe(307);
    expect(page.headers.get('location')).toContain('/signin');
    const { db, t } = await getAuthDb();
    const { eq } = await import('drizzle-orm');
    const users = await db.select().from(t.user).where(eq(t.user.email, 'bob@example.com'));
    const sessions = await db.select().from(t.session).where(eq(t.session.userId, users[0]!.id));
    expect(sessions).toEqual([]);
  });
});

describe('teams', () => {
  it('creates, fills, renames and deletes a team; the default one stays', async () => {
    const created = await api(owner, 'POST', '/teams', { name: 'Platform' });
    expect(created.status).toBe(201);
    const team = created.body.team as { id: string };
    const carol = (await api(owner, 'GET', '/members')).body.members as {
      userId: string;
      email: string;
    }[];
    const carolUser = carol.find((m) => m.email === 'carol@example.com')!.userId;
    expect(
      (await api(owner, 'POST', `/teams/${team.id}/members`, { userId: carolUser })).status,
    ).toBe(200);
    expect((await api(owner, 'POST', '/teams', { name: 'platform' })).status).toBe(409);
    expect((await api(owner, 'PATCH', `/teams/${team.id}`, { name: 'Infra' })).status).toBe(200);
    const listed = (await api(owner, 'GET', '/teams')).body.teams as {
      id: string;
      name: string;
      members: { userId: string }[];
    }[];
    expect(listed.find((x) => x.id === team.id)).toMatchObject({
      name: 'Infra',
      members: [{ userId: carolUser }],
    });
    expect((await api(owner, 'DELETE', `/teams/${team.id}/members/${carolUser}`)).status).toBe(200);
    expect((await api(owner, 'DELETE', `/teams/${team.id}`)).status).toBe(200);
    expect((await api(owner, 'DELETE', '/teams/team_default')).status).toBe(400);
  });
});

describe('the two-factor requirement', () => {
  it('needs the owner to have a second factor first, then blocks writes of anyone without', async () => {
    const refused = await api(owner, 'PATCH', '/organization', { requireTwoFactor: true });
    expect(refused.status).toBe(400);

    const { db, t } = await getAuthDb();
    const { eq } = await import('drizzle-orm');
    const [me] = await db.select().from(t.user).where(eq(t.user.email, 'owner@example.com'));
    await db.insert(t.passkey).values({
      id: 'pk-owner',
      name: 'test key',
      publicKey: 'x',
      userId: me!.id,
      credentialID: 'cred-owner',
      counter: 0,
      deviceType: 'singleDevice',
      backedUp: false,
      createdAt: new Date(),
    });
    const on = await api(owner, 'PATCH', '/organization', { requireTwoFactor: true });
    expect(on.status).toBe(200);
    expect((on.body.organization as { requireTwoFactor: boolean }).requireTwoFactor).toBe(true);

    const admin = await signIn('admin@example.com', 'admin-password-123');
    const blocked = await api(admin, 'POST', '/teams', { name: 'Nope' });
    expect(blocked.status).toBe(403);
    expect((blocked.body.error as { message: string }).message).toMatch(/two-step/);
    // Reading and enrolment stay open.
    expect((await api(admin, 'GET', '/teams')).status).toBe(200);
    const security = await api(admin, 'GET', '/me/security');
    expect(security.body).toMatchObject({ setupRequired: true, twoFactorEnabled: false });
    expect(
      ((await api(admin, 'GET', '/me')).body as { setupRequired: boolean }).setupRequired,
    ).toBe(true);

    expect((await api(owner, 'PATCH', '/organization', { requireTwoFactor: false })).status).toBe(
      200,
    );
    expect((await api(admin, 'POST', '/teams', { name: 'Now' })).status).toBe(201);
  });

  it('lets an admin rename but not change the requirement', async () => {
    const admin = await signIn('admin@example.com', 'admin-password-123');
    expect((await api(admin, 'PATCH', '/organization', { name: 'Acme' })).status).toBe(200);
    expect((await api(admin, 'PATCH', '/organization', { requireTwoFactor: false })).status).toBe(
      403,
    );
  });
});

describe('better-auth endpoints the hub keeps closed', () => {
  async function authPost(path: string, body: unknown, cookie?: string): Promise<number> {
    const auth = await getAuth();
    const res = await auth.handler(
      new Request(`${ORIGIN}/api/auth${path}`, {
        method: 'POST',
        headers: {
          origin: ORIGIN,
          'content-type': 'application/json',
          ...(cookie ? { cookie } : {}),
        },
        body: JSON.stringify(body),
      }),
    );
    return res.status;
  }

  it('refuses sign-up', async () => {
    const status = await authPost('/sign-up/email', {
      email: 'mallory@example.com',
      password: 'mallory-password-123',
      name: 'Mallory',
    });
    expect(status).toBeGreaterThanOrEqual(400);
    const { db, t } = await getAuthDb();
    const { eq } = await import('drizzle-orm');
    expect(await db.select().from(t.user).where(eq(t.user.email, 'mallory@example.com'))).toEqual(
      [],
    );
  });

  it('refuses turning two-factor off or new backup codes from a browser', async () => {
    expect(await authPost('/two-factor/disable', { password: 'owner-password-123' }, owner)).toBe(
      403,
    );
    expect(
      await authPost(
        '/two-factor/generate-backup-codes',
        { password: 'owner-password-123' },
        owner,
      ),
    ).toBe(403);
  });
});

describe('a hub without users', () => {
  it('answers 404 on localhost', async () => {
    process.env.AGENTBOX_HUB_PROFILE = 'localhost';
    try {
      expect((await api(owner, 'GET', '/members')).status).toBe(404);
    } finally {
      process.env.AGENTBOX_HUB_PROFILE = 'hetzner';
    }
  });
});

describe('review fixes', () => {
  function totp(uri: string, step = 0): string {
    const secret = new URL(uri).searchParams.get('secret')!;
    const al = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
    let bits = '';
    for (const c of secret.replace(/=+$/, '')) bits += al.indexOf(c).toString(2).padStart(5, '0');
    const key = Buffer.from(bits.match(/.{8}/g)!.map((b) => parseInt(b, 2)));
    const ctr = Buffer.alloc(8);
    ctr.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30000) + step));
    const h = createHmac('sha1', key).update(ctr).digest();
    const o = h[19]! & 15;
    return String((h.readUInt32BE(o) & 0x7fffffff) % 1e6).padStart(6, '0');
  }

  it('hides an owner invitation link from an admin, who cannot revoke it either', async () => {
    const inv = await api(owner, 'POST', '/invitations', {
      email: 'boss@example.com',
      role: 'owner',
    });
    const id = (inv.body.invitation as { id: string }).id;
    const admin = await signIn('admin@example.com', 'admin-password-123');
    const list = (await api(admin, 'GET', '/invitations')).body.invitations as {
      id: string;
      canManage: boolean;
    }[];
    expect(list.find((i) => i.id === id)).toMatchObject({ canManage: false });
    expect(JSON.stringify(list)).not.toContain(tokenOf(inv));
    expect((await api(admin, 'POST', `/invitations/${id}/link`)).status).toBe(403);
    expect((await api(admin, 'POST', `/invitations/${id}/revoke`)).status).toBe(403);
    // An owner re-issues it: the old link stops working, the new one works.
    const fresh = await api(owner, 'POST', `/invitations/${id}/link`);
    expect(fresh.status).toBe(200);
    expect((await api(null, 'POST', '/invitations/lookup', { token: tokenOf(inv) })).status).toBe(
      404,
    );
    expect((await api(null, 'POST', '/invitations/lookup', { token: tokenOf(fresh) })).status).toBe(
      200,
    );
    expect((await api(owner, 'POST', `/invitations/${id}/revoke`)).status).toBe(200);
  });

  it("cancels a removed member's invitations, so their links stop working", async () => {
    const eve = await onboard(owner, 'eve@example.com', 'admin');
    const inv = await api(eve, 'POST', '/invitations', {
      email: 'eve2@example.com',
      role: 'admin',
    });
    const token = tokenOf(inv);
    await api(owner, 'DELETE', `/members/${await memberId(owner, 'eve@example.com')}`);
    expect((await api(null, 'POST', '/invitations/lookup', { token })).status).toBe(404);
    expect(
      (
        await api(null, 'POST', '/invitations/register', {
          token,
          name: 'Eve',
          password: 'eve-password-123',
        })
      ).status,
    ).toBe(404);
  });

  it('checks a current code before turning the authenticator app off', async () => {
    const frank = await onboard(owner, 'frank@example.com', 'member');
    const auth = await getAuth();
    const res = (await auth.api.enableTwoFactor({
      body: { password: 'member-password-123' },
      headers: new Headers({ cookie: frank }),
    })) as { totpURI: string };
    const enabled = await auth.api.verifyTOTP({
      body: { code: totp(res.totpURI) },
      headers: new Headers({ cookie: frank }),
      asResponse: true,
    });
    // Enrolment swaps the session: carry the new cookie.
    const fresh = enabled.headers
      .getSetCookie()
      .map((c) => c.split(';')[0])
      .join('; ');
    const cookie = fresh || frank;
    expect(
      ((await api(cookie, 'GET', '/me/security')).body as { twoFactorEnabled: boolean })
        .twoFactorEnabled,
    ).toBe(true);

    const wrong = await api(cookie, 'POST', '/me/two-factor/disable', {
      code: '000000',
      password: 'member-password-123',
    });
    expect(wrong.status).toBe(400);
    expect((wrong.body.error as { message: string }).message).toMatch(/didn't match/);

    const codes = await api(cookie, 'POST', '/me/two-factor/backup-codes', {
      code: totp(res.totpURI),
      password: 'member-password-123',
    });
    expect(codes.status).toBe(200);
    expect((codes.body.backupCodes as string[]).length).toBeGreaterThan(0);

    const off = await api(cookie, 'POST', '/me/two-factor/disable', {
      code: totp(res.totpURI),
      password: 'member-password-123',
    });
    expect(off.status).toBe(200);
  });

  it('refuses deleting the last passkey while two-step sign-in is required', async () => {
    expect((await api(owner, 'PATCH', '/organization', { requireTwoFactor: true })).status).toBe(
      200,
    );
    const auth = await getAuth();
    // Passkeys answer only on a hub reached over https.
    process.env.BETTER_AUTH_URL = 'https://hub.example.com';
    const res = await auth.handler(
      new Request(`${ORIGIN}/api/auth/passkey/delete-passkey`, {
        method: 'POST',
        headers: { origin: ORIGIN, 'content-type': 'application/json', cookie: owner },
        body: JSON.stringify({ id: 'pk-owner' }),
      }),
    );
    delete process.env.BETTER_AUTH_URL;
    expect(res.status).toBe(400);
    expect(((await res.json()) as { code?: string }).code).toBe('LAST_REQUIRED_FACTOR');
    // Lifting the requirement is never blocked by it.
    expect((await api(owner, 'PATCH', '/organization', { requireTwoFactor: false })).status).toBe(
      200,
    );
  });
});

describe('second review', () => {
  async function signInStatus(email: string, password: string): Promise<number> {
    const auth = await getAuth();
    const res = await auth.api.signInEmail({ body: { email, password }, asResponse: true });
    return res.status;
  }

  async function authCall(
    path: string,
    init: { cookie?: string; body?: unknown; headers?: Record<string, string> } = {},
  ): Promise<Response> {
    const auth = await getAuth();
    return auth.handler(
      new Request(`${ORIGIN}/api/auth${path}`, {
        method: init.body === undefined ? 'GET' : 'POST',
        headers: {
          origin: ORIGIN,
          ...(init.body === undefined ? {} : { 'content-type': 'application/json' }),
          ...(init.cookie ? { cookie: init.cookie } : {}),
          ...init.headers,
        },
        body: init.body === undefined ? undefined : JSON.stringify(init.body),
      }),
    );
  }

  it('refuses a session to someone removed, who can still come back with a new invitation', async () => {
    await onboard(owner, 'gina@example.com', 'member');
    await api(owner, 'DELETE', `/members/${await memberId(owner, 'gina@example.com')}`);
    expect(await signInStatus('gina@example.com', 'member-password-123')).toBe(403);

    const inv = await api(owner, 'POST', '/invitations', {
      email: 'gina@example.com',
      role: 'member',
    });
    const token = tokenOf(inv);
    const preview = await api(null, 'POST', '/invitations/lookup', { token });
    expect((preview.body.invitation as { accountExists: boolean }).accountExists).toBe(true);
    expect(
      (await api(null, 'POST', '/invitations/accept', { token, password: 'wrong-password' }))
        .status,
    ).toBe(401);
    expect(
      (await api(null, 'POST', '/invitations/accept', { token, password: 'member-password-123' }))
        .status,
    ).toBe(200);
    expect(await signInStatus('gina@example.com', 'member-password-123')).toBe(200);
  });

  it('never hands the live TOTP secret to a browser, nor a code oracle to a session', async () => {
    const harry = await onboard(owner, 'harry@example.com', 'member');
    const auth = await getAuth();
    const res = (await auth.api.enableTwoFactor({
      body: { password: 'member-password-123' },
      headers: new Headers({ cookie: harry }),
    })) as { totpURI: string };
    expect(
      (
        await authCall('/two-factor/get-totp-uri', {
          cookie: harry,
          body: { password: 'member-password-123' },
        })
      ).status,
    ).toBe(403);
    // Unconfirmed: verify-totp finishes the enrolment, as the UI does.
    const enrolled = await authCall('/two-factor/verify-totp', {
      cookie: harry,
      body: { code: totpNow(res.totpURI) },
    });
    expect(enrolled.status).toBe(200);
    const cookie = enrolled.headers
      .getSetCookie()
      .map((c) => c.split(';')[0])
      .join('; ');
    // Confirmed: with a session it would only answer "is this code right".
    expect(
      (await authCall('/two-factor/verify-totp', { cookie, body: { code: '000000' } })).status,
    ).toBe(403);
  });

  it('evaluates no more wrong codes than the limit, however many arrive at once', async () => {
    const ivy = await onboard(owner, 'ivy@example.com', 'member');
    const auth = await getAuth();
    const res = (await auth.api.enableTwoFactor({
      body: { password: 'member-password-123' },
      headers: new Headers({ cookie: ivy }),
    })) as { totpURI: string };
    const enrolled = await auth.api.verifyTOTP({
      body: { code: totpNow(res.totpURI) },
      headers: new Headers({ cookie: ivy }),
      asResponse: true,
    });
    const cookie = enrolled.headers
      .getSetCookie()
      .map((c) => c.split(';')[0])
      .join('; ');
    const answers = await Promise.all(
      Array.from({ length: 40 }, () =>
        api(cookie, 'POST', '/me/two-factor/backup-codes', {
          code: '000000',
          password: 'member-password-123',
        }),
      ),
    );
    const evaluated = answers.filter((a) => a.status === 400).length;
    expect(evaluated).toBeLessThanOrEqual(10);
    expect(answers.filter((a) => a.status === 429).length).toBe(40 - evaluated);
    // Locked now, even for the right code.
    expect(
      (
        await api(cookie, 'POST', '/me/two-factor/backup-codes', {
          code: totpNow(res.totpURI),
          password: 'member-password-123',
        })
      ).status,
    ).toBe(429);
  });

  it('refuses the password sign-in of a passkey-only person while two-step is required', async () => {
    await onboard(owner, 'jay@example.com', 'member');
    const { db, t } = await getAuthDb();
    const { eq } = await import('drizzle-orm');
    const [jay] = await db.select().from(t.user).where(eq(t.user.email, 'jay@example.com'));
    await db.insert(t.passkey).values({
      id: 'pk-jay',
      name: 'key',
      publicKey: 'x',
      userId: jay!.id,
      credentialID: 'cred-jay',
      counter: 0,
      deviceType: 'singleDevice',
      backedUp: false,
      createdAt: new Date(),
    });
    expect((await api(owner, 'PATCH', '/organization', { requireTwoFactor: true })).status).toBe(
      200,
    );
    try {
      expect(await signInStatus('jay@example.com', 'member-password-123')).toBe(403);
    } finally {
      await api(owner, 'PATCH', '/organization', { requireTwoFactor: false });
    }
    expect(await signInStatus('jay@example.com', 'member-password-123')).toBe(200);
  });

  it('forgets trusted browsers on removal and password change, and signs out other sessions', async () => {
    const kim = await onboard(owner, 'kim@example.com', 'member');
    const other = await signIn('kim@example.com', 'member-password-123');
    const { db, t } = await getAuthDb();
    const { eq, like, and } = await import('drizzle-orm');
    const [user] = await db.select().from(t.user).where(eq(t.user.email, 'kim@example.com'));
    const trust = async () => {
      const now = new Date();
      await db.insert(t.verification).values({
        id: `v-${Math.random()}`,
        identifier: `trust-device-${Math.random()}`,
        value: user!.id,
        expiresAt: new Date(now.getTime() + 60_000),
        createdAt: now,
        updatedAt: now,
      });
    };
    const trusted = async () =>
      (
        await db
          .select()
          .from(t.verification)
          .where(
            and(
              like(t.verification.identifier, 'trust-device-%'),
              eq(t.verification.value, user!.id),
            ),
          )
      ).length;

    await trust();
    const changed = await authCall('/change-password', {
      cookie: kim,
      body: { currentPassword: 'member-password-123', newPassword: 'kim-new-password-1' },
    });
    expect(changed.status).toBe(200);
    expect(await trusted()).toBe(0);
    // The caller asked nothing, and their other session still ended.
    expect((await api(other, 'GET', '/me')).status).toBe(401);

    await trust();
    await api(owner, 'DELETE', `/members/${await memberId(owner, 'kim@example.com')}`);
    expect(await trusted()).toBe(0);
  });

  it('trusts only the pinned origin when BETTER_AUTH_URL is set', async () => {
    // better-auth turns its own origin check off under vitest, so the list is checked directly.
    const { trustedOrigins } = await import('../lib/auth');
    const req = (origin: string, loopback = false) =>
      new Request(`${ORIGIN}/api/auth/update-user`, {
        method: 'POST',
        headers: { origin, ...(loopback ? { 'x-agentbox-peer-loopback': '1' } : {}) },
      });
    expect(trustedOrigins(req('https://evil.example'))).toEqual(['https://evil.example']);
    process.env.BETTER_AUTH_URL = 'https://hub.example.com';
    try {
      expect(trustedOrigins(req('https://evil.example'))).toEqual(['https://hub.example.com']);
      expect(trustedOrigins(req('http://127.0.0.1:8787'))).toEqual(['https://hub.example.com']);
      expect(trustedOrigins(req('http://127.0.0.1:8787', true))).toEqual([
        'https://hub.example.com',
        'http://127.0.0.1:8787',
      ]);
      expect(trustedOrigins(req('https://evil.example', true))).toEqual([
        'https://hub.example.com',
      ]);
    } finally {
      delete process.env.BETTER_AUTH_URL;
    }
  });

  it('keeps an owner when two owners demote each other at once', async () => {
    const second = await onboard(owner, 'owner2@example.com', 'owner');
    const [a, b] = await Promise.all([
      api(owner, 'PATCH', `/members/${await memberId(owner, 'owner2@example.com')}`, {
        role: 'admin',
      }),
      api(second, 'PATCH', `/members/${await memberId(owner, 'owner@example.com')}`, {
        role: 'admin',
      }),
    ]);
    expect([a.status, b.status].filter((x) => x === 200).length).toBeLessThanOrEqual(1);
    const { db, t } = await getAuthDb();
    const owners = (await db.select().from(t.member)).filter((m) => m.role === 'owner');
    expect(owners.length).toBeGreaterThanOrEqual(1);
  });

  it('reads both spellings of a canceled invitation as canceled', async () => {
    const inv = await api(owner, 'POST', '/invitations', {
      email: 'lee@example.com',
      role: 'member',
    });
    const id = (inv.body.invitation as { id: string }).id;
    await api(owner, 'POST', `/invitations/${id}/revoke`);
    const list = (await api(owner, 'GET', '/invitations?status=canceled')).body.invitations as {
      id: string;
      status: string;
    }[];
    expect(list.find((i) => i.id === id)?.status).toBe('canceled');
  });
});

function totpNow(uri: string): string {
  const secret = new URL(uri).searchParams.get('secret')!;
  const al = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = '';
  for (const c of secret.replace(/=+$/, '')) bits += al.indexOf(c).toString(2).padStart(5, '0');
  const key = Buffer.from(bits.match(/.{8}/g)!.map((b) => parseInt(b, 2)));
  const ctr = Buffer.alloc(8);
  ctr.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30000)));
  const h = createHmac('sha1', key).update(ctr).digest();
  const o = h[19]! & 15;
  return String((h.readUInt32BE(o) & 0x7fffffff) % 1e6).padStart(6, '0');
}

describe('the gate (phase 3 follow-up)', () => {
  /** A raw call through the gate only: its status and message. */
  async function gate(cookie: string, method: string, path: string, body?: unknown) {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const res = await proxy(
      new NextRequest(`${ORIGIN}${path}`, {
        method,
        headers: {
          cookie,
          origin: ORIGIN,
          'sec-fetch-site': 'same-origin',
          host: new URL(ORIGIN).host,
          ...(payload
            ? { 'content-type': 'application/json', 'content-length': String(payload.length) }
            : {}),
        },
        body: payload,
      }),
    );
    const passed = Boolean(res.headers.get('x-middleware-next'));
    const text = passed ? '' : await res.text();
    return { passed, status: res.status, text };
  }

  it('refuses the writes of someone owing a second factor, everywhere but enrolment', async () => {
    const mo = await onboard(owner, 'mo@example.com', 'admin');
    expect((await api(owner, 'PATCH', '/organization', { requireTwoFactor: true })).status).toBe(
      200,
    );
    try {
      for (const [method, path] of [
        ['POST', '/api/v1/teams'],
        ['POST', '/api/rpc/iam/createTeam'],
        ['POST', '/api/v1/boxes/some-box/stop'],
        ['POST', '/api/v1/projects'],
        ['POST', '/settings/members'],
      ] as const) {
        const r = await gate(mo, method, path, {});
        expect(r.passed, `${method} ${path}`).toBe(false);
        expect(r.status, `${method} ${path}`).toBe(403);
        expect(r.text, `${method} ${path}`).toMatch(/two-step/);
      }
      for (const [method, path] of [
        ['GET', '/api/v1/teams'],
        ['GET', '/settings/security'],
        ['POST', '/api/rpc/user/me'],
        ['PATCH', '/api/v1/me'],
        ['POST', '/api/v1/me/passkeys/authorize'],
        ['POST', '/api/rpc/iam/authorizePasskey'],
        ['POST', '/api/v1/members/leave'],
      ] as const) {
        const b = method === 'GET' ? undefined : {};
        expect((await gate(mo, method, path, b)).passed, `${method} ${path}`).toBe(true);
      }
      // The owner, who has a passkey, writes as before.
      expect((await gate(owner, 'POST', '/api/v1/teams', { name: 'x' })).passed).toBe(true);
    } finally {
      await api(owner, 'PATCH', '/organization', { requireTwoFactor: false });
    }
    expect((await gate(mo, 'POST', '/api/v1/teams', {})).passed).toBe(true);
  });

  it('holds the iam and user routes to their levels', async () => {
    const nia = await onboard(owner, 'nia@example.com', 'member');
    const ola = await signIn('mo@example.com', 'admin-password-123');
    const target = `/api/v1/members/${await memberId(owner, 'nia@example.com')}`;
    // A member edits their own name, leaves, switches, accepts.
    expect((await api(nia, 'PATCH', '/me', { name: 'Nia' })).status).toBe(200);
    for (const [m, p] of [
      ['POST', '/api/v1/organizations/active'],
      ['POST', '/api/v1/members/leave'],
      ['POST', '/api/v1/invitations/accept'],
      ['POST', '/api/v1/me/two-factor/backup-codes'],
    ] as const) {
      expect((await gate(nia, m, p, {})).passed, `${m} ${p}`).toBe(true);
    }
    // Role changes are the owner's; an admin is refused at the gate.
    const byAdmin = await gate(ola, 'PATCH', target, { role: 'admin' });
    expect(byAdmin.passed).toBe(false);
    expect(byAdmin.text).toMatch(/Owner role/);
    expect((await gate(owner, 'PATCH', target, { role: 'admin' })).passed).toBe(true);
    // A member does not list invitations, nor invite.
    expect((await gate(nia, 'GET', '/api/v1/invitations')).passed).toBe(false);
    expect((await gate(nia, 'POST', '/api/v1/invitations', {})).passed).toBe(false);
  });

  it('leaves invitation links open to signed-out visitors', async () => {
    const { config } = await import('../proxy');
    const matcher = new RegExp(`^${config.matcher[0]}$`);
    expect(matcher.test('/invite/some-token')).toBe(false);
    expect(matcher.test('/settings/invitations')).toBe(true);
    expect(matcher.test('/inviteX')).toBe(true);
    expect(matcher.test('/api/v1/invitations')).toBe(true);
  });
});

describe('third review', () => {
  async function through(cookie: string, method: string, path: string) {
    const res = await proxy(
      new NextRequest(`${ORIGIN}${path}`, {
        method,
        headers: {
          cookie,
          origin: ORIGIN,
          'sec-fetch-site': 'same-origin',
          host: new URL(ORIGIN).host,
        },
      }),
    );
    return {
      passed: Boolean(res.headers.get('x-middleware-next')),
      status: res.status,
      role: res.headers.get('x-middleware-request-x-agentbox-role'),
    };
  }

  it('acts as a member, no more, while a second factor is owed', async () => {
    const pat = await onboard(owner, 'pat@example.com', 'admin');
    expect((await api(owner, 'PATCH', '/organization', { requireTwoFactor: true })).status).toBe(
      200,
    );
    try {
      // Reads above a member's level are refused.
      for (const p of ['/api/v1/custody', '/api/v1/custody/agents/claude/creds']) {
        const r = await through(pat, 'GET', p);
        expect([r.passed, r.status], p).toEqual([false, 403]);
      }
      // A member's reads go through as a member, so redaction follows.
      const boxes = await through(pat, 'GET', '/api/v1/boxes');
      expect(boxes).toMatchObject({ passed: true, role: 'member' });
      const page = await through(pat, 'GET', '/settings/security');
      expect(page).toMatchObject({ passed: true, role: 'member' });
      // Before the requirement the same admin reads custody.
    } finally {
      await api(owner, 'PATCH', '/organization', { requireTwoFactor: false });
    }
    expect(await through(pat, 'GET', '/api/v1/custody')).toMatchObject({
      passed: true,
      role: 'admin',
    });
  });

  it('budgets the password checks behind passkey authorization', async () => {
    const quinn = await onboard(owner, 'quinn@example.com', 'member');
    const answers = await Promise.all(
      Array.from({ length: 25 }, () =>
        api(quinn, 'POST', '/me/passkeys/authorize', { password: 'wrong-password' }),
      ),
    );
    const evaluated = answers.filter((a) => a.status === 400).length;
    expect(evaluated).toBeLessThanOrEqual(10);
    expect(answers.filter((a) => a.status === 429).length).toBe(25 - evaluated);
    expect(
      (await api(quinn, 'POST', '/me/passkeys/authorize', { password: 'member-password-123' }))
        .status,
    ).toBe(429);
  });

  it('budgets the password checks behind accepting an invitation, per invitation', async () => {
    await onboard(owner, 'rae@example.com', 'member');
    await api(owner, 'DELETE', `/members/${await memberId(owner, 'rae@example.com')}`);
    const inv = await api(owner, 'POST', '/invitations', {
      email: 'rae@example.com',
      role: 'member',
    });
    const token = tokenOf(inv);
    const answers = await Promise.all(
      Array.from({ length: 30 }, () =>
        api(null, 'POST', '/invitations/accept', { token, password: 'wrong-password' }),
      ),
    );
    const evaluated = answers.filter((a) => a.status === 401).length;
    expect(evaluated).toBeLessThanOrEqual(10);
    expect(answers.filter((a) => a.status === 429).length).toBe(30 - evaluated);
    expect(
      (await api(null, 'POST', '/invitations/accept', { token, password: 'member-password-123' }))
        .status,
    ).toBe(429);
  });

  it("ends a passkey-only member's sessions when the requirement goes on, not the owner's", async () => {
    const sam = await onboard(owner, 'sam@example.com', 'member');
    const { db, t } = await getAuthDb();
    const { eq } = await import('drizzle-orm');
    const [u] = await db.select().from(t.user).where(eq(t.user.email, 'sam@example.com'));
    await db.insert(t.passkey).values({
      id: 'pk-sam',
      name: 'key',
      publicKey: 'x',
      userId: u!.id,
      credentialID: 'cred-sam',
      counter: 0,
      deviceType: 'singleDevice',
      backedUp: false,
      createdAt: new Date(),
    });
    expect((await through(sam, 'GET', '/api/v1/me')).passed).toBe(true);
    expect((await api(owner, 'PATCH', '/organization', { requireTwoFactor: true })).status).toBe(
      200,
    );
    try {
      // The session is gone on its very next request; the owner's stays.
      expect((await through(sam, 'GET', '/api/v1/me')).passed).toBe(false);
      expect((await through(owner, 'GET', '/api/v1/me')).passed).toBe(true);
    } finally {
      await api(owner, 'PATCH', '/organization', { requireTwoFactor: false });
    }
  });

  it('refuses a live session whose membership is gone, on the API and on a page', async () => {
    const tia = await onboard(owner, 'tia@example.com', 'member');
    const { db, t } = await getAuthDb();
    const { eq } = await import('drizzle-orm');
    const [u] = await db.select().from(t.user).where(eq(t.user.email, 'tia@example.com'));
    await db.delete(t.member).where(eq(t.member.userId, u!.id));
    const res = await api(tia, 'GET', '/me');
    expect(res.status).toBe(403);
    expect((res.body.error as { message: string }).message).toMatch(/not a member/);
    const page = await proxy(
      new NextRequest(`${ORIGIN}/settings/members`, { headers: { cookie: tia } }),
    );
    expect(page.headers.get('location')).toContain('/signin?reason=signed-out');
  });

  it('does not fail on `Origin: null`', async () => {
    const { trustedOrigins } = await import('../lib/auth');
    process.env.BETTER_AUTH_URL = 'https://hub.example.com';
    try {
      const req = new Request(`${ORIGIN}/api/auth/update-user`, {
        method: 'POST',
        headers: { origin: 'null', 'x-agentbox-peer-loopback': '1' },
      });
      expect(trustedOrigins(req)).toEqual(['https://hub.example.com']);
    } finally {
      delete process.env.BETTER_AUTH_URL;
    }
  });
});

describe("a person's own commit identity from an enrolled computer", () => {
  // What server.ts stamps after verifying a device Bearer (lib/peer.ts).
  const device = (userId: string, role = 'member') => ({
    'x-agentbox-device-id': `dev-${userId}`,
    'x-agentbox-device-organization': 'org_default',
    'x-agentbox-device-user': userId,
    'x-agentbox-device-role': role,
  });

  it("a device token reads and sets its owner's identity, and only theirs", async () => {
    const dana = await onboard(owner, 'dana@example.com', 'member');
    const danaId = String(((await api(dana, 'GET', '/me')).body.user as { id: string }).id);
    const put = await api(
      null,
      'PUT',
      '/me/git-identity',
      { identity: { name: 'Dana', email: 'dana@example.com' } },
      device(danaId),
    );
    expect(put.status, JSON.stringify(put.body)).toBe(200);
    expect(put.body.identity).toEqual({ name: 'Dana', email: 'dana@example.com' });
    // The same person on the web sees what their computer set.
    expect((await api(dana, 'GET', '/me/git-identity')).body.identity).toEqual({
      name: 'Dana',
      email: 'dana@example.com',
    });
    // The hub-wide default stays an admin's: a member's device cannot set it.
    expect(
      (
        await api(
          null,
          'PUT',
          '/settings/git-identity',
          { identity: { name: 'Dana', email: 'dana@example.com' } },
          device(danaId),
        )
      ).status,
    ).toBe(403);
  });

  it('a device of nobody is still refused', async () => {
    const res = await api(null, 'GET', '/me/git-identity', undefined, {
      'x-agentbox-device-id': 'dev-orphan',
      'x-agentbox-device-organization': 'org_default',
      'x-agentbox-device-role': 'member',
    });
    expect(res.status).toBe(401);
  });
});
