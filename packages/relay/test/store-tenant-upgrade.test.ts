import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Pool } from 'pg';
import {
  ALL_ORGANIZATIONS,
  DEFAULT_ORGANIZATION_ID,
  DEFAULT_TEAM_ID,
  ensureTenantColumns,
  ensureTenantColumnsPg,
} from '@agentbox/core';
import { PostgresStore } from '../src/store/postgres-store.js';
import { PG_SCHEMA_SQL, SQLITE_SCHEMA_SQL, STORE_TENANT_TABLES } from '../src/store/schema.js';
import { SqliteStore } from '../src/store/sqlite-store.js';
import { SqliteActivityStore } from '../src/activity/store.js';

/**
 * A database written by a relay from before the tenant columns: the DDL in
 * schema.ts is unchanged (the columns are added after it), so it IS the old
 * schema. The INSERTs below name the columns an older process names.
 */
const OLD_ROWS = [
  `INSERT INTO boxes (box_id, token, origin_url, data, registered_at)
     VALUES ('old-box', 'old-tok', NULL, '{"boxId":"old-box","token":"old-tok","name":"old","registeredAt":"2026-01-01T00:00:00.000Z"}', '2026-01-01T00:00:00.000Z')`,
  `INSERT INTO box_status (box_id, name, project_index, status, updated_at)
     VALUES ('old-box', 'old', NULL, '{"ts":"2026-01-01T00:00:00.000Z"}', '2026-01-01T00:00:00.000Z')`,
  `INSERT INTO events (box_id, type, ts, payload, received_at)
     VALUES ('old-box', 'hello', NULL, NULL, '2026-01-01T00:00:00.000Z')`,
  `INSERT INTO prompts (id, box_id, ev, method, params, status, created_at)
     VALUES ('old-p', 'old-box', '{"id":"old-p","message":"m"}', 'git.push', NULL, 'pending', '2026-01-01T00:00:00.000Z')`,
  `INSERT INTO create_jobs (id, status, request, created_at)
     VALUES ('old-j', 'queued', '{"repoUrl":"https://x/y.git","provider":"e2b"}', '2026-01-01T00:00:00.000Z')`,
];

function loadSqlite(): typeof import('node:sqlite') {
  return createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
}

async function expectOldRowsVisible(
  store: SqliteStore | PostgresStore,
  box = 'old-box',
): Promise<void> {
  expect((await store.getBox(box))?.name).toBe('old');
  expect((await store.authenticateBox('old-tok'))?.boxId).toBe(box);
  expect(await store.getStatus(box)).toBeDefined();
  expect((await store.listEvents(0, box)).map((e) => e.type)).toContain('hello');
  expect((await store.listPendingPrompts(box)).map((p) => p.id)).toEqual(['old-p']);
  expect((await store.getCreateJob('old-j'))?.status).toBe('queued');
}

describe('SqliteStore upgrade of a pre-tenant database', () => {
  let dir: string;
  let path: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'store-upgrade-'));
    path = join(dir, 'store.db');
    const { DatabaseSync } = loadSqlite();
    const db = new DatabaseSync(path);
    db.exec(SQLITE_SCHEMA_SQL);
    for (const sql of OLD_ROWS) db.exec(sql);
    db.close();
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('backfills every old row into the default organization and team', async () => {
    const store = new SqliteStore({ path });
    await store.migrate();
    await expectOldRowsVisible(store);
    await store.close();

    const { DatabaseSync } = loadSqlite();
    const db = new DatabaseSync(path);
    for (const t of STORE_TENANT_TABLES) {
      const rows = db.prepare(`SELECT organization_id, team_id FROM ${t}`).all();
      expect(rows.length).toBeGreaterThan(0);
      for (const r of rows) {
        expect(r).toEqual({ organization_id: DEFAULT_ORGANIZATION_ID, team_id: DEFAULT_TEAM_ID });
      }
    }
    db.close();
  });

  it('a second boot changes nothing', async () => {
    await new SqliteStore({ path }).migrate();
    const { DatabaseSync } = loadSqlite();
    const db = new DatabaseSync(path);
    db.exec('PRAGMA busy_timeout = 5000');
    const version = db.prepare('PRAGMA schema_version').get();
    expect(ensureTenantColumns(db, STORE_TENANT_TABLES)).toEqual([]);
    expect(db.prepare('PRAGMA schema_version').get()).toEqual(version);
    db.close();
  });

  it('an older process still writes the upgraded file, into the default organization', async () => {
    const store = new SqliteStore({ path });
    await store.migrate();
    // The older process: its own connection, its own INSERTs naming no tenant column.
    const { DatabaseSync } = loadSqlite();
    const old = new DatabaseSync(path);
    old.exec(SQLITE_SCHEMA_SQL);
    for (const sql of OLD_ROWS) old.exec(sql.replace(/old-(box|tok|p|j)/g, 'older-$1'));
    // Its reads name their columns too, and still see what the new code wrote.
    await store.registerBox({
      boxId: 'new-box',
      token: 'new-tok',
      name: 'new',
      registeredAt: new Date().toISOString(),
    });
    expect(old.prepare("SELECT box_id FROM boxes WHERE box_id = 'new-box'").all()).toHaveLength(1);
    old.close();

    expect((await store.getBox('older-box'))?.name).toBe('old');
    expect((await store.getCreateJob('older-j'))?.status).toBe('queued');
    expect(await store.countBoxes(ALL_ORGANIZATIONS)).toBe(3);
    await store.close();
  });
});

