import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';

// A passkey counts as both factors (the hub does not ask a passkey sign-in for a
// TOTP code), which is only true when the authenticator verified the person. A
// security key with no PIN asserts presence alone (UP) without verification (UV),
// so the hub must refuse it. These sign real WebAuthn assertions with a P-256
// key and send them through `/api/auth/passkey/verify-authentication`.

const ORIGIN = 'https://hub.example.com';
const RP_ID = 'hub.example.com';

process.env.AGENTBOX_HUB_PROFILE = 'hetzner';
process.env.BETTER_AUTH_SECRET = 'test-secret-for-passkeys-0123456789';
process.env.BETTER_AUTH_URL = ORIGIN;
process.env.AGENTBOX_HUB_ADMIN_EMAIL = 'pk@example.com';
process.env.AGENTBOX_HUB_ADMIN_PASSWORD = 'pk-password-123';

const { ensureAuthReady, getAuth } = await import('../lib/auth');
const { getAuthDb } = await import('../lib/db/index');
const { passkeysAvailable } = await import('../lib/auth-config');

const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const credentialId = randomBytes(16).toString('base64url');
const b64url = (b: Buffer | string) => Buffer.from(b).toString('base64url');

/** The credential's public key as a COSE_Key (EC2, ES256), hand-encoded CBOR. */
function coseKey(): Buffer {
  const jwk = publicKey.export({ format: 'jwk' });
  const x = Buffer.from(jwk.x!, 'base64url');
  const y = Buffer.from(jwk.y!, 'base64url');
  return Buffer.concat([
    Buffer.from([0xa5, 0x01, 0x02, 0x03, 0x26, 0x20, 0x01, 0x21, 0x58, 0x20]),
    x,
    Buffer.from([0x22, 0x58, 0x20]),
    y,
  ]);
}

function cookieHeader(res: Response, prior = ''): string {
  const fresh = res.headers.getSetCookie().map((c) => c.split(';')[0]!);
  return [prior, ...fresh].filter(Boolean).join('; ');
}

async function api(path: string, init: { body?: unknown; cookie?: string } = {}) {
  const auth = await getAuth();
  const headers = new Headers({ origin: ORIGIN });
  if (init.cookie) headers.set('cookie', init.cookie);
  if (init.body !== undefined) headers.set('content-type', 'application/json');
  return auth.handler(
    new Request(`${ORIGIN}/api/auth${path}`, {
      method: init.body === undefined ? 'GET' : 'POST',
      headers,
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
    }),
  );
}

/** One sign-in attempt: fetch a challenge, sign it with or without the UV flag. */
async function signInWithPasskey(userVerified: boolean): Promise<Response> {
  const opts = await api('/passkey/generate-authenticate-options');
  expect(opts.status).toBe(200);
  const { challenge, userVerification } = (await opts.json()) as {
    challenge: string;
    userVerification: string;
  };
  expect(userVerification).toBe('required');

  const clientDataJSON = Buffer.from(
    JSON.stringify({ type: 'webauthn.get', challenge, origin: ORIGIN, crossOrigin: false }),
  );
  const flags = userVerified ? 0x05 : 0x01; // UP, plus UV when verified
  const counter = Buffer.alloc(4);
  counter.writeUInt32BE(1);
  const authenticatorData = Buffer.concat([
    createHash('sha256').update(RP_ID).digest(),
    Buffer.from([flags]),
    counter,
  ]);
  const signature = sign(
    'sha256',
    Buffer.concat([authenticatorData, createHash('sha256').update(clientDataJSON).digest()]),
    privateKey,
  );
  return api('/passkey/verify-authentication', {
    cookie: cookieHeader(opts),
    body: {
      response: {
        id: credentialId,
        rawId: credentialId,
        type: 'public-key',
        response: {
          clientDataJSON: b64url(clientDataJSON),
          authenticatorData: b64url(authenticatorData),
          signature: b64url(signature),
        },
        clientExtensionResults: {},
      },
    },
  });
}

let sessionCookie = '';

beforeAll(async () => {
  await ensureAuthReady();
  const signIn = await api('/sign-in/email', {
    body: { email: 'pk@example.com', password: 'pk-password-123' },
  });
  sessionCookie = cookieHeader(signIn);
  const { db, t } = await getAuthDb();
  const [user] = await db.select().from(t.user);
  await db.insert(t.passkey).values({
    id: 'pk-1',
    name: 'test key',
    publicKey: coseKey().toString('base64'),
    userId: user!.id,
    credentialID: credentialId,
    counter: 0,
    deviceType: 'singleDevice',
    backedUp: false,
    transports: 'usb',
    createdAt: new Date(),
  });
});

describe('passkeys require user verification', () => {
  it('are offered on an https hub', () => {
    expect(passkeysAvailable()).toBe(true);
  });

  it('needs the password confirmed before a passkey can be added', async () => {
    const refused = await api('/passkey/generate-register-options', { cookie: sessionCookie });
    expect(refused.status).toBe(403);
    const { handleRest } = await import('../lib/orpc-handlers');
    const wrong = await handleRest(
      new Request(`${ORIGIN}/api/v1/me/passkeys/authorize`, {
        method: 'POST',
        headers: { cookie: sessionCookie, 'content-type': 'application/json' },
        body: JSON.stringify({ password: 'not-it' }),
      }),
    );
    expect(wrong.status).toBe(400);
    const ok = await handleRest(
      new Request(`${ORIGIN}/api/v1/me/passkeys/authorize`, {
        method: 'POST',
        headers: { cookie: sessionCookie, 'content-type': 'application/json' },
        body: JSON.stringify({ password: 'pk-password-123' }),
      }),
    );
    expect(ok.status).toBe(200);
  });

  it('asks the authenticator to verify the person when registering', async () => {
    const res = await api('/passkey/generate-register-options', { cookie: sessionCookie });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { authenticatorSelection: { userVerification: string } };
    expect(body.authenticatorSelection.userVerification).toBe('required');
  });

  it('refuses an assertion without user verification (a PIN-less key)', async () => {
    const res = await signInWithPasskey(false);
    expect(res.status).not.toBe(200);
    expect(res.headers.getSetCookie().some((c) => /session_token=[^;]/.test(c))).toBe(false);
  });

  it('signs in with a verified assertion', async () => {
    const res = await signInWithPasskey(true);
    expect(res.status).toBe(200);
    expect(res.headers.getSetCookie().some((c) => /session_token=[^;]/.test(c))).toBe(true);
  });
});
