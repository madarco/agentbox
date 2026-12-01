// The perf repo on `node:sqlite`, in the hub's history database (its own
// connection and tables, as agent memory is): per-box minute buckets and work
// scores (docs/sandbox-benchmark-plan.md, Phase 2). Imported only by server.ts,
// dynamically.
import {
  DEFAULT_TENANT_SCOPE,
  ensureTenantColumns,
  organizationOf,
  type TenantFilter,
} from '@agentbox/core';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import {
  bucketView,
  type PerfBucketData,
  type PerfBucketRow,
  type PerfRepo,
} from '../app/(benchmarks)/lib/perf';
import { bucketFlags, flagBits, PERF_FLAG_THRESHOLDS, PERF_FLAGS } from './perf-flags';

/** What the stored bits were computed with: a change recomputes them. */
function flagsVersion(): string {
  return JSON.stringify([PERF_FLAGS, PERF_FLAG_THRESHOLDS]);
}

/** The minute's stall flags as bits, stored beside the bucket so a summary never re-reads it. */
function bitsOf(row: PerfBucketRow): number {
  return flagBits(bucketFlags(bucketView(row)));
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS perf_buckets (
  box_id TEXT NOT NULL,
  minute INTEGER NOT NULL,
  data TEXT NOT NULL,
  PRIMARY KEY (box_id, minute)
);
CREATE INDEX IF NOT EXISTS perf_buckets_minute ON perf_buckets(minute);
CREATE TABLE IF NOT EXISTS perf_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS perf_scores (
  box_id TEXT NOT NULL,
  at INTEGER NOT NULL,
  score REAL NOT NULL,
  ms REAL NOT NULL,
  PRIMARY KEY (box_id, at)
);
CREATE TABLE IF NOT EXISTS perf_io (
  box_id TEXT NOT NULL,
  at INTEGER NOT NULL,
  w REAL NOT NULL,
  r REAL,
  PRIMARY KEY (box_id, at)
);
`;

interface Db {
  exec(sql: string): void;
  prepare(sql: string): {
    run(...p: unknown[]): unknown;
    get(...p: unknown[]): unknown;
    all(...p: unknown[]): unknown[];
  };
}

type Row = Record<string, unknown>;

export async function openSqlitePerfRepo(path: string): Promise<PerfRepo> {
  const { DatabaseSync } = await import('node:sqlite');
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path) as unknown as Db;
  db.exec('PRAGMA journal_mode = WAL');
  // A long wait for the schema and the one-time upgrade only: a second process
  // opening the file at once must queue behind it rather than fail its open.
  db.exec('PRAGMA busy_timeout = 5000');
  db.exec(SCHEMA);
  ensureTenantColumns(db, ['perf_buckets', 'perf_meta', 'perf_scores', 'perf_io'], {
    index: false,
  });
  // The box list and the ranking read one organization's window of minutes.
  db.exec(
    'CREATE INDEX IF NOT EXISTS perf_buckets_org_minute ON perf_buckets(organization_id, minute)',
  );
  // Short: the writer runs on the relay's heartbeat path. A write that loses
  // the lock throws, and the next sample rewrites the whole open minute anyway.
  db.exec('PRAGMA busy_timeout = 250');
  const cols = (db.prepare('PRAGMA table_info(perf_buckets)').all() as Row[]).map((r) =>
    String(r.name),
  );
  if (!cols.includes('flags')) db.exec('ALTER TABLE perf_buckets ADD COLUMN flags INTEGER');
  // The bits bake in `PERF_FLAG_THRESHOLDS`: a hub with other thresholds (or
  // flags) than the ones the bits were written with recomputes them all.
  const version = flagsVersion();
  const stored = db.prepare("SELECT value FROM perf_meta WHERE key = 'flags'").get() as
    | Row
    | undefined;
  if (stored?.value !== version) {
    db.exec('UPDATE perf_buckets SET flags = NULL');
    // Hub-wide bookkeeping, filed under the default organization.
    db.prepare(
      `INSERT OR REPLACE INTO perf_meta (key, value, organization_id, team_id)
       VALUES ('flags', ?, ?, ?)`,
    ).run(version, DEFAULT_TENANT_SCOPE.organizationId, DEFAULT_TENANT_SCOPE.teamId);
  }
  const unflaggedBatch = db.prepare(
    `SELECT box_id, minute, data FROM perf_buckets
     WHERE flags IS NULL AND minute >= ? AND minute < ? LIMIT 2000`,
  );
  const setFlags = db.prepare('UPDATE perf_buckets SET flags = ? WHERE box_id = ? AND minute = ?');
  /**
   * Fill the bits of the window's buckets that have none: rows from before the
   * column, after a threshold change, or written by an older hub binary on the
   * same file. In batches, one transaction each; a row that does not parse
   * counts as unflagged rather than failing the store.
   */
  const backfill = (sinceMs: number, untilMs: number): void => {
    for (;;) {
      const rows = unflaggedBatch.all(sinceMs, untilMs) as Row[];
      if (rows.length === 0) return;
      db.exec('BEGIN');
      try {
        for (const r of rows) {
          let bits = 0;
          try {
            bits = bitsOf({
              boxId: String(r.box_id),
              minute: Number(r.minute),
              data: JSON.parse(String(r.data)) as PerfBucketData,
            });
          } catch {
            // A malformed row: no flags.
          }
          setFlags.run(bits, r.box_id, r.minute);
        }
        db.exec('COMMIT');
      } catch (e) {
        db.exec('ROLLBACK');
        throw e;
      }
    }
  };
  backfill(0, Number.MAX_SAFE_INTEGER);
  /**
   * One statement per filter: `organization_id = ?` for a request's
   * organization, no condition for the hub's own machinery. The condition goes
   * where `{org}` stands, so the planner sees a plain equality it can index.
   */
  const scoped = (sql: string) => {
    const one = db.prepare(sql.replaceAll('{org}', 'organization_id = ?'));
    const all = db.prepare(sql.replaceAll('{org}', '1 = 1'));
    return (filter: TenantFilter, ...p: unknown[]) => {
      const org = organizationOf(filter);
      return org === null ? { stmt: all, p } : { stmt: one, p: [...p, org] };
    };
  };
  const getBucket = scoped(
    'SELECT data FROM perf_buckets WHERE box_id = ? AND minute = ? AND {org}',
  );
  // The tenant columns are named: a conflict keeps the row's own organization,
  // never the default (box ids are unique across organizations).
  const putBucket = db.prepare(
    `INSERT INTO perf_buckets (box_id, minute, data, flags, organization_id, team_id)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT (box_id, minute) DO UPDATE SET data = excluded.data, flags = excluded.flags`,
  );
  const listBuckets = scoped(
    `SELECT minute, data FROM perf_buckets
     WHERE box_id = ? AND minute >= ? AND minute < ? AND {org} ORDER BY minute`,
  );
  // One statement: per box, the window's minute count and minutes per flag
  // bit (from the stored bits), joined to its newest bucket and newest score.
  const summaries = scoped(
    `WITH agg AS (
       SELECT box_id, COUNT(*) AS n, MAX(minute) AS last,
         SUM(COALESCE(flags, 0) != 0) AS stalled,
         ${PERF_FLAGS.map((_, i) => `SUM((COALESCE(flags, 0) & ${String(1 << i)}) != 0) AS b${String(i)}`).join(',\n         ')}
       FROM perf_buckets WHERE minute >= ? AND minute < ? AND {org} GROUP BY box_id)
     SELECT agg.*, b.data,
       sc.at AS score_at, sc.score AS score, sc.ms AS score_ms
     FROM agg
     JOIN perf_buckets b ON b.box_id = agg.box_id AND b.minute = agg.last
     LEFT JOIN perf_scores sc ON sc.box_id = agg.box_id
       AND sc.organization_id = b.organization_id
       AND sc.at = (SELECT MAX(at) FROM perf_scores
                    WHERE box_id = agg.box_id AND organization_id = b.organization_id)
     ORDER BY agg.last DESC`,
  );
  const putScore = db.prepare(
    `INSERT OR IGNORE INTO perf_scores (box_id, at, score, ms, organization_id, team_id)
     VALUES (?, ?, ?, ?, ?, ?)`,
  );
  const listScores = scoped(
    'SELECT at, score, ms FROM perf_scores WHERE box_id = ? AND {org} ORDER BY at',
  );
  const putIo = db.prepare(
    `INSERT OR IGNORE INTO perf_io (box_id, at, w, r, organization_id, team_id)
     VALUES (?, ?, ?, ?, ?, ?)`,
  );
  const listIo = scoped('SELECT at, w, r FROM perf_io WHERE box_id = ? AND {org} ORDER BY at');
  const pruneIo = db.prepare(
    'DELETE FROM perf_io WHERE box_id NOT IN (SELECT DISTINCT box_id FROM perf_buckets)',
  );
  const pruneBuckets = db.prepare('DELETE FROM perf_buckets WHERE minute < ?');
  // A score is the box's, not the minute's: a long-lived box keeps carrying the
  // one it measured at boot. It goes with the box's last bucket.
  const pruneScores = db.prepare(
    'DELETE FROM perf_scores WHERE box_id NOT IN (SELECT DISTINCT box_id FROM perf_buckets)',
  );
  const changes = db.prepare('SELECT changes() AS n');

  return {
    getBucket(boxId, minute, filter = DEFAULT_TENANT_SCOPE) {
      const q = getBucket(filter, boxId, minute);
      const row = q.stmt.get(...q.p) as Row | undefined;
      return row ? { boxId, minute, data: JSON.parse(String(row.data)) as PerfBucketData } : null;
    },
    putBucket(row, scope = DEFAULT_TENANT_SCOPE) {
      putBucket.run(
        row.boxId,
        row.minute,
        JSON.stringify(row.data),
        bitsOf(row),
        scope.organizationId,
        scope.teamId,
      );
    },
    listBuckets(boxId, sinceMs, untilMs, filter = DEFAULT_TENANT_SCOPE) {
      const q = listBuckets(filter, boxId, sinceMs, untilMs);
      return (q.stmt.all(...q.p) as Row[]).map((r) => ({
        boxId,
        minute: Number(r.minute),
        data: JSON.parse(String(r.data)) as PerfBucketData,
      }));
    },
    boxSummaries(sinceMs, untilMs, filter = DEFAULT_TENANT_SCOPE) {
      backfill(sinceMs, untilMs);
      const q = summaries(filter, sinceMs, untilMs);
      return (q.stmt.all(...q.p) as Row[]).map((r) => {
        const boxId = String(r.box_id);
        return {
          latest: {
            boxId,
            minute: Number(r.last),
            data: JSON.parse(String(r.data)) as PerfBucketData,
          },
          minutes: Number(r.n),
          stalled: Number(r.stalled),
          byBit: PERF_FLAGS.map((_, i) => Number(r[`b${String(i)}`])),
          ...(r.score_at !== null && r.score_at !== undefined
            ? {
                score: {
                  boxId,
                  at: Number(r.score_at),
                  score: Number(r.score),
                  ms: Number(r.score_ms),
                },
              }
            : {}),
        };
      });
    },
    putScore(row, scope = DEFAULT_TENANT_SCOPE) {
      putScore.run(row.boxId, row.at, row.score, row.ms, scope.organizationId, scope.teamId);
    },
    listScores(boxId, filter = DEFAULT_TENANT_SCOPE) {
      const q = listScores(filter, boxId);
      return (q.stmt.all(...q.p) as Row[]).map((r) => ({
        boxId,
        at: Number(r.at),
        score: Number(r.score),
        ms: Number(r.ms),
      }));
    },
    putIo(row, scope = DEFAULT_TENANT_SCOPE) {
      putIo.run(row.boxId, row.at, row.w, row.r ?? null, scope.organizationId, scope.teamId);
    },
    listIo(boxId, filter = DEFAULT_TENANT_SCOPE) {
      const q = listIo(filter, boxId);
      return (q.stmt.all(...q.p) as Row[]).map((r) => ({
        boxId,
        at: Number(r.at),
        w: Number(r.w),
        ...(r.r === null || r.r === undefined ? {} : { r: Number(r.r) }),
      }));
    },
    prune(beforeMs) {
      pruneBuckets.run(beforeMs);
      const n = Number((changes.get() as Row).n);
      pruneScores.run();
      pruneIo.run();
      return n;
    },
  };
}
