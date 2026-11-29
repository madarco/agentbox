// GET /api/v1/boxes/:id/perf — the box's per-minute resource buckets
// (docs/sandbox-benchmark-plan.md, Phase 2), oldest first, and every work score
// it reported. Read-only; folded by the custom server from the in-box sampler's
// `box-status` samples (`__AGENTBOX_HUB_PERF`). Benchmark Phase 3 adds each
// bucket's `agentShare` (working / waiting on the model / tools / idle), the
// box's agent `throughput` aggregate and its latest `turns`, from the history
// the hub ingests (`__AGENTBOX_HUB_PERF_TURNS`); absent when that store is off.
//   since/until: ISO-8601 or a duration back from now (`30m`, `24h`, `7d`);
//                the window is [since, until), default the last hour, at most
//                `perf.retentionDays` back
//   minTokens:   turns shorter than this are left out of the percentiles (200)
// A destroyed box's buckets stay readable until retention drops them.
import { readState } from '../../../lib/backend';
import { fail, ok } from '../../../lib/envelope';
import { timeParam } from '../../../lib/time-param';
import { DEFAULT_MIN_TOKENS } from '@/lib/backend/perf-turns';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(
  req: Request,
  ctx: { params: Promise<{ id: string }> },
): Promise<Response> {
  const { id } = await ctx.params;
  const perf = globalThis.__AGENTBOX_HUB_PERF;
  if (!perf) return fail('backend_unavailable', 'the perf store is not enabled on this hub');
  const p = new URL(req.url).searchParams;
  const now = Date.now();
  const bound = (k: 'since' | 'until', fallback: number): number | null => {
    const raw = p.get(k)?.trim();
    return raw ? timeParam(raw, now) : fallback;
  };
  const until = bound('until', now);
  const since = bound('since', now - 3_600_000);
  if (since === null || until === null) {
    return fail('invalid_request', 'since and until must be ISO-8601 times or durations like 7d');
  }
  if (since >= until) return fail('invalid_request', 'since must be before until');
  const rawMin = p.get('minTokens')?.trim();
  const minTokens = rawMin ? Number(rawMin) : DEFAULT_MIN_TOKENS;
  if (!Number.isInteger(minTokens) || minTokens < 0) {
    return fail('invalid_request', 'minTokens must be a non-negative integer');
  }
  const floor = now - perf.retentionDays * 86_400_000;
  try {
    const from = Math.min(Math.max(since, floor), until);
    const report = perf.read(id, from, until);
    const turns = globalThis.__AGENTBOX_HUB_PERF_TURNS;
    const agent = turns ? turns.boxThroughput(id, from, until, minTokens) : null;
    if (report.buckets.length === 0 && report.scores.length === 0 && !agent?.turns.length) {
      const { boxes } = await readState();
      if (!boxes.some((b) => b.id === id)) return fail('not_found', `box not found: ${id}`);
    }
    return ok(
      turns && agent
        ? { ...report, buckets: turns.withShares(id, report.buckets), minTokens, ...agent }
        : report,
    );
  } catch (e) {
    return fail(
      'backend_unavailable',
      `the perf store could not be read: ${e instanceof Error ? e.message : String(e)}`,
    );
  }
}
