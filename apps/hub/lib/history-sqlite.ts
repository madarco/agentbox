// The history repo on `node:sqlite`, in its own file (`~/.agentbox/hub/history.db`)
// for the same reason devices are: `store.db` already has an owner, and
// transcript volume would bloat it. Imported only by server.ts, dynamically.
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { repoKey } from '@agentbox/config';
import { PROMPT_TIERS } from '@agentbox/usage-view';
import {
  DEFAULT_TENANT_SCOPE,
  ensureTenantColumns,
  isInjectedPrompt,
  organizationOf,
  type TenantFilter,
  type TenantScope,
} from '@agentbox/core';
import { PERF_TURNS_SCHEMA } from './perf-turns-schema';
import {
  DEFAULT_IDLE_GAP_MS,
  DEFAULT_TAIL_MS,
  activeIntervals,
  turnKindOf,
} from '@agentbox/usage-view';
import type {
  HistoryAccountLimits,
  HistorySearchHit,
  HistorySessionFilter,
  HistoryTurnRow,
  HistoryChunkRow,
  HistoryFileRow,
  HistoryLiveRow,
  HistoryRepo,
  HistorySessionRow,
  NewChunk,
  UsageDimension,
  UsageQuery,
  UsageReport,
  UsageSessionMeta,
  UsageTotals,
} from '../app/(history)/lib/history';
import type { MemoryRepo, MemoryVersionRow } from '../app/(history)/lib/history-memory';
import type { HistoryRecord } from '@agentbox/core';
import { stripUserinfo } from './box-redaction';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS history_sessions (
  key TEXT PRIMARY KEY,
  agent TEXT NOT NULL,
  session_id TEXT NOT NULL,
  box_id TEXT, box_name TEXT, provider TEXT, host_id TEXT, project_repo_url TEXT,
  workspace_id TEXT, manager_id TEXT, user_id TEXT,
  parent_session_id TEXT,
  first_ts TEXT, last_ts TEXT, title TEXT,
  turns INTEGER NOT NULL DEFAULT 0,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  parser_version INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (agent, session_id)
);
CREATE INDEX IF NOT EXISTS history_sessions_box ON history_sessions(box_id);
CREATE INDEX IF NOT EXISTS history_sessions_updated ON history_sessions(updated_at);
CREATE TABLE IF NOT EXISTS history_files (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  origin_key TEXT NOT NULL,
  agent TEXT NOT NULL,
  path TEXT NOT NULL,
  session_key TEXT,
  generation INTEGER NOT NULL DEFAULT 0,
  byte_offset INTEGER NOT NULL DEFAULT 0,
  sha256 TEXT NOT NULL DEFAULT '',
  parse_state TEXT,
  child INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  UNIQUE (origin_key, agent, path)
);
CREATE INDEX IF NOT EXISTS history_files_session ON history_files(session_key);
CREATE TABLE IF NOT EXISTS history_chunks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  file_id INTEGER NOT NULL,
  generation INTEGER NOT NULL,
  start_offset INTEGER NOT NULL,
  end_offset INTEGER NOT NULL,
  archive_key TEXT NOT NULL,
  codec TEXT NOT NULL,
  sealed INTEGER NOT NULL,
  deduped INTEGER NOT NULL,
  ends_nl INTEGER NOT NULL,
  stored_bytes INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS history_chunks_file ON history_chunks(file_id, generation, start_offset);
