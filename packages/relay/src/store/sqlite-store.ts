import { mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { STATE_DIR } from '@agentbox/config';
import {
  DEFAULT_TENANT_SCOPE,
  OWNER_COLUMNS,
  ensureTenantColumns,
  type SqliteTenantDb,
  type TenantFilter,
  type TenantScope,
} from '@agentbox/core';
import { and, asc, desc, eq, gt, inArray, isNotNull, isNull, lt, lte, or } from 'drizzle-orm';
import type { SqliteRemoteDatabase } from 'drizzle-orm/sqlite-proxy';
import type { BoxStatusSnapshot } from '../status-store.js';
import type { BoxRegistration, GitRpcResult, RelayEvent } from '../types.js';
import { RELAY_EVENT_RING_SIZE } from '../types.js';
import {
  SQLITE_SCHEMA_SQL,
  STORE_OWNER_TABLES,
  STORE_TENANT_TABLES,
  rowToEvent,
  rowToJob,
  rowToPrompt,
  sqliteBoxStatus,
  sqliteBoxes,
  sqliteCreateJobs,
  sqliteEvents,
  sqlitePrompts,
} from './schema.js';
import type { CreateJobResult, CreateJobRow, PromptRow, Store, UnownedAssigned } from './store.js';
import { tenantWhere } from './tenant.js';

/**
 * SQLite-backed {@link Store} — the control box's default (a single always-on
 * process on a small VPS has no reason to run a Postgres container).
 *
 * Driver: `node:sqlite`'s `DatabaseSync` behind drizzle's `sqlite-proxy`
 * (bring-your-own-executor) driver. drizzle ships no `node:sqlite` driver, and
 * its `better-sqlite3` one would add a native dependency; `sqlite-proxy` gets the
 * same typed query builder over the exact driver the hub's better-auth already
 * uses (`~/.agentbox/hub/auth.db`), with no native build step. The executor
 * callback below is the whole adapter.
 *
 * `node:sqlite` (and the drizzle driver) are lazy dynamic imports so the laptop
 * CLI bundle never touches them, and so a Node < 22.5 host only fails if it
 * actually asks for a SQLite store.
 *
 * Concurrency: SQLite is single-writer. WAL + a busy timeout make concurrent
 * readers fine, but the design consequence (recorded in the plan) is that the
 * create worker must run in the hub *process*, not as a second container on the
 * same file.
 */

const DEFAULT_EVENT_CAP = RELAY_EVENT_RING_SIZE;

/** Default DB path — sibling of the hub's better-auth `auth.db`. */
export const DEFAULT_SQLITE_STORE_PATH = join(STATE_DIR, 'hub', 'store.db');

/** `node:sqlite` landed in 22.5 (the CLI's own floor is 22.12, above it). */
const MIN_NODE_SQLITE = [22, 5] as const;

export interface SqliteStoreOptions {
  /** DB file path, or ':memory:' (tests). Default `~/.agentbox/hub/store.db`. */
  path?: string;
  /** Global event-row cap, mirroring the in-memory ring. 0 disables trimming. Default 1000. */
  eventCap?: number;
}

/** The subset of `node:sqlite`'s DatabaseSync this store drives. */
interface SqliteDatabase {
  exec(sql: string): void;
  prepare(sql: string): SqliteStatement;
  close(): void;
}
interface SqliteStatement {
  run(...params: unknown[]): unknown;
  all(...params: unknown[]): unknown[];
  setReturnArrays?: (enabled: boolean) => void;
}

/**
 * Load `node:sqlite` without any bundler seeing the specifier.
 *
 * It is a *prefix-only* builtin, so it is absent from `module.builtinModules` —
 * and vite 5 / vite-node decide "is this a builtin?" from that list, strip the
 * `node:`, and then try to load a package called `sqlite` from disk. A plain
 * `await import('node:sqlite')` therefore breaks every vitest run that touches
 * this store. Going through `createRequire` keeps the load a runtime concern of
 * Node's own resolver, which is the only one that gets this right.
 */
function loadNodeSqlite(): typeof import('node:sqlite') {
  const require = createRequire(import.meta.url);
  return require('node:sqlite') as typeof import('node:sqlite');
}

function assertNodeSupportsSqlite(): void {
  const [major = 0, minor = 0] = process.versions.node.split('.').map(Number);
  const ok =
    major > MIN_NODE_SQLITE[0] || (major === MIN_NODE_SQLITE[0] && minor >= MIN_NODE_SQLITE[1]);
  if (!ok) {
    throw new Error(
      `the SQLite store needs Node >= ${MIN_NODE_SQLITE[0]}.${MIN_NODE_SQLITE[1]} for node:sqlite (running ${process.versions.node}). ` +
        'Upgrade Node, or point the hub at a Postgres store (POSTGRES_URL).',
    );
  }
}

export class SqliteStore implements Store {
  private readonly path: string;
  private readonly eventCap: number;
  private raw: SqliteDatabase | null = null;
  private dbPromise: Promise<SqliteRemoteDatabase> | null = null;

  constructor(opts: SqliteStoreOptions = {}) {
    this.path = opts.path ?? DEFAULT_SQLITE_STORE_PATH;
    this.eventCap = opts.eventCap ?? DEFAULT_EVENT_CAP;
  }

  /**
   * Open the DB (creating the file + tables if absent) and wrap it in drizzle.
   * Lazy + memoized: the schema is always applied before the first query, so
   * callers never have to sequence `migrate()` themselves.
   */
  private db(): Promise<SqliteRemoteDatabase> {
    this.dbPromise ??= (async () => {
      assertNodeSupportsSqlite();
      const { DatabaseSync } = loadNodeSqlite();
      const { drizzle } = await import('drizzle-orm/sqlite-proxy');
      if (this.path !== ':memory:') mkdirSync(dirname(this.path), { recursive: true });
      const raw = new DatabaseSync(this.path) as unknown as SqliteDatabase;
      // WAL keeps readers off the writer's back; busy_timeout turns a concurrent
      // write into a short wait instead of an immediate SQLITE_BUSY throw.
      raw.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;');
      raw.exec(SQLITE_SCHEMA_SQL);
      ensureTenantColumns(raw as unknown as SqliteTenantDb, STORE_TENANT_TABLES);
      ensureTenantColumns(raw as unknown as SqliteTenantDb, STORE_OWNER_TABLES, {
        columns: OWNER_COLUMNS,
      });
      this.raw = raw;
      return drizzle(async (sql, params, method) => {
        const stmt = raw.prepare(sql);
        if (method === 'run') {
          stmt.run(...params);
          return { rows: [] };
        }
        // drizzle maps result columns positionally, so rows must be arrays.
        // node:sqlite grew setReturnArrays after 22.5 — fall back to key order
        // (our queries are single-table, so no duplicate-column collapse).
        let rows: unknown[][];
        if (typeof stmt.setReturnArrays === 'function') {
          stmt.setReturnArrays(true);
          rows = stmt.all(...params) as unknown[][];
        } else {
          rows = (stmt.all(...params) as Record<string, unknown>[]).map((r) => Object.values(r));
        }
        return method === 'get' ? { rows: rows[0] ?? [] } : { rows };
      });
    })();
    return this.dbPromise;
  }

  /** Open + apply the schema. Idempotent; `db()` does it lazily anyway. */
  async migrate(): Promise<void> {
    await this.db();
  }

  /** Close the underlying handle (tests / graceful shutdown). */
  async close(): Promise<void> {
    if (this.dbPromise) await this.dbPromise.catch(() => undefined);
    this.raw?.close();
    this.raw = null;
    this.dbPromise = null;
  }

  // --- boxes ---

  async registerBox(
    reg: BoxRegistration,
    scope: TenantScope = DEFAULT_TENANT_SCOPE,
  ): Promise<void> {
    const db = await this.db();
    // A re-registration keeps the box's organization: a box never moves.
    await db
      .insert(sqliteBoxes)
      .values({
        organizationId: scope.organizationId,
        teamId: scope.teamId,
        boxId: reg.boxId,
        token: reg.token,
        originUrl: reg.originUrl ?? null,
        data: reg,
        registeredAt: reg.registeredAt,
        ownerUserId: reg.ownerUserId ?? null,
        createdByUserId: reg.createdByUserId ?? null,
        triggeredByUserId: reg.triggeredByUserId ?? null,
      })
      .onConflictDoUpdate({
        target: sqliteBoxes.boxId,
        set: {
          token: reg.token,
          originUrl: reg.originUrl ?? null,
          data: reg,
          ownerUserId: reg.ownerUserId ?? null,
          createdByUserId: reg.createdByUserId ?? null,
          triggeredByUserId: reg.triggeredByUserId ?? null,
        },
      });
  }

  async getBox(
    boxId: string,
    filter: TenantFilter = DEFAULT_TENANT_SCOPE,
  ): Promise<BoxRegistration | undefined> {
    const db = await this.db();
    const rows = await db
      .select({ data: sqliteBoxes.data })
      .from(sqliteBoxes)
      .where(and(eq(sqliteBoxes.boxId, boxId), tenantWhere(sqliteBoxes.organizationId, filter)));
    return rows[0]?.data;
  }

  async authenticateBox(
    token: string,
    filter: TenantFilter = DEFAULT_TENANT_SCOPE,
  ): Promise<BoxRegistration | null> {
    if (token.length === 0) return null;
    const db = await this.db();
    const rows = await db
      .select({ data: sqliteBoxes.data })
      .from(sqliteBoxes)
      .where(and(eq(sqliteBoxes.token, token), tenantWhere(sqliteBoxes.organizationId, filter)))
      .limit(1);
    return rows[0]?.data ?? null;
  }

  async listBoxes(filter: TenantFilter = DEFAULT_TENANT_SCOPE): Promise<BoxRegistration[]> {
    const db = await this.db();
    const rows = await db
      .select({ data: sqliteBoxes.data })
      .from(sqliteBoxes)
      .where(tenantWhere(sqliteBoxes.organizationId, filter))
      .orderBy(asc(sqliteBoxes.registeredAt));
    return rows.map((r) => r.data);
  }

  async forgetBox(boxId: string, filter: TenantFilter = DEFAULT_TENANT_SCOPE): Promise<boolean> {
    const db = await this.db();
    const rows = await db
      .delete(sqliteBoxes)
      .where(and(eq(sqliteBoxes.boxId, boxId), tenantWhere(sqliteBoxes.organizationId, filter)))
      .returning({ boxId: sqliteBoxes.boxId });
    return rows.length > 0;
  }

  async boxTenant(boxId: string): Promise<TenantScope | undefined> {
    const db = await this.db();
    const rows = await db
      .select({ organizationId: sqliteBoxes.organizationId, teamId: sqliteBoxes.teamId })
      .from(sqliteBoxes)
      .where(eq(sqliteBoxes.boxId, boxId));
    return rows[0];
  }

  async countBoxes(filter: TenantFilter = DEFAULT_TENANT_SCOPE): Promise<number> {
    const db = await this.db();
    return db.$count(sqliteBoxes, tenantWhere(sqliteBoxes.organizationId, filter));
  }

  async assignUnowned(userId: string): Promise<UnownedAssigned> {
    const db = await this.db();
    const unowned = await db
      .select({ boxId: sqliteBoxes.boxId, data: sqliteBoxes.data })
      .from(sqliteBoxes)
      .where(isNull(sqliteBoxes.ownerUserId));
    for (const { boxId, data } of unowned) {
      await db
        .update(sqliteBoxes)
        .set({ ownerUserId: userId, data: { ...data, ownerUserId: userId } })
        .where(and(eq(sqliteBoxes.boxId, boxId), isNull(sqliteBoxes.ownerUserId)));
    }
    const jobs = await db
      .update(sqliteCreateJobs)
      .set({ ownerUserId: userId })
      .where(isNull(sqliteCreateJobs.ownerUserId))
      .returning({ id: sqliteCreateJobs.id });
    const prompts = await db
      .update(sqlitePrompts)
      .set({ ownerUserId: userId })
      .where(isNull(sqlitePrompts.ownerUserId))
      .returning({ id: sqlitePrompts.id });
    return { boxes: unowned.length, jobs: jobs.length, prompts: prompts.length };
  }

  // --- events ---

  async appendEvent(
    input: Omit<RelayEvent, 'id' | 'receivedAt'>,
    scope: TenantScope = DEFAULT_TENANT_SCOPE,
  ): Promise<RelayEvent> {
    const db = await this.db();
    const receivedAt = new Date().toISOString();
    const rows = await db
      .insert(sqliteEvents)
      .values({
        organizationId: scope.organizationId,
        teamId: scope.teamId,
        boxId: input.boxId,
        type: input.type,
        ts: input.ts ?? null,
        payload: input.payload ?? null,
        receivedAt,
      })
      .returning({ id: sqliteEvents.id });
    const id = rows[0]!.id;
    if (this.eventCap > 0) {
      // Keep only the newest `eventCap` rows by id, matching the in-memory ring.
      await db.delete(sqliteEvents).where(lte(sqliteEvents.id, id - this.eventCap));
    }
    return {
      id,
      boxId: input.boxId,
      type: input.type,
      ts: input.ts,
      payload: input.payload,
      receivedAt,
    };
  }

  async listEvents(
    since: number,
    boxId?: string,
    filter: TenantFilter = DEFAULT_TENANT_SCOPE,
  ): Promise<RelayEvent[]> {
    const db = await this.db();
    const where = and(
      gt(sqliteEvents.id, since),
      boxId === undefined ? undefined : eq(sqliteEvents.boxId, boxId),
      tenantWhere(sqliteEvents.organizationId, filter),
    );
    const rows = await db.select().from(sqliteEvents).where(where).orderBy(asc(sqliteEvents.id));
    return rows.map(rowToEvent);
  }

  async countEvents(filter: TenantFilter = DEFAULT_TENANT_SCOPE): Promise<number> {
    const db = await this.db();
    return db.$count(sqliteEvents, tenantWhere(sqliteEvents.organizationId, filter));
  }

  // --- status ---

  async setStatus(
    boxId: string,
    name: string,
    projectIndex: number | undefined,
    status: BoxStatusSnapshot,
    scope: TenantScope = DEFAULT_TENANT_SCOPE,
  ): Promise<void> {
    const db = await this.db();
    const updatedAt = new Date().toISOString();
    await db
      .insert(sqliteBoxStatus)
      .values({
        organizationId: scope.organizationId,
        teamId: scope.teamId,
        boxId,
        name,
        projectIndex: projectIndex ?? null,
        status,
        updatedAt,
      })
      .onConflictDoUpdate({
        target: sqliteBoxStatus.boxId,
        set: { name, projectIndex: projectIndex ?? null, status, updatedAt },
      });
  }

  async getStatus(
    boxId: string,
    filter: TenantFilter = DEFAULT_TENANT_SCOPE,
  ): Promise<BoxStatusSnapshot | undefined> {
    const db = await this.db();
    const rows = await db
      .select({ status: sqliteBoxStatus.status })
      .from(sqliteBoxStatus)
      .where(
        and(eq(sqliteBoxStatus.boxId, boxId), tenantWhere(sqliteBoxStatus.organizationId, filter)),
      );
    return rows[0]?.status;
  }

  async deleteStatus(boxId: string, filter: TenantFilter = DEFAULT_TENANT_SCOPE): Promise<void> {
    const db = await this.db();
    await db
      .delete(sqliteBoxStatus)
      .where(
        and(eq(sqliteBoxStatus.boxId, boxId), tenantWhere(sqliteBoxStatus.organizationId, filter)),
      );
  }

  /** All box status snapshots in one query (see PostgresStore.listStatuses). */
  async listStatuses(
    filter: TenantFilter = DEFAULT_TENANT_SCOPE,
  ): Promise<Array<{ boxId: string; status: BoxStatusSnapshot }>> {
    const db = await this.db();
    return db
      .select({ boxId: sqliteBoxStatus.boxId, status: sqliteBoxStatus.status })
      .from(sqliteBoxStatus)
      .where(tenantWhere(sqliteBoxStatus.organizationId, filter));
  }

  // --- prompt mailbox ---

  async createPrompt(row: PromptRow, scope: TenantScope = DEFAULT_TENANT_SCOPE): Promise<void> {
    const db = await this.db();
    await db
      .insert(sqlitePrompts)
      .values({
        organizationId: scope.organizationId,
        teamId: scope.teamId,
        id: row.id,
        boxId: row.boxId,
        ev: row.ev,
        method: row.method,
        params: row.params ?? null,
        status: row.status,
        answer: row.answer ?? null,
        cancelled: row.cancelled ?? null,
        result: row.result ?? null,
        createdAt: row.createdAt,
        expiresAt: row.expiresAt ?? null,
        ownerUserId: row.ownerUserId ?? null,
      })
      .onConflictDoNothing({ target: sqlitePrompts.id });
  }

  async getPrompt(
    promptId: string,
    filter: TenantFilter = DEFAULT_TENANT_SCOPE,
  ): Promise<PromptRow | null> {
    const db = await this.db();
    const rows = await db
      .select()
      .from(sqlitePrompts)
      .where(
        and(eq(sqlitePrompts.id, promptId), tenantWhere(sqlitePrompts.organizationId, filter)),
      );
    return rows[0] ? rowToPrompt(rows[0]) : null;
  }

  async answerPrompt(
    promptId: string,
    answer: 'y' | 'n',
    cancelled?: boolean,
    filter: TenantFilter = DEFAULT_TENANT_SCOPE,
  ): Promise<boolean> {
    const db = await this.db();
    const rows = await db
      .update(sqlitePrompts)
      .set({ status: 'answered', answer, cancelled: cancelled ?? null })
      .where(
        and(
          eq(sqlitePrompts.id, promptId),
          eq(sqlitePrompts.status, 'pending'),
          tenantWhere(sqlitePrompts.organizationId, filter),
        ),
      )
      .returning({ id: sqlitePrompts.id });
    return rows.length > 0;
  }

  async listPendingPrompts(
    boxId: string,
    filter: TenantFilter = DEFAULT_TENANT_SCOPE,
  ): Promise<PromptRow[]> {
    const db = await this.db();
    const rows = await db
      .select()
      .from(sqlitePrompts)
      .where(
        and(
          eq(sqlitePrompts.boxId, boxId),
          eq(sqlitePrompts.status, 'pending'),
          tenantWhere(sqlitePrompts.organizationId, filter),
        ),
      )
      .orderBy(asc(sqlitePrompts.createdAt));
    return rows.map(rowToPrompt);
  }

  async setPromptResult(
    promptId: string,
    result: GitRpcResult,
    filter: TenantFilter = DEFAULT_TENANT_SCOPE,
  ): Promise<void> {
    const db = await this.db();
    await db
      .update(sqlitePrompts)
      .set({ result })
      .where(
        and(eq(sqlitePrompts.id, promptId), tenantWhere(sqlitePrompts.organizationId, filter)),
      );
  }

  // --- box-create job queue ---

  async enqueueCreateJob(
    job: CreateJobRow,
    scope: TenantScope = DEFAULT_TENANT_SCOPE,
  ): Promise<void> {
    const db = await this.db();
    await db
      .insert(sqliteCreateJobs)
      .values({
        organizationId: scope.organizationId,
        teamId: scope.teamId,
        id: job.id,
        status: job.status,
        request: job.request,
        result: job.result ?? null,
        claimedBy: job.claimedBy ?? null,
        createdAt: job.createdAt,
        startedAt: job.startedAt ?? null,
        finishedAt: job.finishedAt ?? null,
        ownerUserId: job.ownerUserId ?? null,
        createdByUserId: job.createdByUserId ?? null,
        triggeredByUserId: job.triggeredByUserId ?? null,
      })
      .onConflictDoNothing({ target: sqliteCreateJobs.id });
  }

  async getCreateJob(
    id: string,
    filter: TenantFilter = DEFAULT_TENANT_SCOPE,
  ): Promise<CreateJobRow | null> {
    const db = await this.db();
    const rows = await db
      .select()
      .from(sqliteCreateJobs)
      .where(
        and(eq(sqliteCreateJobs.id, id), tenantWhere(sqliteCreateJobs.organizationId, filter)),
      );
    return rows[0] ? rowToJob(rows[0]) : null;
  }

  async listCreateJobs(
    opts?: {
      limit?: number;
      status?: Array<CreateJobRow['status']>;
    },
    filter: TenantFilter = DEFAULT_TENANT_SCOPE,
  ): Promise<CreateJobRow[]> {
    const db = await this.db();
    const rows = await db
      .select()
      .from(sqliteCreateJobs)
      .where(
        and(
          opts?.status?.length ? inArray(sqliteCreateJobs.status, opts.status) : undefined,
          tenantWhere(sqliteCreateJobs.organizationId, filter),
        ),
      )
      .orderBy(desc(sqliteCreateJobs.createdAt))
      .limit(opts?.limit ?? 100);
    return rows.map(rowToJob);
  }

  async claimNextCreateJob(
    workerId: string,
    filter: TenantFilter = DEFAULT_TENANT_SCOPE,
  ): Promise<CreateJobRow | null> {
    const db = await this.db();
    // No SKIP LOCKED in SQLite — but the claim is one statement, and node:sqlite
    // executes it synchronously, so no second claimer can interleave between the
    // subquery and the update. The `status = 'queued'` guard is belt-and-braces.
    const oldestQueued = db
      .select({ id: sqliteCreateJobs.id })
      .from(sqliteCreateJobs)
      .where(
        and(
          eq(sqliteCreateJobs.status, 'queued'),
          tenantWhere(sqliteCreateJobs.organizationId, filter),
        ),
      )
      .orderBy(asc(sqliteCreateJobs.createdAt))
      .limit(1);
    const rows = await db
      .update(sqliteCreateJobs)
      .set({ status: 'running', claimedBy: workerId, startedAt: new Date().toISOString() })
      .where(and(inArray(sqliteCreateJobs.id, oldestQueued), eq(sqliteCreateJobs.status, 'queued')))
      .returning();
    return rows[0] ? rowToJob(rows[0]) : null;
  }

  async completeCreateJob(
    id: string,
    status: 'done' | 'failed',
    result: CreateJobResult,
    filter: TenantFilter = DEFAULT_TENANT_SCOPE,
  ): Promise<void> {
    const db = await this.db();
    await db
      .update(sqliteCreateJobs)
      .set({ status, result, finishedAt: new Date().toISOString() })
      .where(
        and(eq(sqliteCreateJobs.id, id), tenantWhere(sqliteCreateJobs.organizationId, filter)),
      );
  }

  // --- retention (ISO strings compare lexicographically, matching the columns) ---

  async prunePrompts(
    beforeIso: string,
    filter: TenantFilter = DEFAULT_TENANT_SCOPE,
  ): Promise<number> {
    const db = await this.db();
    const rows = await db
      .delete(sqlitePrompts)
      .where(
        and(
          or(
            and(eq(sqlitePrompts.status, 'answered'), lt(sqlitePrompts.createdAt, beforeIso)),
            and(isNotNull(sqlitePrompts.expiresAt), lt(sqlitePrompts.expiresAt, beforeIso)),
          ),
          tenantWhere(sqlitePrompts.organizationId, filter),
        ),
      )
      .returning({ id: sqlitePrompts.id });
    return rows.length;
  }

  async pruneCreateJobs(
    beforeIso: string,
    filter: TenantFilter = DEFAULT_TENANT_SCOPE,
  ): Promise<number> {
    const db = await this.db();
    const rows = await db
      .delete(sqliteCreateJobs)
      .where(
        and(
          tenantWhere(sqliteCreateJobs.organizationId, filter),
          inArray(sqliteCreateJobs.status, ['done', 'failed']),
          isNotNull(sqliteCreateJobs.finishedAt),
          lt(sqliteCreateJobs.finishedAt, beforeIso),
        ),
      )
      .returning({ id: sqliteCreateJobs.id });
    return rows.length;
  }
}
