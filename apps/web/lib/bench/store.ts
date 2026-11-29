import { createHmac } from 'node:crypto';
import type postgres from 'postgres';
import {
  BENCH_SECTION_NAMES,
  BENCH_WEIGHT,
  addRows,
  capRow,
  type BenchDay,
  type BenchSection,
  type BenchSubmission,
} from '@agentbox/usage-view';
import { BENCH_DDL } from '@/db/schema.mjs';
import { displayRow } from '@agentbox/usage-view';
import { sameHash, sha256 } from '@/lib/share/store';
import type { Sql } from '@/lib/share/store';

/** Per IP (hashed under today's key), posts and deletes alike, refused ones included. */
export const BENCH_RATE = { postsPerHour: 12 } as const;
/** Rollup rows a page read takes at most, newest days first. */
export const ROLLUP_READ_LIMIT = 50_000;
/**
 * Distinct displayed cells one address may feed per data day, over every id it
 * uses. An honest hub feeds a few dozen (its providers, sizes, models and
 * states); the cap stops one address from filling the rollup with junk keys.
 */
export const BENCH_CELLS_PER_IP_DAY = 200;

let ready: Promise<void> | null = null;

/** Create the bench tables once per process; a failure is retried on the next call. */
export function ensureBenchSchema(sql: Sql): Promise<void> {
  ready ??= sql
    .unsafe(BENCH_DDL)
    .then(() => undefined)
    .catch((err: unknown) => {
      ready = null;
      throw err;
    });
  return ready;
}

/**
 * An IP bucket hashed under a key derived for one `scope` (a day): the same
 * address under two scopes gives unrelated hashes, so stored hashes cannot link
 * one hub's days, or its months, to each other. `salt` is BENCH_IP_SALT, used for
 * nothing else.
 */
export function scopedIpHash(salt: string, scope: string, ipBucket: string): string {
  const key = createHmac('sha256', salt).update(scope).digest();
  return createHmac('sha256', key).update(ipBucket).digest('hex');
}

const today = (): string => new Date().toISOString().slice(0, 10);

type Tx = postgres.TransactionSql;

/** The rate limit, counted on every post and delete that reaches the database. */
async function rateLimited(
  tx: Tx,
  salt: string,
  ip: string,
  kind: 'post' | 'delete',
): Promise<number | null> {
  // Deletes have their own budget: an opt-out must not wait on the day's posts.
  const h = scopedIpHash(salt, `rate-${kind}:${today()}`, ip);
  await tx`SELECT pg_advisory_xact_lock(hashtext(${'bench-ip:' + h}))`;
  // Nothing outlives the window it is counted in.
  await tx`DELETE FROM bench_posts WHERE at < now() - interval '1 hour'`;
  const [recent] = await tx<{ count: number; oldest: Date | null }[]>`
    SELECT count(*)::int AS count, min(at) AS oldest FROM bench_posts WHERE ip_hash = ${h}`;
  if (recent!.count >= BENCH_RATE.postsPerHour) return retryAfter(recent!.oldest, 3600);
  await tx`INSERT INTO bench_posts (ip_hash) VALUES (${h})`;
  return null;
}

export type SubmitResult =
  /** `refused`: days left out because the address feeds too many cells that day. */
  | { ok: true; stored: string[]; unchanged: string[]; refused: string[] }
  | { ok: false; status: 429; retryAfter: number }
  | { ok: false; status: 403 | 410 };

/**
 * Store one submission. In one transaction: the hourly limit per IP, the
 * submitter's secret (registered by its first post, checked after that), then
 * per day: an identical day is left alone, a changed one replaces the stored
 * day and moves the rollup by the difference (its old rows out, its new rows
 * in), so a post costs work in proportion to its own rows.
 */
