// The perf repo on `node:sqlite`, in the hub's history database (its own
// connection and tables, as agent memory is): per-box minute buckets and work
// scores (docs/sandbox-benchmark-plan.md, Phase 2). Imported only by server.ts,
// dynamically.
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import type { PerfBucketData, PerfRepo } from './backend/perf';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS perf_buckets (
  box_id TEXT NOT NULL,
  minute INTEGER NOT NULL,
  data TEXT NOT NULL,
  PRIMARY KEY (box_id, minute)
);
CREATE INDEX IF NOT EXISTS perf_buckets_minute ON perf_buckets(minute);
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
  // Short: the writer runs on the relay's heartbeat path. A write that loses
  // the lock throws, and the next sample rewrites the whole open minute anyway.
  db.exec('PRAGMA busy_timeout = 250');
  db.exec(SCHEMA);
  const getBucket = db.prepare('SELECT data FROM perf_buckets WHERE box_id = ? AND minute = ?');
  const putBucket = db.prepare(
    `INSERT INTO perf_buckets (box_id, minute, data) VALUES (?, ?, ?)
     ON CONFLICT (box_id, minute) DO UPDATE SET data = excluded.data`,
  );
  const listBuckets = db.prepare(
    `SELECT minute, data FROM perf_buckets
     WHERE box_id = ? AND minute >= ? AND minute < ? ORDER BY minute`,
  );
  const putScore = db.prepare(
    'INSERT OR IGNORE INTO perf_scores (box_id, at, score, ms) VALUES (?, ?, ?, ?)',
  );
  const listScores = db.prepare(
    'SELECT at, score, ms FROM perf_scores WHERE box_id = ? ORDER BY at',
  );
  const putIo = db.prepare('INSERT OR IGNORE INTO perf_io (box_id, at, w, r) VALUES (?, ?, ?, ?)');
  const listIo = db.prepare('SELECT at, w, r FROM perf_io WHERE box_id = ? ORDER BY at');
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
    getBucket(boxId, minute) {
      const row = getBucket.get(boxId, minute) as Row | undefined;
      return row ? { boxId, minute, data: JSON.parse(String(row.data)) as PerfBucketData } : null;
    },
    putBucket(row) {
      putBucket.run(row.boxId, row.minute, JSON.stringify(row.data));
    },
    listBuckets(boxId, sinceMs, untilMs) {
      return (listBuckets.all(boxId, sinceMs, untilMs) as Row[]).map((r) => ({
        boxId,
        minute: Number(r.minute),
        data: JSON.parse(String(r.data)) as PerfBucketData,
      }));
    },
    putScore(row) {
      putScore.run(row.boxId, row.at, row.score, row.ms);
    },
    listScores(boxId) {
      return (listScores.all(boxId) as Row[]).map((r) => ({
        boxId,
        at: Number(r.at),
        score: Number(r.score),
        ms: Number(r.ms),
      }));
    },
    putIo(row) {
      putIo.run(row.boxId, row.at, row.w, row.r ?? null);
    },
    listIo(boxId) {
      return (listIo.all(boxId) as Row[]).map((r) => ({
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
