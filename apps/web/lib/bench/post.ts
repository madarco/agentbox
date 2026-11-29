import {
  BENCH_MAX_BYTES,
  BENCH_SUBMITTER_RE,
  parseBenchBody,
  type BenchSubmission,
} from '@agentbox/usage-view';
import { bearer, clientIp, ipBucket, readCapped } from '@/lib/share/post';
import { hashIp } from '@/lib/share/store';
import type { Sql } from '@/lib/share/store';
import { deleteBench, submitBench } from './store';

/** Oldest day accepted, in days before today (a hub keeps at most a week; slack for a late retry). */
export const BENCH_MAX_AGE_DAYS = 35;

export interface BenchPostDeps {
  sql: Sql | null;
  ipSalt: string | undefined;
  /** Called after the stored data changed (the route revalidates /bench). */
  onChanged?: () => void;
  now?: () => number;
}

const json = (body: unknown, status: number, headers: Record<string, string> = {}): Response =>
  Response.json(body, { status, headers: { 'Cache-Control': 'no-store', ...headers } });

const dayOf = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

/** A day the site takes: complete (before today, UTC) and at most BENCH_MAX_AGE_DAYS old. */
export function acceptableDay(day: string, nowMs: number): boolean {
  const today = dayOf(nowMs);
  const oldest = dayOf(nowMs - BENCH_MAX_AGE_DAYS * 86_400_000);
  return day < today && day >= oldest;
}

/**
 * POST /api/bench with `Authorization: Bearer <submitter secret>`. The first post of
 * a submitter id registers the secret; later posts and the delete must present it.
 */
export async function handleBenchPost(req: Request, deps: BenchPostDeps): Promise<Response> {
  if (!deps.sql || !deps.ipSalt) return json({ error: 'the benchmark is not configured' }, 503);
  const secret = bearer(req);
  if (!secret || secret.length < 32 || secret.length > 128) {
    return json({ error: "send the submitter's secret as a Bearer token" }, 401);
  }

  let raw: string | null;
  try {
    raw = await readCapped(req, BENCH_MAX_BYTES);
  } catch {
    return json({ error: 'request body could not be read' }, 400);
  }
  if (raw === null) return json({ error: `body over ${BENCH_MAX_BYTES} bytes` }, 413);

  let submission: BenchSubmission;
  try {
    submission = parseBenchBody(raw);
  } catch {
    // No detail: the schema is public in @agentbox/usage-view, the hub builds valid bodies.
    return json({ error: 'not a valid benchmark submission' }, 400);
  }
  const now = (deps.now ?? Date.now)();
  if (!submission.days.every((d) => acceptableDay(d.day, now))) {
    return json({ error: `days must be complete and at most ${BENCH_MAX_AGE_DAYS} days old` }, 400);
  }

  const result = await submitBench(deps.sql, {
    submission,
    secret,
    ipHash: hashIp(ipBucket(clientIp(req)), deps.ipSalt),
  });
  if (!result.ok) {
    if (result.status === 429) {
      return json({ error: 'too many submissions, try later' }, 429, {
        'Retry-After': String(result.retryAfter),
      });
    }
    if (result.status === 410) return json({ error: 'this submitter was deleted' }, 410);
    return json({ error: 'wrong secret for this submitter' }, 403);
  }
  if (result.stored.length > 0) deps.onChanged?.();
  return json({ stored: result.stored, unchanged: result.unchanged }, 200);
}

/** DELETE /api/bench/<submitter> with `Authorization: Bearer <submitter secret>`. */
export async function handleBenchDelete(
  req: Request,
  submitter: string,
  deps: Pick<BenchPostDeps, 'sql' | 'onChanged'>,
): Promise<Response> {
  if (!deps.sql) return json({ error: 'the benchmark is not configured' }, 503);
  const secret = bearer(req);
  if (!secret) return json({ error: "send the submitter's secret as a Bearer token" }, 401);
  if (!BENCH_SUBMITTER_RE.test(submitter)) return json({ error: 'no such submitter' }, 404);
  const r = await deleteBench(deps.sql, submitter, secret);
  if (r.result === 'not_found') return json({ error: 'no such submitter' }, 404);
  if (r.result !== 'deleted') return json({ error: 'wrong secret for this submitter' }, 403);
  if (r.days.length > 0) deps.onChanged?.();
  return json({ deleted: r.days }, 200);
}
