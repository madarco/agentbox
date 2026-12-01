// Settings > Security, server side: what the page reads, and the two changes
// that weaken an account (turning the authenticator app off, replacing the
// backup codes). Turning it on and adding a passkey stay between the browser
// and better-auth, which alone holds the secret.
import { and, asc, eq, gte, lte, sql } from 'drizzle-orm';
import { apiError, type SecurityOverview } from '@agentbox/hub-api';
import { passkeysAvailable } from '@/lib/auth-config';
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
 */
export async function requireCurrentCode(
  authDb: AuthDb,
  input: { userId: string; code: string; headers: Headers },
): Promise<void> {
  const { db, t } = authDb;
  const rows = await db
    .select({
      id: t.twoFactor.id,
      failed: t.twoFactor.failedVerificationCount,
      lockedUntil: t.twoFactor.lockedUntil,
      verified: t.twoFactor.verified,
    })
    .from(t.twoFactor)
    .where(eq(t.twoFactor.userId, input.userId))
    .limit(1);
  const row = rows[0];
  // An enrolment started but never confirmed: verifying here would finish it
  // as a side effect (better-auth turns it on and swaps the session).
  if (!row || row.verified === false) {
    throw apiError('invalid_request', 'This account has no authenticator app set up.');
  }
  if (row.lockedUntil && new Date(row.lockedUntil).getTime() > Date.now()) {
    throw apiError('rate_limited', 'Too many wrong codes. Try again in 15 minutes.');
  }
  if (row.lockedUntil) {
    // A lock that ran out takes its count with it, or the next typo re-locks.
    await db
      .update(t.twoFactor)
      .set({ failedVerificationCount: 0, lockedUntil: null })
      .where(and(eq(t.twoFactor.id, row.id), lte(t.twoFactor.lockedUntil, new Date())));
  }
  let ok = false;
  try {
    await (await auth()).api.verifyTOTP({ body: { code: input.code }, headers: input.headers });
    ok = true;
  } catch (e) {
    // Only a wrong code spends the budget; anything else (a secret that won't
    // decrypt, the database) is not the caller guessing.
    if ((e as { body?: { code?: string } } | null)?.body?.code !== 'INVALID_CODE') throw e;
    ok = false;
  }
  if (!ok) {
    // Incremented in SQL: ten wrong codes fired at once must reach the limit.
    await db
      .update(t.twoFactor)
      .set({
        failedVerificationCount: sql`coalesce(${t.twoFactor.failedVerificationCount}, 0) + 1`,
      })
      .where(eq(t.twoFactor.id, row.id));
    await db
      .update(t.twoFactor)
      .set({ lockedUntil: new Date(Date.now() + LOCKOUT_MS) })
      .where(
        and(eq(t.twoFactor.id, row.id), gte(t.twoFactor.failedVerificationCount, MAX_FAILED_CODES)),
      );
    throw apiError('invalid_request', "That code didn't match. Try the next one your app shows.");
  }
  if ((row.failed ?? 0) !== 0 || row.lockedUntil) {
    await db
      .update(t.twoFactor)
      .set({ failedVerificationCount: 0, lockedUntil: null })
      .where(eq(t.twoFactor.id, row.id));
  }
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