CREATE TABLE IF NOT EXISTS history_blobs (
  sha256 TEXT PRIMARY KEY,
  bytes BLOB NOT NULL
);
CREATE TABLE IF NOT EXISTS history_chunk_blobs (
  chunk_id INTEGER NOT NULL,
  sha256 TEXT NOT NULL,
  PRIMARY KEY (chunk_id, sha256)
);
CREATE INDEX IF NOT EXISTS history_chunk_blobs_sha ON history_chunk_blobs(sha256);
CREATE TABLE IF NOT EXISTS history_turns (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_key TEXT NOT NULL,
  file_id INTEGER NOT NULL,
  at INTEGER NOT NULL,
  seq INTEGER NOT NULL,
  kind TEXT NOT NULL,
  role TEXT,
  name TEXT,
  text TEXT,
  ts TEXT,
  UNIQUE (file_id, at, seq)
);
CREATE INDEX IF NOT EXISTS history_turns_session ON history_turns(session_key);
CREATE TABLE IF NOT EXISTS history_usage (
  session_key TEXT NOT NULL,
  message_id TEXT NOT NULL,
  file_id INTEGER NOT NULL,
  model TEXT,
  input_tokens INTEGER NOT NULL,
  output_tokens INTEGER NOT NULL,
  cache_read_tokens INTEGER NOT NULL,
  cache_write_tokens INTEGER NOT NULL,
  ts TEXT,
  PRIMARY KEY (session_key, message_id)
);
CREATE TABLE IF NOT EXISTS history_auth (
  account TEXT NOT NULL,
  box TEXT NOT NULL,
  fail_ts TEXT,
  fail_error TEXT,
  fail_source TEXT,
  ok_ts TEXT,
  PRIMARY KEY (account, box)
);
CREATE TABLE IF NOT EXISTS history_spans (
  session_key TEXT NOT NULL,
  start_ms INTEGER NOT NULL,
  last_ms INTEGER NOT NULL,
  PRIMARY KEY (session_key, start_ms)
);
CREATE TABLE IF NOT EXISTS history_live (
  session_key TEXT PRIMARY KEY,
  activity TEXT,
  activity_ts TEXT,
  plan TEXT,
  context_tokens INTEGER,
  context_window INTEGER,
  context_ts TEXT,
  totals TEXT,
  limits TEXT,
  limits_ts TEXT,
  updated_at INTEGER NOT NULL
);
`;

/**
 * Every table of `history.db` but `history_memory` (its own connection adds
 * it) and the FTS index (a virtual table takes no columns). No `<table>_org`
 * index: the reads that need one get a composite (`tenantIndexes`), the rest
 * filter by organization on top of a more selective key.
 */
const HISTORY_TENANT_TABLES = [
  'history_sessions',
  'history_files',
  'history_chunks',
  'history_blobs',
  'history_chunk_blobs',
  'history_turns',
  'history_usage',
  'history_auth',
  'history_spans',
  'history_live',
  'history_meta',
  'history_usage_backup',
  'perf_turns',
  'perf_api_errors',
] as const;

interface Db {
  exec(sql: string): void;
  prepare(sql: string): {
    run(...p: unknown[]): { lastInsertRowid: number | bigint };
    get(...p: unknown[]): unknown;
    all(...p: unknown[]): unknown[];
  };
}

type Row = Record<string, unknown>;
const n = (v: unknown): number => Number(v ?? 0);

/** `AND <alias>organization_id = ?` and its argument; nothing for every organization. */
function orgWhere(filter: TenantFilter, alias = ''): { sql: string; args: unknown[] } {
  const org = organizationOf(filter);
  return org === null
    ? { sql: '', args: [] }
    : { sql: ` AND ${alias}organization_id = ?`, args: [org] };
}

/** The values of a row's `organization_id, team_id`. */
const tenantArgs = (t: TenantScope): [string, string | null] => [t.organizationId, t.teamId];

function tenantOfRow(r: Row | undefined): TenantScope {
  return r && typeof r.organization_id === 'string'
    ? { organizationId: r.organization_id, teamId: s(r.team_id) }
    : DEFAULT_TENANT_SCOPE;
}

/**
 * The composite indexes the organization-scoped reads use, in place of the
 * single-column ones they had: the usage window (`usageTokens`) and the span
 * window (`usageSpans`). A hub is one organization today, so the leading column
 * costs nothing in selectivity; with several it keeps one organization's
 * window from walking every other's rows.
 */
function tenantIndexes(db: Db): void {
  db.exec('DROP INDEX IF EXISTS history_usage_ts');
  db.exec(
    'CREATE INDEX IF NOT EXISTS history_usage_org_ts ON history_usage(organization_id, ts_ms)',
  );
  db.exec('DROP INDEX IF EXISTS history_spans_start');
  db.exec(
    'CREATE INDEX IF NOT EXISTS history_spans_org_start ON history_spans(organization_id, start_ms)',
  );
}
const nowMs = (): number => Date.now();

type LiveRecord = Extract<HistoryRecord, { kind: 'activity' | 'totals' | 'context' | 'limits' }>;

/**
 * Upserts of the live row. The newest activity and context win by the record's
 * own time (a subagent's file can land after the main one); a record without
 * one wins outright. A plan line is set or cleared independently of the rest.
 */
function liveStatements(db: Db): {
  apply(key: string, r: LiveRecord, now: number, scope: TenantScope): void;
} {
  const ensure = db.prepare(
    'INSERT OR IGNORE INTO history_live (session_key, updated_at, organization_id, team_id) VALUES (?, ?, ?, ?)',
  );
  // Every update names the organization: the row of another one's session is never touched.
  const activity = db.prepare(
    `UPDATE history_live SET activity = ?2, activity_ts = ?3, updated_at = ?4
     WHERE session_key = ?1 AND organization_id = ?5
       AND (?3 IS NULL OR activity_ts IS NULL OR activity_ts <= ?3)`,
  );
  const plan = db.prepare(
    'UPDATE history_live SET plan = ?2, updated_at = ?3 WHERE session_key = ?1 AND organization_id = ?4',
  );
  const context = db.prepare(
    `UPDATE history_live SET context_tokens = ?2, context_window = ?3, context_ts = ?4, updated_at = ?5
     WHERE session_key = ?1 AND organization_id = ?6
       AND (?4 IS NULL OR context_ts IS NULL OR context_ts <= ?4)`,
  );
  const totals = db.prepare(
    'UPDATE history_live SET totals = ?2, updated_at = ?3 WHERE session_key = ?1 AND organization_id = ?4',
  );
  const limits = db.prepare(
    `UPDATE history_live SET limits = ?2, limits_ts = ?3, updated_at = ?4
     WHERE session_key = ?1 AND organization_id = ?5
       AND (?3 IS NULL OR limits_ts IS NULL OR limits_ts <= ?3)`,
  );
  return {
    apply(key, r, now, scope) {
      const org = scope.organizationId;
      ensure.run(key, now, ...tenantArgs(scope));
      if (r.kind === 'activity') {
        if (r.plan) plan.run(key, r.text || null, now, org);
        else if (r.text) activity.run(key, r.text, r.ts ?? null, now, org);
      } else if (r.kind === 'context') {
        context.run(key, r.tokens, r.window ?? null, r.ts ?? null, now, org);
      } else if (r.kind === 'limits') {
        const stored: StoredLimits = {
          windows: r.windows,
          ...(r.reached ? { reached: r.reached } : {}),
          ...(r.plan ? { plan: r.plan } : {}),
        };
        limits.run(key, JSON.stringify(stored), r.ts ?? null, now, org);
      } else {
        totals.run(
          key,
          JSON.stringify({
            input: r.inputTokens,
            output: r.outputTokens,
            cacheRead: r.cacheReadTokens,
            cacheWrite: r.cacheWriteTokens,
            ...(r.reasoningTokens ? { reasoning: r.reasoningTokens } : {}),
            ...(r.costUsd !== undefined ? { costUsd: r.costUsd } : {}),
            ...(r.ts ? { ts: r.ts } : {}),
          }),
          now,
          org,
        );
      }
    },
  };
}
type StoredLimits = Omit<HistoryAccountLimits, 'ts' | 'updatedAt'>;

const s = (v: unknown): string | null => (v === null || v === undefined ? null : String(v));

function toFile(r: Row): HistoryFileRow {
  return {
    id: n(r.id),
    originKey: String(r.origin_key),
    agent: String(r.agent),
    path: String(r.path),
    sessionKey: s(r.session_key),
    generation: n(r.generation),
    offset: n(r.byte_offset),
    sha256: String(r.sha256 ?? ''),
    parseState: r.parse_state
      ? (JSON.parse(String(r.parse_state)) as HistoryFileRow['parseState'])
      : null,
    child: n(r.child) === 1,
    updatedAt: n(r.updated_at),
    ...tenantOfRow(r),
  };
}

function toSession(r: Row): HistorySessionRow {
  return {
    key: String(r.key),
    agent: String(r.agent),
    sessionId: String(r.session_id),
    boxId: s(r.box_id),
    boxName: s(r.box_name),
    provider: s(r.provider),
    hostId: s(r.host_id),
    projectRepoUrl: repoName(r.project_repo_url),
    account: s(r.account),
    userId: s(r.user_id),
    parentSessionId: s(r.parent_session_id),
    firstTs: s(r.first_ts),
    lastTs: s(r.last_ts),
    title: s(r.title),
    turns: n(r.turns),
    inputTokens: n(r.input_tokens),
    outputTokens: n(r.output_tokens),
    parserVersion: n(r.parser_version),
    createdAt: n(r.created_at),
    updatedAt: n(r.updated_at),
    ...tenantOfRow(r),
  };
}

function toLive(r: Row | undefined, u: Row): HistoryLiveRow {
  let totals: HistoryLiveRow['totals'] = null;
  if (r?.totals) {
    try {
      totals = JSON.parse(String(r.totals)) as HistoryLiveRow['totals'];
    } catch {
      totals = null;
    }
  }
  return {
    activity: s(r?.activity),
    activityTs: s(r?.activity_ts),
    plan: s(r?.plan),
    contextTokens:
      r?.context_tokens === null || r?.context_tokens === undefined ? null : n(r.context_tokens),
    contextWindow:
      r?.context_window === null || r?.context_window === undefined ? null : n(r.context_window),
    totals,
    sums:
      n(u.c) > 0
        ? {
            input: n(u.i),
            output: n(u.o),
            cacheRead: n(u.cr),
            cacheWrite: n(u.cw),
            costUsd: u.cost === null || u.cost === undefined ? null : Number(u.cost),
            ts: s(u.ts),
          }
        : null,
    updatedAt: r ? n(r.updated_at) : 0,
  };
}

function toChunk(r: Row): HistoryChunkRow {
  return {
    id: n(r.id),
    fileId: n(r.file_id),
    generation: n(r.generation),
    start: n(r.start_offset),
    end: n(r.end_offset),
    key: String(r.archive_key),
    codec: r.codec === 'gzip' ? 'gzip' : 'zstd',
    sealed: n(r.sealed) === 1,
    deduped: n(r.deduped) === 1,
    endsWithNewline: n(r.ends_nl) === 1,
    storedBytes: n(r.stored_bytes),
  };
}

function minuteOf(ms: number): number {
  const t = Math.floor(ms);
  return t - (t % 60_000);
}

/** Epoch ms of an ISO timestamp, or null. */
function epochMs(ts: string | undefined): number | null {
  if (!ts) return null;
  const ms = Date.parse(ts);
  return Number.isFinite(ms) ? ms : null;
}

function columns(db: Db, table: string): Set<string> {
  return new Set(
    (db.prepare(`PRAGMA table_info(${table})`).all() as Row[]).map((r) => String(r.name)),
  );
}

/**
 * Phase 7 columns on a store created before it. `ts_ms` is filled from `ts` in
 * SQL (julianday reads the parsers' ISO strings), so no re-parse is needed.
 */
export interface HistoryRepoOptions {
  /**
   * Agents that can run on another agent's login (`modelAuth` agent sources).
   * A bare account id stamped on their sessions before hub settings 3a may
   * belong to a lender, so the migration clears it for the account backfill
   * to restamp through `subscriptionOf`, instead of guessing the agent's own.
   */
  borrowingAgents?: readonly string[];
  /**
   * Days of per-turn throughput and API errors to keep (`perf.retentionDays`):
   * older ones are not written, so a re-parse of old sessions adds nothing.
   */
  perfRetentionDays?: number;
  /** Clock for the perf retention cutoff; tests pin it. */
  now?: () => number;
}

function migrateUsage(db: Db, o: HistoryRepoOptions): void {
  const sessions = columns(db, 'history_sessions');
  if (!sessions.has('account')) db.exec('ALTER TABLE history_sessions ADD COLUMN account TEXT');
  const live = columns(db, 'history_live');
  if (!live.has('limits')) db.exec('ALTER TABLE history_live ADD COLUMN limits TEXT');
  if (!live.has('limits_ts')) db.exec('ALTER TABLE history_live ADD COLUMN limits_ts TEXT');
  // Per-account reads (limits, auth) filter on it on every accounts listing.
  db.exec('CREATE INDEX IF NOT EXISTS history_sessions_account ON history_sessions(account)');
  // Hub settings 3a: an account is stamped as its subscription, `agent/account`.
  // A bare id from before is the session agent's own, unless the agent can
  // borrow a login: that one is cleared for the backfill (which only fills
  // NULLs) to restamp from the box record. Stamped rows never match again, so a
  // second open changes nothing.
  const borrowing = [...new Set(o.borrowingAgents ?? [])];
  if (borrowing.length > 0) {
    db.prepare(
      `UPDATE history_sessions SET account = NULL WHERE account IS NOT NULL AND instr(account, '/') = 0
         AND agent IN (${borrowing.map(() => '?').join(', ')})`,
    ).run(...borrowing);
  }
  db.exec(
    "UPDATE history_sessions SET account = agent || '/' || account WHERE account IS NOT NULL AND instr(account, '/') = 0",
  );
  if (!sessions.has('purged_at')) {
    db.exec('ALTER TABLE history_sessions ADD COLUMN purged_at INTEGER');
  }
  if (!sessions.has('project_key')) {
    db.exec('ALTER TABLE history_sessions ADD COLUMN project_key TEXT');
  }
  // One repo spelled ssh and https is one project (`repoKey`).
  const setKey = db.prepare(
    'UPDATE history_sessions SET project_key = ? WHERE project_repo_url = ? AND project_key IS NULL',
  );
  for (const r of db
    .prepare(
      'SELECT DISTINCT project_repo_url AS u FROM history_sessions WHERE project_key IS NULL AND project_repo_url IS NOT NULL',
    )
    .all() as Row[]) {
    const key = repoKey(String(r.u));
    if (key) setKey.run(key, String(r.u));
  }
  if (!columns(db, 'history_usage').has('ts_ms')) {
    db.exec('ALTER TABLE history_usage ADD COLUMN ts_ms INTEGER');
    db.exec(
      `UPDATE history_usage SET ts_ms = CAST(ROUND((julianday(ts) - 2440587.5) * 86400000) AS INTEGER)
       WHERE ts IS NOT NULL`,
    );
  }
  // Usage dashboard Phase 2: each session's busy intervals are kept in
  // history_spans, recomputed from its rows only for sessions marked dirty.
  if (!columns(db, 'history_turns').has('ts_ms')) {
    db.exec('ALTER TABLE history_turns ADD COLUMN ts_ms INTEGER');
    db.exec(
      `UPDATE history_turns SET ts_ms = CAST(ROUND((julianday(ts) - 2440587.5) * 86400000) AS INTEGER)
       WHERE ts IS NOT NULL`,
    );
  }
  if (!columns(db, 'history_sessions').has('spans_dirty')) {
    db.exec('ALTER TABLE history_sessions ADD COLUMN spans_dirty INTEGER NOT NULL DEFAULT 1');
    // A session purged before this column has no turns left to cut intervals from.
    db.exec('UPDATE history_sessions SET spans_dirty = 0 WHERE purged_at IS NOT NULL');
  }
  migrateSpansRule(db);
  // Live status (docs/agent-live-status-plan.md, Phase 3): a cost where the
  // agent records one. Old rows stay NULL until the re-parse job redoes them.
  if (!columns(db, 'history_usage').has('cost_usd')) {
    db.exec('ALTER TABLE history_usage ADD COLUMN cost_usd REAL');
  }
  // Credentials Phase 4: which signal a refusal came from (NULL = the transcript).
  if (!columns(db, 'history_auth').has('fail_source')) {
    db.exec('ALTER TABLE history_auth ADD COLUMN fail_source TEXT');
  }
  // Benchmark Phase 3: where a session's box ran, stamped once (perf_placed)
  // so a destroyed box's turns keep it; copied onto each perf row at write.
  db.exec(PERF_TURNS_SCHEMA);
  const placed = columns(db, 'history_sessions');
  for (const col of ['perf_provider', 'perf_size', 'perf_location']) {
    if (!placed.has(col)) db.exec(`ALTER TABLE history_sessions ADD COLUMN ${col} TEXT`);
  }
  if (!placed.has('perf_placed')) {
    db.exec('ALTER TABLE history_sessions ADD COLUMN perf_placed INTEGER NOT NULL DEFAULT 0');
    db.exec(
      "UPDATE history_sessions SET perf_placed = 1, perf_provider = 'host' WHERE box_id IS NULL",
    );
  }
}

/**
 * Bumped when the rule that cuts `history_spans` changes: every session that
 * still has its turns is recomputed once, in the background refresh.
 * 2: busy spans inside turns, automated wakeups that did nothing dropped.
 */
const SPANS_RULE = 2;

function migrateSpansRule(db: Db): void {
  db.exec('CREATE TABLE IF NOT EXISTS history_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  // Before the stamp below names them; the open's own pass covers every other table.
  ensureTenantColumns(db, ['history_meta'], { index: false });
  if (!columns(db, 'history_turns').has('auto')) {
    db.exec('ALTER TABLE history_turns ADD COLUMN auto INTEGER');
  }
  // Covers the span refresh's read (it needs the row's kind, not just its time).
  db.exec('DROP INDEX IF EXISTS history_turns_session_ts');
  db.exec(
    'CREATE INDEX IF NOT EXISTS history_turns_session_span ON history_turns(session_key, ts_ms, kind, role, auto) WHERE ts_ms IS NOT NULL',
  );
  const r = db.prepare("SELECT value FROM history_meta WHERE key = 'spans_rule'").get() as
    | Row
    | undefined;
  // Also when user rows have no `auto`: an older hub (a downgrade on the
  // nightly channel) wrote them after the stamp.
  const unclassified = db
    .prepare(
      "SELECT 1 FROM history_turns WHERE kind = 'turn' AND role = 'user' AND auto IS NULL LIMIT 1",
    )
    .get();
  if (Number(r?.value ?? 1) >= SPANS_RULE && !unclassified) return;
  db.exec('BEGIN');
  try {
    // The stored text is the only origin rows parsed before the column have.
    // Paged, so a large db never holds every prompt in memory at once.
    const set = db.prepare('UPDATE history_turns SET auto = ? WHERE id = ?');
    const page = db.prepare(
      "SELECT id, text FROM history_turns WHERE kind = 'turn' AND role = 'user' AND auto IS NULL AND id > ? ORDER BY id LIMIT 1000",
    );
    for (let after = 0; ; ) {
      const rows = page.all(after) as Row[];
      for (const t of rows) set.run(isInjectedPrompt(String(t.text ?? '')) ? 1 : 0, n(t.id));
      if (rows.length < 1000) break;
      after = n(rows[rows.length - 1]!.id);
    }
    // A purged session's turns are gone: it keeps the spans it has.
    db.exec('UPDATE history_sessions SET spans_dirty = 1 WHERE purged_at IS NULL');
    // The hub's own bookkeeping, not a tenant's: the default organization's row.
    db.prepare(
      "INSERT OR REPLACE INTO history_meta (key, value, organization_id, team_id) VALUES ('spans_rule', ?, ?, ?)",
    ).run(String(SPANS_RULE), ...tenantArgs(DEFAULT_TENANT_SCOPE));
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

/**
 * The repo key a `project` filter names exactly: a URL (scheme, scp `user@host:`)
 * or a `host.tld/owner/repo` key, as the Usage page sends from a row. A bare
 * fragment (`owner/repo`, `api`) returns undefined and stays a substring match.
 * A local repo's path or `local:` key is returned as is.
 */
export function projectKeyOf(value: string): string | undefined {
  const v = value.trim();
  // A local repo is stored by its path (no key without a machine id).
  if (v.startsWith('/') || v.startsWith('local:')) return v;
  const urlish = /^[a-z][a-z0-9+.-]*:\/\//i.test(v) || /^[^/\s]+@[^/\s]+:/.test(v);
  const keyish = /^[^/\s]*\.[^/\s]+\/[^/\s]+\/\S+$/.test(v);
  return urlish || keyish ? repoKey(v) : undefined;
}

/** A usage row's time: its own, else its session's last activity, else ingest time. */
/** A message's prompt: what the long-context prices are measured against. */
const PROMPT = '(u.input_tokens + u.cache_read_tokens + u.cache_write_tokens)';

const USAGE_TIME = `COALESCE(u.ts_ms,
  CAST(ROUND((julianday(s.last_ts) - 2440587.5) * 86400000) AS INTEGER), s.updated_at)`;

const DIMENSION_SQL: Record<Exclude<UsageDimension, 'day'>, string> = {
  agent: 's.agent',
  account: 's.account',
  box: 's.box_id',
  project: 'COALESCE(s.project_key, s.project_repo_url)',
  host: 's.host_id',
  model: 'u.model',
  session: 's.key',
};

/**
 * A stored repo URL or key as it leaves this file. Rows written before ingest
 * stripped it can hold a credential in the URL; only `projectUrls`, whose values
 * go back into a WHERE, reads the column as stored.
 */
function repoName(v: unknown): string | null {
  const url = s(v);
  return url === null ? null : stripUserinfo(url);
}

const LABEL_SQL: Partial<Record<UsageDimension, string>> = {
  box: 'MAX(s.box_name)',
  project: 'MAX(s.project_repo_url)',
  session: 'MAX(s.title)',
};

const SUMS = `COALESCE(SUM(u.input_tokens), 0) AS input, COALESCE(SUM(u.output_tokens), 0) AS output,
  COALESCE(SUM(u.cache_read_tokens), 0) AS cache_read, COALESCE(SUM(u.cache_write_tokens), 0) AS cache_write,
  COUNT(*) AS messages, COUNT(DISTINCT u.session_key) AS sessions`;

function totalsOf(r: Row): UsageTotals {
  const t = {
    inputTokens: n(r.input),
    outputTokens: n(r.output),
    cacheReadTokens: n(r.cache_read),
    cacheWriteTokens: n(r.cache_write),
  };
  return {
    ...t,
    totalTokens: t.inputTokens + t.outputTokens + t.cacheReadTokens + t.cacheWriteTokens,
    messages: n(r.messages),
    sessions: n(r.sessions),
  };
}

/** `GET /api/v1/usage`: totals plus groups, over the usage rows joined to their session. */
const ACCOUNT_SCOPE = 'AND session_key IN (SELECT key FROM history_sessions WHERE account = ?)';

function usageReport(db: Db, q: UsageQuery): UsageReport {
  const where: string[] = [];
  const args: unknown[] = [];
  const org = organizationOf(q.scope);
  if (org !== null) {
    where.push('u.organization_id = ?');
    args.push(org);
  }
  const eq = (col: string, v: string | undefined): void => {
    if (v === undefined) return;
    where.push(`${col} = ?`);
    args.push(v);
  };
  eq('s.agent', q.agent);
  if (q.account !== undefined) {
    if (q.account.includes('/')) {
      eq('s.account', q.account);
    } else {
      // A bare id, as before 3a: that account of any agent.
      where.push("s.account LIKE ? ESCAPE '\\'");
      args.push(`%/${q.account.replace(/[\\%_]/g, (c) => `\\${c}`)}`);
    }
  }
  eq('s.host_id', q.host);
  eq('u.model', q.model);
  if (q.box !== undefined) {
    where.push('(s.box_id = ? OR s.box_name = ?)');
    args.push(q.box, q.box);
  }
  if (q.project !== undefined) {
    const exact = projectKeyOf(q.project);
    if (exact) {
      // A repo (URL or `host/owner/repo` key) names one project: a substring
      // would also count `owner/repo-tray`.
      where.push('COALESCE(s.project_key, s.project_repo_url) = ?');
      args.push(exact);
    } else {
      const like = `%${q.project.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
      where.push("(s.project_repo_url LIKE ? ESCAPE '\\' OR s.project_key LIKE ? ESCAPE '\\')");
      args.push(like, like);
    }
  }
  if (q.sinceMs !== undefined) {
    where.push(`${USAGE_TIME} >= ?`);
    args.push(q.sinceMs);
  }
  if (q.untilMs !== undefined) {
    where.push(`${USAGE_TIME} < ?`);
    args.push(q.untilMs);
  }
  const from = `FROM history_usage u JOIN history_sessions s ON s.key = u.session_key
    ${where.length ? `WHERE ${where.join(' AND ')}` : ''}`;
  const totals = totalsOf(db.prepare(`SELECT ${SUMS} ${from}`).get(...args) as Row);
  if (q.by.length === 0) return { totals, groups: [], truncated: false };

  // The offset is a clamped integer (the service), so it is inlined.
  const offsetMs = Math.trunc(q.tzOffsetMin) * 60_000;
  const exprOf = (d: UsageDimension): string =>
    d === 'day'
      ? `strftime('%Y-%m-%d', (${USAGE_TIME} + ${String(offsetMs)}) / 1000, 'unixepoch')`
      : DIMENSION_SQL[d];
  const keyCols = q.by.map((d, i) => `${exprOf(d)} AS k${String(i)}`);
  const labelCols = q.by.flatMap((d, i) =>
    LABEL_SQL[d] ? [`${LABEL_SQL[d]!} AS l${String(i)}`] : [],
  );
  const groupBy = q.by.map((_, i) => `k${String(i)}`).join(', ');
  // Newest days first, so a truncated report keeps the recent ones; they are
  // put back in time order below. Everything else by size.
  const dayCols = q.by.flatMap((d, i) => (d === 'day' ? [`k${String(i)}`] : []));
  const order = [
    ...dayCols.map((c) => `${c} DESC`),
    '(input + output + cache_read + cache_write) DESC',
    groupBy,
  ].join(', ');
  const rows = db
    .prepare(
      `SELECT ${[...keyCols, ...labelCols, SUMS].join(', ')} ${from}
       GROUP BY ${groupBy} ORDER BY ${order} LIMIT ?`,
    )
    .all(...args, q.limit + 1) as Row[];
  const kept = rows.slice(0, q.limit);
  if (dayCols.length > 0) {
    const col = dayCols[0]!;
    // Stable: within a day the size order stays.
    kept.sort((a, b) => String(a[col] ?? '').localeCompare(String(b[col] ?? '')));
  }
  const groups = kept.map((r) => {
    const keys: Partial<Record<UsageDimension, string | null>> = {};
    const labels: Partial<Record<UsageDimension, string | null>> = {};
    q.by.forEach((d, i) => {
      const out = d === 'project' ? repoName : s;
      keys[d] = out(r[`k${String(i)}`]);
      if (LABEL_SQL[d]) labels[d] = out(r[`l${String(i)}`]);
    });
    return { keys, labels, ...totalsOf(r) };
  });
  return { totals, groups, truncated: rows.length > q.limit };
}

