/**
 * Hub better-auth server factory (dual dialect).
 *
 * Runtime queries go through better-auth's Drizzle adapter over the handle in
 * `lib/db` (`node:sqlite` behind drizzle's `sqlite-proxy` on hetzner, a `pg` Pool
 * on vercel). Tables are still created and upgraded by better-auth's own
 * migrator at boot (`lib/db/auth-ddl.ts`), which is what lets a 1.6 database
 * upgrade in place.
 *
 * Plugins: organization (with teams), two-factor (TOTP + backup codes) and
 * passkey. There is no sign-up and no email. The one link sign-in is the
 * owner-minted, off-by-default `/sign-in-link` (lib/sign-in-links.ts), not
 * better-auth's self-service magic link.
 *
 * NOTE: intentionally NO `import 'server-only'`. This module is imported by
 * `server.ts` and `scripts/auth-migrate.ts` under plain node/tsx (where the
 * Next-aliased `server-only` module does not resolve). Keep it out of the client
 * bundle by discipline: client code imports `auth.client.ts`, never this file.
 */
import { eq } from 'drizzle-orm';
import { betterAuth } from 'better-auth';
import { drizzleAdapter } from 'better-auth/adapters/drizzle';
import { nextCookies } from 'better-auth/next-js';
import { organization, twoFactor } from 'better-auth/plugins';
import { passkey } from '@better-auth/passkey';
import { hubAccessControl, hubRoles } from './auth-access';
import { assertMaySignIn, hubAuthGuards } from './auth-guards';
import { hubScopePlugin } from './auth-scope';
import { hubSignInLinkPlugin } from './sign-in-links';
import { cookieSecure, hubProfile, passkeyOrigin } from './auth-config';
import { ensureDefaultTenant, resolveMembership } from './auth-tenant';
import { type AuthDb, getAuthDb } from './db/index';
import { migrateAuthSchema, withAuthBootLock } from './db/auth-ddl';
import { PEER_LOOPBACK_HEADER, SOURCE_IP_HEADER } from './peer';

/** Display name in authenticator apps and the passkey prompt. */
const AUTH_APP_NAME = 'AgentBox hub';

/** How long a pending second-factor challenge (the `two_factor` cookie) lives. */
const TWO_FACTOR_CHALLENGE_MAX_AGE_SECONDS = 600;

function passkeyRelyingParty(): { rpID?: string; origin?: string } {
  const url = passkeyOrigin();
  return url ? { rpID: url.hostname, origin: url.origin } : {};
}

/**
 * Which origins may make a cookie-carrying call to `/api/auth/*`.
 *
 * With `BETTER_AUTH_URL` set (every deployed hub, and a passkey hub must), only
 * that origin, plus a page the owner opens on the hub's own machine
 * (`http://127.0.0.1:<port>`): server.ts stamps the loopback verdict only for a
 * socket peer on loopback with no tunnel or proxy headers, so a remote caller
 * cannot claim it.
 *
 * Unset, the hub does not know its own address (`hub expose` on a LAN address,
 * a tunnel's random hostname, a plain-http hetzner hub reached by IP), so the
 * request's own origin is accepted. A cross-site page still cannot act as a
 * signed-in user there: the session cookie is `SameSite=Lax`, so a browser
 * leaves it off a cross-site POST.
 */
export function trustedOrigins(request?: Request): string[] {
  const origin = request?.headers.get('origin');
  const pinned = process.env.BETTER_AUTH_URL;
  if (!pinned) return origin ? [origin] : [];
  let trusted: string[];
  try {
    trusted = [new URL(pinned).origin];
  } catch {
    // A malformed BETTER_AUTH_URL fails better-auth's own start-up; trust nothing here.
    return [];
  }
  if (origin && request?.headers.get(PEER_LOOPBACK_HEADER) === '1') {
    // A browser sends `Origin: null` from an opaque origin; that is no origin to trust.
    let host = '';
    try {
      host = new URL(origin).hostname;
    } catch {
      host = '';
    }
    if (host === '127.0.0.1' || host === 'localhost' || host === '[::1]') trusted.push(origin);
  }
  return trusted;
}

