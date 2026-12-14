/**
 * The hub's rules on top of better-auth's own endpoints. Everything under
 * `/api/auth/*` is reachable by any browser (it is how sign-in works), so each
 * endpoint that weakens an account, changes the organization or hands out a
 * secret is either refused from a browser (the hub's own procedures call it
 * server-side, with no `request`) or checked here first.
 *
 * Plain node: imported by `lib/auth.ts`, which `server.ts` loads under tsx.
 */
import type { BetterAuthPlugin } from 'better-auth';
import { APIError, createAuthMiddleware, getSessionFromCtx } from 'better-auth/api';
import { and, eq, gt, like } from 'drizzle-orm';
import { passkeysAvailable } from './auth-config';
import type { AuthDb } from './db/index';
import { anyOrganizationRequiresTwoFactor, passkeyRemovalLocksOut } from './two-factor-requirement';

/**
 * Refused from a browser:
 * - turning two-factor off and minting backup codes check only the password in
 *   better-auth; the hub's procedures check a current code first;
 * - `get-totp-uri` hands back the live secret for a password, which would make
 *   "prove a current code" free;
 * - `/organization/*`: the hub's procedures add what better-auth does not
 *   (ending a removed member's sessions, cancelling their invitations, the
 *   inviter re-check, owner-only owner invitations). Nothing in the hub's
 *   client calls them.
 */
export function isServerOnlyPath(path: string): boolean {
  return (
    path === '/two-factor/disable' ||
    path === '/two-factor/generate-backup-codes' ||
    path === '/two-factor/get-totp-uri' ||
    path.startsWith('/organization/')
  );
}

/**
 * The verify endpoints answer whether a code is right. Without a session they
 * finish a sign-in challenge (with better-auth's own attempt budget and
 * lockout), and on an unconfirmed enrolment they confirm it. With a session on
 * a confirmed factor they would only be an unthrottled code oracle.
 */
const VERIFY_PATHS = new Set([
  '/two-factor/verify-totp',
  '/two-factor/verify-backup-code',
  '/two-factor/verify-otp',
]);

/** A short-lived proof, from the hub's procedure, that the person re-entered their password. */
export const PASSKEY_PROOF_PREFIX = 'agentbox-passkey-proof-';
/** How long that proof lets someone add a passkey. */
export const PASSKEY_PROOF_TTL_MS = 5 * 60 * 1000;

/** better-auth's own identifier prefix for a "trust this browser" record. */
const TRUST_DEVICE_PREFIX = 'trust-device-';

/** Forget every browser the user asked not to be asked again on. */
export async function forgetTrustedBrowsers(authDb: AuthDb, userId: string): Promise<void> {
  const { db, t } = authDb;
  await db
    .delete(t.verification)
    .where(
      and(
        like(t.verification.identifier, `${TRUST_DEVICE_PREFIX}%`),
        eq(t.verification.value, userId),
      ),
    );
}

async function hasPasskeyProof(authDb: AuthDb, userId: string): Promise<boolean> {
  const { db, t } = authDb;
  const rows = await db
    .select({ id: t.verification.id })
    .from(t.verification)
    .where(
      and(
        eq(t.verification.identifier, `${PASSKEY_PROOF_PREFIX}${userId}`),
        gt(t.verification.expiresAt, new Date()),
      ),
    )
    .limit(1);
  return rows.length > 0;
}

async function dropPasskeyProof(authDb: AuthDb, userId: string): Promise<void> {
  const { db, t } = authDb;
  await db
    .delete(t.verification)
    .where(eq(t.verification.identifier, `${PASSKEY_PROOF_PREFIX}${userId}`));
}

async function confirmedTotp(authDb: AuthDb, userId: string): Promise<boolean> {
  const { db, t } = authDb;
  const rows = await db
    .select({ verified: t.twoFactor.verified })
    .from(t.twoFactor)
    .where(eq(t.twoFactor.userId, userId))
    .limit(1);
  return rows.length > 0 && rows[0]!.verified !== false;
}

