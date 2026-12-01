/**
 * The auth database handle, one per process, in either dialect:
 *   - hetzner / localhost-with-auth: `node:sqlite` at `~/.agentbox/hub/auth.db`,
 *     behind drizzle's `sqlite-proxy` driver (drizzle ships no `node:sqlite`
 *     driver, and `better-sqlite3` would be a native module). Same approach as
 *     `@agentbox/relay`'s SqliteStore.
 *   - vercel: a `pg` Pool behind drizzle's `node-postgres` driver.
 *
 * `raw` is the driver itself: better-auth's migrator (`getMigrations`) needs it,
 * since it only creates tables through its own Kysely dialect detection.
 *
 * No `server-only` import, for the same reason as `lib/auth.ts`: `server.ts` and
 * `scripts/auth-migrate.ts` load this under plain node/tsx.
 */
import { mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname } from 'node:path';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import type { Pool } from 'pg';
import { AUTH_DB_PATH, hubProfile } from '../auth-config';
import {
  pgAuthAttempts,
  pgAuthMeta,
  pgAuthSchema,
  sqliteAuthAttempts,
  sqliteAuthMeta,
  sqliteAuthSchema,
} from './schema/auth';

/** The subset of `node:sqlite`'s DatabaseSync this module drives. */
interface SqliteDatabase {
  exec(sql: string): void;
  prepare(sql: string): {
    run(...params: unknown[]): unknown;
    all(...params: unknown[]): unknown[];
    setReturnArrays?: (enabled: boolean) => void;
  };
  close(): void;
}

export type AuthDialect = 'sqlite' | 'pg';

/**
 * Both dialects behind one type. Drizzle types every query to its dialect, but
 * the builder calls the hub makes on these tables (select/insert/update with
 * `onConflictDoNothing`) are spelled the same in both, and the SQL is produced
 * by the runtime `db` and table objects, which do match. So callers write each
 * query once against the Postgres types, and the SQLite pair is cast to them.
 * The column keys and the JS values (`Date`, `boolean`) are the same in both
 * schemas, which is what makes the cast hold.
 */
export interface AuthDb {
  dialect: AuthDialect;
  db: NodePgDatabase;
  t: typeof pgAuthSchema;
  /** The hub's own bookkeeping table (`agentbox_auth_meta`). */
  meta: typeof pgAuthMeta;
  /** Failed-attempt budgets (`agentbox_auth_attempts`, see `lib/attempt-budget.ts`). */
  attempts: typeof pgAuthAttempts;
  /** The schema keyed by better-auth model name, for its Drizzle adapter. */
  schema: typeof pgAuthSchema | typeof sqliteAuthSchema;
  raw: unknown;
  /** Postgres only: for the bootstrap lock's own connection (`./auth-ddl.ts`). */
  connectionString?: string;
}

/**
 * Load `node:sqlite` without any bundler seeing the specifier: it is absent from
 * `module.builtinModules`, so vite-node (vitest) would strip `node:` and look for
 * a package named `sqlite`.
 */
function loadNodeSqlite(): typeof import('node:sqlite') {
  const require = createRequire(import.meta.url);
  return require('node:sqlite') as typeof import('node:sqlite');
}

/**
 * The raw drivers, shared through globalThis: `next dev` re-evaluates modules on
 * every reload, and the hub process runs two module graphs (the esbuild-bundled
 * `server.ts` and Next's own bundle). Each would otherwise open its own SQLite
 * handle or pg Pool. Only the driver is shared: each graph wraps it in its own
 * drizzle, since the two graphs carry different copies of drizzle-orm.
 */
const g = globalThis as typeof globalThis & {
  __agentboxAuthDrivers?: Map<string, SqliteDatabase | Pool>;
};

function sharedDriver<T extends SqliteDatabase | Pool>(key: string, open: () => T): T {
  g.__agentboxAuthDrivers ??= new Map();
  let driver = g.__agentboxAuthDrivers.get(key) as T | undefined;
  if (!driver) {
    driver = open();
    g.__agentboxAuthDrivers.set(key, driver);
  }
  return driver;
}

async function openSqlite(path: string): Promise<AuthDb> {
  const { drizzle } = await import('drizzle-orm/sqlite-proxy');
  const raw = sharedDriver(`sqlite:${path}`, () => {
    const { DatabaseSync } = loadNodeSqlite();
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    const db = new DatabaseSync(path) as unknown as SqliteDatabase;
    // busy_timeout turns a write that meets another process's lock (the migrate
    // script against a running hub) into a short wait instead of SQLITE_BUSY.
    db.exec('PRAGMA busy_timeout = 5000;');
    return db;
  });
  const db = drizzle(async (sql, params, method) => {
    const stmt = raw.prepare(sql);
    if (method === 'run') {
      // better-auth's adapter reads `changes` to count a delete or update; without
      // it every write reports 0 rows and, e.g., team member counts never drop.
      const { changes } = stmt.run(...params) as { changes?: number | bigint };
      return { rows: [], changes: Number(changes ?? 0) };
    }
    // drizzle maps result columns positionally, so rows must be arrays.
    let rows: unknown[][];
    if (typeof stmt.setReturnArrays === 'function') {
      stmt.setReturnArrays(true);
      rows = stmt.all(...params) as unknown[][];
    } else {
      rows = (stmt.all(...params) as Record<string, unknown>[]).map((r) => Object.values(r));
    }
    return method === 'get' ? { rows: rows[0] ?? [] } : { rows };
  });
  return {
    dialect: 'sqlite',
    db: db as unknown as NodePgDatabase,
    t: sqliteAuthSchema as unknown as typeof pgAuthSchema,
    meta: sqliteAuthMeta as unknown as typeof pgAuthMeta,
    attempts: sqliteAuthAttempts as unknown as typeof pgAuthAttempts,
    schema: sqliteAuthSchema,
    raw,
  };
}

async function openPostgres(connectionString: string): Promise<AuthDb> {
  const { Pool: PgPool } = await import('pg');
  const { drizzle } = await import('drizzle-orm/node-postgres');
  const raw = sharedDriver(`pg:${connectionString}`, () => {
    const pool: Pool = new PgPool({ connectionString });
    // An idle client the server dropped emits `error`; with no listener that is an
    // uncaught exception. The pool already discarded the client, so just log it.
    pool.on('error', (e) => {
      process.stderr.write(`agentbox-hub: auth db pool: ${e.message}\n`);
    });
    return pool;
  });
  return {
    dialect: 'pg',
    db: drizzle(raw),
    t: pgAuthSchema,
    meta: pgAuthMeta,
    attempts: pgAuthAttempts,
    schema: pgAuthSchema,
    raw,
    connectionString,
  };
}

/**
 * Open the auth database for the active profile. vercel needs `POSTGRES_URL`;
 * everything else uses SQLite at {@link AUTH_DB_PATH}.
 */
export function openAuthDb(): Promise<AuthDb> {
  if (hubProfile() === 'vercel') {
    const connectionString = process.env.POSTGRES_URL;
    if (!connectionString)
      return Promise.reject(new Error('POSTGRES_URL is required for the vercel hub auth store'));
    return openPostgres(connectionString);
  }
  return openSqlite(AUTH_DB_PATH);
}

let authDbPromise: Promise<AuthDb> | undefined;

export function getAuthDb(): Promise<AuthDb> {
  authDbPromise ??= openAuthDb();
  return authDbPromise;
}
