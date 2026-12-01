// The lab benchmark journal and results on `node:sqlite`, in the hub's history
// database (own connection and tables, as perf does): docs/bench-lab-plan.md,
// Phase 1. Imported only by server.ts, dynamically.
import { ensureTenantColumns } from '@agentbox/core';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import type { LabCellRow, LabRepo, LabRunRow } from './backend/bench-lab';
import type { LabSendRepo, LabSendRow } from './backend/bench-lab-send';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS bench_lab_runs (
  id TEXT PRIMARY KEY,
  created_at INTEGER NOT NULL,
  state TEXT NOT NULL,
  data TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS bench_lab_runs_created ON bench_lab_runs(created_at);
CREATE TABLE IF NOT EXISTS bench_lab_cells (
  run_id TEXT NOT NULL,
  n INTEGER NOT NULL,
  box_name TEXT NOT NULL,
  box_id TEXT,
  job_id TEXT,
  destroyed_at INTEGER,
  state TEXT NOT NULL,
  data TEXT NOT NULL,
  PRIMARY KEY (run_id, n)
);
CREATE INDEX IF NOT EXISTS bench_lab_cells_live ON bench_lab_cells(destroyed_at);
CREATE TABLE IF NOT EXISTS bench_lab_sends (
  run_id TEXT PRIMARY KEY,
  state TEXT NOT NULL,
  data TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS bench_lab_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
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

function parse<T>(raw: unknown): T | null {
  try {
    return JSON.parse(String(raw)) as T;
  } catch {
    return null;
  }
}

export async function openSqliteLabRepo(path: string): Promise<LabRepo & LabSendRepo> {
  const { DatabaseSync } = await import('node:sqlite');
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path) as unknown as Db;
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA busy_timeout = 2000');
  db.exec(SCHEMA);
  ensureTenantColumns(
    db,
    ['bench_lab_runs', 'bench_lab_cells', 'bench_lab_sends', 'bench_lab_meta'],
    { index: false },
  );

  const putRun = db.prepare(
    'INSERT OR REPLACE INTO bench_lab_runs (id, created_at, state, data) VALUES (?, ?, ?, ?)',
  );
  const getRun = db.prepare('SELECT data FROM bench_lab_runs WHERE id = ?');
  const listRuns = db.prepare('SELECT data FROM bench_lab_runs ORDER BY created_at DESC LIMIT ?');
  const runningRuns = db.prepare("SELECT data FROM bench_lab_runs WHERE state = 'running'");
  const putCell = db.prepare(
    `INSERT OR REPLACE INTO bench_lab_cells
       (run_id, n, box_name, box_id, job_id, destroyed_at, state, data)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const listCells = db.prepare('SELECT data FROM bench_lab_cells WHERE run_id = ? ORDER BY n');
  const undestroyed = db.prepare(
    "SELECT data FROM bench_lab_cells WHERE destroyed_at IS NULL OR state = 'leaked' ORDER BY run_id, n",
  );
  const refs = db.prepare('SELECT box_name, box_id, job_id FROM bench_lab_cells');
  const oldRuns = db.prepare('SELECT id FROM bench_lab_runs WHERE created_at < ?');
  const delCells = db.prepare(
    "DELETE FROM bench_lab_cells WHERE run_id = ? AND destroyed_at IS NOT NULL AND state <> 'leaked'",
  );
  const leftCells = db.prepare('SELECT count(*) AS n FROM bench_lab_cells WHERE run_id = ?');
  const delRun = db.prepare('DELETE FROM bench_lab_runs WHERE id = ?');
  const countByRun = db.prepare(
    'SELECT run_id, state, count(*) AS n FROM bench_lab_cells WHERE run_id IN (SELECT value FROM json_each(?)) GROUP BY run_id, state',
  );
  const boxesBetween = db.prepare(
    "SELECT DISTINCT box_id FROM bench_lab_cells WHERE box_id IS NOT NULL AND json_extract(data, '$.startedAt') >= ? AND json_extract(data, '$.startedAt') < ?",
  );
  const getSend = db.prepare('SELECT data FROM bench_lab_sends WHERE run_id = ?');
  const putSend = db.prepare(
    'INSERT OR REPLACE INTO bench_lab_sends (run_id, state, data) VALUES (?, ?, ?)',
  );
  const pendingSends = db.prepare("SELECT data FROM bench_lab_sends WHERE state = 'pending'");
  const sendStates = db.prepare(
    'SELECT run_id, state FROM bench_lab_sends WHERE run_id IN (SELECT value FROM json_each(?))',
  );
  const delSend = db.prepare('DELETE FROM bench_lab_sends WHERE run_id = ?');
  const getMeta = db.prepare('SELECT value FROM bench_lab_meta WHERE key = ?');
  const putMeta = db.prepare('INSERT OR REPLACE INTO bench_lab_meta (key, value) VALUES (?, ?)');
  const delMeta = db.prepare('DELETE FROM bench_lab_meta WHERE key = ?');

  const rows = <T>(stmt: { all(...p: unknown[]): unknown[] }, ...p: unknown[]): T[] =>
    (stmt.all(...p) as Row[]).map((r) => parse<T>(r.data)).filter((v): v is T => v !== null);

  return {
    putRun(run: LabRunRow) {
      putRun.run(run.id, run.createdAt, run.state, JSON.stringify(run));
    },
    getRun(id) {
      const r = getRun.get(id) as Row | undefined;
      return r ? parse<LabRunRow>(r.data) : null;
    },
    listRuns(limit) {
      return rows<LabRunRow>(listRuns, limit);
    },
    putCell(cell: LabCellRow) {
      putCell.run(
        cell.runId,
        cell.n,
        cell.boxName,
        cell.boxId ?? null,
        cell.jobId ?? null,
        cell.destroyedAt ?? null,
        cell.state,
        JSON.stringify(cell),
      );
    },
    listCells(runId) {
      return rows<LabCellRow>(listCells, runId);
    },
    runningRuns() {
      return rows<LabRunRow>(runningRuns);
    },
    undestroyedCells() {
      return rows<LabCellRow>(undestroyed);
    },
    labRefs() {
      const out = {
        boxIds: new Set<string>(),
        jobIds: new Set<string>(),
        names: new Set<string>(),
      };
      for (const r of refs.all() as Row[]) {
        out.names.add(String(r.box_name));
        if (r.box_id) out.boxIds.add(String(r.box_id));
        if (r.job_id) out.jobIds.add(String(r.job_id));
      }
      return out;
    },
    countCells(runIds) {
      const out = new Map<string, Map<string, number>>();
      if (runIds.length === 0) return out;
      for (const r of countByRun.all(JSON.stringify(runIds)) as Row[]) {
        const id = String(r.run_id);
        const m = out.get(id) ?? new Map<string, number>();
        m.set(String(r.state), Number(r.n));
        out.set(id, m);
      }
      return out;
    },
    boxesBetween(sinceMs, untilMs) {
      return (boxesBetween.all(sinceMs, untilMs) as Row[]).map((r) => String(r.box_id));
    },
    getSend(runId) {
      const r = getSend.get(runId) as Row | undefined;
      return r ? parse<LabSendRow>(r.data) : null;
    },
    putSend(row) {
      putSend.run(row.runId, row.state, JSON.stringify(row));
    },
    pendingSends() {
      return rows<LabSendRow>(pendingSends);
    },
    sendStates(runIds) {
      const out = new Map<string, LabSendRow['state']>();
      if (runIds.length === 0) return out;
      for (const r of sendStates.all(JSON.stringify(runIds)) as Row[]) {
        out.set(String(r.run_id), String(r.state) as LabSendRow['state']);
      }
      return out;
    },
    getMeta(key) {
      const r = getMeta.get(key) as Row | undefined;
      return r ? String(r.value) : null;
    },
    setMeta(key, value) {
      if (value === null) delMeta.run(key);
      else putMeta.run(key, value);
    },
    prune(beforeMs) {
      let n = 0;
      for (const r of oldRuns.all(beforeMs) as Row[]) {
        const id = String(r.id);
        delCells.run(id);
        // A run with a cell still not destroyed stays: its journal is what the
        // sweep needs to find the box.
        const left = (leftCells.get(id) as Row | undefined)?.n;
        if (Number(left ?? 0) > 0) continue;
        delRun.run(id);
        delSend.run(id);
        n++;
      }
      return n;
    },
  };
}
