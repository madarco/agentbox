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
 * The one table that is not better-auth's (`agentbox_auth_meta`) is literal SQL,
 * valid in both dialects.
 */
import type { BetterAuthOptions } from 'better-auth';
import { getMigrations } from 'better-auth/db/migration';
import type { Pool } from 'pg';
import type { AuthDb } from './index';

const AUTH_META_SQL =
  'CREATE TABLE IF NOT EXISTS agentbox_auth_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)';

/** Arbitrary but fixed: the key every hub process locks the auth bootstrap on. */
const PG_BOOT_LOCK_KEY = '6177843249181960568';

export async function migrateAuthSchema(options: BetterAuthOptions, authDb: AuthDb): Promise<void> {
  const { runMigrations } = await getMigrations({
    ...options,
    database: authDb.raw as BetterAuthOptions['database'],
  });
  await runMigrations();
  if (authDb.dialect === 'pg') await (authDb.raw as Pool).query(AUTH_META_SQL);
  else (authDb.raw as { exec(sql: string): void }).exec(AUTH_META_SQL);
}

/**
 * Run `fn` with every other hub process that boots against the same Postgres
 * kept out: two vercel deploys (or a deploy and the migrate script) would
 * otherwise race the migrator's `ALTER TABLE` and the seed's inserts. SQLite
 * needs no lock, as one hub process owns the file.
 */
export async function withAuthBootLock<T>(authDb: AuthDb, fn: () => Promise<T>): Promise<T> {
  if (authDb.dialect !== 'pg') return fn();
  const client = await (authDb.raw as Pool).connect();
  let broken: Error | undefined;
  try {
    await client.query('SELECT pg_advisory_lock($1)', [PG_BOOT_LOCK_KEY]);
    try {
      return await fn();
    } finally {
      // A failed unlock must not hide fn's own error, and the client (which may
      // still hold the session lock) must be destroyed rather than pooled.
      await client
        .query('SELECT pg_advisory_unlock($1)', [PG_BOOT_LOCK_KEY])
        .catch((e: unknown) => {
          broken = e instanceof Error ? e : new Error(String(e));
        });
    }
  } finally {
    client.release(broken);
  }
}
