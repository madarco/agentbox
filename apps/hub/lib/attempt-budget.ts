/**
 * A budget of wrong guesses at one secret (a user's password behind a hub
 * procedure, an invitation's account password). An attempt is reserved before
 * the guess is checked, by one conditional increment, so of any number of
 * guesses fired at once only the ones under the limit are evaluated at all.
 * Ten wrong in a row lock the key for 15 minutes; a right one clears it.
 *
 * Plain node: no Next imports.
 */
import { and, eq, isNull, lte, sql } from 'drizzle-orm';
import type { AuthDb } from './db/index';

export const MAX_FAILED_ATTEMPTS = 10;
export const ATTEMPT_LOCKOUT_MS = 15 * 60 * 1000;

export class AttemptsLockedError extends Error {
  constructor() {
    super('Too many wrong tries. Try again in 15 minutes.');
    this.name = 'AttemptsLockedError';
  }
}

/**
 * Check one guess under `key`'s budget. `check` returns whether it was right;
 * a throw from it is not a guess and gives the attempt back.
 */
export async function withAttemptBudget(
  authDb: AuthDb,
  key: string,
  check: () => Promise<boolean>,
): Promise<boolean> {
  const { db, attempts: a } = authDb;
  await db.insert(a).values({ key, failures: 0, lockedUntil: null }).onConflictDoNothing();
  // A lock that ran out takes its count with it.
  await db
    .update(a)
    .set({ failures: 0, lockedUntil: null })
    .where(and(eq(a.key, key), lte(a.lockedUntil, Date.now())));
  const reserved = await db
    .update(a)
    .set({ failures: sql`${a.failures} + 1` })
    .where(and(eq(a.key, key), isNull(a.lockedUntil), sql`${a.failures} < ${MAX_FAILED_ATTEMPTS}`))
    .returning({ failures: a.failures });
  if (reserved.length === 0) {
    await lock(authDb, key);
    throw new AttemptsLockedError();
  }
  let ok: boolean;
  try {
    ok = await check();
  } catch (e) {
    await db
      .update(a)
      .set({ failures: sql`case when ${a.failures} > 0 then ${a.failures} - 1 else 0 end` })
      .where(eq(a.key, key))
      .catch(() => undefined);
    throw e;
  }
  if (ok) {
    await db.update(a).set({ failures: 0, lockedUntil: null }).where(eq(a.key, key));
    return true;
  }
  if ((reserved[0]?.failures ?? 0) >= MAX_FAILED_ATTEMPTS) await lock(authDb, key);
  return false;
}

async function lock(authDb: AuthDb, key: string): Promise<void> {
  const { db, attempts: a } = authDb;
  await db
    .update(a)
    .set({ lockedUntil: Date.now() + ATTEMPT_LOCKOUT_MS })
    .where(and(eq(a.key, key), isNull(a.lockedUntil)));
}
