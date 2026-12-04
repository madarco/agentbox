import { createHmac } from 'node:crypto';
import { homedir } from 'node:os';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import type { BetterAuthPlugin } from 'better-auth';
import { setConfigValue } from '@agentbox/config';

// The race test holds every read of the global config at a barrier, so the
// requests behind them run their checks interleaved, as on a busy hub.
const configGate = vi.hoisted(() => ({ hold: null as null | Array<() => void> }));
vi.mock('@agentbox/config', async (importOriginal) => {
  const real = await importOriginal<typeof import('@agentbox/config')>();
  return {
    ...real,
    loadGlobalConfigValues: async () => {
      // Read first, then wait: the release lets every caller go on in one tick.
      const values = await real.loadGlobalConfigValues();
      const waiting = configGate.hold;
      if (waiting) await new Promise<void>((resolve) => waiting.push(resolve));
      return values;
    },
  };
});

// One-time sign-in links (`hub.signInLinks`): minted only with the hub's admin
// credential, through the real gate; opened as a browser opens them, against
// the hub's real better-auth. A link works once, signs in an existing member
// only, keeps their password, and leaves two-step sign-in in place.

process.env.AGENTBOX_HUB_PROFILE = 'hetzner';
process.env.BETTER_AUTH_SECRET = 'test-secret-for-sign-in-links-0123456789';
process.env.AGENTBOX_HUB_ADMIN_EMAIL = 'owner@example.com';
process.env.AGENTBOX_HUB_ADMIN_PASSWORD = 'owner-password-123';
process.env.AGENTBOX_HUB_API_KEY = 'test-api-key-for-sign-in-links';
process.env.AGENTBOX_RELAY_ADMIN_TOKEN = 'test-admin-token-for-sign-in-links';
delete process.env.BETTER_AUTH_URL;
delete process.env.AGENTBOX_HUB_PUBLIC_URL;

const { ensureAuthReady, getAuth } = await import('../lib/auth');
const { getAuthDb } = await import('../lib/db/index');
const { handleRest } = await import('../lib/orpc-handlers');
const { proxy } = await import('../proxy');
const { NextRequest } = await import('next/server');
const { ACTOR_HEADER } = await import('../lib/request-actor');
const { endSignInLinksAtStart, mintSignInLink, signInLinksState } =
  await import('../lib/sign-in-links');
const { ORGANIZATION_HEADER, ROLE_HEADER, USER_HEADER } = await import('../lib/request-scope');
const { eq } = await import('drizzle-orm');

vi.stubGlobal('fetch', async (input: URL | string, init?: RequestInit) => {
  const u = new URL(String(input));
  if (!u.pathname.startsWith('/api/auth/')) throw new Error(`unexpected fetch ${u.href}`);
  return (await getAuth()).handler(new Request(u, init));
});

const ORIGIN = 'http://localhost:3000';
const API_KEY = process.env.AGENTBOX_HUB_API_KEY;
const ADMIN_TOKEN = process.env.AGENTBOX_RELAY_ADMIN_TOKEN;

async function enable(on: boolean): Promise<void> {
  await setConfigValue('global', 'hub.signInLinks', on, homedir());
}

async function signIn(email: string, password: string): Promise<Response> {
  const auth = await getAuth();
  return auth.api.signInEmail({ body: { email, password }, asResponse: true });
}

function cookiesOf(res: Response): string {
  return res.headers
    .getSetCookie()
    .map((c) => c.split(';')[0]!)
    .filter((c) => !c.endsWith('='))
    .join('; ');
}

function hasSessionToken(res: Response): boolean {
  return res.headers
    .getSetCookie()
    .some((c) => /session_token=[^;]+/.test(c) && !/session_token=;/.test(c));
}