function authOptions(authDb: AuthDb) {
  return {
    database: drizzleAdapter(authDb.db, { provider: authDb.dialect, schema: authDb.schema }),
    secret: process.env.BETTER_AUTH_SECRET,
    // `||`: docker compose passes an unset variable through as an empty string.
    baseURL: process.env.BETTER_AUTH_URL || undefined,
    // Sign-in only. better-auth's catch-all route serves `/api/auth/sign-up/email`
    // whenever email+password is enabled, and `/api/auth` is necessarily outside
    // the gate's matcher (it is how sign-in works) — so without this flag anyone
    // who can reach a deployed hub can register themselves a full-access account.
    // There is no sign-up UI, which is exactly why it went unnoticed. Accounts are
    // created by the env seed below; `ensureAuthReady` therefore cannot go through
    // the sign-up endpoint either.
    emailAndPassword: { enabled: true, disableSignUp: true },
    session: { cookieCache: { enabled: true, maxAge: 5 * 60 } },
    // The gate asks `/hub-scope` on every request of a signed-in user, over
    // loopback, so every user shares one client address: the per-IP limiter
    // would deny them all as soon as a few dashboards poll.
    rateLimit: { customRules: { '/hub-scope': false as const } },
    advanced: {
      // Rate limits key on the address server.ts stamps (the socket peer, or the
      // last X-Forwarded-For hop Caddy or a tunnel appended), never on a header
      // the client controls. Vercel has no server.ts; its edge sets the default.
      ...(hubProfile() === 'vercel' ? {} : { ipAddress: { ipAddressHeaders: [SOURCE_IP_HEADER] } }),
      defaultCookieAttributes: {
        httpOnly: true,
        sameSite: 'lax' as const,
        // http on hetzner would drop a `secure` cookie → login loop; only https (vercel) is secure.
        secure: cookieSecure(),
      },
    },
    trustedOrigins,
    databaseHooks: {
      session: {
        create: {
          // Every new session starts in an organization and team the user is in,
          // so the active organization is never null for a member.
          before: async (
            session: { userId: string } & Record<string, unknown>,
            ctx?: { path?: string } | null,
          ) => {
            await assertMaySignIn(authDb, session.userId, ctx?.path);
            const m = await resolveMembership(authDb, session.userId);
            if (!m) return { data: session };
            return {
              data: { ...session, activeOrganizationId: m.organizationId, activeTeamId: m.teamId },
            };
          },
        },
      },
    },
    plugins: [
      organization({
        // A hub is one tenant: its one organization is made by `ensureAuthReady`.
        allowUserToCreateOrganization: false,
        disableOrganizationDeletion: true,
        // The hub's roles, not better-auth's defaults (whose admin may change roles).
        ac: hubAccessControl,
        roles: hubRoles,
        teams: { enabled: true },
        schema: {
          invitation: {
            additionalFields: {
              // sha256 of the link's secret: the id is only a handle, so an admin
              // listing invitations learns nothing that registers an account.
              tokenHash: { type: 'string' as const, required: false, input: false },
            },
          },
          organization: {
            additionalFields: {
              // Owners turn it on from Settings > Organization; nobody sets it through better-auth.
              requireTwoFactor: {
                type: 'boolean' as const,
                required: false,
                defaultValue: false,
                input: false,
              },
            },
          },
        },
      }),
      // TOTP and backup codes. The emailed-OTP factor needs a mail sender the hub
      // does not have. The plugin's own after-hook turns a password sign-in of an
      // enrolled user into a challenge; that is the only password path the hub has
      // (no magic link, social, username or email verification). The owner-minted
      // sign-in link starts the same challenge itself (lib/sign-in-links.ts).
      twoFactor({
        issuer: AUTH_APP_NAME,
        twoFactorCookieMaxAge: TWO_FACTOR_CHALLENGE_MAX_AGE_SECONDS,
        accountLockout: { enabled: true, maxFailedAttempts: 10, durationSeconds: 900 },
      }),
      // A passkey is both factors in one gesture (something you hold, unlocked by
      // a PIN or biometric), so signing in with one is not challenged for a TOTP
      // code. That holds only if the authenticator verified the person: `required`
      // asks for it in the options and makes both verify endpoints refuse an
      // assertion without the UV flag (a PIN-less security key would otherwise be
      // a single factor).
      passkey({
        rpName: AUTH_APP_NAME,
        ...passkeyRelyingParty(),
        authenticatorSelection: { userVerification: 'required' },
      }),
      hubAuthGuards(authDb),
      hubScopePlugin(authDb),
      // One-time links the owner mints on the hub's host (`hub.signInLinks`, off by default).
      hubSignInLinkPlugin(authDb),
      nextCookies(),
    ],
  };
}

