// The perf-turns repo on `node:sqlite`: reads and prunes the per-turn
// throughput and API-error rows the history repo writes into the hub's history
// database (docs/sandbox-benchmark-plan.md, Phase 3). Own connection, as the
// Phase 2 perf repo has. Imported only by server.ts, dynamically.
import {
  DEFAULT_TENANT_SCOPE,
  ensureTenantColumns,
  organizationOf,
  type TenantFilter,
} from '@agentbox/core';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import type {
  PerfErrorCount,
  PerfTurnFilter,
  PerfTurnRow,
  PerfTurnsRepo,
} from '../app/(benchmarks)/lib/perf-turns';
import { PERF_TURNS_SCHEMA } from './perf-turns-schema';

interface Db {
  exec(sql: string): void;
  prepare(sql: string): {
    run(...p: unknown[]): { changes?: number | bigint };
    all(...p: unknown[]): unknown[];
  };
}

type Row = Record<string, unknown>;

const s = (v: unknown): string | null => (v === null || v === undefined ? null : String(v));

/**
 * The filter as a WHERE clause on a table with `agent, model, provider,
 * location, box_id`. The organization comes first, the order of the
 * `(organization_id, time)` index it is meant to use.
 */
function where(f: PerfTurnFilter, timeCol: string): { sql: string; params: unknown[] } {
  const org = organizationOf(f.tenant ?? DEFAULT_TENANT_SCOPE);
  const parts = [`${timeCol} >= ?`, `${timeCol} < ?`];
  const params: unknown[] = [f.sinceMs, f.untilMs];
  if (org !== null) {
    parts.unshift('organization_id = ?');
    params.unshift(org);
  }
  for (const [col, v] of [
    ['agent', f.agent],
    ['model', f.model],
    ['provider', f.provider],
    ['location', f.location],
    ['box_id', f.boxId],
  ] as const) {
    if (v !== undefined) {
      parts.push(`${col} = ?`);
      params.push(v);
    }
  }
  return { sql: parts.join(' AND '), params };
}

const TURN_COLS =
  'box_id, agent, model, provider, size, location, output_tokens, start_ms, end_ms, ttft_ms';

function toTurn(r: Row): PerfTurnRow {
  return {
    boxId: s(r.box_id),
    agent: String(r.agent),
    model: s(r.model),
    provider: s(r.provider),
    size: s(r.size),
    location: s(r.location),
    outputTokens: Number(r.output_tokens),
    startMs: Number(r.start_ms),
    endMs: Number(r.end_ms),
    ttftMs: r.ttft_ms === null || r.ttft_ms === undefined ? null : Number(r.ttft_ms),
  };
}

export async function openSqlitePerfTurnsRepo(path: string): Promise<PerfTurnsRepo> {
  const { DatabaseSync } = await import('node:sqlite');
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path) as unknown as Db;
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA busy_timeout = 2000');
  db.exec(PERF_TURNS_SCHEMA);
  ensureTenantColumns(db, ['perf_turns', 'perf_api_errors'], { index: false });
  // The windowed reads are one organization's: these serve them.
  db.exec(
    `CREATE INDEX IF NOT EXISTS perf_turns_org_start ON perf_turns(organization_id, start_ms);
     CREATE INDEX IF NOT EXISTS perf_api_errors_org_ts ON perf_api_errors(organization_id, ts_ms);`,
  );
  /** `{org}` becomes the organization's equality, or nothing for every organization. */
  const scoped = (sql: string) => {
    const one = db.prepare(sql.replaceAll('{org}', 'AND organization_id = $org'));
    const all = db.prepare(sql.replaceAll('{org}', ''));
    return (filter: TenantFilter, ...p: unknown[]): Row[] => {
      const org = organizationOf(filter);
      return (org === null ? all.all(...p) : one.all({ org }, ...p)) as Row[];
    };
  };
  const spans = scoped(
    `SELECT start_ms, end_ms FROM perf_turns
     WHERE box_id = ? AND end_ms > ? AND start_ms < ? {org} ORDER BY start_ms`,
  );
  const pruneTurns = db.prepare('DELETE FROM perf_turns WHERE start_ms < ?');
  const pruneErrors = db.prepare('DELETE FROM perf_api_errors WHERE ts_ms < ?');
  const recent = scoped(
    `SELECT * FROM (SELECT ${TURN_COLS} FROM perf_turns
       WHERE box_id = ? AND start_ms >= ? AND start_ms < ? {org}
       ORDER BY start_ms DESC LIMIT ?)
     ORDER BY start_ms`,
  );
  return {
    recentBoxTurns(boxId, sinceMs, untilMs, limit, filter = DEFAULT_TENANT_SCOPE) {
      return recent(filter, boxId, sinceMs, untilMs, limit).map(toTurn);
    },
    listTurns(f) {
      const w = where(f, 'start_ms');
      return (
        db
          .prepare(`SELECT ${TURN_COLS} FROM perf_turns WHERE ${w.sql} ORDER BY start_ms`)
          .all(...w.params) as Row[]
      ).map(toTurn);
    },
    boxSpans(boxId, sinceMs, untilMs, filter = DEFAULT_TENANT_SCOPE) {
      return spans(filter, boxId, sinceMs, untilMs).map((r) => [
        Number(r.start_ms),
        Number(r.end_ms),
      ]);
    },
    countErrors(f) {
      const w = where(f, 'ts_ms');
      return (
        db
          .prepare(
            `SELECT agent, model, provider, location, category, fatal, COUNT(*) AS n
             FROM perf_api_errors WHERE ${w.sql}
             GROUP BY agent, model, provider, location, category, fatal`,
          )
          .all(...w.params) as Row[]
      ).map(
        (r): PerfErrorCount => ({
          agent: String(r.agent),
          model: s(r.model),
          provider: s(r.provider),
          location: s(r.location),
          category: String(r.category),
          fatal: Number(r.fatal) === 1,
          count: Number(r.n),
        }),
      );
    },
    modelCounts(f) {
      const w = where(f, 'start_ms');
      const we = where(f, 'ts_ms');
      return (
        db
          .prepare(
            // A model with only API errors in the window (every turn failed) is
            // listed too, with 0 turns: that is when its error rate matters most.
            `SELECT model, SUM(t) AS n FROM (
               SELECT model, 1 AS t FROM perf_turns WHERE ${w.sql} AND model IS NOT NULL
               UNION ALL
               SELECT model, 0 AS t FROM perf_api_errors WHERE ${we.sql} AND model IS NOT NULL)
             GROUP BY model ORDER BY n DESC, model`,
          )
          .all(...w.params, ...we.params) as Row[]
      ).map((r) => ({ model: String(r.model), turns: Number(r.n) }));
    },
    listErrors(f) {
      const w = where(f, 'ts_ms');
      return (
        db
          .prepare(
            `SELECT agent, model, provider, location, category, fatal, ts_ms
             FROM perf_api_errors WHERE ${w.sql} ORDER BY ts_ms`,
          )
          .all(...w.params) as Row[]
      ).map((r) => ({
        agent: String(r.agent),
        model: s(r.model),
        provider: s(r.provider),
        location: s(r.location),
        category: String(r.category),
        fatal: Number(r.fatal) === 1,
        tsMs: Number(r.ts_ms),
      }));
    },
    prune(beforeMs) {
      const a = Number(pruneTurns.run(beforeMs).changes ?? 0);
      const b = Number(pruneErrors.run(beforeMs).changes ?? 0);
      return a + b;
    },
  };
}
