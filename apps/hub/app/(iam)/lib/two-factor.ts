// Settings > Security, server side: what the page reads, and the two changes
// that weaken an account (turning the authenticator app off, replacing the
// backup codes). Turning it on and adding a passkey stay between the browser
// and better-auth, which alone holds the secret.
import { and, asc, eq, isNull, lte, sql } from 'drizzle-orm';
import { apiError, type SecurityOverview } from '@agentbox/hub-api';
import { randomBytes } from 'node:crypto';
import {
  forgetTrustedBrowsers,
  PASSKEY_PROOF_PREFIX,
  PASSKEY_PROOF_TTL_MS,
} from '@/lib/auth-guards';
import { passkeysAvailable } from '@/lib/auth-config';
import { AttemptsLockedError, withAttemptBudget } from '@/lib/attempt-budget';
import type { AuthDb } from '@/lib/db/index';
import {
  anyOrganizationRequiresTwoFactor,
  hasSecondFactor,
  organizationRequiresTwoFactor,
} from '@/lib/two-factor-requirement';
import type { SignedInSession } from './context';

async function auth() {
  const { getAuth } = await import('@/lib/auth');
  return getAuth();
}

/**
 * How many backup codes are left. "The row would not decrypt" is not "none":
 * telling someone who lost their phone they have no codes when they may have
 * ten is the wrong way round.
 */
async function countBackupCodes(
  authDb: AuthDb,
  userId: string,
): Promise<SecurityOverview['backupCodes']> {
  const { db, t } = authDb;
  const row = await db
    .select({ id: t.twoFactor.id })
    .from(t.twoFactor)
    .where(eq(t.twoFactor.userId, userId))
    .limit(1);
  if (row.length === 0) return { state: 'none', remaining: null };
  try {
    const res = (await (await auth()).api.viewBackupCodes({ body: { userId } })) as {
      backupCodes?: unknown;
    };
    if (!Array.isArray(res?.backupCodes)) return { state: 'unreadable', remaining: null };
    return { state: 'counted', remaining: res.backupCodes.length };
  } catch (e) {
    console.error('[hub iam] could not read the backup codes', e);
    return { state: 'unreadable', remaining: null };
  }
}

export async function securityOverview(
  authDb: AuthDb,
  session: SignedInSession,
): Promise<SecurityOverview> {
  const { db, t } = authDb;
  const userId = session.user.id;
  const [me, keys, required, second] = await Promise.all([
    db.select({ on: t.user.twoFactorEnabled }).from(t.user).where(eq(t.user.id, userId)).limit(1),
    db
      .select({
        id: t.passkey.id,
        name: t.passkey.name,
        createdAt: t.passkey.createdAt,
        deviceType: t.passkey.deviceType,
        backedUp: t.passkey.backedUp,
      })
      .from(t.passkey)
      .where(eq(t.passkey.userId, userId))
      .orderBy(asc(t.passkey.createdAt)),
    organizationRequiresTwoFactor(authDb, session.organizationId),
    hasSecondFactor(authDb, userId),
  ]);
  const twoFactorEnabled = Boolean(me[0]?.on);
  return {
    twoFactorEnabled,
    backupCodes: twoFactorEnabled
      ? await countBackupCodes(authDb, userId)
      : { state: 'none', remaining: null },
    passkeys: keys.map((k) => ({
      id: k.id,
      name: k.name ?? null,
      createdAt: k.createdAt ? new Date(k.createdAt).toISOString() : null,
      deviceType: k.deviceType,
      backedUp: Boolean(k.backedUp),
    })),
    passkeysAvailable: passkeysAvailable(),
    organizationRequiresTwoFactor: required,
    setupRequired: required && !second,
  };
}

/** The same budget the sign-in challenge uses (`accountLockout` in lib/auth.ts). */
const MAX_FAILED_CODES = 10;
const LOCKOUT_MS = 15 * 60 * 1000;

