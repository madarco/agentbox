// The ledger's two dialects: sqlite (`~/.agentbox/hub/activity.db`, the laptop
// and the control box) and postgres (a hub with POSTGRES_URL). One column list
// and one row mapping serve both, so they cannot drift. Plain SQL rather than
// drizzle: one table, three statements, and the backfill wants a hand-built
// multi-row insert either way.
import { mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { STATE_DIR } from '@agentbox/config';
import type { Pool } from 'pg';
import {
  DEFAULT_TENANT_SCOPE,
  ensureTenantColumns,
  ensureTenantColumnsPg,
  isLifecycleErrorCategory,
  isLifecycleStep,
  organizationOf,
  type SqliteTenantDb,
  type StepTiming,
  type TenantFilter,
  type TenantScope,
} from '@agentbox/core';
import { withPgClient } from '../store/pg-client.js';
import {
  ACTIVITY_OPS,
  ACTIVITY_QUERY_MAX,
  isActivityType,
  type ActivityOp,
  type ActivityEvent,
  type ActivityQuery,
  type ActivityStore,
} from './types.js';

/** Its own file, as history.db is: store.db is the relay's, and in memory on a laptop. */
export const DEFAULT_ACTIVITY_DB_PATH = join(STATE_DIR, 'hub', 'activity.db');

const COLUMNS = [
  'id',
  'type',
  'at',
  'actor',
  'box_id',
  'box_name',
  'provider',
  'agent',
  'account',
  'repo_url',
  'project_key',
  'workspace_id',
  'manager_id',
  'job_id',
  'branch',
  'commits',
  'files_changed',
  'additions',
  'deletions',
  'host_only',
  'pr_repo',
  'pr_number',
  'pr_url',
  'source',
  'size',
  'location',
  'landed_location',
  'duration_ms',
  'error_category',
  'op',
  'steps',
  'actor_user_id',
  'from_user_id',
  'to_user_id',
] as const;

/**
 * Columns added after the first release of the table (benchmark Phase 1), with
 * their type. `migrate()` adds whichever an existing database lacks.
 */
const ADDED_COLUMNS: ReadonlyArray<readonly [string, 'TEXT' | 'INTEGER']> = [
  ['size', 'TEXT'],
  ['location', 'TEXT'],
  ['landed_location', 'TEXT'],
  ['duration_ms', 'INTEGER'],
  ['error_category', 'TEXT'],
  ['op', 'TEXT'],
  ['steps', 'TEXT'],
  ['actor_user_id', 'TEXT'],
  ['from_user_id', 'TEXT'],
  ['to_user_id', 'TEXT'],
];

const TENANT_TABLES = ['activity_events', 'activity_meta'] as const;

/** What `list` reads by: one organization's rows in a time window. */
const ORG_AT_INDEX =
  'CREATE INDEX IF NOT EXISTS activity_events_org_at ON activity_events(organization_id, at)';

/** The insert's column list: the event's columns, then its tenant. */
const INSERT_COLUMNS = [...COLUMNS, 'organization_id', 'team_id'] as const;

function insertRow(ev: ActivityEvent, scope: TenantScope): Cell[] {
  return [...toRow(ev), scope.organizationId, scope.teamId];
}

function schemaSql(dialect: 'sqlite' | 'postgres'): string {
  const ms = dialect === 'postgres' ? 'BIGINT' : 'INTEGER';
  return `
CREATE TABLE IF NOT EXISTS activity_events (
  id TEXT PRIMARY KEY,
  type TEXT NOT NULL,
  at ${ms} NOT NULL,
  actor TEXT,
  box_id TEXT, box_name TEXT, provider TEXT, agent TEXT, account TEXT,
  repo_url TEXT, project_key TEXT, workspace_id TEXT, manager_id TEXT, job_id TEXT,
  branch TEXT,
  commits INTEGER, files_changed INTEGER, additions INTEGER, deletions INTEGER,
  host_only INTEGER,
  pr_repo TEXT, pr_number INTEGER, pr_url TEXT,
  source TEXT NOT NULL,
  size TEXT, location TEXT, landed_location TEXT,
  duration_ms ${ms}, error_category TEXT, op TEXT, steps TEXT,
  actor_user_id TEXT,
  from_user_id TEXT, to_user_id TEXT
);
CREATE INDEX IF NOT EXISTS activity_events_at ON activity_events(at);
CREATE INDEX IF NOT EXISTS activity_events_box ON activity_events(box_id, at);
CREATE INDEX IF NOT EXISTS activity_events_type ON activity_events(type, at);
CREATE INDEX IF NOT EXISTS activity_events_branch ON activity_events(project_key, branch, at);
CREATE TABLE IF NOT EXISTS activity_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);`;
}

type Cell = string | number | null;

function toRow(ev: ActivityEvent): Cell[] {
  const v = <T>(x: T | undefined): T | null => (x === undefined ? null : x);
  return [
    ev.id,
    ev.type,
    Date.parse(ev.at),
    v(ev.actor),
    v(ev.boxId),
    v(ev.boxName),
    v(ev.provider),
    v(ev.agent),
    v(ev.account),
    v(ev.repoUrl),
    v(ev.projectKey),
    v(ev.workspaceId),
    v(ev.managerId),
    v(ev.jobId),
    v(ev.branch),
    v(ev.commits),
    v(ev.filesChanged),
    v(ev.additions),
    v(ev.deletions),
    ev.hostOnly === undefined ? null : ev.hostOnly ? 1 : 0,
    v(ev.pr?.repo),
    v(ev.pr?.number),
    v(ev.pr?.url),
    ev.source,
    v(ev.size),
    v(ev.location),
    v(ev.landedLocation),
    v(ev.durationMs),
    v(ev.errorCategory),
    v(ev.op),
    ev.steps && ev.steps.length > 0 ? JSON.stringify(ev.steps) : null,
    v(ev.actorUserId),
    v(ev.fromUserId),
    v(ev.toUserId),
  ];
}

/** A stored `steps` cell, keeping only well-formed entries of the known vocabulary. */
function stepsOf(cell: unknown): StepTiming[] | undefined {
  if (typeof cell !== 'string' || cell === '') return undefined;
  try {
    const parsed = JSON.parse(cell) as unknown;
    if (!Array.isArray(parsed)) return undefined;
    const out = parsed.filter(
      (s): s is StepTiming =>
        typeof s === 'object' &&
        s !== null &&
        typeof (s as StepTiming).step === 'string' &&
        isLifecycleStep((s as StepTiming).step) &&
        typeof (s as StepTiming).ms === 'number' &&
        typeof (s as StepTiming).ok === 'boolean',
    );
    return out.length > 0 ? out : undefined;
  } catch {
    return undefined;
  }
}

function fromRow(r: Record<string, unknown>): ActivityEvent | null {
  const type = String(r.type);
  if (!isActivityType(type)) return null;
  const str = (k: string): string | undefined =>
    r[k] === null || r[k] === undefined ? undefined : String(r[k]);
  // pg answers BIGINT as a string.
  const num = (k: string): number | undefined =>
    r[k] === null || r[k] === undefined ? undefined : Number(r[k]);
  const out: ActivityEvent = {
    id: String(r.id),
    type,
    at: new Date(Number(r.at)).toISOString(),
    source: r.source === 'backfill' ? 'backfill' : 'live',
  };
  const set = <K extends keyof ActivityEvent>(k: K, val: ActivityEvent[K] | undefined): void => {
    if (val !== undefined) out[k] = val;
  };
  set('actor', str('actor') as ActivityEvent['actor']);
  set('actorUserId', str('actor_user_id'));
  set('fromUserId', str('from_user_id'));
  set('toUserId', str('to_user_id'));
  set('boxId', str('box_id'));
  set('boxName', str('box_name'));
  set('provider', str('provider'));
  set('agent', str('agent'));
  set('account', str('account'));
  set('repoUrl', str('repo_url'));
  set('projectKey', str('project_key'));
  set('workspaceId', str('workspace_id'));
  set('managerId', str('manager_id'));
  set('jobId', str('job_id'));
  set('branch', str('branch'));
  set('commits', num('commits'));
  set('filesChanged', num('files_changed'));
  set('additions', num('additions'));
  set('deletions', num('deletions'));
  const hostOnly = num('host_only');
  if (hostOnly !== undefined) out.hostOnly = hostOnly === 1;
  set('size', str('size'));
  set('location', str('location'));
  set('landedLocation', str('landed_location'));
  set('durationMs', num('duration_ms'));
  const category = str('error_category');
  if (category && isLifecycleErrorCategory(category)) out.errorCategory = category;
  const op = str('op');
  if (op && (ACTIVITY_OPS as readonly string[]).includes(op)) out.op = op as ActivityOp;
  set('steps', stepsOf(r.steps));
  const prRepo = str('pr_repo');
  const prNumber = num('pr_number');
  if (prRepo && prNumber !== undefined) {
    const url = str('pr_url');
    out.pr = { repo: prRepo, number: prNumber, ...(url ? { url } : {}) };
  }
  return out;
}

/** The WHERE clause and its params, with the dialect's placeholder. */
function whereOf(
  q: ActivityQuery,
  ph: (i: number) => string,
  filter: TenantFilter,
): { sql: string; params: Cell[] } {
  const parts: string[] = [];
  const params: Cell[] = [];
  const add = (clause: (p: string) => string, value: Cell): void => {
    params.push(value);
    parts.push(clause(ph(params.length)));
  };
  const org = organizationOf(filter);
  if (org !== null) add((p) => `organization_id = ${p}`, org);
  if (q.sinceMs !== undefined) add((p) => `at >= ${p}`, q.sinceMs);
  if (q.untilMs !== undefined) add((p) => `at < ${p}`, q.untilMs);
  if (q.boxId) add((p) => `box_id = ${p}`, q.boxId);
  if (q.types?.length) {
    const marks = q.types.map((t) => {
      params.push(t);
      return ph(params.length);
    });
    parts.push(`type IN (${marks.join(', ')})`);
  }
  return { sql: parts.length ? `WHERE ${parts.join(' AND ')}` : '', params };
}

function limitOf(q: ActivityQuery): number {
  const n = q.limit ?? 1000;
  return Math.max(1, Math.min(ACTIVITY_QUERY_MAX, Math.floor(n)));
}

function orderOf(q: ActivityQuery): string {
  return q.order === 'desc' ? 'ORDER BY at DESC, id DESC' : 'ORDER BY at ASC, id ASC';
}

/** Rows as events, oldest first whichever end of the window the query took. */
function rowsOf(rows: Record<string, unknown>[], q: ActivityQuery): ActivityEvent[] {
  const events = rows.map(fromRow).filter((e): e is ActivityEvent => e !== null);
  return q.order === 'desc' ? events.reverse() : events;
}

const WORK_TYPES = "('box.created', 'box.ready', 'git.push')";
const CLOSED_TYPES = "('pr.merged', 'pr.closed')";

/**
 * `openBranches`: each branch's newest work row, unless a merge or close came
 * at or after it. A tie on `at` can return two rows for one branch; the caller
 * keeps the first.
 */
function openBranchesSql(ph: (i: number) => string, scoped: boolean): string {
  // One organization's branches: its work rows, closed only by its own merges.
  const org = (alias: string): string => (scoped ? `AND ${alias}organization_id = ${ph(3)}` : '');
  return `SELECT e.* FROM activity_events e
    JOIN (SELECT project_key, branch, MAX(at) AS last_work FROM activity_events
          WHERE type IN ${WORK_TYPES} AND at >= ${ph(1)}
            AND project_key IS NOT NULL AND branch IS NOT NULL ${org('')}
          GROUP BY project_key, branch) w
      ON e.project_key = w.project_key AND e.branch = w.branch AND e.at = w.last_work
    WHERE e.type IN ${WORK_TYPES} ${org('e.')}
      AND NOT EXISTS (SELECT 1 FROM activity_events c
        WHERE c.project_key = e.project_key AND c.branch = e.branch
          AND c.type IN ${CLOSED_TYPES} AND c.at >= w.last_work ${org('c.')})
    ORDER BY e.at DESC, e.id DESC LIMIT ${ph(2)}`;
}

function openBranchesParams(sinceMs: number, limit: number, filter: TenantFilter): Cell[] {
  const org = organizationOf(filter);
  return org === null ? [sinceMs, limit] : [sinceMs, limit, org];
}

function firstPerBranch(rows: Record<string, unknown>[]): ActivityEvent[] {
  const seen = new Set<string>();
  const out: ActivityEvent[] = [];
  for (const ev of rows.map(fromRow)) {
    if (!ev) continue;
    const k = `${ev.projectKey ?? ''}\n${ev.branch ?? ''}`;
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(ev);
  }
  return out;
}

const CREATED_AT = 'created_at';

// ── sqlite ──

interface SqliteDatabase {
  exec(sql: string): void;
  prepare(sql: string): {
    run(...params: Cell[]): { changes: number | bigint };
    all(...params: Cell[]): unknown[];
    get(...params: Cell[]): unknown;
  };
  close(): void;
}

/** Same reason as the relay's SqliteStore: vite strips `node:` off a prefix-only builtin. */
function loadNodeSqlite(): typeof import('node:sqlite') {
  const require = createRequire(import.meta.url);
  return require('node:sqlite') as typeof import('node:sqlite');
}

export class SqliteActivityStore implements ActivityStore {
  readonly kind = 'sqlite' as const;
  private db: SqliteDatabase | null = null;

  constructor(private readonly path: string = DEFAULT_ACTIVITY_DB_PATH) {}

  private open(): SqliteDatabase {
    if (this.db) return this.db;
    const { DatabaseSync } = loadNodeSqlite();
    if (this.path !== ':memory:') mkdirSync(dirname(this.path), { recursive: true });
    const db = new DatabaseSync(this.path) as unknown as SqliteDatabase;
    // The hub and a queue worker process both write this file.
    db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;');
    db.exec(schemaSql('sqlite'));
    const present = new Set(
      (db.prepare('PRAGMA table_info(activity_events)').all() as { name: string }[]).map(
        (c) => c.name,
      ),
    );
    for (const [col, type] of ADDED_COLUMNS) {
      if (present.has(col)) continue;
      try {
        db.exec(`ALTER TABLE activity_events ADD COLUMN ${col} ${type}`);
      } catch (err) {
        // The hub and a queue worker can open the file at once; the loser of
        // that race finds the column already added.
        if (!/duplicate column/i.test(err instanceof Error ? err.message : String(err))) throw err;
      }
    }
    // Not the helper's plain `organization_id` index: every read filters the
    // organization and a time window, so the index leads with both.
    ensureTenantColumns(db as unknown as SqliteTenantDb, TENANT_TABLES, { index: false });
    db.exec(ORG_AT_INDEX);
    db.prepare('INSERT OR IGNORE INTO activity_meta (key, value) VALUES (?, ?)').run(
      CREATED_AT,
      String(Date.now()),
    );
    this.db = db;
    return db;
  }

  migrate(): Promise<void> {
    this.open();
    return Promise.resolve();
  }

  append(
    events: readonly ActivityEvent[],
    scope: TenantScope = DEFAULT_TENANT_SCOPE,
  ): Promise<number> {
    if (events.length === 0) return Promise.resolve(0);
    const db = this.open();
    const stmt = db.prepare(
      `INSERT OR IGNORE INTO activity_events (${INSERT_COLUMNS.join(', ')}) VALUES (${INSERT_COLUMNS.map(() => '?').join(', ')})`,
    );
    let inserted = 0;
    db.exec('BEGIN');
    try {
      for (const ev of events) inserted += Number(stmt.run(...insertRow(ev, scope)).changes);
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
    return Promise.resolve(inserted);
  }

  list(
    query: ActivityQuery = {},
    filter: TenantFilter = DEFAULT_TENANT_SCOPE,
  ): Promise<ActivityEvent[]> {
    const db = this.open();
    const { sql, params } = whereOf(query, () => '?', filter);
    const rows = db
      .prepare(`SELECT * FROM activity_events ${sql} ${orderOf(query)} LIMIT ?`)
      .all(...params, limitOf(query)) as Record<string, unknown>[];
    return Promise.resolve(rowsOf(rows, query));
  }

  has(ids: readonly string[]): Promise<Set<string>> {
    const db = this.open();
    const out = new Set<string>();
    for (let i = 0; i < ids.length; i += 500) {
      const chunk = ids.slice(i, i + 500);
      const rows = db
        .prepare(`SELECT id FROM activity_events WHERE id IN (${chunk.map(() => '?').join(', ')})`)
        .all(...chunk) as { id: string }[];
      for (const r of rows) out.add(r.id);
    }
    return Promise.resolve(out);
  }

  openBranches(
    sinceMs: number,
    limit: number,
    filter: TenantFilter = DEFAULT_TENANT_SCOPE,
  ): Promise<ActivityEvent[]> {
    const params = openBranchesParams(sinceMs, limit, filter);
    const rows = this.open()
      .prepare(openBranchesSql((i) => `?${String(i)}`, params.length > 2))
      .all(...params) as Record<string, unknown>[];
    return Promise.resolve(firstPerBranch(rows));
  }

  organizations(): Promise<string[]> {
    const rows = this.open()
      .prepare('SELECT DISTINCT organization_id AS org FROM activity_events')
      .all() as Array<{ org: string }>;
    return Promise.resolve(rows.map((r) => r.org));
  }

  getMeta(key: string): Promise<string | undefined> {
    const row = this.open().prepare('SELECT value FROM activity_meta WHERE key = ?').get(key) as
      | { value: string }
      | undefined;
    return Promise.resolve(row?.value);
  }

  setMeta(key: string, value: string): Promise<void> {
    this.open()
      .prepare(
        'INSERT INTO activity_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
      )
      .run(key, value);
    return Promise.resolve();
  }

  close(): Promise<void> {
    this.db?.close();
    this.db = null;
    return Promise.resolve();
  }
}

// ── postgres ──

/** Rows per INSERT: 33 columns, well under pg's 65 535-parameter cap. */
const PG_INSERT_CHUNK = 500;

export class PostgresActivityStore implements ActivityStore {
  readonly kind = 'postgres' as const;
  private poolPromise: Promise<Pool> | null = null;
  private migrated: Promise<void> | null = null;

  constructor(private readonly opts: { connectionString?: string; pool?: Pool }) {}

  private pool(): Promise<Pool> {
    if (this.opts.pool) return Promise.resolve(this.opts.pool);
    this.poolPromise ??= import('pg').then(
      ({ default: pg }) => new pg.Pool({ connectionString: this.opts.connectionString }),
    );
    return this.poolPromise;
  }

  private ready(): Promise<Pool> {
    this.migrated ??= (async () => {
      const pool = await this.pool();
      await pool.query(schemaSql('postgres'));
      // Read first: ALTER needs table ownership even when the column exists, and
      // a hub may run as a role that can write the table but does not own it.
      const present = new Set(
        (
          await pool.query<{ column_name: string }>(
            `SELECT column_name FROM information_schema.columns
             WHERE table_name = 'activity_events' AND table_schema = current_schema()`,
          )
        ).rows.map((r) => r.column_name),
      );
      for (const [col, type] of ADDED_COLUMNS) {
        if (present.has(col)) continue;
        const pgType = type === 'INTEGER' ? 'BIGINT' : 'TEXT';
        await pool.query(`ALTER TABLE activity_events ADD COLUMN IF NOT EXISTS ${col} ${pgType}`);
      }
      await withPgClient(pool, (client) =>
        ensureTenantColumnsPg(client, TENANT_TABLES, { index: false }),
      );
      // CONCURRENTLY: a large ledger must not hold every writer while it
      // builds. Best effort, as the reads work without it: a build that loses
      // a race with another process's is that one's to finish.
      await pool
        .query(ORG_AT_INDEX.replace('CREATE INDEX', 'CREATE INDEX CONCURRENTLY'))
        .catch(() => {});
      await pool.query(
        'INSERT INTO activity_meta (key, value) VALUES ($1, $2) ON CONFLICT (key) DO NOTHING',
        [CREATED_AT, String(Date.now())],
      );
    })();
    return this.migrated.then(() => this.pool());
  }

  async migrate(): Promise<void> {
    await this.ready();
  }

  async append(
    events: readonly ActivityEvent[],
    scope: TenantScope = DEFAULT_TENANT_SCOPE,
  ): Promise<number> {
    if (events.length === 0) return 0;
    const pool = await this.ready();
    let inserted = 0;
    await withPgClient(pool, async (client) => {
      try {
        await client.query('BEGIN');
        for (let i = 0; i < events.length; i += PG_INSERT_CHUNK) {
          const chunk = events.slice(i, i + PG_INSERT_CHUNK);
          const params: Cell[] = [];
          const tuples = chunk.map((ev) => {
            const row = insertRow(ev, scope);
            const marks = row.map((cell) => {
              params.push(cell);
              return `$${String(params.length)}`;
            });
            return `(${marks.join(', ')})`;
          });
          const r = await client.query(
            `INSERT INTO activity_events (${INSERT_COLUMNS.join(', ')}) VALUES ${tuples.join(', ')} ON CONFLICT (id) DO NOTHING`,
            params,
          );
          inserted += r.rowCount ?? 0;
        }
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw err;
      }
    });
    return inserted;
  }

  async list(
    query: ActivityQuery = {},
    filter: TenantFilter = DEFAULT_TENANT_SCOPE,
  ): Promise<ActivityEvent[]> {
    const pool = await this.ready();
    const { sql, params } = whereOf(query, (i) => `$${String(i)}`, filter);
    const r = await pool.query(
      `SELECT * FROM activity_events ${sql} ${orderOf(query)} LIMIT $${String(params.length + 1)}`,
      [...params, limitOf(query)],
    );
    return rowsOf(r.rows as Record<string, unknown>[], query);
  }

  async has(ids: readonly string[]): Promise<Set<string>> {
    const out = new Set<string>();
    if (ids.length === 0) return out;
    const pool = await this.ready();
    const r = await pool.query('SELECT id FROM activity_events WHERE id = ANY($1)', [[...ids]]);
    for (const row of r.rows as { id: string }[]) out.add(row.id);
    return out;
  }

  async openBranches(
    sinceMs: number,
    limit: number,
    filter: TenantFilter = DEFAULT_TENANT_SCOPE,
  ): Promise<ActivityEvent[]> {
    const pool = await this.ready();
    const params = openBranchesParams(sinceMs, limit, filter);
    const r = await pool.query(
      openBranchesSql((i) => `$${String(i)}`, params.length > 2),
      params,
    );
    return firstPerBranch(r.rows as Record<string, unknown>[]);
  }

  async organizations(): Promise<string[]> {
    const pool = await this.ready();
    const r = await pool.query('SELECT DISTINCT organization_id AS org FROM activity_events');
    return (r.rows as Array<{ org: string }>).map((x) => x.org);
  }

  async getMeta(key: string): Promise<string | undefined> {
    const pool = await this.ready();
    const r = await pool.query('SELECT value FROM activity_meta WHERE key = $1', [key]);
    const row = r.rows[0] as { value?: string } | undefined;
    return row?.value;
  }

  async setMeta(key: string, value: string): Promise<void> {
    const pool = await this.ready();
    await pool.query(
      'INSERT INTO activity_meta (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value',
      [key, value],
    );
  }

  async close(): Promise<void> {
    if (this.opts.pool || !this.poolPromise) return;
    const pool = await this.poolPromise;
    this.poolPromise = null;
    this.migrated = null;
    await pool.end();
  }
}

/**
 * The store a spec names: `postgres://…` (or `postgresql://`), `sqlite:<path>`,
 * or a bare path / `:memory:`. Unset is the default sqlite file.
 */
export function activityStoreFromSpec(spec?: string): ActivityStore {
  if (!spec) return new SqliteActivityStore();
  if (spec.startsWith('postgres://') || spec.startsWith('postgresql://')) {
    return new PostgresActivityStore({ connectionString: spec });
  }
  if (spec.startsWith('sqlite:')) {
    const path = spec.slice('sqlite:'.length).replace(/^\/\//, '');
    if (!path) throw new Error(`activity store spec has no path: ${spec}`);
    return new SqliteActivityStore(path);
  }
  return new SqliteActivityStore(spec);
}

/**
 * The spec this process uses: an explicit `ACTIVITY_STORE_URL`, else the hub's
 * own `POSTGRES_URL` (the same database a hosted hub's relay store is in), else
 * the sqlite file. The hub and its queue worker run with the same environment,
 * so both resolve the same store.
 */
export function activityStoreSpec(env: NodeJS.ProcessEnv = process.env): string | undefined {
  return env.ACTIVITY_STORE_URL || env.POSTGRES_URL || undefined;
}
