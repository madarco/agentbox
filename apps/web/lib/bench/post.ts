import {
  BENCH_MAX_BYTES,
  BENCH_SUBMITTER_RE,
  parseBenchBody,
  type BenchSubmission,
} from '@agentbox/usage-view';
import { bearer, clientIp, ipBucket, readCapped } from '@/lib/share/post';
import type { Sql } from '@/lib/share/store';
import { deleteBench, submitBench } from './store';

/**
 * Oldest day accepted, in days before today: a hub sends at most the last 7, plus
 * a day of slack. Older days are closed: the page shows only closed days, so
 * nothing it shows can change from one rebuild to the next by one hub's post.
 */
export const BENCH_MAX_AGE_DAYS = 8;

export interface BenchPostDeps {
  sql: Sql | null;
  /** BENCH_IP_SALT: keys the daily-rotating IP hashes; used for nothing else. */
  ipSalt: string | undefined;
  now?: () => number;
}

const json = (body: unknown, status: number, headers: Record<string, string> = {}): Response =>
  Response.json(body, { status, headers: { 'Cache-Control': 'no-store', ...headers } });

const dayOf = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

/**
 * The address unit the benchmark counts: an IPv4 address, or an IPv6 /48 (a
 * share counts /64s; one tunnel subscription hands out a /48, 65536 /64s, so
 * per-/64 counting would let one person be thousands of "hubs").
 */
export function benchIpBucket(ip: string): string {
  const b = ipBucket(ip);
  return b.endsWith('::/64') ? `${b.split(':').slice(0, 3).join(':')}::/48` : b;
}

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
    ip: benchIpBucket(clientIp(req)),
    salt: deps.ipSalt,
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
  // No revalidation: the page is rebuilt once a day from closed days only, so
  // two snapshots never differ by one post.
  return json(
    {
      stored: result.stored,
      unchanged: result.unchanged,
      ...(result.refused.length
        ? { refused: result.refused, reason: 'too many distinct cells from this address' }
        : {}),
    },
    200,
  );
}

/**
 * DELETE /api/bench/<submitter> with `Authorization: Bearer <submitter secret>`.
 * Rate limited like a post; an unknown id and a wrong secret are the same 403.
 */
export async function handleBenchDelete(
  req: Request,
  submitter: string,
  deps: Pick<BenchPostDeps, 'sql' | 'ipSalt'>,
): Promise<Response> {
  if (!deps.sql || !deps.ipSalt) return json({ error: 'the benchmark is not configured' }, 503);
  const secret = bearer(req);
  if (!secret) return json({ error: "send the submitter's secret as a Bearer token" }, 401);
  const forbidden = json({ error: 'unknown submitter or wrong secret' }, 403);
  if (!BENCH_SUBMITTER_RE.test(submitter)) return forbidden;
  const r = await deleteBench(deps.sql, {
    id: submitter,
    secret,
    ip: benchIpBucket(clientIp(req)),
    salt: deps.ipSalt,
  });
  if (r.result === 'rate_limited') {
    return json({ error: 'too many requests, try later' }, 429, {
      'Retry-After': String(r.retryAfter),
    });
  }
  if (r.result !== 'deleted') return forbidden;
  return json({ deleted: r.days }, 200);
}