/**
 * Check a current authenticator code for a signed-in user. better-auth applies
 * its lockout only to a sign-in, so a code checked with a live session gets
 * the same budget here, kept in the plugin's own columns so the two share it.
 *
 * The attempt is reserved before the code is checked, by one conditional
 * increment: of any number of guesses fired at once, only the ones that find
 * the counter under the limit are evaluated at all.
 */
export async function requireCurrentCode(
  authDb: AuthDb,
  input: { userId: string; code: string; headers: Headers },
): Promise<void> {
  const { db, t } = authDb;
  const rows = await db
    .select({ id: t.twoFactor.id, verified: t.twoFactor.verified })
    .from(t.twoFactor)
    .where(eq(t.twoFactor.userId, input.userId))
    .limit(1);
  const row = rows[0];
  // An enrolment started but never confirmed: verifying here would finish it
  // as a side effect (better-auth turns it on and swaps the session).
  if (!row || row.verified === false) {
    throw apiError('invalid_request', 'This account has no authenticator app set up.');
  }
  // A lock that ran out takes its count with it, or the next typo re-locks.
  await db
    .update(t.twoFactor)
    .set({ failedVerificationCount: 0, lockedUntil: null })
    .where(and(eq(t.twoFactor.id, row.id), lte(t.twoFactor.lockedUntil, new Date())));
  const reserved = await db
    .update(t.twoFactor)
    .set({ failedVerificationCount: sql`coalesce(${t.twoFactor.failedVerificationCount}, 0) + 1` })
    .where(
      and(
        eq(t.twoFactor.id, row.id),
        isNull(t.twoFactor.lockedUntil),
        sql`coalesce(${t.twoFactor.failedVerificationCount}, 0) < ${MAX_FAILED_CODES}`,
      ),
    )
    .returning({ failed: t.twoFactor.failedVerificationCount });
  if (reserved.length === 0) {
    await lock(authDb, row.id);
    throw apiError('rate_limited', 'Too many wrong codes. Try again in 15 minutes.');
  }
  let ok: boolean;
  try {
    await (await auth()).api.verifyTOTP({ body: { code: input.code }, headers: input.headers });
    ok = true;
  } catch (e) {
    // Only a wrong code spends the budget; anything else (a secret that won't
    // decrypt, the database) is not the caller guessing: give the attempt back.
    if ((e as { body?: { code?: string } } | null)?.body?.code !== 'INVALID_CODE') {
      await db
        .update(t.twoFactor)
        .set({
          failedVerificationCount: sql`case when coalesce(${t.twoFactor.failedVerificationCount}, 0) > 0 then ${t.twoFactor.failedVerificationCount} - 1 else 0 end`,
        })
        .where(eq(t.twoFactor.id, row.id))
        .catch(() => undefined);
      throw e;
    }
    ok = false;
  }
  if (ok) {
    await db
      .update(t.twoFactor)
      .set({ failedVerificationCount: 0, lockedUntil: null })
      .where(eq(t.twoFactor.id, row.id));
    return;
  }
  if ((reserved[0]?.failed ?? 0) >= MAX_FAILED_CODES) await lock(authDb, row.id);
  throw apiError('invalid_request', "That code didn't match. Try the next one your app shows.");
}

async function lock(authDb: AuthDb, id: string): Promise<void> {
  const { db, t } = authDb;
  await db
    .update(t.twoFactor)
    .set({ lockedUntil: new Date(Date.now() + LOCKOUT_MS) })
    .where(and(eq(t.twoFactor.id, id), isNull(t.twoFactor.lockedUntil)));
}