export async function submitBench(
  sql: Sql,
  input: { submission: BenchSubmission; secret: string; ip: string; salt: string },
): Promise<SubmitResult> {
  const { submission, secret, ip, salt } = input;
  await ensureBenchSchema(sql);
  return sql.begin(async (tx): Promise<SubmitResult> => {
    const wait = await rateLimited(tx, salt, ip, 'post');
    if (wait !== null) return { ok: false, status: 429, retryAfter: wait };
    // Cell claims of days the site no longer accepts, once per post.
    await tx`DELETE FROM bench_ip_cells WHERE day < current_date - 10`;
    const auth = await claimSubmitter(tx, submission.submitter, secret);
    if (auth !== 'ok') return { ok: false, status: auth === 'gone' ? 410 : 403 };

    const stored: string[] = [];
    const unchanged: string[] = [];
    const refused: string[] = [];
    // Sorted: two posts touching the same days take the day locks in one order.
    for (const d of [...submission.days].sort((a, b) => a.day.localeCompare(b.day))) {
      const json = tx.json(d as unknown as postgres.JSONValue);
      const ipHash = scopedIpHash(salt, `day:${d.day}`, ip);
      const [prev] = await tx<{ contrib: Contribution; same: boolean }[]>`
        SELECT contrib, data = ${json} AS same FROM bench_submissions
        WHERE submitter = ${submission.submitter} AND day = ${d.day}`;
      if (prev?.same) {
        unchanged.push(d.day);
        continue;
      }
      const contrib = contributionOf(d);
      if (!(await claimCells(tx, d.day, ipHash, submission.submitter, contrib))) {
        refused.push(d.day);
        continue;
      }
      await tx`
        INSERT INTO bench_submissions (submitter, day, data, contrib, ip_hash)
        VALUES (${submission.submitter}, ${d.day}, ${json},
                ${tx.json(contrib as unknown as postgres.JSONValue)}, ${ipHash})
        ON CONFLICT (submitter, day)
        DO UPDATE SET data = excluded.data, contrib = excluded.contrib,
                      ip_hash = excluded.ip_hash, received_on = current_date`;
      await moveRollup(tx, d.day, submission.submitter, ipHash, prev?.contrib ?? null, contrib);
      stored.push(d.day);
    }
    return { ok: true, stored, unchanged, refused };
  });
}

/**
 * Record the cells this submitter feeds on `day`, replacing what it claimed
 * before (a re-post releases cells it no longer feeds); false, with nothing
 * written, when the address's distinct cells that day (over all its ids) would
 * pass BENCH_CELLS_PER_IP_DAY.
 */
async function claimCells(
  tx: Tx,
  day: string,
  ipHash: string,
  submitter: string,
  contrib: Contribution,
): Promise<boolean> {
  await tx`SELECT pg_advisory_xact_lock(hashtext(${'bench-cells:' + day + ':' + ipHash}))`;
  const ids = contrib.map((c) => `${c.section}\n${c.key}`);
  const [n] = await tx<{ n: number }[]>`
    SELECT count(DISTINCT cell)::int AS n FROM (
      SELECT cell FROM bench_ip_cells
      WHERE day = ${day} AND ip_hash = ${ipHash} AND submitter <> ${submitter}
      UNION SELECT unnest(${ids}::text[]) AS cell
    ) t`;
  if (n!.n > BENCH_CELLS_PER_IP_DAY) return false;
  await tx`DELETE FROM bench_ip_cells WHERE day = ${day} AND submitter = ${submitter}`;
  if (ids.length > 0) {
    await tx`
      INSERT INTO bench_ip_cells (day, ip_hash, submitter, cell)
      SELECT ${day}::date, ${ipHash}, ${submitter}, unnest(${ids}::text[])
      ON CONFLICT DO NOTHING`;
  }
  return true;
}

async function claimSubmitter(
  tx: Tx,
  id: string,
  secret: string,
): Promise<'ok' | 'forbidden' | 'gone'> {
  await tx`SELECT pg_advisory_xact_lock(hashtext(${'bench-sub:' + id}))`;
  const [row] = await tx<{ secret_hash: string; deleted_on: string | null }[]>`
    SELECT secret_hash, deleted_on::text FROM bench_submitters WHERE id = ${id}`;
  if (!row) {
    await tx`INSERT INTO bench_submitters (id, secret_hash) VALUES (${id}, ${sha256(secret)})`;
    return 'ok';
  }
  if (!sameHash(sha256(secret), row.secret_hash)) return 'forbidden';
  return row.deleted_on ? 'gone' : 'ok';
}

