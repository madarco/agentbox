import { createRequire } from 'node:module';
import { getTableColumns, getTableName } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';

// The Drizzle schema in lib/db/schema/auth.ts only types queries; better-auth's
// migrator creates the tables. This fails when the two drift: a plugin upgrade
// that adds a column, or a typo in a column name Drizzle would happily query.

process.env.AGENTBOX_HUB_PROFILE = 'hetzner';
process.env.BETTER_AUTH_SECRET = 'test-secret-for-the-schema-0123456789';
delete process.env.AGENTBOX_HUB_ADMIN_EMAIL;

const { AUTH_DB_PATH } = await import('../lib/auth-config');
const { ensureAuthReady } = await import('../lib/auth');
const {
  pgAuthAttempts,
  pgAuthMeta,
  pgAuthSchema,
  sqliteAuthAttempts,
  sqliteAuthMeta,
  sqliteAuthSchema,
} = await import('../lib/db/schema/auth');

describe('auth schema', () => {
  it('matches, column for column, what the migrator created', async () => {
    await ensureAuthReady();
    const { DatabaseSync } = createRequire(import.meta.url)(
      'node:sqlite',
    ) as typeof import('node:sqlite');
    const raw = new DatabaseSync(AUTH_DB_PATH);
    const tables = [...Object.values(sqliteAuthSchema), sqliteAuthMeta, sqliteAuthAttempts];
    for (const table of tables) {
      const live = (
        raw.prepare(`pragma table_info("${getTableName(table)}")`).all() as {
          name: string;
        }[]
      )
        .map((c) => c.name)
        .sort();
      const declared = Object.values(getTableColumns(table))
        .map((c) => c.name)
        .sort();
      expect({ table: getTableName(table), columns: declared }).toEqual({
        table: getTableName(table),
        columns: live,
      });
    }
    raw.close();
  });

  it('declares the same tables and columns in both dialects', () => {
    const shape = (s: Record<string, Parameters<typeof getTableColumns>[0]>) =>
      Object.fromEntries(
        Object.entries(s).map(([k, t]) => [
          k,
          [getTableName(t), Object.values(getTableColumns(t)).map((c) => c.name)],
        ]),
      );
    expect(shape({ ...pgAuthSchema, meta: pgAuthMeta, attempts: pgAuthAttempts })).toEqual(
      shape({ ...sqliteAuthSchema, meta: sqliteAuthMeta, attempts: sqliteAuthAttempts }),
    );
  });
});
