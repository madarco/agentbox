import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';

// A user with TOTP on must not get a session by password alone through any hub
// sign-in path. The plugin hooks `/sign-in/email`; the rest of this file pins
// that no other endpoint on the hub's instance can mint a session for someone
// who was not already signed in (no self-service magic link, no social provider,
// no email verification sign-in), so that hook is the only gate there is to keep.
// The owner-minted sign-in link starts the same challenge itself.
//
// Device approval and the Bearer flows (API key, device token) never mint a
// better-auth session at all: `canApproveDevices` wants a `session` actor, which
// only a cookie from these endpoints provides.

const EMAIL = 'totp@example.com';
const PASSWORD = 'totp-password-123';

process.env.AGENTBOX_HUB_PROFILE = 'hetzner';
process.env.BETTER_AUTH_SECRET = 'test-secret-for-two-factor-0123456789';
process.env.AGENTBOX_HUB_ADMIN_EMAIL = EMAIL;
process.env.AGENTBOX_HUB_ADMIN_PASSWORD = PASSWORD;
delete process.env.BETTER_AUTH_URL;

const { ensureAuthReady, getAuth } = await import('../lib/auth');
const { passkeysAvailable } = await import('../lib/auth-config');

/** RFC 6238 TOTP (SHA-1, 6 digits, 30 s), what an authenticator app computes. */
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

async function api(path: string, init: { body?: unknown; cookie?: string } = {}) {
  const auth = await getAuth();
  const headers = new Headers({ origin: 'http://localhost:3000' });
  if (init.cookie) headers.set('cookie', init.cookie);
  if (init.body !== undefined) headers.set('content-type', 'application/json');
  return auth.handler(
    new Request(`http://localhost:3000/api/auth${path}`, {
      method: init.body === undefined ? 'GET' : 'POST',
      headers,
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
    }),
  );
}

describe('two-factor on the hub', () => {
  it('enrolls TOTP over /api/auth, then a password alone gets a challenge, not a session', async () => {
    await ensureAuthReady();

    const first = await api('/sign-in/email', { body: { email: EMAIL, password: PASSWORD } });
    expect(first.status).toBe(200);
    const session = cookiesOf(first);

    const enabled = await api('/two-factor/enable', {
      body: { password: PASSWORD },
      cookie: session,
    });
    expect(enabled.status).toBe(200);
    const { totpURI, backupCodes } = (await enabled.json()) as {
      totpURI: string;
      backupCodes: string[];
    };
    const secret = new URL(totpURI).searchParams.get('secret')!;
    expect(new URL(totpURI).searchParams.get('issuer')).toBe('AgentBox hub');
    expect(backupCodes.length).toBeGreaterThan(0);

    // Enrollment completes only once a code checks out.
    const verified = await api('/two-factor/verify-totp', {
      body: { code: totp(secret) },
      cookie: session,
    });
    expect(verified.status).toBe(200);

    const pw = await api('/sign-in/email', { body: { email: EMAIL, password: PASSWORD } });
    expect(pw.status).toBe(200);
    expect(await pw.json()).toMatchObject({ twoFactorRedirect: true });
    expect(hasSessionToken(pw)).toBe(false);
    const challenge = cookiesOf(pw);
    expect(challenge).toMatch(/two_factor=/);

    // The challenge cookie alone is not a session.
    const noSession = await api('/get-session', { cookie: challenge });
    expect(await noSession.json()).toBeNull();

    const wrong = await api('/two-factor/verify-totp', {
      body: { code: '000000' },
      cookie: challenge,
    });
    expect(wrong.status).not.toBe(200);
    expect(hasSessionToken(wrong)).toBe(false);

    const done = await api('/two-factor/verify-totp', {
      body: { code: totp(secret) },
      cookie: challenge,
    });
    expect(done.status).toBe(200);
    expect(hasSessionToken(done)).toBe(true);
    const got = await api('/get-session', { cookie: cookiesOf(done) });
    const body = (await got.json()) as {
      user: { email: string };
      session: { activeOrganizationId: string };
    };
    expect(body.user.email).toBe(EMAIL);
    expect(body.session.activeOrganizationId).toBe('org_default');

    // A backup code completes a fresh challenge too.
    const pw2 = await api('/sign-in/email', { body: { email: EMAIL, password: PASSWORD } });
    const backup = await api('/two-factor/verify-backup-code', {
      body: { code: backupCodes[0] },
      cookie: cookiesOf(pw2),
    });
    expect(backup.status).toBe(200);
    expect(hasSessionToken(backup)).toBe(true);
  });

  it('exposes no other endpoint that signs a stranger in', async () => {
    const auth = await getAuth();
    const paths = Object.values(auth.api)
      .map((e) => (e as { path?: string }).path)
      .filter((p): p is string => typeof p === 'string');
    const signInFamily = paths
      .filter((p) =>
        /^\/(sign-in|callback|magic-link|email-otp|one-time-token|sign-up|siwe|anonymous|phone-number|username|oauth2|mcp|device)/.test(
          p,
        ),
      )
      .sort();
    // `/sign-in/social` and `/callback/:id` are better-auth core; with no social
    // provider configured they refuse every caller. `/sign-up/email` refuses too
    // (`disableSignUp`, pinned in auth-seed.test.ts). `/sign-in-link` is the
    // owner-minted one-time link, off unless `hub.signInLinks` is set, which
    // starts the same challenge for a member with TOTP (sign-in-links.test.ts).
    expect(signInFamily).toEqual([
      '/callback/:id',
      '/sign-in-link',
      '/sign-in/email',
      '/sign-in/social',
      '/sign-up/email',
    ]);

    const social = await api('/sign-in/social', { body: { provider: 'github' } });
    expect(social.status).toBeGreaterThanOrEqual(400);
  });

  it('refuses the passkey endpoints on a plain-http hub', async () => {
    expect(passkeysAvailable()).toBe(false);
    const res = await api('/passkey/generate-authenticate-options');
    expect(res.status).toBe(404);
  });
});