/**
 * What one hub's day adds to the rollup: its rows mapped to the cells the page
 * shows (`displayRow`: allowlisted sizes, locations and models, the unshown
 * dimensions dropped), merged per cell and capped per submitter. Stored beside
 * the day, so taking it back out removes exactly what was added.
 */
type Contribution = Array<{ section: BenchSection; key: string; row: unknown }>;

function contributionOf(d: BenchDay): Contribution {
  const out: Contribution = [];
  for (const section of BENCH_SECTION_NAMES) {
    const merged = new Map<string, unknown>();
    for (const r of d[section] as unknown[]) {
      const { key, row } = displayRow(section, r);
      const cur = merged.get(key);
      merged.set(key, cur ? addRows(cur, row) : row);
    }
    for (const [key, row] of merged) out.push({ section, key, row: capRow(section, row) });
  }
  return out;
}

/** One submitter's part of a cell: its address (that day's hash) and its capped row. */
type Parts = Record<string, { ip: string; row: unknown }>;

/**
 * A cell from its parts: every address's parts summed, then capped again, so
 * one address counts as at most one capped hub however many ids it uses.
 */
export function cellData(section: BenchSection, parts: Parts): unknown {
  const byIp = new Map<string, unknown>();
  for (const p of Object.values(parts)) {
    const cur = byIp.get(p.ip);
    byIp.set(p.ip, cur ? addRows(cur, p.row) : p.row);
  }
  let data: unknown = null;
  for (const row of byIp.values()) {
    const capped = capRow(section, row);
    data = data ? addRows(data, capped) : structuredClone(capped);
  }
  return data;
}

/**
 * Move one day's rollup from a submitter's old contribution to its new one
 * (either may be null): its part in each cell is replaced, and each touched
 * cell recomputed from its parts. Serialized per day; touches only the cells
 * those rows key.
 */
async function moveRollup(
  tx: Tx,
  day: string,
  submitter: string,
  ipHash: string,
  prev: Contribution | null,
  next: Contribution | null,
): Promise<void> {
  await tx`SELECT pg_advisory_xact_lock(hashtext(${'bench-day:' + day}))`;
  const ids = [...new Set([...(prev ?? []), ...(next ?? [])].map((c) => `${c.section}\n${c.key}`))];
  if (ids.length === 0) return;
  const parts = new Map<string, Parts>();
  for (const r of await tx<{ section: string; key: string; parts: Parts }[]>`
    SELECT section, key, parts FROM bench_rollup
    WHERE day = ${day} AND (section || E'\\n' || key) = ANY(${ids})`) {
    parts.set(`${r.section}\n${r.key}`, r.parts);
  }
  for (const id of ids) {
    const p = parts.get(id) ?? {};
    delete p[submitter];
    parts.set(id, p);
  }
  for (const c of next ?? []) {
    parts.get(`${c.section}\n${c.key}`)![submitter] = { ip: ipHash, row: c.row };
  }
  for (const id of ids) {
    const [section, key] = id.split('\n') as [BenchSection, string];
    const p = parts.get(id)!;
    const data = Object.keys(p).length ? cellData(section, p) : null;
    if (!data || !(BENCH_WEIGHT[section].of(data as Record<string, unknown>) > 0)) {
      await tx`DELETE FROM bench_rollup WHERE day = ${day} AND section = ${section} AND key = ${key}`;
      continue;
    }
    const contributors = Object.fromEntries(Object.entries(p).map(([s, v]) => [s, v.ip]));
    await tx`
      INSERT INTO bench_rollup (day, section, key, contributors, parts, data)
      VALUES (${day}, ${section}, ${key}, ${tx.json(contributors)},
              ${tx.json(p as unknown as postgres.JSONValue)}, ${tx.json(data as postgres.JSONValue)})
      ON CONFLICT (day, section, key)
      DO UPDATE SET contributors = excluded.contributors, parts = excluded.parts,
                    data = excluded.data`;
  }
}

function retryAfter(oldest: Date | null, windowSec: number): number {
  if (!oldest) return windowSec;
  return Math.max(1, Math.ceil((oldest.getTime() + windowSec * 1000 - Date.now()) / 1000));
}

