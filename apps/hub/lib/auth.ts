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
 * passkey. There is no sign-up, no email and no magic link.
 *
 * NOTE: intentionally NO `import 'server-only'`. This module is imported by
 * `server.ts` and `scripts/auth-migrate.ts` under plain node/tsx (where the
 * Next-aliased `server-only` module does not resolve). Keep it out of the client
 * bundle by discipline: client code imports `auth.client.ts`, never this file.
 */
import { betterAuth, type BetterAuthPlugin } from 'better-auth';
import { drizzleAdapter } from 'better-auth/adapters/drizzle';
import { APIError, createAuthMiddleware, getSessionFromCtx } from 'better-auth/api';
import { nextCookies } from 'better-auth/next-js';
import { organization, twoFactor } from 'better-auth/plugins';
import { passkey } from '@better-auth/passkey';
import { hubAccessControl, hubRoles } from './auth-access';
import { cookieSecure, passkeyOrigin, passkeysAvailable } from './auth-config';
import { ensureDefaultTenant, resolveMembership } from './auth-tenant';
import { type AuthDb, getAuthDb } from './db/index';
import { migrateAuthSchema, withAuthBootLock } from './db/auth-ddl';
import { passkeyRemovalLocksOut } from './two-factor-requirement';

/** Display name in authenticator apps and the passkey prompt. */
const AUTH_APP_NAME = 'AgentBox hub';

/** How long a pending second-factor challenge (the `two_factor` cookie) lives. */
const TWO_FACTOR_CHALLENGE_MAX_AGE_SECONDS = 600;

/**
 * Refuse the passkey endpoints on a hub that cannot offer passkeys (plain http).
 * The plugin stays registered so every hub has the same schema.
 */
function passkeysOnlyWhenAvailable(): BetterAuthPlugin {
  return {
    id: 'agentbox-passkeys-gate',
    hooks: {
      before: [
        {
          matcher: (ctx) => Boolean(ctx.path?.startsWith('/passkey/')),
          handler: createAuthMiddleware(async () => {
            if (passkeysAvailable()) return;
            throw new APIError('NOT_FOUND', {
              message: 'Passkeys need the hub to be reached over https (set BETTER_AUTH_URL).',
              code: 'PASSKEYS_UNAVAILABLE',
            });
          }),
        },
      ],
    },
  };
}

/**
 * Better-auth checks only the password before turning two-factor off or minting
 * new backup codes, so a stolen session plus a remembered password would undo
 * the second factor. Both go through the hub's own procedures instead
 * (`app/(iam)/lib/two-factor.ts`), which check a current code first; a request
 * from a browser is refused here. Server-side calls carry no `request`.
 */
const SERVER_ONLY_TWO_FACTOR_PATHS = new Set([
  '/two-factor/disable',
  '/two-factor/generate-backup-codes',
]);

function twoFactorChangesServerOnly(): BetterAuthPlugin {
  return {
    id: 'agentbox-two-factor-server-only',
    hooks: {
      before: [
        {
          matcher: (ctx) => Boolean(ctx.path && SERVER_ONLY_TWO_FACTOR_PATHS.has(ctx.path)),
          handler: createAuthMiddleware(async (ctx) => {
            if (!ctx.request) return;
            throw new APIError('FORBIDDEN', {
              message: 'Change two-factor sign-in from Settings > Security.',
              code: 'TWO_FACTOR_CHANGE_NOT_DIRECT',
            });
          }),
        },
      ],
    },
  };
}

/**
 * Deleting a passkey goes straight to better-auth, so the hub checks here that
 * it is not the person's last second factor while an organization of theirs
 * requires one: that would lock them (an owner too) out of every write.
 */
function keepRequiredSecondFactor(authDb: AuthDb): BetterAuthPlugin {
  return {
    id: 'agentbox-keep-required-second-factor',
    hooks: {
      before: [
        {
          matcher: (ctx) => ctx.path === '/passkey/delete-passkey',
          handler: createAuthMiddleware(async (ctx) => {
            const session = await getSessionFromCtx(ctx);
            if (!session) return;
            if (await passkeyRemovalLocksOut(authDb, session.user.id)) {
              throw new APIError('BAD_REQUEST', {
                message:
                  'Your organization requires two-step sign-in and this is your last second step. Set up an authenticator app first.',
                code: 'LAST_REQUIRED_FACTOR',
              });
            }
          }),
        },
      ],
    },
  };
}

function passkeyRelyingParty(): { rpID?: string; origin?: string } {
  const url = passkeyOrigin();
  return url ? { rpID: url.hostname, origin: url.origin } : {};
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
    advanced: {
      defaultCookieAttributes: {
        httpOnly: true,
        sameSite: 'lax' as const,
        // http on hetzner would drop a `secure` cookie → login loop; only https (vercel) is secure.
        secure: cookieSecure(),
      },
    },
    // Self-hosted single-origin trust: accept the request's own origin. An
    // operator can pin it by setting BETTER_AUTH_URL (used as baseURL above).
    trustedOrigins: (request?: Request) => {
      const origin = request?.headers.get('origin');
      return origin ? [origin] : [];
    },
    databaseHooks: {
      session: {
        create: {
          // Every new session starts in an organization and team the user is in,
          // so the active organization is never null for a member.
          before: async (session: { userId: string } & Record<string, unknown>) => {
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
      // (no magic link, social, username or email verification).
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
      passkeysOnlyWhenAvailable(),
      twoFactorChangesServerOnly(),
      keepRequiredSecondFactor(authDb),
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
  if (existing?.user) return existing.user.id;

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