export async function disableTwoFactor(
  authDb: AuthDb,
  session: SignedInSession,
  input: { code: string; password: string; headers: Headers },
): Promise<void> {
  // Taking the factor off while the organization requires it would lock the
  // person out of every page but this one.
  // The factor is the person's, so any of their organizations requiring it counts.
  if (await anyOrganizationRequiresTwoFactor(authDb, session.user.id)) {
    throw apiError(
      'conflict',
      'Your organization requires two-step sign-in. An owner can lift the requirement first.',
    );
  }
  await requireCurrentCode(authDb, {
    userId: session.user.id,
    code: input.code,
    headers: input.headers,
  });
  try {
    await (
      await auth()
    ).api.disableTwoFactor({
      body: { password: input.password },
      headers: input.headers,
    });
  } catch {
    throw apiError('invalid_request', "That password isn't right.");
  }
  // A browser trusted under the old factor must not skip a new one.
  await forgetTrustedBrowsers(authDb, session.user.id);
}

export async function regenerateBackupCodes(
  authDb: AuthDb,
  session: SignedInSession,
  input: { code: string; password: string; headers: Headers },
): Promise<string[]> {
  await requireCurrentCode(authDb, {
    userId: session.user.id,
    code: input.code,
    headers: input.headers,
  });
  try {
    const res = (await (
      await auth()
    ).api.generateBackupCodes({
      body: { password: input.password },
      headers: input.headers,
    })) as { backupCodes?: string[] };
    return res?.backupCodes ?? [];
  } catch {
    throw apiError('invalid_request', "That password isn't right.");
  }
}

/** Whether `password` is the user's current password. */
async function passwordMatches(authDb: AuthDb, userId: string, password: string): Promise<boolean> {
  const { db, t } = authDb;
  const rows = await db
    .select({ hash: t.account.password })
    .from(t.account)
    .where(and(eq(t.account.userId, userId), eq(t.account.providerId, 'credential')))
    .limit(1);
  const hash = rows[0]?.hash;
  if (!hash) return false;
  const ctx = await (await auth()).$context;
  return ctx.password.verify({ hash, password });
}

/**
 * Let this person add a passkey for the next few minutes, after the password
 * and (with an authenticator app on) a current code. The better-auth passkey
 * registration endpoints refuse a browser without it (lib/auth-guards.ts).
 */
export async function authorizePasskey(
  authDb: AuthDb,
  session: SignedInSession,
  input: { password: string; code?: string; headers: Headers },
): Promise<{ expiresAt: string }> {
  const userId = session.user.id;
  if (
    !(await budgeted(authDb, `passkey-authorize:${userId}`, () =>
      passwordMatches(authDb, userId, input.password),
    ))
  ) {
    throw apiError('invalid_request', "That password isn't right.");
  }
  const { db, t } = authDb;
  const totp = await db
    .select({ verified: t.twoFactor.verified })
    .from(t.twoFactor)
    .where(eq(t.twoFactor.userId, userId))
    .limit(1);
  if (totp.length > 0 && totp[0]!.verified !== false) {
    if (!input.code)
      throw apiError('invalid_request', 'Enter the code from your authenticator app.');
    await requireCurrentCode(authDb, { userId, code: input.code, headers: input.headers });
  }
  const identifier = `${PASSKEY_PROOF_PREFIX}${userId}`;
  const now = new Date();
  const expiresAt = new Date(now.getTime() + PASSKEY_PROOF_TTL_MS);
  await db.delete(t.verification).where(eq(t.verification.identifier, identifier));
  await db.insert(t.verification).values({
    id: `vrf_${randomBytes(12).toString('hex')}`,
    identifier,
    value: userId,
    expiresAt,
    createdAt: now,
    updatedAt: now,
  });
  return { expiresAt: expiresAt.toISOString() };
}

/** {@link withAttemptBudget}, with a spent budget as the API's `429`. */
export async function budgeted(
  authDb: AuthDb,
  key: string,
  check: () => Promise<boolean>,
): Promise<boolean> {
  try {
    return await withAttemptBudget(authDb, key, check);
  } catch (e) {
    if (e instanceof AttemptsLockedError) throw apiError('rate_limited', e.message);
    throw e;
  }
}
