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
import { minTokensParam, perfWindow, storeError } from '@/app/(benchmarks)/lib/window';
import { DEFAULT_MIN_TOKENS } from '@/app/(benchmarks)/lib/perf-turns';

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
  let w: { sinceMs: number; untilMs: number };
  let minTokens: number;
  try {
    // The perf procedures' own parsers, which throw the envelope's invalid_request.
    w = perfWindow(
      { since: p.get('since') ?? undefined, until: p.get('until') ?? undefined },
      3_600_000,
      perf.retentionDays,
    );
    minTokens = minTokensParam(p.get('minTokens') ?? undefined, DEFAULT_MIN_TOKENS);
  } catch (e) {
    return fail('invalid_request', (e as Error).message);
  }
  const { sinceMs: from, untilMs: until } = w;
  try {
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
    return fail('backend_unavailable', storeError(e, 'the perf store').message);
  }
}