async function createAuthInstance() {
  const authDb = await getAuthDb();
  return betterAuth(authOptions(authDb));
}

let authPromise: ReturnType<typeof createAuthInstance> | undefined;

export function getAuth(): ReturnType<typeof createAuthInstance> {
  authPromise ??= createAuthInstance();
  return authPromise;
}

export type HubAuth = Awaited<ReturnType<typeof getAuth>>;

/**
 * Env-seed a single admin if the credentials are provided and the user does not
 * already exist. Returns the admin's user id (whether seeded now or before).
 *
 * The seed goes through the internal adapter rather than `auth.api.signUpEmail`,
 * because sign-up is disabled above and that endpoint now refuses every caller —
 * including this one. These are the same three writes the sign-up route makes
 * (hash, create user, link a `credential` account), so the seeded admin is
 * indistinguishable from a registered one.
 */
async function seedEnvAdmin(auth: HubAuth): Promise<string | null> {
  const email = process.env.AGENTBOX_HUB_ADMIN_EMAIL;
  const password = process.env.AGENTBOX_HUB_ADMIN_PASSWORD;
  if (!email || !password) return null;

  const ctx = await auth.$context;
  const normalized = email.toLowerCase();
  // Already seeded is the normal steady state on every boot after the first. Note
  // this never rotates an existing admin's password — changing the env var on a
  // running hub does nothing, by design.
  const existing = await ctx.internalAdapter.findUserByEmail(normalized);
  if (existing?.user) {
    await resetEnvAdminPassword(existing.user.id, password, ctx);
    return existing.user.id;
  }

  const hash = await ctx.password.hash(password);
  const user = await ctx.internalAdapter.createUser(
    {
      email: normalized,
      name: email.split('@')[0] || 'admin',
      emailVerified: false,
    },
    // The env seed is the operator provisioning an account, not a sign-up.
    { method: 'admin' },
  );
  await ctx.internalAdapter.linkAccount({
    userId: user.id,
    providerId: 'credential',
    accountId: user.id,
    password: hash,
  });
  return user.id;
}

/**
 * `agentbox hub update --rotate-keys --rotate-admin-password` writes a new
 * `AGENTBOX_HUB_ADMIN_PASSWORD` with `AGENTBOX_HUB_ADMIN_PASSWORD_RESET` (a
 * value per rotation): the env admin's stored password becomes the env one,
 * once per value, and their sessions end. Without the flag the env password
 * never touches an existing account, as before.
 */
async function resetEnvAdminPassword(
  userId: string,
  password: string,
  ctx: Awaited<HubAuth['$context']>,
): Promise<void> {
  const reset = process.env.AGENTBOX_HUB_ADMIN_PASSWORD_RESET?.trim();
  if (!reset) return;
  const authDb = await getAuthDb();
  const key = `admin-password-reset:${reset}`;
  const { db, meta, t } = authDb;
  const done = await db.select({ key: meta.key }).from(meta).where(eq(meta.key, key)).limit(1);
  if (done.length > 0) return;
  await ctx.internalAdapter.updatePassword(userId, await ctx.password.hash(password));
  await db.delete(t.session).where(eq(t.session.userId, userId));
  await db.insert(meta).values({ key, value: new Date().toISOString() }).onConflictDoNothing();
}

/**
 * Create or upgrade the auth tables, env-seed the admin, and make sure the
 * default organization and team exist with an owner. Idempotent. Called once at
 * boot (embedded) / at deploy (vercel); concurrent callers on one Postgres wait
 * on each other instead of racing.
 */
export async function ensureAuthReady(): Promise<void> {
  const auth = await getAuth();
  const authDb = await getAuthDb();
  await withAuthBootLock(authDb, async () => {
    await migrateAuthSchema(auth.options, authDb);
    const adminUserId = await seedEnvAdmin(auth);
    await ensureDefaultTenant(authDb, { adminUserId });
  });
}
