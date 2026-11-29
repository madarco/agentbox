import { createHash, timingSafeEqual } from 'node:crypto';
import type postgres from 'postgres';
import {
  BENCH_LAB_RUN_RE,
  BENCH_MAX_BYTES,
  parseBenchLabBody,
  type BenchLabSubmission,
} from '@agentbox/usage-view';
import { bearer, readCapped } from '@/lib/share/post';
import type { Sql } from '@/lib/share/store';
import { ensureBenchSchema } from './store';

// Lab runs (docs/bench-lab-plan.md, Phase 3): the synthetic benchmark runs our
// own hub schedules, posted to POST /api/bench/lab with a shared bearer secret.
// Stored one row per run in `bench_lab_runs`, apart from user data: no
// submitter, no IP hash, never in `bench_rollup`, never counted as a hub.

/** Oldest `run.day` accepted, in days before today (UTC). The page reads 30. */
export const BENCH_LAB_MAX_AGE_DAYS = 35;
/** Per token slot, posts and deletes alike: against a broken sender loop, not an attacker. */
export const BENCH_LAB_RATE = { postsPerHour: 60 } as const;

export interface BenchLabDeps {
  sql: Sql | null;
  /** BENCH_LAB_TOKEN; unset (as on preview deploys) turns both routes into 503. */
  token: string | undefined;
  /** BENCH_LAB_TOKEN_NEXT: also accepted while a rotation is in progress. */
  tokenNext?: string | undefined;
  now?: () => number;
  /** Called after a run is stored or deleted (the route revalidates the lab pages). */
  onChanged?: () => void;
}

type Slot = 'current' | 'next';

const json = (body: unknown, status: number, headers: Record<string, string> = {}): Response =>
  Response.json(body, { status, headers: { 'Cache-Control': 'no-store', ...headers } });

const digest = (s: string): Buffer => createHash('sha256').update(s).digest();

/**
 * Which configured token the bearer is, or null. Both sides are hashed first,
 * so the comparison is constant-time and length-independent.
 */
export function matchLabToken(
  presented: string | null,
  token: string | undefined,
  tokenNext: string | undefined,
): Slot | null {
  if (!presented || !token) return null;
  const p = digest(presented);
  // Both compared every time, so the timing does not tell which slot matched.
  const cur = timingSafeEqual(p, digest(token));
  const next = tokenNext ? timingSafeEqual(p, digest(tokenNext)) : false;
  return cur ? 'current' : next ? 'next' : null;
}

const dayOf = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

/** A run day the site takes: not in the future, at most BENCH_LAB_MAX_AGE_DAYS old (UTC). */
export function acceptableLabDay(day: string, nowMs: number): boolean {
  return day <= dayOf(nowMs) && day >= dayOf(nowMs - BENCH_LAB_MAX_AGE_DAYS * 86_400_000);
}

/** 503 without a token or database, 401 without a matching bearer: before the body is read. */
function authorize(
  req: Request,
  deps: BenchLabDeps,
): { ok: true; sql: Sql; slot: Slot } | { ok: false; res: Response } {
  if (!deps.sql || !deps.token) {
    return { ok: false, res: json({ error: 'lab submissions are not configured' }, 503) };
  }
  const slot = matchLabToken(bearer(req), deps.token, deps.tokenNext);
  if (!slot) return { ok: false, res: json({ error: 'unauthorized' }, 401) };
  return { ok: true, sql: deps.sql, slot };
}

type Tx = postgres.TransactionSql;

/** Seconds to wait when the slot is over its hourly budget, else null (and the request is counted). */
async function labRateLimited(tx: Tx, slot: Slot): Promise<number | null> {
  await tx`SELECT pg_advisory_xact_lock(hashtext(${'bench-lab:' + slot}))`;
  await tx`DELETE FROM bench_lab_posts WHERE at < now() - interval '1 hour'`;
  const [recent] = await tx<{ count: number; oldest: Date | null }[]>`
    SELECT count(*)::int AS count, min(at) AS oldest FROM bench_lab_posts WHERE token = ${slot}`;
  if (recent!.count >= BENCH_LAB_RATE.postsPerHour) {
    const oldest = recent!.oldest?.getTime() ?? Date.now();
    return Math.max(1, Math.ceil((oldest + 3_600_000 - Date.now()) / 1000));
  }
  await tx`INSERT INTO bench_lab_posts (token) VALUES (${slot})`;
  return null;
}

