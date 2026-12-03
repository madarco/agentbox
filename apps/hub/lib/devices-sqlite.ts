// The devices table on `node:sqlite`, in its own file next to `auth.db` and
// `store.db`. Its own file rather than a table in `store.db`: that database
// already has an owner (the relay's store), and a second `DatabaseSync` handle on
// it would contend without a busy timeout.
//
// Imported only by server.ts (dynamically, password profile), never by a Next
// route — those reach the service through `globalThis.__AGENTBOX_HUB_DEVICES`.
import { ensureTenantColumns } from '@agentbox/core';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import type { DeviceRecord, DeviceRepo } from '../app/(devices)/lib/devices';

interface Row {
  id: string;
  label: string;
  created_at: number;
  last_seen_at: number | null;
  revoked_at: number | null;
  user_id: string | null;
  owner_unconfirmed: number | null;
  organization_id: string;
  team_id: string | null;
}

const toRecord = (r: Row): DeviceRecord => ({
  id: r.id,
  label: r.label,
  createdAt: Number(r.created_at),
  lastSeenAt: r.last_seen_at === null ? null : Number(r.last_seen_at),
  revokedAt: r.revoked_at === null ? null : Number(r.revoked_at),
  userId: r.user_id,
  ownerUnconfirmed: Boolean(r.owner_unconfirmed),
  organizationId: r.organization_id,
  teamId: r.team_id,
});

const COLS =
  'id, label, created_at, last_seen_at, revoked_at, user_id, owner_unconfirmed, organization_id, team_id';

/** Marks the one-time "devices without an owner go to the first owner" pass as done. */
export const OWNER_BACKFILL_MARKER = 'devices-owner-backfill-v1';

export async function openSqliteDeviceRepo(path: string): Promise<DeviceRepo> {
  const { DatabaseSync } = await import('node:sqlite');
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA busy_timeout = 5000');
  db.exec(`CREATE TABLE IF NOT EXISTS devices (
    id TEXT PRIMARY KEY,
    label TEXT NOT NULL,
    token_hash TEXT UNIQUE,
    created_at INTEGER NOT NULL,
    last_seen_at INTEGER,
    revoked_at INTEGER,
    user_id TEXT
  )`);
  ensureTenantColumns(db, ['devices'], { index: false });
  const cols = (db.prepare('PRAGMA table_info(devices)').all() as { name: string }[]).map(
    (c) => c.name,
  );
  if (!cols.includes('owner_unconfirmed')) {
    db.exec('ALTER TABLE devices ADD COLUMN owner_unconfirmed INTEGER NOT NULL DEFAULT 0');
  }
  db.exec('CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)');

  const getStmt = db.prepare(`SELECT ${COLS} FROM devices WHERE id = ?`);
  const listStmt = db.prepare(`SELECT ${COLS} FROM devices ORDER BY created_at`);
  const byHashStmt = db.prepare(`SELECT ${COLS} FROM devices WHERE token_hash = ?`);
  const upsertStmt = db.prepare(
    `INSERT INTO devices (id, label, token_hash, created_at, user_id, organization_id, team_id)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET label = excluded.label, token_hash = excluded.token_hash,
       revoked_at = NULL, user_id = excluded.user_id, owner_unconfirmed = 0,
       organization_id = excluded.organization_id, team_id = excluded.team_id`,
  );
  const confirmStmt = db.prepare('UPDATE devices SET owner_unconfirmed = 0 WHERE id = ?');
  const markerStmt = db.prepare('SELECT value FROM meta WHERE key = ?');
  const setMarkerStmt = db.prepare('INSERT OR IGNORE INTO meta (key, value) VALUES (?, ?)');
  const backfillStmt = db.prepare(
    'UPDATE devices SET user_id = ?, owner_unconfirmed = ? WHERE user_id IS NULL AND organization_id = ?',
  );
  const ownerlessStmt = db.prepare('SELECT COUNT(*) AS n FROM devices WHERE user_id IS NULL');
  const labelStmt = db.prepare('UPDATE devices SET label = ? WHERE id = ?');
  const revokeStmt = db.prepare(
    'UPDATE devices SET revoked_at = ?, token_hash = NULL WHERE id = ? AND revoked_at IS NULL',
  );
  const touchStmt = db.prepare('UPDATE devices SET last_seen_at = ? WHERE id = ?');

  const get = (id: string): DeviceRecord | null => {
    const r = getStmt.get(id) as Row | undefined;
    return r ? toRecord(r) : null;
  };

  return {
    get,
    list: () => (listStmt.all() as unknown as Row[]).map(toRecord),
    findByTokenHash: (hash) => {
      const r = byHashStmt.get(hash) as Row | undefined;
      return r ? toRecord(r) : null;
    },
    enroll: ({ id, label, tokenHash, now, tenant, userId }) => {
      upsertStmt.run(id, label, tokenHash, now, userId, tenant.organizationId, tenant.teamId);
      return get(id)!;
    },
    setLabel: (id, label) => Number(labelStmt.run(label, id).changes) > 0,
    revoke: (id, now) => {
      if (Number(revokeStmt.run(now, id).changes) > 0) return 'revoked';
      return get(id) ? 'already' : 'missing';
    },
    touch: (id, now) => {
      touchStmt.run(now, id);
    },
    confirmOwner: (id) => Number(confirmStmt.run(id).changes) > 0,
    backfillOwners: (owners) => {
      db.exec('BEGIN IMMEDIATE');
      try {
        if (markerStmt.get(OWNER_BACKFILL_MARKER)) {
          db.exec('COMMIT');
          return null;
        }
        let n = 0;
        for (const [organizationId, o] of owners) {
          n += Number(backfillStmt.run(o.userId, o.unconfirmed ? 1 : 0, organizationId).changes);
        }
        const left = Number((ownerlessStmt.get() as { n: number }).n);
        if (left === 0) setMarkerStmt.run(OWNER_BACKFILL_MARKER, new Date().toISOString());
        db.exec('COMMIT');
        return n;
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
    },
  };
}