export function hubAuthGuards(authDb: AuthDb): BetterAuthPlugin {
  return {
    id: 'agentbox-hub-guards',
    hooks: {
      before: [
        {
          // The plugin stays registered so every hub has the same schema.
          matcher: (ctx) => Boolean(ctx.path?.startsWith('/passkey/')),
          handler: createAuthMiddleware(async () => {
            if (passkeysAvailable()) return;
            throw new APIError('NOT_FOUND', {
              message: 'Passkeys need the hub to be reached over https (set BETTER_AUTH_URL).',
              code: 'PASSKEYS_UNAVAILABLE',
            });
          }),
        },
        {
          matcher: (ctx) => Boolean(ctx.path && isServerOnlyPath(ctx.path)),
          handler: createAuthMiddleware(async (ctx) => {
            if (!ctx.request) return;
            throw new APIError('FORBIDDEN', {
              message: ctx.path.startsWith('/organization/')
                ? 'Manage the organization from the hub: /api/v1/organization, /members, /teams, /invitations.'
                : 'Change two-step sign-in from My profile > Security.',
              code: 'HUB_ONLY',
            });
          }),
        },
        {
          matcher: (ctx) => Boolean(ctx.path && VERIFY_PATHS.has(ctx.path)),
          handler: createAuthMiddleware(async (ctx) => {
            if (!ctx.request) return;
            const session = await getSessionFromCtx(ctx);
            if (!session) return;
            if (await confirmedTotp(authDb, session.user.id)) {
              throw new APIError('FORBIDDEN', {
                message: 'You are already signed in.',
                code: 'ALREADY_SIGNED_IN',
              });
            }
          }),
        },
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
        {
          // A passkey signs in without a code, so adding one with nothing but a
          // session would turn a stolen session into lasting access.
          matcher: (ctx) =>
            ctx.path === '/passkey/generate-register-options' ||
            ctx.path === '/passkey/verify-registration',
          handler: createAuthMiddleware(async (ctx) => {
            if (!ctx.request) return;
            const session = await getSessionFromCtx(ctx);
            if (!session) return;
            if (!(await hasPasskeyProof(authDb, session.user.id))) {
              throw new APIError('FORBIDDEN', {
                message: 'Confirm your password before adding a passkey.',
                code: 'PASSKEY_PROOF_REQUIRED',
              });
            }
          }),
        },
        {
          // Every other session ends with a password change, whatever the caller asked.
          matcher: (ctx) => ctx.path === '/change-password',
          handler: createAuthMiddleware(async (ctx) => {
            const body = (ctx.body ?? {}) as Record<string, unknown>;
            return { context: { body: { ...body, revokeOtherSessions: true } } };
          }),
        },
      ],
      after: [
        {
          matcher: (ctx) =>
            ctx.path === '/passkey/verify-registration' || ctx.path === '/change-password',
          handler: createAuthMiddleware(async (ctx) => {
            const userId = ctx.context.session?.user.id;
            if (!userId || ctx.context.returned instanceof APIError) return;
            if (ctx.path === '/change-password') await forgetTrustedBrowsers(authDb, userId);
            else await dropPasskeyProof(authDb, userId);
          }),
        },
      ],
    },
  };
}

/**
 * Sign-ins that prove one factor: the password, and a one-time sign-in link
 * minted by the hub's owner (lib/sign-in-links.ts), which stands in for it.
 */
const SINGLE_FACTOR_PATHS = new Set(['/sign-in/email', '/sign-in-link']);

/**
 * Who may get a session at all. A user in no organization (removed, or never
 * joined) is refused: a session would pass the gate and reach every route that
 * does not check membership. A person with only a passkey is refused a
 * password (or sign-in link) sign-in while an organization of theirs requires
 * two-step sign-in, since either alone is one factor; they sign in with the passkey.
 */
export async function assertMaySignIn(
  authDb: AuthDb,
  userId: string,
  path: string | undefined,
): Promise<void> {
  const { db, t } = authDb;
  const gone = await db
    .select({ at: t.user.deactivatedAt })
    .from(t.user)
    .where(eq(t.user.id, userId))
    .limit(1);
  if (gone[0]?.at) {
    throw new APIError('FORBIDDEN', {
      message: 'This account was removed from the hub. Ask an owner for a new invitation.',
      code: 'DEACTIVATED',
    });
  }
  const member = await db
    .select({ id: t.member.id })
    .from(t.member)
    .where(eq(t.member.userId, userId))
    .limit(1);
  if (member.length === 0) {
    throw new APIError('FORBIDDEN', {
      message: 'This account is not in the hub’s organization. Ask an owner for a new invitation.',
      code: 'NO_MEMBERSHIP',
    });
  }
  if (!SINGLE_FACTOR_PATHS.has(path ?? '')) return;
  const [user, keys] = await Promise.all([
    db.select({ on: t.user.twoFactorEnabled }).from(t.user).where(eq(t.user.id, userId)).limit(1),
    db.select({ id: t.passkey.id }).from(t.passkey).where(eq(t.passkey.userId, userId)).limit(1),
  ]);
  if (user[0]?.on || keys.length === 0) return;
  if (await anyOrganizationRequiresTwoFactor(authDb, userId)) {
    throw new APIError('FORBIDDEN', {
      message: 'Your organization requires two-step sign-in. Sign in with your passkey.',
      code: 'USE_PASSKEY',
    });
  }
}