/** A `/api/v1` call through the real gate, as `hub sign-in-link` makes it. */
async function v1(
  path: string,
  body: unknown,
  auth: { bearer?: string; adminToken?: string; cookie?: string },
): Promise<{ status: number; body: Record<string, unknown> }> {
  const url = `${ORIGIN}/api/v1${path}`;
  const payload = JSON.stringify(body);
  const headers: Record<string, string> = {
    origin: ORIGIN,
    'sec-fetch-site': 'same-origin',
    host: new URL(ORIGIN).host,
    'content-type': 'application/json',
    'content-length': String(Buffer.byteLength(payload)),
    ...(auth.bearer ? { authorization: `Bearer ${auth.bearer}` } : {}),
    ...(auth.adminToken ? { 'x-agentbox-admin-token': auth.adminToken } : {}),
    ...(auth.cookie ? { cookie: auth.cookie } : {}),
  };
  const gated = await proxy(new NextRequest(url, { method: 'POST', headers, body: payload }));
  if (!gated.headers.get('x-middleware-next')) {
    const text = await gated.text();
    return { status: gated.status, body: text ? JSON.parse(text) : {} };
  }
  const forwarded = new Headers(headers);
  for (const name of (gated.headers.get('x-middleware-override-headers') ?? '').split(',')) {
    const v = gated.headers.get(`x-middleware-request-${name}`);
    if (name && v !== null) forwarded.set(name, v);
  }
  const res = await handleRest(
    new Request(url, { method: 'POST', headers: forwarded, body: payload }),
  );
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

const asOwner = { bearer: API_KEY, adminToken: ADMIN_TOKEN };

async function mint(user: string, extra: Record<string, unknown> = {}): Promise<string> {
  const res = await v1('/members/sign-in-link', { user, ...extra }, asOwner);
  expect(res.status).toBe(200);
  return String(res.body.path);
}

/** Open a link as a browser does: a GET with no cookie, redirects not followed. */
async function open(path: string, cookie?: string): Promise<Response> {
  const auth = await getAuth();
  return auth.handler(
    new Request(`${ORIGIN}${path}`, {
      method: 'GET',
      headers: { 'user-agent': 'vitest', ...(cookie ? { cookie } : {}) },
    }),
  );
}

async function sessionEmail(cookie: string): Promise<string | null> {
  const auth = await getAuth();
  const got = await auth.handler(
    new Request(`${ORIGIN}/api/auth/get-session`, { headers: { cookie } }),
  );
  const body = (await got.json()) as { user?: { email: string } } | null;
  return body?.user?.email ?? null;
}

async function addMember(email: string, password: string): Promise<string> {
  const ctx = await (await getAuth()).$context;
  const user = await ctx.internalAdapter.createUser(
    { email, name: email.split('@')[0]!, emailVerified: false },
    { method: 'admin' },
  );
  await ctx.internalAdapter.linkAccount({
    userId: user.id,
    providerId: 'credential',
    accountId: user.id,
    password: await ctx.password.hash(password),
  });
  const { db, t } = await getAuthDb();
  await db.insert(t.member).values({
    id: `m-${user.id}`,
    organizationId: 'org_default',
    userId: user.id,
    role: 'member',
    createdAt: new Date(),
  });
  return user.id;
}

/** RFC 6238 TOTP (SHA-1, 6 digits, 30 s). */
function totp(base32Secret: string, now = Date.now()): string {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = '';
  for (const c of base32Secret.replace(/=+$/, '').toUpperCase())
    bits += alphabet.indexOf(c).toString(2).padStart(5, '0');
  const key = Buffer.from(bits.match(/.{8}/g)!.map((b) => parseInt(b, 2)));
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(now / 1000 / 30)));
  const h = createHmac('sha1', key).update(counter).digest();
  const off = h[h.length - 1]! & 0xf;
  const code = (h.readUInt32BE(off) & 0x7fffffff) % 1_000_000;
  return code.toString().padStart(6, '0');
}

beforeAll(async () => {
  await ensureAuthReady();
  await addMember('bob@example.com', 'bob-password-123');
});

