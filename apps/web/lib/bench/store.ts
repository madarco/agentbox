import { randomBytes } from 'node:crypto';
import type postgres from 'postgres';
import {
  BENCH_SECTIONS,
  BenchDay,
  type BenchSection,
  type BenchSubmission,
} from '@agentbox/usage-view';
import { BENCH_DDL } from '@/db/schema.mjs';
import { sha256 } from '@/lib/share/store';
import type { Sql } from '@/lib/share/store';

/** Per IP hash, counted over every post that reached the database, refused ones included. */
export const BENCH_RATE = { postsPerHour: 12 } as const;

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

function sameHash(a: string, b: string): boolean {
  // Both are sha256 hex of a secret: equal length, compared without an early exit.
  let diff = a.length ^ b.length;
  for (let i = 0; i < Math.min(a.length, b.length); i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export type SubmitResult =
  | { ok: true; stored: string[]; unchanged: string[] }
  | { ok: false; status: 429; retryAfter: number }
  | { ok: false; status: 403 | 410 };

type Tx = postgres.TransactionSql;

/**
 * Store one submission. In one transaction: the hourly limit per IP hash, the
 * submitter's secret (registered by its first post, checked after that), an
 * upsert per day (an identical day is left alone), then each changed day's
 * rollup rebuilt from that day's raw rows.
 */
export async function submitBench(
  sql: Sql,
  input: { submission: BenchSubmission; secret: string; ipHash: string },
): Promise<SubmitResult> {
  const { submission, secret, ipHash } = input;
  await ensureBenchSchema(sql);
  return sql.begin(async (tx): Promise<SubmitResult> => {
    await tx`SELECT pg_advisory_xact_lock(hashtext(${'bench-ip:' + ipHash}))`;
    await tx`DELETE FROM bench_posts WHERE ip_hash = ${ipHash} AND at < now() - interval '1 hour'`;
    const [recent] = await tx<{ count: number; oldest: Date | null }[]>`
      SELECT count(*)::int AS count, min(at) AS oldest FROM bench_posts WHERE ip_hash = ${ipHash}`;
    if (recent!.count >= BENCH_RATE.postsPerHour) {
      return { ok: false, status: 429, retryAfter: retryAfter(recent!.oldest, 3600) };
    }
    await tx`INSERT INTO bench_posts (ip_hash) VALUES (${ipHash})`;

    const auth = await claimSubmitter(tx, submission.submitter, secret);
    if (auth !== 'ok') return { ok: false, status: auth === 'gone' ? 410 : 403 };

    const stored: string[] = [];
    const unchanged: string[] = [];
    for (const d of [...submission.days].sort((a, b) => a.day.localeCompare(b.day))) {
      const json = tx.json(d as unknown as postgres.JSONValue);
      const [same] = await tx`
        SELECT 1 FROM bench_submissions
        WHERE submitter = ${submission.submitter} AND day = ${d.day} AND data = ${json}`;
      if (same) {
        unchanged.push(d.day);
        continue;
      }
      await tx`
        INSERT INTO bench_submissions (submitter, day, data) VALUES (${submission.submitter}, ${d.day}, ${json})
        ON CONFLICT (submitter, day) DO UPDATE SET data = excluded.data, received_at = now()`;
      stored.push(d.day);
    }
    for (const day of stored) await rebuildDay(tx, day);
    return { ok: true, stored, unchanged };
  });
}

async function claimSubmitter(
  tx: Tx,
  id: string,
  secret: string,
): Promise<'ok' | 'forbidden' | 'gone'> {
  await tx`SELECT pg_advisory_xact_lock(hashtext(${'bench-sub:' + id}))`;
  const [row] = await tx<{ secret_hash: string; deleted_at: Date | null }[]>`
    SELECT secret_hash, deleted_at FROM bench_submitters WHERE id = ${id}`;
  if (!row) {
    await tx`INSERT INTO bench_submitters (id, secret_hash) VALUES (${id}, ${sha256(secret)})`;
    return 'ok';
  }
  if (!sameHash(sha256(secret), row.secret_hash)) return 'forbidden';
  return row.deleted_at ? 'gone' : 'ok';
}

/** Rebuild one day's rollup from its raw rows. Serialized per day. */
async function rebuildDay(tx: Tx, day: string): Promise<void> {
  await tx`SELECT pg_advisory_xact_lock(hashtext(${'bench-day:' + day}))`;
  const raws = await tx<{ submitter: string; data: unknown }[]>`
    SELECT submitter, data FROM bench_submissions WHERE day = ${day} ORDER BY submitter`;
  const acc = new Map<
    string,
    { section: BenchSection; key: string; ids: Set<string>; row: unknown }
  >();
  for (const raw of raws) {
    // Re-validated: a row stored by an older schema that no longer parses is left out.
    const parsed = BenchDay.safeParse(raw.data);
    if (!parsed.success) continue;
    for (const section of ['boot', 'turns', 'resources'] as const) {
      const { key, merge } = BENCH_SECTIONS[section] as {
        key: (r: unknown) => string;
        merge: (a: unknown, b: unknown) => unknown;
      };
      for (const row of parsed.data[section] as unknown[]) {
        const k = `${section}\n${key(row)}`;
        const cur = acc.get(k);
        if (cur) {
          cur.row = merge(cur.row, row);
          cur.ids.add(raw.submitter);
        } else {
          acc.set(k, { section, key: key(row), ids: new Set([raw.submitter]), row });
        }
      }
    }
  }
  await tx`DELETE FROM bench_rollup WHERE day = ${day}`;
  for (const v of acc.values()) {
    await tx`
      INSERT INTO bench_rollup (day, section, key, submitters, data)
      VALUES (${day}, ${v.section}, ${v.key}, ${[...v.ids]}, ${tx.json(v.row as postgres.JSONValue)})`;
  }
}

function retryAfter(oldest: Date | null, windowSec: number): number {
  if (!oldest) return windowSec;
  return Math.max(1, Math.ceil((oldest.getTime() + windowSec * 1000 - Date.now()) / 1000));
}

/**
 * Delete every day a submitter sent and rebuild those days' rollups. The
 * submitter row stays as a tombstone, so the id is refused from then on.
 */
export async function deleteBench(
  sql: Sql,
  id: string,
  secret: string,
): Promise<{ result: 'deleted'; days: string[] } | { result: 'not_found' | 'forbidden' }> {
  await ensureBenchSchema(sql);
  return sql.begin(async (tx) => {
    await tx`SELECT pg_advisory_xact_lock(hashtext(${'bench-sub:' + id}))`;
    const [row] = await tx<{ secret_hash: string; deleted_at: Date | null }[]>`
      SELECT secret_hash, deleted_at FROM bench_submitters WHERE id = ${id}`;
    if (!row || row.deleted_at) return { result: 'not_found' as const };
    if (!sameHash(sha256(secret), row.secret_hash)) return { result: 'forbidden' as const };
    const gone = await tx<{ day: string }[]>`
      DELETE FROM bench_submissions WHERE submitter = ${id} RETURNING day::text AS day`;
    await tx`UPDATE bench_submitters SET deleted_at = now() WHERE id = ${id}`;
    const days = [...new Set(gone.map((g) => g.day))].sort();
    for (const day of days) await rebuildDay(tx, day);
    return { result: 'deleted' as const, days };
  });
}

export interface RollupRow {
  day: string;
  section: BenchSection;
  submitters: string[];
  data: unknown;
}

/** The rollup from `sinceDay` on. No DDL on a page view: before the first post there are no rows. */
export async function loadRollup(sql: Sql, sinceDay: string): Promise<RollupRow[]> {
  try {
    return await sql<RollupRow[]>`
      SELECT day::text AS day, section, submitters, data FROM bench_rollup
      WHERE day >= ${sinceDay} ORDER BY day`;
  } catch (err) {
    if ((err as { code?: string }).code === '42P01') return [];
    throw err;
  }
}

/** A fresh submitter secret, for tests. The hub mints its own. */
export const newBenchSecret = (): string => randomBytes(32).toString('base64url');