export type DeleteResult =
  | { result: 'deleted'; days: string[] }
  | { result: 'forbidden' }
  | { result: 'rate_limited'; retryAfter: number };

/**
 * Delete every day a submitter sent and move those days' rollups. Rate limited
 * like a post. An id the site never saw and a wrong secret are the same
 * `forbidden`, so a delete cannot probe which ids exist. The submitter row stays
 * as a tombstone; deleting it again is a no-op.
 */
export async function deleteBench(
  sql: Sql,
  input: { id: string; secret: string; ip: string; salt: string },
): Promise<DeleteResult> {
  await ensureBenchSchema(sql);
  return sql.begin(async (tx): Promise<DeleteResult> => {
    const wait = await rateLimited(tx, input.salt, input.ip, 'delete');
    if (wait !== null) return { result: 'rate_limited', retryAfter: wait };
    await tx`SELECT pg_advisory_xact_lock(hashtext(${'bench-sub:' + input.id}))`;
    const [row] = await tx<{ secret_hash: string; deleted_on: string | null }[]>`
      SELECT secret_hash, deleted_on::text FROM bench_submitters WHERE id = ${input.id}`;
    if (!row || !sameHash(sha256(input.secret), row.secret_hash)) return { result: 'forbidden' };
    const gone = await tx<{ day: string; contrib: Contribution; ip_hash: string }[]>`
      DELETE FROM bench_submissions WHERE submitter = ${input.id}
      RETURNING day::text AS day, contrib, ip_hash`;
    await tx`UPDATE bench_submitters SET deleted_on = current_date WHERE id = ${input.id}`;
    await tx`DELETE FROM bench_ip_cells WHERE submitter = ${input.id}`;
    const sorted = [...gone].sort((a, b) => a.day.localeCompare(b.day));
    for (const g of sorted) await moveRollup(tx, g.day, input.id, g.ip_hash, g.contrib, null);
    return { result: 'deleted', days: sorted.map((g) => g.day) };
  });
}

export interface RollupRow {
  day: string;
  section: BenchSection;
  /** Submitter id → its IP hash under that day's key. */
  contributors: Record<string, string>;
  data: unknown;
}

/**
 * The rollup for days `[sinceDay, untilDay]`, newest days first, at most
 * ROLLUP_READ_LIMIT rows (a cut drops the oldest days, never the newest). No
 * DDL on a page view: before the first post, or before `pnpm db:migrate` on a
 * database with the first bench tables, it reads as no rows.
 */
export async function loadRollup(
  sql: Sql,
  sinceDay: string,
  untilDay: string,
): Promise<RollupRow[]> {
  try {
    return await sql<RollupRow[]>`
      SELECT day::text AS day, section, contributors, data FROM bench_rollup
      WHERE day >= ${sinceDay} AND day <= ${untilDay}
      ORDER BY day DESC LIMIT ${ROLLUP_READ_LIMIT}`;
  } catch (err) {
    // 42P01: no table yet. 42703: a column of an older shape, before the migration.
    const code = (err as { code?: string }).code;
    if (code === '42P01' || code === '42703') return [];
    throw err;
  }
}

/** One stored lab run: its day and its rows (`BenchLabDay`). */
export interface LabRun {
  day: string;
  data: unknown;
}

/** Lab runs a page read takes at most, newest first: a daily schedule makes 30. */
export const LAB_READ_LIMIT = 200;

/**
 * Lab runs whose day is in `[sinceDay, untilDay]` (docs/bench-lab-plan.md
 * Phase 4). No DDL on a page view: before the first lab post it reads as none.
 */
export async function loadLabRuns(sql: Sql, sinceDay: string, untilDay: string): Promise<LabRun[]> {
  try {
    return await sql<LabRun[]>`
      SELECT day::text AS day, data FROM bench_lab_runs
      WHERE day >= ${sinceDay} AND day <= ${untilDay}
      ORDER BY day DESC LIMIT ${LAB_READ_LIMIT}`;
  } catch (err) {
    if ((err as { code?: string }).code === '42P01') return [];
    throw err;
  }
}