describe('sign-in links', () => {
  it('are off by default: the mint route and the link endpoint answer 404', async () => {
    await enable(false);
    const res = await v1('/members/sign-in-link', { user: 'bob@example.com' }, asOwner);
    expect(res.status).toBe(404);
    const opened = await open('/api/auth/sign-in-link?token=anything');
    expect(opened.status).toBe(404);
  });

  it('sign a member in once, keeping their password', async () => {
    await enable(true);
    const path = await mint('bob@example.com', { redirect: '/settings/profile' });
    expect(path).toMatch(/^\/api\/auth\/sign-in-link\?token=[\w-]{40,}$/);

    const first = await open(path);
    expect(first.status).toBe(302);
    expect(first.headers.get('location')).toBe('/settings/profile');
    expect(hasSessionToken(first)).toBe(true);
    expect(await sessionEmail(cookiesOf(first))).toBe('bob@example.com');

    // A second use of the same link signs nobody in.
    const again = await open(path);
    expect(again.status).toBe(302);
    expect(again.headers.get('location')).toBe('/signin?reason=link-invalid');
    expect(hasSessionToken(again)).toBe(false);

    // better-auth's own magic link would have deleted the password of an
    // unverified account; the member still signs in with it.
    expect((await signIn('bob@example.com', 'bob-password-123')).status).toBe(200);
  });

  it('mint by user id too, and never store the token itself', async () => {
    const { db, t } = await getAuthDb();
    const bob = (await db.select().from(t.user).where(eq(t.user.email, 'bob@example.com')))[0]!;
    const res = await v1('/members/sign-in-link', { user: bob.id }, asOwner);
    expect(res.status).toBe(200);
    expect(res.body.user).toMatchObject({ id: bob.id, email: 'bob@example.com' });
    const token = new URL(`${ORIGIN}${String(res.body.path)}`).searchParams.get('token')!;
    expect(JSON.stringify(await db.select().from(t.verification))).not.toContain(token);
  });

  it('only the admin credential mints: not the API key alone, a session or a device', async () => {
    const keyOnly = await v1(
      '/members/sign-in-link',
      { user: 'bob@example.com' },
      {
        bearer: API_KEY,
      },
    );
    expect(keyOnly.status).toBe(403);
    const wrong = await v1(
      '/members/sign-in-link',
      { user: 'bob@example.com' },
      {
        bearer: API_KEY,
        adminToken: 'not-the-admin-token',
      },
    );
    expect(wrong.status).toBe(403);

    const owner = cookiesOf(await signIn('owner@example.com', 'owner-password-123'));
    const session = await v1(
      '/members/sign-in-link',
      { user: 'bob@example.com' },
      {
        cookie: owner,
        adminToken: ADMIN_TOKEN,
      },
    );
    expect(session.status).toBe(403);

    // A device token as the gate stamps it, even with the admin token beside it.
    const url = `${ORIGIN}/api/v1/members/sign-in-link`;
    const payload = JSON.stringify({ user: 'owner@example.com' });
    const device = await handleRest(
      new Request(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          [ACTOR_HEADER]: 'device:0123456789abcdef0123456789abcdef',
          [ORGANIZATION_HEADER]: 'org_default',
          [ROLE_HEADER]: 'owner',
          [USER_HEADER]: 'someone',
          'x-agentbox-admin-token': ADMIN_TOKEN!,
        },
        body: payload,
      }),
    );
    expect(device.status).toBe(403);
  });

  it('refuse an unknown or removed person, and a bad lifetime', async () => {
    expect(
      (await v1('/members/sign-in-link', { user: 'nobody@example.com' }, asOwner)).status,
    ).toBe(404);
    expect(
      (await v1('/members/sign-in-link', { user: 'bob@example.com', ttlMinutes: 600 }, asOwner))
        .status,
    ).toBe(400);

    const carolId = await addMember('carol@example.com', 'carol-password-123');
    const path = await mint('carol@example.com');
    // Removed after the link was minted: the link signs nobody in.
    const { db, t } = await getAuthDb();
    await db
      .update(t.user)
      .set({ deactivatedAt: new Date().toISOString() } as never)
      .where(eq(t.user.id, carolId));
    const opened = await open(path);
    expect(opened.headers.get('location')).toBe('/signin?reason=link-refused');
    expect(hasSessionToken(opened)).toBe(false);
    expect((await v1('/members/sign-in-link', { user: 'carol@example.com' }, asOwner)).status).toBe(
      404,
    );
  });

  it('expire', async () => {
    const path = await mint('bob@example.com');
    const real = Date.now;
    vi.spyOn(Date, 'now').mockImplementation(() => real() + 11 * 60_000);
    try {
      const opened = await open(path);
      expect(opened.headers.get('location')).toBe('/signin?reason=link-invalid');
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('leave the second step to a member with two-step sign-in on', async () => {
    await addMember('dana@example.com', 'dana-password-123');
    const auth = await getAuth();
    const pw = cookiesOf(await signIn('dana@example.com', 'dana-password-123'));
    const call = (path: string, body: unknown, cookie: string) =>
      auth.handler(
        new Request(`${ORIGIN}/api/auth${path}`, {
          method: 'POST',
          headers: { origin: ORIGIN, cookie, 'content-type': 'application/json' },
          body: JSON.stringify(body),
        }),
      );
    const enabled = await call('/two-factor/enable', { password: 'dana-password-123' }, pw);
    const { totpURI } = (await enabled.json()) as { totpURI: string };
    const secret = new URL(totpURI).searchParams.get('secret')!;
    expect((await call('/two-factor/verify-totp', { code: totp(secret) }, pw)).status).toBe(200);

    const path = await mint('dana@example.com', { redirect: '/settings/profile' });
    const opened = await open(path);
    expect(opened.status).toBe(302);
    expect(opened.headers.get('location')).toBe(
      '/signin/two-factor?returnUrl=%2Fsettings%2Fprofile',
    );
    expect(hasSessionToken(opened)).toBe(false);
    const challenge = cookiesOf(opened);
    expect(challenge).toMatch(/two_factor=/);
    expect(await sessionEmail(challenge)).toBeNull();

    const done = await call('/two-factor/verify-totp', { code: totp(secret) }, challenge);
    expect(done.status).toBe(200);
    expect(hasSessionToken(done)).toBe(true);
    expect(await sessionEmail(cookiesOf(done))).toBe('dana@example.com');
  });

  it('do not come back when the setting goes off and on again with no request in between', async () => {
    const path = await mint('bob@example.com');
    // Nobody opens or mints while it is off: the hub never sees the off state.
    await enable(false);
    await enable(true);
    const opened = await open(path);
    expect(opened.headers.get('location')).toBe('/signin?reason=link-invalid');
    expect(hasSessionToken(opened)).toBe(false);
    // A link minted under the new setting works.
    expect(hasSessionToken(await open(await mint('bob@example.com')))).toBe(true);
  });

  it('a change seen by many requests at once neither fails one nor deletes a fresh link', async () => {
    await enable(false);
    await enable(true);
    const authDb = await getAuthDb();
    const mintOne = async () =>
      (
        await mintSignInLink(
          authDb,
          { user: 'bob@example.com' },
          (await signInLinksState(authDb)).since,
          () => {},
        )
      ).path;
    // Two mints and a crowd of checks (opens, other mints' gates), all reading
    // the new setting in the same tick and then racing on the hub's record of it.
    configGate.hold = [];
    const running = Promise.allSettled([
      ...Array.from({ length: 4 }, () => signInLinksState(authDb)),
      mintOne(),
      mintOne(),
      ...Array.from({ length: 4 }, () => signInLinksState(authDb)),
    ]);
    // Release every read together, round after round, until nobody waits.
    for (let round = 0; round < 20; round++) {
      await new Promise((r) => setTimeout(r, 5));
      const waiting = configGate.hold.splice(0);
      for (const go of waiting) go();
    }
    configGate.hold = null;
    const results = await running;
    expect(results.filter((r) => r.status === 'rejected')).toEqual([]);
    const paths = results
      .map((r) => (r.status === 'fulfilled' && typeof r.value === 'string' ? r.value : null))
      .filter((p): p is string => p !== null);
    expect(paths).toHaveLength(2);
    for (const path of paths) expect(hasSessionToken(await open(path))).toBe(true);
  });

  it('do not survive a hub restart (also how rotated keys take effect)', async () => {
    const path = await mint('bob@example.com');
    await endSignInLinksAtStart(await getAuthDb());
    expect((await open(path)).headers.get('location')).toBe('/signin?reason=link-invalid');
  });

  it("never put the token in the hub's log", async () => {
    const lines: string[] = [];
    const spy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      lines.push(String(chunk));
      return true;
    });
    let path: string;
    try {
      path = await mint('bob@example.com');
      await open(path);
    } finally {
      spy.mockRestore();
    }
    const token = new URL(`${ORIGIN}${path}`).searchParams.get('token')!;
    const logged = lines.join('');
    expect(logged).toMatch(/sign-in link [0-9a-f]{12} minted for bob@example.com/);
    expect(logged).toMatch(/sign-in link used for [0-9a-f]{12} for bob@example.com/);
    expect(logged).not.toContain(token);
  });

  it('stop working when the hub turns them off, and stay dead when it turns them on again', async () => {
    const path = await mint('bob@example.com');
    await enable(false);
    expect((await open(path)).status).toBe(404);
    await enable(true);
    const reopened = await open(path);
    expect(reopened.headers.get('location')).toBe('/signin?reason=link-invalid');
    expect(hasSessionToken(reopened)).toBe(false);
  });

  it("are not spent by a browser's prefetch", async () => {
    const path = await mint('bob@example.com');
    const auth = await getAuth();
    const prefetch = await auth.handler(
      new Request(`${ORIGIN}${path}`, { headers: { 'sec-purpose': 'prefetch' } }),
    );
    expect(prefetch.status).toBe(204);
    expect(hasSessionToken(prefetch)).toBe(false);
    const opened = await open(path);
    expect(opened.headers.get('location')).toBe('/');
    expect(hasSessionToken(opened)).toBe(true);
  });

  it("get their own rate limit, not better-auth's 3 per 10 s for /sign-in*", async () => {
    const auth = await getAuth();
    const plugins = auth.options.plugins as unknown as BetterAuthPlugin[];
    const plugin = plugins.find((p) => p.id === 'agentbox-hub-sign-in-link')!;
    const rule = plugin.rateLimit!.find((r) => r.pathMatcher('/sign-in-link'))!;
    expect(rule.max).toBeGreaterThanOrEqual(10);
    expect(plugin.rateLimit!.some((r) => r.pathMatcher('/sign-in/email'))).toBe(false);
  });
});