describe('SqliteActivityStore upgrade of a pre-tenant database', () => {
  it('keeps old rows in the default organization and accepts an older writer', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'activity-upgrade-'));
    const path = join(dir, 'activity.db');
    try {
      const first = new SqliteActivityStore(path);
      await first.append([
        { id: 'a1', type: 'box.created', at: '2026-01-01T00:00:00.000Z', source: 'live' },
      ]);
      await first.close();
      // Strip the columns back off, as a database from before this change.
      const { DatabaseSync } = loadSqlite();
      const db = new DatabaseSync(path);
      db.exec(
        'DROP INDEX IF EXISTS activity_events_org; DROP INDEX IF EXISTS activity_meta_org; DROP INDEX IF EXISTS activity_events_org_at',
      );
      for (const t of ['activity_events', 'activity_meta']) {
        db.exec(`ALTER TABLE ${t} DROP COLUMN organization_id`);
        db.exec(`ALTER TABLE ${t} DROP COLUMN team_id`);
      }
      db.close();

      const store = new SqliteActivityStore(path);
      expect((await store.list()).map((e) => e.id)).toEqual(['a1']);
      const older = new DatabaseSync(path);
      older
        .prepare(
          "INSERT INTO activity_events (id, type, at, source) VALUES ('a2', 'box.created', ?, 'live')",
        )
        .run(Date.parse('2026-01-02T00:00:00.000Z'));
      older.close();
      expect((await store.list()).map((e) => e.id)).toEqual(['a1', 'a2']);
      expect(await store.list({}, { organizationId: 'org_other', teamId: null })).toEqual([]);
      // The upgrade also built the index the organization's time-window reads use.
      const reader = new DatabaseSync(path);
      const plan = reader
        .prepare(
          "EXPLAIN QUERY PLAN SELECT * FROM activity_events WHERE organization_id = 'org_default' AND at >= 0 ORDER BY at LIMIT 10",
        )
        .all() as Array<{ detail: string }>;
      reader.close();
      expect(plan.map((p) => p.detail).join(' ')).toMatch(/activity_events_org_at/);
      await store.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

/** Gated like postgres-store.test.ts: set AGENTBOX_TEST_DATABASE_URL to run. */
const url = process.env.AGENTBOX_TEST_DATABASE_URL ?? '';

describe.runIf(url)('PostgresStore upgrade of a pre-tenant database', () => {
  let admin: Pool;
  let dbUrl: string;
  const dbName = `tenant_upgrade_${String(process.pid)}`;

  beforeEach(async () => {
    const { Pool } = await import('pg');
    admin = new Pool({ connectionString: url });
    await admin.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await admin.query(`CREATE DATABASE ${dbName}`);
    const u = new URL(url);
    u.pathname = `/${dbName}`;
    dbUrl = u.toString();
    const old = new Pool({ connectionString: dbUrl });
    await old.query(PG_SCHEMA_SQL);
    for (const sql of OLD_ROWS) await old.query(sql);
    await old.end();
  });

  afterEach(async () => {
    await admin.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await admin.end();
  });

  it('several processes boot at once; old rows land in the default organization', async () => {
    const stores = [0, 1, 2, 3].map(() => new PostgresStore({ connectionString: dbUrl }));
    await Promise.all(stores.map((s) => s.migrate()));
    const store = stores[0]!;
    await expectOldRowsVisible(store);

    const { Pool } = await import('pg');
    const pool = new Pool({ connectionString: dbUrl });
    const client = await pool.connect();
    try {
      // A second boot: the catalog read finds nothing to do.
      expect(await ensureTenantColumnsPg(client, STORE_TENANT_TABLES)).toEqual([]);
      // An older process writes without naming the columns.
      for (const sql of OLD_ROWS) {
        await client.query(sql.replace(/old-(box|tok|p|j)/g, 'older-$1'));
      }
      const r = await client.query(
        "SELECT organization_id, team_id FROM boxes WHERE box_id = 'older-box'",
      );
      expect(r.rows).toEqual([
        { organization_id: DEFAULT_ORGANIZATION_ID, team_id: DEFAULT_TEAM_ID },
      ]);
    } finally {
      client.release();
      await pool.end();
    }
    expect((await store.getBox('older-box'))?.name).toBe('old');
    await Promise.all(stores.map((s) => s.close()));
  });
});
