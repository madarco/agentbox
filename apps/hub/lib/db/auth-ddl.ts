/**
 * Boot-time DDL for the auth database.
 *
 * better-auth's migrator creates and upgrades its own tables (the core four plus
 * the organization, team, two-factor and passkey plugin tables) in either
 * dialect. It is handed the raw driver rather than the Drizzle adapter: it only
 * runs through its Kysely dialect detection, and it diffs the live tables, so an
 * existing 1.6 database gains the new columns and tables in place and keeps its
 * rows. A drizzle-kit migrations folder would not survive the standalone bundle.
 *
 * The tables that are not better-auth's (`agentbox_auth_meta`,
 * `agentbox_auth_attempts`) are literal SQL,
 * valid in both dialects.
 */
import type { BetterAuthOptions } from 'better-auth';
import { getMigrations } from 'better-auth/db/migration';
import type { Pool } from 'pg';
import type { AuthDb } from './index';

const AUTH_META_SQL =
  'CREATE TABLE IF NOT EXISTS agentbox_auth_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)';
const AUTH_ATTEMPTS_SQL =
  'CREATE TABLE IF NOT EXISTS agentbox_auth_attempts (key TEXT PRIMARY KEY, failures INTEGER NOT NULL, "lockedUntil" BIGINT)';

/** Arbitrary but fixed: the key every hub process locks the auth bootstrap on. */
const PG_BOOT_LOCK_KEY = '6177843249181960568';

export async function migrateAuthSchema(options: BetterAuthOptions, authDb: AuthDb): Promise<void> {
  const { runMigrations } = await getMigrations({
    ...options,
    database: authDb.raw as BetterAuthOptions['database'],
  });
  await runMigrations();
  for (const ddl of [AUTH_META_SQL, AUTH_ATTEMPTS_SQL]) {
    if (authDb.dialect === 'pg') await (authDb.raw as Pool).query(ddl);
    else (authDb.raw as { exec(sql: string): void }).exec(ddl);
  }
  await addUserDeactivatedAt(authDb);
}

/**
 * `user.deactivatedAt`: when a removal deactivated the person (the row stays).
 * The hub's own column, not a better-auth field: better-auth would put it in
 * its sign-up input. Its migrator leaves a column it does not know alone.
 */
async function addUserDeactivatedAt(authDb: AuthDb): Promise<void> {
  if (authDb.dialect === 'pg') {
    await (authDb.raw as Pool).query(
      'ALTER TABLE "user" ADD COLUMN IF NOT EXISTS "deactivatedAt" TEXT',
    );
    return;
  }
  const raw = authDb.raw as {
    exec(sql: string): void;
    prepare(sql: string): { all(): { name: string }[] };
  };
  const cols = raw.prepare('PRAGMA table_info("user")').all();
  if (!cols.some((c) => c.name === 'deactivatedAt')) {
    raw.exec('ALTER TABLE "user" ADD COLUMN "deactivatedAt" TEXT');
  }
}

/** How long a boot waits for another hub's bootstrap before giving up. */
const BOOT_LOCK_TIMEOUT_MS = 60_000;
/** Pause between attempts while another hub holds the lock. */
const BOOT_LOCK_RETRY_MS = 250;

/** The slice of a `pg` client the lock drives. */
export interface BootLockClient {
  connect(): Promise<unknown>;
  query(sql: string, params?: unknown[]): Promise<unknown>;
  end(): Promise<void>;
}

export class AuthBootLockTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(
      `another hub process has held the auth bootstrap lock for over ${timeoutMs / 1000}s ` +
        '(a deploy or `db:auth-migrate` still running against the same Postgres). ' +
        'Wait for it to finish and boot again.',
    );
    this.name = 'AuthBootLockTimeoutError';
  }
}

function lockAcquired(result: unknown): boolean {
  const row = (result as { rows?: { locked?: unknown }[] } | undefined)?.rows?.[0];
  return row?.locked === true;
}

/**
 * Run `fn` with every other hub process that boots against the same Postgres
 * kept out: two vercel deploys (or a deploy and the migrate script) would
 * otherwise race the migrator's `ALTER TABLE` and the seed's inserts. SQLite
 * needs no lock, as one hub process owns the file.
 *
 * Behind a pooler in transaction mode (pgbouncer, Supabase, Neon's pooled URL)
 * three things follow, and each shaped this:
 *
 * - The lock is transaction-scoped (`pg_advisory_xact_lock`). A session-level
 *   lock outlives its unlock there, because the unlock can land on another server
 *   connection, and the next boot then waits forever. COMMIT or ROLLBACK end a
 *   transaction lock wherever it is, and so does closing the connection.
 * - A boot waits by retrying `pg_try_advisory_xact_lock` in a short transaction,
 *   not by blocking in `pg_advisory_xact_lock`: a blocked waiter sits inside a
 *   transaction, which pins one of the pooler's few server connections for as
 *   long as it waits. Two waiters on a pool of two would leave the holder's own
 *   migration nothing to run on. Only the holder keeps its transaction open, so
 *   the pooler needs two server connections: this one and one for `fn`.
 * - The connection is its own, not one from the auth pool, because `fn` runs the
 *   migrator and the seed on that pool while this transaction stays open; with a
 *   pool of one that would wait on itself. The transaction touches no table, so
 *   the migrator's DDL on other connections cannot deadlock against it.
 */
export async function withAuthBootLock<T>(
  authDb: AuthDb,
  fn: () => Promise<T>,
  opts: { client?: () => BootLockClient; timeoutMs?: number; retryMs?: number } = {},
): Promise<T> {
  if (authDb.dialect !== 'pg') return fn();
  const timeoutMs = opts.timeoutMs ?? BOOT_LOCK_TIMEOUT_MS;
  const retryMs = opts.retryMs ?? BOOT_LOCK_RETRY_MS;
  const client = opts.client ? opts.client() : await pgLockClient(authDb);
  await client.connect();
  let inTransaction = false;
  try {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      await client.query('BEGIN');
      inTransaction = true;
      const res = await client.query('SELECT pg_try_advisory_xact_lock($1) AS locked', [
        PG_BOOT_LOCK_KEY,
      ]);
      if (lockAcquired(res)) break;
      await client.query('ROLLBACK');
      inTransaction = false;
      if (Date.now() >= deadline) throw new AuthBootLockTimeoutError(timeoutMs);
      await new Promise((r) => setTimeout(r, retryMs + Math.floor(Math.random() * retryMs)));
    }
    const result = await fn();
    await client.query('COMMIT');
    inTransaction = false;
    return result;
  } finally {
    // A failed ROLLBACK must not hide fn's own error; closing the connection
    // below ends the transaction, and with it the lock, regardless.
    if (inTransaction) await client.query('ROLLBACK').catch(() => undefined);
    await client.end().catch(() => undefined);
  }
}

async function pgLockClient(authDb: AuthDb): Promise<BootLockClient> {
  if (!authDb.connectionString) throw new Error('the Postgres auth store has no connection string');
  const { Client } = await import('pg');
  return new Client({ connectionString: authDb.connectionString });
}