export async function openSqliteHistoryRepo(
  path: string,
  options: HistoryRepoOptions = {},
): Promise<HistoryRepo> {
  const { DatabaseSync } = await import('node:sqlite');
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path) as unknown as Db;
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA busy_timeout = 5000');
  db.exec(SCHEMA);
  migrateUsage(db, options);
  // A re-parse keeps a session's usage rows here until it finishes: usage
  // outlives the transcript, so a crash mid-way must not lose them.
  db.exec(
    'CREATE TABLE IF NOT EXISTS history_usage_backup (session_key TEXT PRIMARY KEY, rows_json TEXT NOT NULL)',
  );
  ensureTenantColumns(db, HISTORY_TENANT_TABLES, { index: false });
  tenantIndexes(db);
  // Full-text over turn text, for Phase 2's search. Optional: a node built
  // without FTS5 still ingests.
  let fts = true;
  try {
    db.exec(
      `CREATE VIRTUAL TABLE IF NOT EXISTS history_turns_fts USING fts5(text, content='history_turns', content_rowid='id')`,
    );
  } catch {
    fts = false;
  }

  const live = liveStatements(db);
  const liveGet = (key: string, filter: TenantFilter): Row | undefined => {
    const o = orgWhere(filter);
    return db
      .prepare(`SELECT * FROM history_live WHERE session_key = ?${o.sql}`)
      .get(key, ...o.args) as Row | undefined;
  };
  // The newest limits any session on the subscription reported, by the
  // record's own time (ingest time breaks a tie, and stands in for a missing one).
  const limitsGet = (account: string, filter: TenantFilter): Row | undefined => {
    const o = orgWhere(filter, 'l.');
    return db
      .prepare(
        `SELECT l.limits, l.limits_ts, l.updated_at FROM history_live l
           JOIN history_sessions s ON s.key = l.session_key
         WHERE s.account = ? AND l.limits IS NOT NULL${o.sql}
         ORDER BY COALESCE(l.limits_ts, '') DESC, l.updated_at DESC LIMIT 1`,
      )
      .get(account, ...o.args) as Row | undefined;
  };
  // Auth evidence is per (account, box), stamped at ingest with the account
  // the box ran on then: a session resumed on another account after a switch
  // keeps its first `history_sessions.account`, its new events do not.
  // An (account, box) row of another organization is never updated: the conflict
  // leaves it as it is.
  const authFail = db.prepare(
    `INSERT INTO history_auth (account, box, fail_ts, fail_error, fail_source, organization_id, team_id)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
     ON CONFLICT(account, box) DO UPDATE SET fail_ts = ?3, fail_error = ?4, fail_source = ?5
     WHERE history_auth.organization_id = ?6 AND (history_auth.fail_ts IS NULL OR history_auth.fail_ts <= ?3)`,
  );
  const authOk = db.prepare(
    `INSERT INTO history_auth (account, box, ok_ts, organization_id, team_id) VALUES (?1, ?2, ?3, ?4, ?5)
     ON CONFLICT(account, box) DO UPDATE SET ok_ts = ?3
     WHERE history_auth.organization_id = ?4 AND (history_auth.ok_ts IS NULL OR history_auth.ok_ts <= ?3)`,
  );
  const authGet = (account: string, filter: TenantFilter): Row[] => {
    const o = orgWhere(filter);
    return db
      .prepare(
        `SELECT box, fail_ts, fail_error, fail_source, ok_ts FROM history_auth WHERE account = ?${o.sql} ORDER BY box`,
      )
      .all(account, ...o.args) as Row[];
  };
  const liveSums = (key: string, filter: TenantFilter): Row => {
    const o = orgWhere(filter);
    return db
      .prepare(
        `SELECT COUNT(*) AS c, SUM(input_tokens) AS i, SUM(output_tokens) AS o, SUM(cache_read_tokens) AS cr,
           SUM(cache_write_tokens) AS cw, SUM(cost_usd) AS cost, MAX(ts) AS ts
         FROM history_usage WHERE session_key = ?${o.sql}`,
      )
      .get(key, ...o.args) as Row;
  };
  // A session that is not a child of another (a subagent's or fork's) first:
  // the fallback for a box whose ctl reports no session id.
  const latestOfBox = (boxId: string, agent: string, filter: TenantFilter): Row | undefined => {
    const o = orgWhere(filter);
    return db
      .prepare(
        `SELECT key FROM history_sessions WHERE box_id = ? AND agent = ? AND purged_at IS NULL${o.sql}
         ORDER BY parent_session_id IS NOT NULL, COALESCE(last_ts, '') DESC, updated_at DESC LIMIT 1`,
      )
      .get(boxId, agent, ...o.args) as Row | undefined;
  };
  /** The organization a session's derived rows (spans, usage backup) are stamped with. */
  const sessionTenant = (key: string): TenantScope =>
    tenantOfRow(
      db.prepare('SELECT organization_id, team_id FROM history_sessions WHERE key = ?').get(key) as
        | Row
        | undefined,
    );

  const tx = <T>(fn: () => T): T => {
    db.exec('BEGIN IMMEDIATE');
    try {
      const r = fn();
      db.exec('COMMIT');
      return r;
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
  };

  const usageRowsOf = (key: string, t: TenantScope): Row[] =>
    db
      .prepare('SELECT * FROM history_usage WHERE session_key = ? AND organization_id = ?')
      .all(key, t.organizationId) as Row[];
  /** Put a session's backed-up usage rows back and drop the backup. Inside a transaction. */
  const restoreUsageFromBackup = (key: string): void => {
    const b = db
      .prepare('SELECT rows_json FROM history_usage_backup WHERE session_key = ?')
      .get(key) as Row | undefined;
    if (!b) return;
    const t = sessionTenant(key);
    // A backup taken before the tenant columns carries none: the session's own.
    const rows = (JSON.parse(String(b.rows_json)) as Row[]).map(
      (r): Row => ({
        ...r,
        organization_id: r.organization_id ?? t.organizationId,
        team_id: r.organization_id === undefined ? t.teamId : r.team_id,
      }),
    );
    db.prepare('DELETE FROM history_usage WHERE session_key = ? AND organization_id = ?').run(
      key,
      t.organizationId,
    );
    // Only the columns the table still has: a later migration may have changed them.
    const have = columns(db, 'history_usage');
    const cols = rows[0] ? Object.keys(rows[0]).filter((c) => have.has(c)) : [];
    const ins = cols.length
      ? db.prepare(
          `INSERT INTO history_usage (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`,
        )
      : null;
    for (const r of rows) ins?.run(...cols.map((c) => r[c]));
    db.prepare('DELETE FROM history_usage_backup WHERE session_key = ?').run(key);
  };
  // A hub that stopped mid re-parse: its sessions get their usage back, and
  // stay stale (unstamped), so the next run redoes them.
  for (const r of db.prepare('SELECT session_key FROM history_usage_backup').all() as Row[]) {
    try {
      tx(() => restoreUsageFromBackup(String(r.session_key)));
    } catch {
      // Never fail the repo's open over one session: its backup stays for next time.
    }
  }

  const insertChunk = db.prepare(
    `INSERT INTO history_chunks (file_id, generation, start_offset, end_offset, archive_key, codec, sealed, deduped, ends_nl, stored_bytes,
       organization_id, team_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const dropSameStart = db.prepare(
    'DELETE FROM history_chunks WHERE file_id = ? AND generation = ? AND start_offset = ?',
  );
  // Idempotent on (file, generation, start): a frame retried after a failure
  // between this insert and the offset update replaces its earlier row
  // instead of duplicating its bytes.
  const addChunkSync = (c: NewChunk, scope: TenantScope): number => {
    dropSameStart.run(c.fileId, c.generation, c.start);
    return Number(
      insertChunk.run(
        c.fileId,
        c.generation,
        c.start,
        c.end,
        c.key,
        c.codec,
        c.sealed ? 1 : 0,
        c.deduped ? 1 : 0,
        c.endsWithNewline ? 1 : 0,
        c.storedBytes,
        ...tenantArgs(scope),
      ).lastInsertRowid,
    );
  };

  const deleteTurnsOfFile = (fileId: number, usage = true): void => {
    db.prepare(
      'UPDATE history_sessions SET spans_dirty = 1 WHERE key IN (SELECT DISTINCT session_key FROM history_turns WHERE file_id = ?)',
    ).run(fileId);
    if (fts) {
      db.prepare(
        `INSERT INTO history_turns_fts(history_turns_fts, rowid, text)
         SELECT 'delete', id, text FROM history_turns WHERE file_id = ? AND text IS NOT NULL`,
      ).run(fileId);
    }
    db.prepare('DELETE FROM history_turns WHERE file_id = ?').run(fileId);
    if (usage) {
      // Derived like usage: a reset or a re-parse writes them again; a purge keeps them.
      db.prepare('DELETE FROM history_usage WHERE file_id = ?').run(fileId);
      db.prepare('DELETE FROM perf_turns WHERE file_id = ?').run(fileId);
      db.prepare('DELETE FROM perf_api_errors WHERE file_id = ?').run(fileId);
    }
  };

  /**
   * Recompute a session's intervals from its turns. Spans that end before its
   * earliest turn are kept: they are a purged past the turns no longer hold.
   */
  const refreshSpansOf = (key: string): void => {
    const t = sessionTenant(key);
    const org = t.organizationId;
    const first = db
      .prepare(
        'SELECT MIN(ts_ms) AS m FROM history_turns WHERE session_key = ? AND organization_id = ? AND ts_ms IS NOT NULL',
      )
      .get(key, org) as Row | undefined;
    if (first?.m !== null && first?.m !== undefined) {
      db.prepare(
        'DELETE FROM history_spans WHERE session_key = ? AND organization_id = ? AND last_ms >= ?',
      ).run(key, org, n(first.m));
      const rows = db
        .prepare(
          `SELECT ts_ms, kind, role, auto FROM history_turns
           WHERE session_key = ? AND organization_id = ? AND ts_ms IS NOT NULL ORDER BY ts_ms, id`,
        )
        .all(key, org) as Row[];
      const spans = activeIntervals(
        rows.map((r) => ({
          at: n(r.ts_ms),
          kind: turnKindOf(String(r.kind), s(r.role), n(r.auto) === 1),
        })),
      );
      const ins = db.prepare(
        'INSERT OR REPLACE INTO history_spans (session_key, start_ms, last_ms, organization_id, team_id) VALUES (?, ?, ?, ?, ?)',
      );
      // Stored as the last row's time; readers add the tail back.
      for (const sp of spans) ins.run(key, sp.start, sp.end - DEFAULT_TAIL_MS, ...tenantArgs(t));
    }
    db.prepare('UPDATE history_sessions SET spans_dirty = 0 WHERE key = ?').run(key);
  };
  /** Delete a session's files with their chunks and turns (its usage stays). */
  const dropFilesOf = (key: string): string[] => {
    const files = (
      db
        .prepare('SELECT id FROM history_files WHERE session_key = ? AND organization_id = ?')
        .all(key, sessionTenant(key).organizationId) as Row[]
    ).map((r) => n(r.id));
    const keys: string[] = [];
    for (const id of files) {
      for (const c of db
        .prepare('SELECT id, archive_key FROM history_chunks WHERE file_id = ?')
        .all(id) as Row[]) {
        keys.push(String(c.archive_key));
        db.prepare('DELETE FROM history_chunk_blobs WHERE chunk_id = ?').run(n(c.id));
      }
      db.prepare('DELETE FROM history_chunks WHERE file_id = ?').run(id);
      deleteTurnsOfFile(id, false);
      db.prepare('DELETE FROM history_files WHERE id = ?').run(id);
    }
    return keys;
  };

  const perfRetentionMs = Math.max(1, options.perfRetentionDays ?? 7) * 86_400_000;
  const sessionPlacement = db.prepare(
    `SELECT agent, box_id, COALESCE(perf_provider, provider) AS provider, perf_size, perf_location,
       organization_id, team_id
     FROM history_sessions WHERE key = ?`,
  );
  // Merged across a turn's lines: output = max, start = min, end = max.
  const turnUpsert = db.prepare(
    `INSERT INTO perf_turns (session_key, turn_id, file_id, box_id, agent, model, provider, size, location,
       output_tokens, start_ms, end_ms, ttft_ms, minute, organization_id, team_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(session_key, turn_id) DO UPDATE SET
       output_tokens = MAX(perf_turns.output_tokens, excluded.output_tokens),
       start_ms = MIN(perf_turns.start_ms, excluded.start_ms),
       end_ms = MAX(perf_turns.end_ms, excluded.end_ms),
       minute = MIN(perf_turns.minute, excluded.minute),
       ttft_ms = COALESCE(excluded.ttft_ms, perf_turns.ttft_ms),
       model = COALESCE(excluded.model, perf_turns.model)`,
  );
  // An error logged before any model line (a claude retry, an opencode retry
  // part) names no model: it takes the model of the session's turn nearest in
  // time, and a later turn fills the errors before it still without one.
  const nearestModel = db.prepare(
    'SELECT model FROM perf_turns WHERE session_key = ? AND model IS NOT NULL ORDER BY ABS(start_ms - ?) LIMIT 1',
  );
  // The turn after a model-less error is the request it was retrying.
  const fillErrorModel = db.prepare(
    'UPDATE perf_api_errors SET model = ? WHERE session_key = ? AND model IS NULL AND ts_ms <= ?',
  );
  const errorInsert = db.prepare(
    `INSERT OR REPLACE INTO perf_api_errors (file_id, at, session_key, box_id, agent, model, provider, size, location,
       category, fatal, status, ts_ms, minute, organization_id, team_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  /** Writes one session's throughput and API-error records, inside the caller's transaction. */
  const perfWriter = (
    sessionKey: string,
    fileId: number,
  ): ((r: Extract<HistoryRecord, { kind: 'throughput' | 'api-error' }>) => void) => {
    // false: the session has no row (nothing to place the records under).
    let place: Row | false | null = null;
    const cutoff = (options.now ?? nowMs)() - perfRetentionMs;
    return (r) => {
      place ??= (sessionPlacement.get(sessionKey) as Row | undefined) ?? false;
      if (!place) return;
      // The session's own organization and team: its perf rows are its.
      const tenant = [
        s(place.organization_id) ?? DEFAULT_TENANT_SCOPE.organizationId,
        s(place.team_id),
      ];
      const common = [
        s(place.box_id),
        String(place.agent),
        r.model ?? null,
        s(place.provider),
        s(place.perf_size),
        s(place.perf_location),
      ];
      if (r.kind === 'throughput') {
        if (r.startMs < cutoff || !(r.endMs > r.startMs)) return;
        if (r.model) fillErrorModel.run(r.model, sessionKey, Math.round(r.endMs));
        turnUpsert.run(
          sessionKey,
          r.turnId,
          fileId,
          ...common,
          Math.round(r.outputTokens),
          Math.round(r.startMs),
          Math.round(r.endMs),
          r.ttftMs !== undefined ? Math.round(r.ttftMs) : null,
          minuteOf(r.startMs),
          ...tenant,
        );
        return;
      }
      const t = epochMs(r.ts);
      if (t === null || t < cutoff) return;
      const model =
        r.model ?? s((nearestModel.get(sessionKey, t) as Row | undefined)?.model) ?? null;
      errorInsert.run(
        fileId,
        r.at,
        sessionKey,
        common[0],
        common[1],
        model,
        ...common.slice(3),
        r.category,
        r.fatal ? 1 : 0,
        r.status ?? null,
        t,
        minuteOf(t),
        ...tenant,
      );
    };
  };

  return {
    async getFile(originKey, agent, p, filter) {
      const o = orgWhere(filter);
      const r = db
        .prepare(
          `SELECT * FROM history_files WHERE origin_key = ? AND agent = ? AND path = ?${o.sql}`,
        )
        .get(originKey, agent, p, ...o.args) as Row | undefined;
      return r ? toFile(r) : null;
    },
    async getFileById(id) {
      const r = db.prepare('SELECT * FROM history_files WHERE id = ?').get(id) as Row | undefined;
      return r ? toFile(r) : null;
    },
    async createFile(f, scope) {
      const id = Number(
        db
          .prepare(
            `INSERT INTO history_files (origin_key, agent, path, session_key, generation, byte_offset, sha256, parse_state, child, updated_at,
               organization_id, team_id)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            f.originKey,
            f.agent,
            f.path,
            f.sessionKey,
            f.generation,
            f.offset,
            f.sha256,
            f.parseState ? JSON.stringify(f.parseState) : null,
            f.child ? 1 : 0,
            f.updatedAt,
            ...tenantArgs(scope),
          ).lastInsertRowid,
      );
      return { ...f, id, ...scope };
    },
    async updateFile(id, patch) {
      const sets: string[] = [];
      const vals: unknown[] = [];
      const col = (c: string, v: unknown): void => {
        sets.push(`${c} = ?`);
        vals.push(v);
      };
      if (patch.generation !== undefined) col('generation', patch.generation);
      if (patch.offset !== undefined) col('byte_offset', patch.offset);
      if (patch.sha256 !== undefined) col('sha256', patch.sha256);
      if (patch.parseState !== undefined) {
        col('parse_state', patch.parseState ? JSON.stringify(patch.parseState) : null);
      }
      if (patch.updatedAt !== undefined) col('updated_at', patch.updatedAt);
      if (sets.length === 0) return;
      db.prepare(`UPDATE history_files SET ${sets.join(', ')} WHERE id = ?`).run(...vals, id);
    },
    async clearFileRecords(fileId) {
      tx(() => deleteTurnsOfFile(fileId));
    },
    async getSession(key, filter) {
      const o = orgWhere(filter);
      const r = db
        .prepare(`SELECT * FROM history_sessions WHERE key = ?${o.sql}`)
        .get(key, ...o.args) as Row | undefined;
      return r ? toSession(r) : null;
    },
    async upsertSession(x, scope) {
      // A key another organization holds is left alone: its row is not this write's.
      db.prepare(
        `INSERT INTO history_sessions (key, agent, session_id, box_id, box_name, provider, host_id, project_repo_url,
           project_key, account, user_id, parent_session_id, first_ts, last_ts, title, turns, input_tokens,
           output_tokens, parser_version, created_at, updated_at, organization_id, team_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET box_id = excluded.box_id, box_name = excluded.box_name,
           provider = excluded.provider, host_id = excluded.host_id, project_repo_url = excluded.project_repo_url,
           project_key = excluded.project_key, account = COALESCE(history_sessions.account, excluded.account),
           user_id = COALESCE(history_sessions.user_id, excluded.user_id),
           parent_session_id = excluded.parent_session_id, parser_version = excluded.parser_version,
           purged_at = NULL, updated_at = excluded.updated_at
         WHERE history_sessions.organization_id = excluded.organization_id`,
      ).run(
        x.key,
        x.agent,
        x.sessionId,
        x.boxId,
        x.boxName,
        x.provider,
        x.hostId,
        x.projectRepoUrl,
        x.projectRepoUrl ? (repoKey(x.projectRepoUrl) ?? null) : null,
        x.account,
        x.userId,
        x.parentSessionId,
        x.firstTs,
        x.lastTs,
        x.title,
        x.turns,
        x.inputTokens,
        x.outputTokens,
        x.parserVersion,
        x.createdAt,
        x.updatedAt,
        ...tenantArgs(scope),
      );
    },
    async listSessions(filter) {
      const o = orgWhere(filter);
      return (
        db
          .prepare(
            `SELECT * FROM history_sessions${o.sql ? ` WHERE ${o.sql.slice(5)}` : ''} ORDER BY updated_at DESC`,
          )
          .all(...o.args) as Row[]
      ).map(toSession);
    },
    async addChunk(c, scope) {
      return addChunkSync(c, scope);
    },
    async listChunks(fileId, generation) {
      return (
        db
          .prepare(
            'SELECT * FROM history_chunks WHERE file_id = ? AND generation = ? ORDER BY start_offset',
          )
          .all(fileId, generation) as Row[]
      ).map(toChunk);
    },
    async replaceChunks(removeIds, sealed, blobShas, scope) {
      tx(() => {
        const del = db.prepare('DELETE FROM history_chunks WHERE id = ?');
        const delRefs = db.prepare('DELETE FROM history_chunk_blobs WHERE chunk_id = ?');
        for (const id of removeIds) {
          del.run(id);
          delRefs.run(id);
        }
        const id = addChunkSync(sealed, scope);
        const ref = db.prepare(
          'INSERT OR IGNORE INTO history_chunk_blobs (chunk_id, sha256, organization_id, team_id) VALUES (?, ?, ?, ?)',
        );
        for (const sha of blobShas) ref.run(id, sha, ...tenantArgs(scope));
      });
    },
    async putBlob(sha, bytes, scope) {
      // Content-addressed: the first writer's stamp stays, and a blob is only ever
      // read through a chunk of the reader's own organization.
      db.prepare(
        'INSERT OR IGNORE INTO history_blobs (sha256, bytes, organization_id, team_id) VALUES (?, ?, ?, ?)',
      ).run(sha, bytes, ...tenantArgs(scope));
    },
    async getBlob(sha) {
      const r = db.prepare('SELECT bytes FROM history_blobs WHERE sha256 = ?').get(sha) as
        | Row
        | undefined;
      return r ? Buffer.from(r.bytes as Uint8Array) : null;
    },
    async insertRecords(sessionKey, fileId, records, scope) {
      const org = scope.organizationId;
      const tenant = tenantArgs(scope);
      tx(() => {
        db.prepare(
          'UPDATE history_sessions SET spans_dirty = 1 WHERE key = ? AND organization_id = ?',
        ).run(sessionKey, org);
        const turn = db.prepare(
          `INSERT OR IGNORE INTO history_turns (session_key, file_id, at, seq, kind, role, name, text, ts, ts_ms, auto,
             organization_id, team_id)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        );
        const ftsIns = fts
          ? db.prepare('INSERT INTO history_turns_fts (rowid, text) VALUES (?, ?)')
          : null;
        // A message repeats over several lines (claude writes one per content
        // block), and older claude versions count only the first block's
        // output on the first: keep the largest of each count, and the first
        // line's time.
        const usage = db.prepare(
          `INSERT INTO history_usage (session_key, message_id, file_id, model, input_tokens, output_tokens,
             cache_read_tokens, cache_write_tokens, ts, ts_ms, cost_usd, organization_id, team_id)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(session_key, message_id) DO UPDATE SET
             input_tokens = MAX(history_usage.input_tokens, excluded.input_tokens),
             output_tokens = MAX(history_usage.output_tokens, excluded.output_tokens),
             cache_read_tokens = MAX(history_usage.cache_read_tokens, excluded.cache_read_tokens),
             cache_write_tokens = MAX(history_usage.cache_write_tokens, excluded.cache_write_tokens),
             cost_usd = COALESCE(MAX(history_usage.cost_usd, excluded.cost_usd), history_usage.cost_usd, excluded.cost_usd)
           WHERE history_usage.organization_id = excluded.organization_id`,
        );
        const meta = db.prepare(
          'UPDATE history_sessions SET title = ? WHERE key = ? AND organization_id = ?',
        );
        const seqAt = new Map<number, number>();
        const perf = perfWriter(sessionKey, fileId);
        for (const r of records) {
          if (r.kind === 'throughput' || r.kind === 'api-error') {
            perf(r);
            continue;
          }
          if (r.kind === 'usage') {
            usage.run(
              sessionKey,
              r.messageId,
              fileId,
              r.model ?? null,
              r.inputTokens,
              r.outputTokens,
              r.cacheReadTokens,
              r.cacheWriteTokens,
              r.ts ?? null,
              epochMs(r.ts),
              r.costUsd ?? null,
              ...tenant,
            );
            continue;
          }
          if (
            r.kind === 'activity' ||
            r.kind === 'totals' ||
            r.kind === 'context' ||
            r.kind === 'limits'
          ) {
            live.apply(sessionKey, r, nowMs(), scope);
            continue;
          }
          // Auth evidence goes through `recordAuth`, keyed by the box's account.
          if (r.kind === 'auth') continue;
          if (r.kind === 'meta') {
            if (r.title) meta.run(r.title, sessionKey, org);
            continue;
          }
          const seq = seqAt.get(r.at) ?? 0;
          seqAt.set(r.at, seq + 1);
          const res = turn.run(
            sessionKey,
            fileId,
            r.at,
            seq,
            r.kind,
            r.kind === 'turn' ? r.role : null,
            r.kind === 'tool' ? r.name : null,
            r.kind === 'turn' ? r.text : null,
            r.ts ?? null,
            epochMs(r.ts),
            r.kind === 'turn' && r.role === 'user'
              ? (r.auto ?? isInjectedPrompt(r.text))
                ? 1
                : 0
              : null,
            ...tenant,
          ) as { changes?: number | bigint; lastInsertRowid: number | bigint };
          if (ftsIns && r.kind === 'turn' && Number(res.changes ?? 0) > 0) {
            ftsIns.run(Number(res.lastInsertRowid), r.text);
          }
        }
      });
    },
    async refreshSessionTotals(key, nowMs, filter) {
      const o = orgWhere(filter);
      // Only the session's own organization's rows count toward it.
      db.prepare(
        `UPDATE history_sessions SET
           turns = (SELECT COUNT(*) FROM history_turns t WHERE t.session_key = ?1
             AND t.organization_id = history_sessions.organization_id AND t.kind = 'turn'),
           input_tokens = COALESCE((SELECT SUM(u.input_tokens) FROM history_usage u WHERE u.session_key = ?1
             AND u.organization_id = history_sessions.organization_id), 0),
           output_tokens = COALESCE((SELECT SUM(u.output_tokens) FROM history_usage u WHERE u.session_key = ?1
             AND u.organization_id = history_sessions.organization_id), 0),
           first_ts = COALESCE((SELECT MIN(t.ts) FROM history_turns t WHERE t.session_key = ?1
             AND t.organization_id = history_sessions.organization_id), first_ts),
           last_ts = COALESCE((SELECT MAX(t.ts) FROM history_turns t WHERE t.session_key = ?1
             AND t.organization_id = history_sessions.organization_id), last_ts),
           title = COALESCE(title, (SELECT substr(t.text, 1, 120) FROM history_turns t
             WHERE t.session_key = ?1 AND t.organization_id = history_sessions.organization_id
               AND t.kind = 'turn' AND t.role = 'user' ORDER BY t.file_id, t.at LIMIT 1)),
           updated_at = ?2
         WHERE key = ?1${o.sql}`,
      ).run(key, nowMs, ...o.args);
    },
    async idleUnsealedFiles(beforeMs) {
      return (
        db
          .prepare(
            `SELECT DISTINCT f.id FROM history_files f JOIN history_chunks c
               ON c.file_id = f.id AND c.generation = f.generation AND c.sealed = 0
             WHERE f.updated_at < ?`,
          )
          .all(beforeMs) as Row[]
      ).map((r) => n(r.id));
    },
    async expiredSessions(beforeMs) {
      return (
        db
          .prepare('SELECT key FROM history_sessions WHERE updated_at < ? AND purged_at IS NULL')
          .all(beforeMs) as Row[]
      ).map((r) => String(r.key));
    },
    async purgeSession(key, nowMs) {
      return tx(() => {
        // The intervals outlive the turns, so the usage dashboard's hours do too.
        refreshSpansOf(key);
        const keys = dropFilesOf(key);
        const org = sessionTenant(key).organizationId;
        db.prepare('DELETE FROM history_turns WHERE session_key = ? AND organization_id = ?').run(
          key,
          org,
        );
        db.prepare('DELETE FROM history_live WHERE session_key = ? AND organization_id = ?').run(
          key,
          org,
        );
        db.prepare('UPDATE history_sessions SET purged_at = ?, spans_dirty = 0 WHERE key = ?').run(
          nowMs,
          key,
        );
        return keys;
      });
    },
    async sessionsWithoutAccount(afterKey, limit) {
      return (
        db
          .prepare(
            'SELECT key, box_id, agent FROM history_sessions WHERE account IS NULL AND box_id IS NOT NULL AND key > ? ORDER BY key LIMIT ?',
          )
          .all(afterKey, limit) as Row[]
      ).map((r) => ({ key: String(r.key), boxId: String(r.box_id), agent: String(r.agent) }));
    },
    async backupUsage(key) {
      const t = sessionTenant(key);
      db.prepare(
        // A backup left by a failed run is the only copy of the rows from before it: keep it.
        'INSERT OR IGNORE INTO history_usage_backup (session_key, rows_json, organization_id, team_id) VALUES (?, ?, ?, ?)',
      ).run(key, JSON.stringify(usageRowsOf(key, t)), ...tenantArgs(t));
    },
    async restoreUsageBackup(key) {
      tx(() => restoreUsageFromBackup(key));
    },
    async dropUsageBackup(key) {
      db.prepare('DELETE FROM history_usage_backup WHERE session_key = ?').run(key);
    },
    async sessionsWithoutUser(afterKey, limit) {
      return (
        db
          .prepare(
            'SELECT key, box_id, host_id FROM history_sessions WHERE user_id IS NULL AND key > ? ORDER BY key LIMIT ?',
          )
          .all(afterKey, limit) as Row[]
      ).map((r) => ({ key: String(r.key), boxId: s(r.box_id), hostId: s(r.host_id) }));
    },
    async setSessionUser(key, userId) {
      db.prepare('UPDATE history_sessions SET user_id = ? WHERE key = ? AND user_id IS NULL').run(
        userId,
        key,
      );
    },
    async setSessionAccount(key, account) {
      db.prepare('UPDATE history_sessions SET account = ? WHERE key = ? AND account IS NULL').run(
        account,
        key,
      );
    },
    async sessionsWithoutPlacement(afterKey, limit) {
      return (
        db
          .prepare(
            'SELECT key, box_id FROM history_sessions WHERE perf_placed = 0 AND box_id IS NOT NULL AND purged_at IS NULL AND key > ? ORDER BY key LIMIT ?',
          )
          .all(afterKey, limit) as Row[]
      ).map((r) => ({ key: String(r.key), boxId: String(r.box_id) }));
    },
    async setSessionPlacement(key, p, filter) {
      tx(() => {
        const o = orgWhere(filter);
        const r = db
          .prepare(
            `UPDATE history_sessions SET perf_provider = ?, perf_size = ?, perf_location = ?, perf_placed = 1
             WHERE key = ?${o.sql}`,
          )
          .run(p.provider, p.size ?? null, p.location ?? null, key, ...o.args) as {
          changes?: number | bigint;
        };
        // Another organization's session of this key: its perf rows are not this write's.
        if (Number(r.changes ?? 0) === 0) return;
        // Rows written before the stamp carry what the session had then.
        for (const t of ['perf_turns', 'perf_api_errors']) {
          db.prepare(
            `UPDATE ${t} SET provider = ?, size = ?, location = ? WHERE session_key = ?`,
          ).run(p.provider, p.size ?? null, p.location ?? null, key);
        }
      });
    },
    async markUnplaceable(key) {
      // 2: looked up and not found, so the backfill stops asking.
      db.prepare(
        'UPDATE history_sessions SET perf_placed = 2 WHERE key = ? AND perf_placed = 0',
      ).run(key);
    },
    async perfRowsOf(key) {
      return {
        turns: db.prepare('SELECT * FROM perf_turns WHERE session_key = ?').all(key) as Row[],
        errors: db.prepare('SELECT * FROM perf_api_errors WHERE session_key = ?').all(key) as Row[],
      };
    },
    async replacePerf(key, rows) {
      tx(() => {
        for (const [table, list] of [
          ['perf_turns', rows.turns],
          ['perf_api_errors', rows.errors],
        ] as const) {
          db.prepare(`DELETE FROM ${table} WHERE session_key = ?`).run(key);
          // Every row of a table has the same columns (`SELECT *`): one statement.
          const cols = list[0] ? Object.keys(list[0]) : [];
          const ins = cols.length
            ? db.prepare(
                `INSERT OR REPLACE INTO ${table} (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`,
              )
            : null;
          for (const r of list) ins?.run(...cols.map((c) => r[c]));
        }
      });
    },
    async usage(q) {
      return usageReport(db, q);
    },
    async usageSpans(q) {
      if (q.idleGapMs !== DEFAULT_IDLE_GAP_MS) {
        throw new Error(`history_spans are cut at ${String(DEFAULT_IDLE_GAP_MS)} ms`);
      }
      const acct = q.account !== undefined;
      const o = orgWhere(q.scope);
      return (
        db
          .prepare(
            `SELECT session_key, start_ms, last_ms FROM history_spans
             WHERE last_ms >= ? AND start_ms < ?${o.sql} ${acct ? ACCOUNT_SCOPE : ''}`,
          )
          .all(q.sinceMs, q.untilMs, ...o.args, ...(acct ? [q.account] : [])) as Row[]
      ).map((r) => ({
        sessionKey: String(r.session_key),
        start: n(r.start_ms),
        last: n(r.last_ms),
      }));
    },
    async usageTokens(q) {
      const acct = q.account !== undefined;
      const o = orgWhere(q.scope, 'u.');
      const int = (v: number): string => {
        if (!Number.isSafeInteger(v)) throw new Error(`not an integer: ${String(v)}`);
        return String(v);
      };
      // Newest segment first; the numbers are inlined, so checked to be integers.
      const offset = q.zone.length
        ? `CASE ${[...q.zone]
            .reverse()
            .map((z) => `WHEN ${USAGE_TIME} >= ${int(z.fromMs)} THEN ${int(z.offsetMs)}`)
            .join(' ')} ELSE ${int(q.zone[0]!.offsetMs)} END`
        : '0';
      return (
        db
          .prepare(
            // Grouped by model, by the long-context tier of each message's prompt and by
            // whether it reported a cost too: each group is priced one way.
            `SELECT u.session_key AS session_key, (${USAGE_TIME} + ${offset}) / 86400000 AS d,
               u.model AS model,
               (CASE WHEN ${PROMPT} > ${PROMPT_TIERS[1]} THEN 2 WHEN ${PROMPT} > ${PROMPT_TIERS[0]} THEN 1 ELSE 0 END) AS tier,
               (u.cost_usd IS NOT NULL) AS has_cost,
               SUM(u.input_tokens + u.output_tokens + u.cache_read_tokens + u.cache_write_tokens) AS tok,
               SUM(u.input_tokens) AS inp, SUM(u.output_tokens) AS outp,
               SUM(u.cache_read_tokens) AS cr, SUM(u.cache_write_tokens) AS cw,
               SUM(u.cost_usd) AS cost
             FROM history_usage u JOIN history_sessions s ON s.key = u.session_key
             WHERE ((u.ts_ms >= ? AND u.ts_ms < ?)
               OR (u.ts_ms IS NULL AND ${USAGE_TIME} >= ? AND ${USAGE_TIME} < ?))${o.sql}
               ${acct ? 'AND s.account = ?' : ''}
             GROUP BY session_key, d, model, tier, has_cost`,
          )
          .all(
            q.sinceMs,
            q.untilMs,
            q.sinceMs,
            q.untilMs,
            ...o.args,
            ...(acct ? [q.account] : []),
          ) as Row[]
      ).map((r) => ({
        sessionKey: String(r.session_key),
        day: n(r.d),
        tokens: n(r.tok),
        costUsd: r.cost === null || r.cost === undefined ? null : n(r.cost),
        model: r.model === null || r.model === undefined ? null : String(r.model),
        input: n(r.inp),
        output: n(r.outp),
        cacheRead: n(r.cr),
        cacheWrite: n(r.cw),
        promptTier: n(r.tier),
      }));
    },
    async refreshSpans(limit, parserVersions = {}) {
      // A session behind its agent's parser is (or will be) re-parsed: its turns
      // may be half there, so its spans wait for the re-parse to finish.
      const keys = (
        db
          .prepare('SELECT key, agent, parser_version FROM history_sessions WHERE spans_dirty = 1')
          .all() as Row[]
      )
        .filter((r) => n(r.parser_version) >= (parserVersions[String(r.agent)] ?? 0))
        .slice(0, Math.max(1, Math.trunc(limit)))
        .map((r) => String(r.key));
      for (const key of keys) tx(() => refreshSpansOf(key));
      return keys.length;
    },
    async sessionSpans(key) {
      return (
        db
          .prepare('SELECT start_ms, last_ms FROM history_spans WHERE session_key = ?')
          .all(key) as Row[]
      ).map((r) => ({ sessionKey: key, start: n(r.start_ms), last: n(r.last_ms) }));
    },
    async restoreSpans(key, spans) {
      tx(() => {
        const t = sessionTenant(key);
        db.prepare('DELETE FROM history_spans WHERE session_key = ? AND organization_id = ?').run(
          key,
          t.organizationId,
        );
        const ins = db.prepare(
          'INSERT OR REPLACE INTO history_spans (session_key, start_ms, last_ms, organization_id, team_id) VALUES (?, ?, ?, ?, ?)',
        );
        for (const sp of spans) ins.run(key, sp.start, sp.last, ...tenantArgs(t));
        db.prepare('UPDATE history_sessions SET spans_dirty = 0 WHERE key = ?').run(key);
      });
    },
    async usageSessions(keys, filter) {
      const out: UsageSessionMeta[] = [];
      const str = (v: unknown): string | null => (v === null || v === undefined ? null : String(v));
      const o = orgWhere(filter);
      for (let i = 0; i < keys.length; i += 500) {
        const part = keys.slice(i, i + 500);
        const rows = db
          .prepare(
            `SELECT key, agent, session_id, box_id, box_name, provider, host_id,
               COALESCE(project_key, project_repo_url) AS project, account
             FROM history_sessions WHERE key IN (${part.map(() => '?').join(', ')})${o.sql}`,
          )
          .all(...part, ...o.args) as Row[];
        for (const r of rows) {
          out.push({
            key: String(r.key),
            agent: String(r.agent),
            sessionId: String(r.session_id),
            boxId: str(r.box_id),
            boxName: str(r.box_name),
            provider: str(r.provider),
            hostId: str(r.host_id),
            projectKey: repoName(r.project),
            account: str(r.account),
          });
        }
      }
      return out;
    },
    async deleteSession(key) {
      return tx(() => {
        const org = sessionTenant(key).organizationId;
        const keys = dropFilesOf(key);
        for (const t of ['history_turns', 'history_usage', 'history_live', 'history_spans']) {
          db.prepare(`DELETE FROM ${t} WHERE session_key = ? AND organization_id = ?`).run(
            key,
            org,
          );
        }
        db.prepare('DELETE FROM perf_turns WHERE session_key = ?').run(key);
        db.prepare('DELETE FROM perf_api_errors WHERE session_key = ?').run(key);
        db.prepare('DELETE FROM history_sessions WHERE key = ? AND organization_id = ?').run(
          key,
          org,
        );
        return keys;
      });
    },
    async staleParserSessions(agent, version, limit) {
      return (
        db
          .prepare(
            'SELECT key, parser_version, updated_at FROM history_sessions WHERE agent = ? AND parser_version < ? AND purged_at IS NULL ORDER BY updated_at DESC LIMIT ?',
          )
          .all(agent, version, limit) as Row[]
      ).map((r) => ({
        key: String(r.key),
        parserVersion: n(r.parser_version),
        updatedAt: n(r.updated_at),
      }));
    },
    async clearSessionTitle(key) {
      db.prepare('UPDATE history_sessions SET title = NULL WHERE key = ?').run(key);
    },
    async clearLive(key, filter) {
      const o = orgWhere(filter);
      db.prepare(`DELETE FROM history_live WHERE session_key = ?${o.sql}`).run(key, ...o.args);
    },
    async accountLimits(account, filter) {
      const r = limitsGet(account, filter);
      if (!r) return null;
      try {
        const stored = JSON.parse(String(r.limits)) as StoredLimits;
        return { ...stored, ts: s(r.limits_ts), updatedAt: n(r.updated_at) };
      } catch {
        return null;
      }
    },
    async recordAuth(e, scope) {
      if (e.kind === 'fail') {
        authFail.run(
          e.account,
          e.box,
          e.ts,
          e.error ?? null,
          e.source ?? 'transcript',
          ...tenantArgs(scope),
        );
      } else authOk.run(e.account, e.box, e.ts, ...tenantArgs(scope));
    },
    async accountAuth(account, filter) {
      return {
        boxes: authGet(account, filter).map((r) => ({
          box: String(r.box),
          failedAt: s(r.fail_ts),
          error: s(r.fail_error),
          ...(r.fail_ts ? { source: r.fail_source === 'box' ? 'box' : 'transcript' } : {}),
          okAt: s(r.ok_ts),
        })),
      };
    },
    async liveRow(key, filter) {
      const r = liveGet(key, filter);
      const u = liveSums(key, filter);
      if (!r && n(u.c) === 0) return null;
      return toLive(r, u);
    },
    async latestBoxSession(boxId, agent, filter) {
      const r = latestOfBox(boxId, agent, filter);
      return r ? String(r.key) : null;
    },
    async setSessionParserVersion(key, version) {
      db.prepare('UPDATE history_sessions SET parser_version = ? WHERE key = ?').run(version, key);
    },
    async gcBlobs() {
      const r = db
        .prepare(
          'DELETE FROM history_blobs WHERE sha256 NOT IN (SELECT DISTINCT sha256 FROM history_chunk_blobs)',
        )
        .run() as { changes?: number | bigint };
      return Number(r.changes ?? 0);
    },

    async querySessions(f: HistorySessionFilter, filter) {
      const where: string[] = ['purged_at IS NULL'];
      const args: unknown[] = [];
      const org = organizationOf(filter);
      if (org !== null) {
        where.push('organization_id = ?');
        args.push(org);
      }
      if (f.agent) {
        where.push('agent = ?');
        args.push(f.agent);
      }
      if (f.box) {
        where.push('(box_id = ? OR box_name = ?)');
        args.push(f.box, f.box);
      }
      if (f.project) {
        where.push("project_repo_url LIKE ? ESCAPE '\\'");
        args.push(`%${f.project.replace(/[\\%_]/g, (c) => `\\${c}`)}%`);
      }
      if (f.projectUrls) {
        where.push(`project_repo_url IN (${f.projectUrls.map(() => '?').join(', ') || 'NULL'})`);
        args.push(...f.projectUrls);
      }
      if (f.host) {
        where.push('host_id = ?');
        args.push(f.host);
      }
      if (f.user) {
        where.push('user_id = ?');
        args.push(f.user);
      }
      if (f.sinceMs !== undefined) {
        // Activity is the transcript's own last timestamp; ingest time only
        // stands in for a session whose records carry none.
        where.push('(last_ts >= ? OR (last_ts IS NULL AND updated_at >= ?))');
        args.push(new Date(f.sinceMs).toISOString(), f.sinceMs);
      }
      if (f.q) {
        if (fts) {
          where.push(
            `key IN (SELECT DISTINCT t.session_key FROM history_turns t
               JOIN history_turns_fts x ON x.rowid = t.id WHERE history_turns_fts MATCH ?)`,
          );
          args.push(f.q);
        } else {
          where.push(`key IN (SELECT DISTINCT session_key FROM history_turns WHERE text LIKE ?)`);
          args.push(`%${f.q.replace(/"/g, '')}%`);
        }
      }
      const sql = `SELECT * FROM history_sessions ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
        ORDER BY COALESCE(last_ts, '') DESC, updated_at DESC LIMIT ?`;
      return (db.prepare(sql).all(...args, f.limit ?? 50) as Row[]).map(toSession);
    },

    async projectUrls(filter) {
      const o = orgWhere(filter);
      return (
        db
          .prepare(
            `SELECT DISTINCT project_repo_url AS u FROM history_sessions WHERE project_repo_url IS NOT NULL${o.sql}`,
          )
          .all(...o.args) as Row[]
      ).map((r) => String(r.u));
    },

    async matchSessionKeys(ref, filter) {
      if (!ref) return [];
      const o = orgWhere(filter);
      const exact = db
        .prepare(
          `SELECT key FROM history_sessions WHERE (key = ? OR session_id = ?) AND purged_at IS NULL${o.sql}`,
        )
        .all(ref, ref, ...o.args) as Row[];
      if (exact.length > 0) return exact.map((r) => String(r.key));
      if (ref.length < 8) return [];
      // opencode ids carry `_` (`ses_…`): escape LIKE's wildcards instead of
      // refusing them.
      const pattern = `${ref.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
      return (
        db
          .prepare(
            `SELECT key FROM history_sessions WHERE session_id LIKE ? ESCAPE '\\' AND purged_at IS NULL${o.sql}
             ORDER BY updated_at DESC LIMIT 11`,
          )
          .all(pattern, ...o.args) as Row[]
      ).map((r) => String(r.key));
    },

    async filesOfSession(key, filter) {
      const o = orgWhere(filter);
      return (
        db
          .prepare(`SELECT * FROM history_files WHERE session_key = ?${o.sql} ORDER BY child, id`)
          .all(key, ...o.args) as Row[]
      ).map(toFile);
    },

    async countTurns(key, filter) {
      const o = orgWhere(filter);
      const r = db
        .prepare(
          `SELECT COUNT(*) AS n FROM history_turns WHERE session_key = ? AND kind <> 'result'${o.sql}`,
        )
        .get(key, ...o.args) as Row;
      return n(r.n);
    },

    async turns(key, from, limit, filter) {
      const o = orgWhere(filter, 't.');
      // Session order: by timestamp where the agent wrote one, then by file and
      // position, so a subagent's turns interleave with the parent's.
      const rows = db
        .prepare(
          // A row without a timestamp takes the last one before it in its own
          // file (ISO strings order correctly under MAX), so it stays where it
          // was written instead of sorting ahead of everything.
          `SELECT * FROM (
             SELECT t.kind, t.role, t.name, t.text, t.ts, t.at, t.seq, t.file_id, f.path,
               MAX(t.ts) OVER (PARTITION BY t.file_id ORDER BY t.at, t.seq
                               ROWS UNBOUNDED PRECEDING) AS order_ts
             FROM history_turns t JOIN history_files f ON f.id = t.file_id
             WHERE t.session_key = ? AND t.kind <> 'result'${o.sql})
           ORDER BY COALESCE(order_ts, ''), file_id, at, seq LIMIT ? OFFSET ?`,
        )
        .all(key, ...o.args, limit, from) as Row[];
      return rows.map(
        (r, i): HistoryTurnRow => ({
          index: from + i,
          kind: r.kind === 'tool' ? 'tool' : 'turn',
          role: r.role === 'user' || r.role === 'assistant' ? r.role : null,
          name: s(r.name),
          text: s(r.text),
          ts: s(r.ts),
          path: String(r.path),
          at: n(r.at),
        }),
      );
    },

    async toolCounts(key, filter) {
      const o = orgWhere(filter);
      return (
        db
          .prepare(
            `SELECT name, COUNT(*) AS c FROM history_turns WHERE session_key = ? AND kind = 'tool'${o.sql}
             GROUP BY name ORDER BY c DESC, name`,
          )
          .all(key, ...o.args) as Row[]
      ).map((r) => ({ name: String(r.name), count: n(r.c) }));
    },

    async search(q, limit, filter, projectUrls) {
      // Scoped: only turns of sessions stored under one of these repo URLs.
      const o = orgWhere(filter, 't.');
      const scope = `${o.sql}${
        projectUrls
          ? ` AND t.session_key IN (SELECT key FROM history_sessions WHERE project_repo_url IN (${
              projectUrls.map(() => '?').join(', ') || 'NULL'
            }))`
          : ''
      }`;
      const scopeArgs = [...o.args, ...(projectUrls ?? [])];
      const rows = fts
        ? (db
            .prepare(
              `SELECT t.session_key, t.role, t.ts,
                 snippet(history_turns_fts, 0, '[', ']', '…', 16) AS snip
               FROM history_turns_fts x JOIN history_turns t ON t.id = x.rowid
               WHERE history_turns_fts MATCH ? ${scope} ORDER BY rank LIMIT ?`,
            )
            .all(q, ...scopeArgs, limit) as Row[])
        : (db
            .prepare(
              `SELECT t.session_key, t.role, t.ts, substr(t.text, 1, 200) AS snip FROM history_turns t
               WHERE t.text LIKE ? ${scope} LIMIT ?`,
            )
            .all(`%${q.replace(/"/g, '')}%`, ...scopeArgs, limit) as Row[]);
      return rows.map(
        (r): HistorySearchHit => ({
          sessionKey: String(r.session_key),
          role: r.role === 'user' || r.role === 'assistant' ? r.role : null,
          ts: s(r.ts),
          snippet: String(r.snip ?? ''),
        }),
      );
    },
  };
}

const MEMORY_SCHEMA = `
CREATE TABLE IF NOT EXISTS history_memory (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  repo_key TEXT NOT NULL,
  agent TEXT NOT NULL,
  scope TEXT NOT NULL,
  path TEXT NOT NULL,
  version INTEGER NOT NULL,
  sha256 TEXT NOT NULL,
  size INTEGER NOT NULL,
  deleted INTEGER NOT NULL DEFAULT 0,
  content BLOB,
  box_id TEXT, box_name TEXT, provider TEXT, host_id TEXT,
  created_at INTEGER NOT NULL,
  UNIQUE (repo_key, agent, scope, path, version)
);
`;

function toMemory(r: Row): MemoryVersionRow {
  return {
    id: n(r.id),
    repoKey: String(r.repo_key),
    agent: String(r.agent),
    scope: r.scope === 'global' ? 'global' : 'project',
    path: String(r.path),
    version: n(r.version),
    sha256: String(r.sha256),
    size: n(r.size),
    deleted: n(r.deleted) === 1,
    boxId: s(r.box_id),
    boxName: s(r.box_name),
    provider: s(r.provider),
    hostId: s(r.host_id),
    userId: s(r.user_id),
    createdAt: n(r.created_at),
  };
}

const MEMORY_COLS =
  'id, repo_key, agent, scope, path, version, sha256, size, deleted, box_id, box_name, provider, host_id, user_id, created_at';

/** Memory versions in `history.db`, on their own connection (WAL). */
export async function openSqliteMemoryRepo(path: string): Promise<MemoryRepo> {
  const { DatabaseSync } = await import('node:sqlite');
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path) as unknown as Db;
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA busy_timeout = 5000');
  db.exec(MEMORY_SCHEMA);
  ensureTenantColumns(db, ['history_memory'], { index: false });
  if (!columns(db, 'history_memory').has('user_id')) {
    db.exec('ALTER TABLE history_memory ADD COLUMN user_id TEXT');
  }
  return {
    async latest(k, filter) {
      // The unique (repo_key, agent, scope, path, version) index serves both
      // levels; the organization narrows its matches.
      const m = orgWhere(filter, 'm.');
      const x = orgWhere(filter, 'x.');
      return (
        db
          .prepare(
            `SELECT ${MEMORY_COLS} FROM history_memory m
             WHERE repo_key = ? AND agent = ? AND scope = ?${m.sql}
               AND version = (SELECT MAX(version) FROM history_memory x
                 WHERE x.repo_key = m.repo_key AND x.agent = m.agent AND x.scope = m.scope AND x.path = m.path${x.sql})
             ORDER BY path`,
          )
          .all(k.repoKey, k.agent, k.scope, ...m.args, ...x.args) as Row[]
      ).map(toMemory);
    },
    async versions(k, p, filter) {
      const o = orgWhere(filter);
      return (
        db
          .prepare(
            `SELECT ${MEMORY_COLS} FROM history_memory
             WHERE repo_key = ? AND agent = ? AND scope = ? AND path = ?${o.sql} ORDER BY version`,
          )
          .all(k.repoKey, k.agent, k.scope, p, ...o.args) as Row[]
      ).map(toMemory);
    },
    async content(id) {
      const r = db.prepare('SELECT content FROM history_memory WHERE id = ?').get(id) as
        | Row
        | undefined;
      return r?.content ? Buffer.from(r.content as Uint8Array) : null;
    },
    async insert(row, content, scope) {
      db.exec('BEGIN IMMEDIATE');
      try {
        // Numbered across organizations: the unique index spans them all.
        const max = db
          .prepare(
            'SELECT MAX(version) AS v FROM history_memory WHERE repo_key = ? AND agent = ? AND scope = ? AND path = ?',
          )
          .get(row.repoKey, row.agent, row.scope, row.path) as Row | undefined;
        const version = n(max?.v) + 1;
        const r = db
          .prepare(
            `INSERT INTO history_memory (repo_key, agent, scope, path, version, sha256, size, deleted, content,
               box_id, box_name, provider, host_id, user_id, created_at, organization_id, team_id)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            row.repoKey,
            row.agent,
            row.scope,
            row.path,
            version,
            row.sha256,
            row.size,
            row.deleted ? 1 : 0,
            content,
            row.boxId,
            row.boxName,
            row.provider,
            row.hostId,
            row.userId,
            row.createdAt,
            scope.organizationId,
            scope.teamId,
          );
        db.exec('COMMIT');
        return { ...row, id: Number(r.lastInsertRowid), version };
      } catch (e) {
        db.exec('ROLLBACK');
        throw e;
      }
    },
    async sets(filter) {
      const m = orgWhere(filter, 'm.');
      const l = orgWhere(filter, 'l.');
      const x = orgWhere(filter, 'x.');
      return (
        db
          .prepare(
            `SELECT repo_key, agent, scope, COUNT(*) AS versions, MAX(created_at) AS updated,
               (SELECT COUNT(*) FROM history_memory l
                 WHERE l.repo_key = m.repo_key AND l.agent = m.agent AND l.scope = m.scope AND l.deleted = 0${l.sql}
                   AND l.version = (SELECT MAX(version) FROM history_memory x
                     WHERE x.repo_key = l.repo_key AND x.agent = l.agent AND x.scope = l.scope AND x.path = l.path${x.sql})
               ) AS files
             FROM history_memory m${m.sql ? ` WHERE ${m.sql.slice(5)}` : ''}
             GROUP BY repo_key, agent, scope ORDER BY updated DESC`,
          )
          .all(...l.args, ...x.args, ...m.args) as Row[]
      ).map((r) => ({
        repoKey: String(r.repo_key),
        agent: String(r.agent),
        scope: r.scope === 'global' ? ('global' as const) : ('project' as const),
        files: n(r.files),
        versions: n(r.versions),
        updatedAt: n(r.updated),
      }));
    },
  };
}
