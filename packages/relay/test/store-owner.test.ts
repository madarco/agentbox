import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ALL_ORGANIZATIONS } from '@agentbox/core';
import { mergeRegistrationOrigin } from '../src/registration-origin.js';
import { SQLITE_SCHEMA_SQL } from '../src/store/schema.js';
import { SqliteStore } from '../src/store/sqlite-store.js';
import { makeBox } from './store-conformance-suite.js';

function loadSqlite(): typeof import('node:sqlite') {
  return createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
}

describe('box owners in the SQLite store', () => {
  let dir: string;
  let path: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'store-owner-'));
    path = join(dir, 'store.db');
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('adds the owner columns to a database from before owners, unowned', async () => {
    const { DatabaseSync } = loadSqlite();
    const db = new DatabaseSync(path);
    db.exec(SQLITE_SCHEMA_SQL);
    db.exec(
      `INSERT INTO boxes (box_id, token, origin_url, data, registered_at)
         VALUES ('old', 'tok', NULL, '{"boxId":"old","token":"tok","name":"old","registeredAt":"2026-01-01T00:00:00.000Z"}', '2026-01-01T00:00:00.000Z')`,
    );
    db.close();

    const store = new SqliteStore({ path });
    expect((await store.getBox('old'))?.ownerUserId).toBeUndefined();
    expect((await store.assignUnowned('u-first')).boxes).toBe(1);
    await store.close();

    const raw = new DatabaseSync(path);
    expect(raw.prepare(`SELECT owner_user_id, created_by_user_id FROM boxes`).all()).toEqual([
      { owner_user_id: 'u-first', created_by_user_id: null },
    ]);
    raw.close();
  });

  it('keeps the owner across a restart and a re-register that names none', async () => {
    let store = new SqliteStore({ path });
    await store.registerBox(makeBox('b1', 't1', { ownerUserId: 'u-a', createdByUserId: 'u-b' }));
    await store.close();

    store = new SqliteStore({ path });
    const existing = await store.getBox('b1', ALL_ORGANIZATIONS);
    expect(existing?.ownerUserId).toBe('u-a');
    // What a start or rehydrate sends: no owner. The handlers merge the stamp.
    await store.registerBox({
      ...makeBox('b1', 't1-new'),
      ...mergeRegistrationOrigin({}, existing),
    });
    const after = await store.getBox('b1');
    expect(after?.token).toBe('t1-new');
    expect(after?.ownerUserId).toBe('u-a');
    expect(after?.createdByUserId).toBe('u-b');
    await store.close();
  });
});

describe('mergeRegistrationOrigin and the owner', () => {
  it("takes the first registration's owner", () => {
    expect(
      mergeRegistrationOrigin({ ownerUserId: 'u-a', createdByUserId: 'u-b' }, undefined),
    ).toEqual({
      ownerUserId: 'u-a',
      createdByUserId: 'u-b',
    });
  });

  it('never lets a re-register change the owner', () => {
    expect(
      mergeRegistrationOrigin(
        { ownerUserId: 'u-x', createdByUserId: 'u-x' },
        { ownerUserId: 'u-a', createdByUserId: 'u-b' },
      ),
    ).toEqual({ ownerUserId: 'u-a', createdByUserId: 'u-b' });
  });

  it('lets a box stored without an owner take the first one named', () => {
    expect(mergeRegistrationOrigin({ ownerUserId: 'u-a' }, {})).toEqual({ ownerUserId: 'u-a' });
  });

  it('ignores a malformed owner', () => {
    expect(mergeRegistrationOrigin({ ownerUserId: 42, createdByUserId: '' }, undefined)).toEqual(
      {},
    );
  });
});
