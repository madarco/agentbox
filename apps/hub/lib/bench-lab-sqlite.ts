// The lab benchmark journal and results on `node:sqlite`, in the hub's history
// database (own connection and tables, as perf does): docs/bench-lab-plan.md,
// Phase 1. Imported only by server.ts, dynamically.
import {
  DEFAULT_TENANT_SCOPE,
  ensureTenantColumns,
  organizationOf,
  type TenantFilter,
} from '@agentbox/core';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import type { LabCellRow, LabRepo, LabRunRow } from '../app/(benchmarks)/lib/bench-lab';
import type { LabSendRepo, LabSendRow } from '../app/(benchmarks)/lib/bench-lab-send';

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
  // The listing and the ranking's lab split read one organization's rows.
  db.exec(
    `CREATE INDEX IF NOT EXISTS bench_lab_runs_org_created ON bench_lab_runs(organization_id, created_at);
     CREATE INDEX IF NOT EXISTS bench_lab_cells_org ON bench_lab_cells(organization_id);`,
  );
  /** `{org}` becomes the organization's equality, or a no-op for every organization. */
  const scoped = (sql: string) => {
    const one = db.prepare(sql.replaceAll('{org}', 'organization_id = $org'));
    const all = db.prepare(sql.replaceAll('{org}', '1 = 1'));
    return (filter: TenantFilter, ...p: unknown[]): Row[] => {
      const org = organizationOf(filter);
      return (org === null ? all.all(...p) : one.all({ org }, ...p)) as Row[];
    };
  };

  // Only a new run takes `scope`: the lab's own updates (by run id, from its
  // runner and recovery) keep the run's organization and team.
  const putRun = db.prepare(
    `INSERT INTO bench_lab_runs (id, created_at, state, data, organization_id, team_id)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT (id) DO UPDATE SET
       created_at = excluded.created_at, state = excluded.state, data = excluded.data`,
  );
  const getRun = scoped('SELECT data FROM bench_lab_runs WHERE id = ? AND {org}');
  const listRuns = scoped(
    'SELECT data FROM bench_lab_runs WHERE {org} ORDER BY created_at DESC LIMIT ?',
  );
  // A run's cells and send are its organization's and team's.
  const runTenant = `COALESCE((SELECT organization_id FROM bench_lab_runs WHERE id = $run), '${DEFAULT_TENANT_SCOPE.organizationId}'),
       COALESCE((SELECT team_id FROM bench_lab_runs WHERE id = $run), '${String(DEFAULT_TENANT_SCOPE.teamId)}')`;
  const runningRuns = db.prepare("SELECT data FROM bench_lab_runs WHERE state = 'running'");
  const putCell = db.prepare(
    `INSERT OR REPLACE INTO bench_lab_cells
       (run_id, n, box_name, box_id, job_id, destroyed_at, state, data, organization_id, team_id)
     VALUES ($run, ?, ?, ?, ?, ?, ?, ?, ${runTenant})`,
  );
  const listCells = db.prepare('SELECT data FROM bench_lab_cells WHERE run_id = ? ORDER BY n');
  const undestroyed = db.prepare(
    "SELECT data FROM bench_lab_cells WHERE destroyed_at IS NULL OR state = 'leaked' ORDER BY run_id, n",
  );
  const refs = scoped('SELECT box_name, box_id, job_id FROM bench_lab_cells WHERE {org}');
  const oldRuns = db.prepare('SELECT id FROM bench_lab_runs WHERE created_at < ?');
  const delCells = db.prepare(
    "DELETE FROM bench_lab_cells WHERE run_id = ? AND destroyed_at IS NOT NULL AND state <> 'leaked'",
  );
  const leftCells = db.prepare('SELECT count(*) AS n FROM bench_lab_cells WHERE run_id = ?');
  const delRun = db.prepare('DELETE FROM bench_lab_runs WHERE id = ?');
  const countByRun = db.prepare(
    'SELECT run_id, state, count(*) AS n FROM bench_lab_cells WHERE run_id IN (SELECT value FROM json_each(?)) GROUP BY run_id, state',
  );
  const boxesBetween = scoped(
    "SELECT DISTINCT box_id FROM bench_lab_cells WHERE {org} AND box_id IS NOT NULL AND json_extract(data, '$.startedAt') >= ? AND json_extract(data, '$.startedAt') < ?",
  );
  const getSend = db.prepare('SELECT data FROM bench_lab_sends WHERE run_id = ?');
  const putSend = db.prepare(
    `INSERT OR REPLACE INTO bench_lab_sends (run_id, state, data, organization_id, team_id)
     VALUES ($run, ?, ?, ${runTenant})`,
  );
  const pendingSends = db.prepare("SELECT data FROM bench_lab_sends WHERE state = 'pending'");
  const sendStates = db.prepare(
    'SELECT run_id, state FROM bench_lab_sends WHERE run_id IN (SELECT value FROM json_each(?))',
  );
  const delSend = db.prepare('DELETE FROM bench_lab_sends WHERE run_id = ?');
  const getMeta = db.prepare('SELECT value FROM bench_lab_meta WHERE key = ?');
  // The schedule's bookkeeping is the hub's, filed under the default organization.
  const putMeta = db.prepare(
    'INSERT OR REPLACE INTO bench_lab_meta (key, value, organization_id, team_id) VALUES (?, ?, ?, ?)',
  );
  const delMeta = db.prepare('DELETE FROM bench_lab_meta WHERE key = ?');

  const parsed = <T>(list: Row[]): T[] =>
    list.map((r) => parse<T>(r.data)).filter((v): v is T => v !== null);
  const rows = <T>(stmt: { all(...p: unknown[]): unknown[] }, ...p: unknown[]): T[] =>
    parsed<T>(stmt.all(...p) as Row[]);

  return {
    putRun(run: LabRunRow, scope = DEFAULT_TENANT_SCOPE) {
      putRun.run(
        run.id,
        run.createdAt,
        run.state,
        JSON.stringify(run),
        scope.organizationId,
        scope.teamId,
      );
    },
    getRun(id, filter = DEFAULT_TENANT_SCOPE) {
      const r = getRun(filter, id)[0];
      return r ? parse<LabRunRow>(r.data) : null;
    },
    listRuns(limit, filter = DEFAULT_TENANT_SCOPE) {
      return parsed<LabRunRow>(listRuns(filter, limit));
    },
    putCell(cell: LabCellRow) {
      putCell.run(
        { run: cell.runId },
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
    labRefs(filter = DEFAULT_TENANT_SCOPE) {
      const out = {
        boxIds: new Set<string>(),
        jobIds: new Set<string>(),
        names: new Set<string>(),
      };
      for (const r of refs(filter)) {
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
    boxesBetween(sinceMs, untilMs, filter = DEFAULT_TENANT_SCOPE) {
      return boxesBetween(filter, sinceMs, untilMs).map((r) => String(r.box_id));
    },
    getSend(runId) {
      const r = getSend.get(runId) as Row | undefined;
      return r ? parse<LabSendRow>(r.data) : null;
    },
    putSend(row) {
      putSend.run({ run: row.runId }, row.state, JSON.stringify(row));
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
      else {
        putMeta.run(key, value, DEFAULT_TENANT_SCOPE.organizationId, DEFAULT_TENANT_SCOPE.teamId);
      }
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