/** Store a run, replacing an earlier post of the same run id. */
export async function storeLabRun(
  sql: Sql,
  slot: Slot,
  sub: BenchLabSubmission,
): Promise<{ ok: true; replaced: boolean } | { ok: false; retryAfter: number }> {
  await ensureBenchSchema(sql);
  return sql.begin(async (tx) => {
    const wait = await labRateLimited(tx, slot);
    if (wait !== null) return { ok: false as const, retryAfter: wait };
    const [row] = await tx<{ inserted: boolean }[]>`
      INSERT INTO bench_lab_runs (run_id, day, data)
      VALUES (${sub.run.id}, ${sub.run.day}, ${tx.json(sub.day as unknown as postgres.JSONValue)})
      ON CONFLICT (run_id)
      DO UPDATE SET day = excluded.day, data = excluded.data, received_on = current_date
      RETURNING (xmax = 0) AS inserted`;
    return { ok: true as const, replaced: !row!.inserted };
  });
}

export async function deleteLabRun(
  sql: Sql,
  slot: Slot,
  runId: string,
): Promise<{ ok: true; deleted: boolean } | { ok: false; retryAfter: number }> {
  await ensureBenchSchema(sql);
  return sql.begin(async (tx) => {
    const wait = await labRateLimited(tx, slot);
    if (wait !== null) return { ok: false as const, retryAfter: wait };
    const gone = await tx`DELETE FROM bench_lab_runs WHERE run_id = ${runId} RETURNING run_id`;
    return { ok: true as const, deleted: gone.length > 0 };
  });
}

/** POST /api/bench/lab with `Authorization: Bearer <BENCH_LAB_TOKEN>`. Never logs the request. */
export async function handleLabPost(req: Request, deps: BenchLabDeps): Promise<Response> {
  const auth = authorize(req, deps);
  if (!auth.ok) return auth.res;

  let raw: string | null;
  try {
    raw = await readCapped(req, BENCH_MAX_BYTES);
  } catch {
    return json({ error: 'request body could not be read' }, 400);
  }
  if (raw === null) return json({ error: `body over ${BENCH_MAX_BYTES} bytes` }, 413);

  let sub: BenchLabSubmission;
  try {
    sub = parseBenchLabBody(raw);
  } catch {
    return json({ error: 'not a valid lab submission' }, 400);
  }
  if (!acceptableLabDay(sub.run.day, (deps.now ?? Date.now)())) {
    return json(
      { error: `run.day must be today or up to ${BENCH_LAB_MAX_AGE_DAYS} days before (UTC)` },
      400,
    );
  }

  const r = await storeLabRun(auth.sql, auth.slot, sub);
  if (!r.ok) {
    return json({ error: 'too many lab posts, try later' }, 429, {
      'Retry-After': String(r.retryAfter),
    });
  }
  deps.onChanged?.();
  return json({ stored: sub.run.id, replaced: r.replaced }, 200);
}

/** DELETE /api/bench/lab/<runId> with the same bearer: removes a bad run. */
export async function handleLabDelete(
  req: Request,
  runId: string,
  deps: BenchLabDeps,
): Promise<Response> {
  const auth = authorize(req, deps);
  if (!auth.ok) return auth.res;
  if (!BENCH_LAB_RUN_RE.test(runId)) return json({ error: 'not a lab run id' }, 400);
  const r = await deleteLabRun(auth.sql, auth.slot, runId);
  if (!r.ok) {
    return json({ error: 'too many lab posts, try later' }, 429, {
      'Retry-After': String(r.retryAfter),
    });
  }
  if (!r.deleted) return json({ error: 'no such lab run' }, 404);
  deps.onChanged?.();
  return json({ deleted: runId }, 200);
}
