import { DEFAULT_ORGANIZATION_ID, DEFAULT_TEAM_ID } from './tenant.js';

export const TENANT_ORGANIZATION_COLUMN = 'organization_id';
export const TENANT_TEAM_COLUMN = 'team_id';

/**
 * Both columns carry a constant default, which is what makes the upgrade cheap
 * and the rolling mix safe: SQLite and Postgres (11+) record a constant default
 * in the catalog instead of rewriting every row, and an older process whose
 * INSERTs name neither column still writes a row of the default tenant.
 */
const COLUMNS: ColumnSpec[] = [
  [TENANT_ORGANIZATION_COLUMN, `TEXT NOT NULL DEFAULT '${DEFAULT_ORGANIZATION_ID}'`],
  [TENANT_TEAM_COLUMN, `TEXT DEFAULT '${DEFAULT_TEAM_ID}'`],
];

/** A column name and its SQL type, as `ALTER TABLE ... ADD COLUMN` takes them. */
export type ColumnSpec = readonly [string, string];

/**
 * Who a row belongs to and who asked for it, on a hub with users. Nullable with
 * no default: a row an older process writes, or one from a hub without users,
 * has no owner.
 */
export const OWNER_COLUMNS: ColumnSpec[] = [
  ['owner_user_id', 'TEXT'],
  ['created_by_user_id', 'TEXT'],
  ['triggered_by_user_id', 'TEXT'],
];

const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;

export interface TenantColumnsOptions {
  /**
   * Also create `<table>_org` on `organization_id`. Default true. Pass false for
   * large tables nothing filters by organization yet: an index on a column
   * that holds one value costs a full scan and file space and serves no read.
   * Only the tenant columns are indexed.
   */
  index?: boolean;
  /** Other columns to add the same way ({@link OWNER_COLUMNS}). Default: the tenant columns. */
  columns?: readonly ColumnSpec[];
}

/** The part of `node:sqlite`'s DatabaseSync the helper drives. */
export interface SqliteTenantDb {
  exec(sql: string): void;
  prepare(sql: string): { all(): unknown[] };
}

function checkIdentifiers(tables: readonly string[]): void {
  for (const t of tables) {
    if (!IDENTIFIER.test(t)) throw new Error(`not a table name: ${t}`);
  }
}

function indexName(table: string): string {
  return `${table}_org`;
}

function sqliteSteps(
  db: SqliteTenantDb,
  table: string,
  index: boolean,
  columns: readonly ColumnSpec[],
): string[] {
  const present = new Set(
    (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((c) => c.name),
  );
  // A table this open did not create (an optional one) is left alone.
  if (present.size === 0) return [];
  const steps = columns
    .filter(([col]) => !present.has(col))
    .map(([col, type]) => `ALTER TABLE ${table} ADD COLUMN ${col} ${type}`);
  if (index) {
    const name = indexName(table);
    const has =
      db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = '${name}'`).all()
        .length > 0;
    if (!has) {
      steps.push(`CREATE INDEX IF NOT EXISTS ${name} ON ${table} (${TENANT_ORGANIZATION_COLUMN})`);
    }
  }
  return steps;
}

/**
 * Add `organization_id` and `team_id` to each existing table that lacks them,
 * plus the organization index unless `index: false`. Returns the tables it
 * changed; an upgraded database returns [] after a read of its catalog only.
 *
 * Safe with two processes opening one file at once (the hub and the relay
 * share it): the change runs under `BEGIN IMMEDIATE`, and the work is decided
 * again once the write lock is held, so the second process finds nothing left
 * to do. The caller sets `busy_timeout` so the loser waits instead of failing.
 */
export function ensureTenantColumns(
  db: SqliteTenantDb,
  tables: readonly string[],
  opts: TenantColumnsOptions = {},
): string[] {
  checkIdentifiers(tables);
  const columns = opts.columns ?? COLUMNS;
  const index = (opts.index ?? true) && columns === COLUMNS;
  if (tables.every((t) => sqliteSteps(db, t, index, columns).length === 0)) return [];
  const changed: string[] = [];
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const t of tables) {
      const steps = sqliteSteps(db, t, index, columns);
      for (const sql of steps) db.exec(sql);
      if (steps.length > 0) changed.push(t);
    }
    db.exec('COMMIT');
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // The failed statement may already have ended the transaction.
    }
    throw err;
  }
  return changed;
}

/** One connection (a pool client), since the change holds a transaction-scoped lock. */
export interface PgTenantClient {
  query(sql: string, params?: unknown[]): Promise<{ rows: unknown[] }>;
}

/** Serializes concurrent upgrades (several lambdas booting on one database). */
const PG_LOCK_KEY = 0x61676274;

async function pgSteps(
  client: PgTenantClient,
  tables: readonly string[],
  index: boolean,
  columnSpecs: readonly ColumnSpec[],
): Promise<Map<string, string[]>> {
  const existing = new Set(
    (
      await client.query(
        `SELECT table_name FROM information_schema.tables
         WHERE table_schema = current_schema() AND table_name = ANY($1)`,
        [[...tables]],
      )
    ).rows.map((r) => (r as { table_name: string }).table_name),
  );
  const columns = new Set(
    (
      await client.query(
        `SELECT table_name, column_name FROM information_schema.columns
         WHERE table_schema = current_schema() AND table_name = ANY($1) AND column_name = ANY($2)`,
        [[...tables], columnSpecs.map(([c]) => c)],
      )
    ).rows.map((r) => {
      const row = r as { table_name: string; column_name: string };
      return `${row.table_name}.${row.column_name}`;
    }),
  );
  const indexes = new Set(
    (
      await client.query(
        `SELECT indexname FROM pg_indexes WHERE schemaname = current_schema() AND indexname = ANY($1)`,
        [tables.map(indexName)],
      )
    ).rows.map((r) => (r as { indexname: string }).indexname),
  );
  const out = new Map<string, string[]>();
  for (const t of tables) {
    if (!existing.has(t)) continue;
    const steps = columnSpecs
      .filter(([col]) => !columns.has(`${t}.${col}`))
      .map(([col, type]) => `ALTER TABLE ${t} ADD COLUMN IF NOT EXISTS ${col} ${type}`);
    if (index && !indexes.has(indexName(t))) {
      steps.push(
        `CREATE INDEX IF NOT EXISTS ${indexName(t)} ON ${t} (${TENANT_ORGANIZATION_COLUMN})`,
      );
    }
    if (steps.length > 0) out.set(t, steps);
  }
  return out;
}

/**
 * {@link ensureTenantColumns} for Postgres. The catalog is read first, so an
 * upgraded database needs no lock and no table ownership (a hub may run as a
 * role that writes the tables without owning them). The change itself runs in
 * one transaction under an advisory lock.
 */
export async function ensureTenantColumnsPg(
  client: PgTenantClient,
  tables: readonly string[],
  opts: TenantColumnsOptions = {},
): Promise<string[]> {
  checkIdentifiers(tables);
  const columns = opts.columns ?? COLUMNS;
  const index = (opts.index ?? true) && columns === COLUMNS;
  if ((await pgSteps(client, tables, index, columns)).size === 0) return [];
  await client.query('BEGIN');
  try {
    await client.query('SELECT pg_advisory_xact_lock($1)', [PG_LOCK_KEY]);
    const todo = await pgSteps(client, tables, index, columns);
    for (const steps of todo.values()) {
      for (const sql of steps) await client.query(sql);
    }
    await client.query('COMMIT');
    return [...todo.keys()];
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  }
}
