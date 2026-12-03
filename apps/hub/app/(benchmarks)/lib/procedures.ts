// The benchmarks procedures: this hub's boot, throughput and resource numbers
// (/api/v1/perf/*), the anonymous benchmark share, and the owner-only lab runs
// (/api/v1/bench/lab/*). Served at /api/rpc/benchmarks/* too (lib/orpc-handlers.ts).
//
// The services are built by the custom server (server.ts) and reached through
// globals; a hub without one answers 503 (the lab: 404 while its switch is off).
// Every read and every new lab run is the caller's organization (`context.tenant`).
import { homedir } from 'node:os';
import type { ActivityType } from '@agentbox/relay';
import { setConfigValue, setConfigValues } from '@agentbox/config';
import { apiError, type ApiErrorCode } from '@agentbox/hub-api';
import { localRankings, RANK_MIN_SPREAD } from '@agentbox/usage-view';
import { hub, type HubRpcContext } from '@/lib/orpc';
import type { BenchShareErrorCode } from './bench-share';
import { isLabRow } from './bench-share';
import {
  aggregateBoot,
  aggregateFailures,
  aggregateOps,
  BOOT_EVENT_TYPES,
  MIN_SAMPLES,
  rankingGroups,
  summarizeBox,
  throughputSeries,
} from './perf-report';
import { DEFAULT_MIN_TOKENS } from './perf-turns';
import { minTokensParam, perfWindow, storeError } from './window';

const DAY_MS = 86_400_000;
/** The ledger rows one window reads, newest first. */
const MAX_ROWS = 50_000;
/** The box list reads at most a day; the per-box timeline route serves any window. */
const MAX_BOXES_WINDOW_MS = DAY_MS;
const BUCKET_MS = 3_600_000;

/** A hand-written route answered an unparseable body with its own message, before the shape check. */
function rejectInvalidJson(message: string) {
  return hub.middleware(async ({ context, next }) => {
    if (context.invalidJsonBody) throw apiError('invalid_request', message);
    return next();
  });
}
const validJson = rejectInvalidJson('body is not valid JSON');

// ── perf ──

const withLedger = hub.middleware(async ({ next }) => {
  const ledger = globalThis.__AGENTBOX_HUB_ACTIVITY;
  if (!ledger) {
    throw apiError('backend_unavailable', 'the activity ledger is not enabled on this hub');
  }
  return next({ context: { ledger } });
});

const withPerf = hub.middleware(async ({ next }) => {
  const perf = globalThis.__AGENTBOX_HUB_PERF;
  if (!perf) throw apiError('backend_unavailable', 'the perf store is not enabled on this hub');
  return next({ context: { perf } });
});

const withTurns = hub.middleware(async ({ next }) => {
  const turns = globalThis.__AGENTBOX_HUB_PERF_TURNS;
  if (!turns) throw apiError('backend_unavailable', 'the perf store is not enabled on this hub');
  return next({ context: { turns } });
});

/** Only the filters given, trimmed; a blank one is no filter. */
function filters<K extends string>(
  input: Partial<Record<K, string>> | undefined,
  keys: readonly K[],
): Partial<Record<K, string>> {
  const out: Partial<Record<K, string>> = {};
  for (const k of keys) {
    const v = input?.[k]?.trim();
    if (v) out[k] = v;
  }
  return out;
}

// ── the benchmark share ──

const withShare = hub.middleware(async ({ next }) => {
  const share = globalThis.__AGENTBOX_HUB_BENCH_SHARE;
  if (!share) {
    throw apiError('backend_unavailable', 'the benchmark sender is not running on this hub');
  }
  return next({ context: { share } });
});

const SHARE_CODES = new Set<string>([
  'invalid_request',
  'conflict',
  'rate_limited',
  'backend_unavailable',
  'upstream_error',
] satisfies BenchShareErrorCode[]);

function shareError(e: unknown, context: HubRpcContext) {
  // Matched by name, not `instanceof`: the service is built by the custom
  // server, and this module's bundle holds its own copy of the error class.
  const err = e as { name?: unknown; code?: unknown; message?: unknown; retryAfter?: unknown };
  if (
    err?.name === 'BenchShareError' &&
    typeof err.code === 'string' &&
    SHARE_CODES.has(err.code)
  ) {
    const code = err.code as ApiErrorCode;
    const message = String(err.message);
    if (typeof err.retryAfter !== 'number') return apiError(code, message);
    context.resHeaders?.set('Retry-After', String(err.retryAfter));
    return apiError(code, message, { retryAfter: err.retryAfter });
  }
  return apiError(
    'internal',
    `benchmark share failed: ${e instanceof Error ? e.message : String(e)}`,
  );
}

// ── the lab ──

/**
 * The lab service: 404 while the owner-only switch (`AGENTBOX_BENCH_LAB`) is
 * off, so the routes do not exist for anyone else, whatever state the store is
 * in; 503 when the store did not open.
 */
const withLab = hub.middleware(async ({ next }) => {
  if (globalThis.__AGENTBOX_HUB_BENCH_LAB_ENABLED?.() !== true) {
    throw apiError('not_found', 'not found');
  }
  const lab = globalThis.__AGENTBOX_HUB_BENCH_LAB;
  if (!lab) throw apiError('backend_unavailable', 'the lab store is not open');
  return next({ context: { lab } });
});

const withSender = hub.middleware(async ({ next }) => {
  const sender = globalThis.__AGENTBOX_HUB_BENCH_LAB_SEND;
  if (!sender) throw apiError('backend_unavailable', 'the lab sender is not running');
  return next({ context: { sender } });
});

/** Matched by name, not `instanceof`, as the share's errors are. */
function labError(e: unknown) {
  const err = e as { name?: unknown; message?: unknown; runId?: unknown };
  if (err?.name === 'LabBusyError') {
    return apiError('conflict', String(err.message), { runId: err.runId });
  }
  if (err?.name === 'LabMatrixError') return apiError('invalid_request', String(err.message));
  if (err?.name === 'LabDisabledError') return apiError('not_found', 'not found');
  return apiError('internal', `lab run failed: ${e instanceof Error ? e.message : String(e)}`);
}

function tokenError(e: unknown) {
  return (e as { name?: unknown })?.name === 'LabTokenError'
    ? apiError('invalid_request', String((e as Error).message))
    : // Never the error text: it could quote the value.
      apiError('internal', 'the lab token could not be stored');
}

const b = hub.benchmarks;

export const benchmarksRouter = hub.benchmarks.router({
  boot: b.boot.use(withLedger).handler(async ({ context, input }) => {
    const w = perfWindow(input, 7 * DAY_MS);
    const provider = input?.provider?.trim() || undefined;
    try {
      const rows = await context.ledger.list(
        {
          sinceMs: w.sinceMs,
          untilMs: w.untilMs,
          types: BOOT_EVENT_TYPES as readonly ActivityType[],
          order: 'desc',
          limit: MAX_ROWS,
        },
        context.tenant,
      );
      // Applied to the window's newest rows: a busy hub's `truncated` window
      // can hold fewer of that provider's rows than it had.
      const events = provider ? rows.filter((e) => e.provider === provider) : rows;
      return {
        since: new Date(w.sinceMs).toISOString(),
        until: new Date(w.untilMs).toISOString(),
        minSamples: MIN_SAMPLES,
        groups: aggregateBoot(events),
        failures: aggregateFailures(events),
        ops: aggregateOps(events),
        // The newest rows were kept: the window's start is short of what it says.
        truncated: rows.length === MAX_ROWS,
      };
    } catch (e) {
      throw storeError(e, 'the activity ledger');
    }
  }),

  boxes: b.boxes.use(withPerf).handler(async ({ context, input }) => {
    const { perf } = context;
    const w = perfWindow(input, 3_600_000, perf.retentionDays);
    // Clamped: a box list over a week is not what this route is for.
    const sinceMs = Math.max(w.sinceMs, w.untilMs - MAX_BOXES_WINDOW_MS);
    try {
      const rows = perf.boxSummaries(sinceMs, w.untilMs, context.tenant);
      // Loaded on use: the box state reader is server-only, and the router is
      // imported by every procedure's tests.
      const known = rows.length
        ? new Map(
            (await (await import('@/lib/api-state')).readState({ tenant: context.tenant })).boxes.map(
              (x) => [x.id, x] as const,
            ),
          )
        : new Map();
      const boxes = rows.map((r) => {
        const box = known.get(r.boxId);
        return {
          id: r.boxId,
          name: box?.name ?? null,
          provider: box?.provider ?? null,
          state: box?.state ?? null,
          ...summarizeBox(r.latest, r, r.score),
        };
      });
      return {
        since: new Date(sinceMs).toISOString(),
        until: new Date(w.untilMs).toISOString(),
        retentionDays: perf.retentionDays,
        // The window asked for was longer than a day and was cut to the last one.
        clamped: sinceMs > w.sinceMs,
        boxes,
      };
    } catch (e) {
      throw storeError(e, 'the perf store');
    }
  }),

  ranking: b.ranking.handler(async ({ context, input }) => {
    const ledger = globalThis.__AGENTBOX_HUB_ACTIVITY;
    const perf = globalThis.__AGENTBOX_HUB_PERF;
    if (!ledger && !perf) {
      throw apiError(
        'backend_unavailable',
        'neither the activity ledger nor the perf store is enabled',
      );
    }
    const w = perfWindow(input, 7 * DAY_MS);
    const raw = input?.source;
    const source = typeof raw === 'string' ? raw : 'all';
    const lab = globalThis.__AGENTBOX_HUB_BENCH_LAB;
    // The split exists only while the owner-only lab switch is on.
    const splits = !!lab && globalThis.__AGENTBOX_HUB_BENCH_LAB_ENABLED?.() === true;
    if (source !== 'all' && (!splits || (source !== 'boxes' && source !== 'lab'))) {
      throw apiError(
        'invalid_request',
        splits ? 'source must be "all", "boxes" or "lab"' : 'source must be "all"',
      );
    }
    const tenant = context.tenant;
    const refs = source === 'all' ? null : lab!.labRefs(tenant);
    const keep = (row: {
      boxId?: string | null;
      jobId?: string | null;
      boxName?: string | null;
    }) => (refs === null ? true : isLabRow(refs, row) === (source === 'lab'));
    try {
      const types = ['box.ready'] as readonly ActivityType[];
      let events: Awaited<ReturnType<NonNullable<typeof ledger>['list']>> = [];
      if (ledger && source === 'lab') {
        // The lab's own boxes by id, so the user's newest rows never crowd them
        // out of the row cap. Their create rows land at most a run's deadline
        // after the cell started.
        for (const boxId of lab!.boxesBetween(w.sinceMs - 3 * 3_600_000, w.untilMs, tenant)) {
          events.push(
            ...(await ledger.list(
              { boxId, sinceMs: w.sinceMs, untilMs: w.untilMs, types },
              tenant,
            )),
          );
        }
      } else if (ledger) {
        events = await ledger.list(
          { sinceMs: w.sinceMs, untilMs: w.untilMs, types, order: 'desc', limit: MAX_ROWS },
          tenant,
        );
      }
      const machines = (perf ? await perf.machines(w.sinceMs, w.untilMs, tenant) : []).filter(keep);
      return {
        ...(splits ? { source } : {}),
        since: new Date(w.sinceMs).toISOString(),
        until: new Date(w.untilMs).toISOString(),
        minSpread: RANK_MIN_SPREAD,
        rankings: localRankings(rankingGroups(events.filter(keep), machines)),
        // What this hub has: a missing store reads as no samples for its metrics.
        sources: { ledger: !!ledger, perf: !!perf },
        truncated: source !== 'lab' && events.length === MAX_ROWS,
      };
    } catch (e) {
      throw storeError(e, 'the benchmark data');
    }
  }),

  throughput: b.throughput.use(withTurns).handler(({ context, input }) => {
    const store = context.turns;
    const w = perfWindow(input, DAY_MS, store.retentionDays);
    const minTokens = minTokensParam(input?.minTokens, DEFAULT_MIN_TOKENS);
    const agent = input?.agent?.trim() || undefined;
    try {
      const base = { ...w, ...(agent ? { agent } : {}), tenant: context.tenant };
      const models = store.models(base);
      const model = input?.model?.trim() || models[0]?.model || null;
      // Bucket from the hour holding `since`, so points line up on clock hours.
      const since = w.sinceMs - (w.sinceMs % BUCKET_MS);
      // Only this model's rows are read. An error from a session that never
      // named a model belongs to no series.
      const rows = model ? store.rows({ ...base, model }) : null;
      const series = rows
        ? throughputSeries(rows.turns, rows.errors, {
            sinceMs: since,
            bucketMs: BUCKET_MS,
            minTokens,
          })
        : [];
      return {
        since: new Date(w.sinceMs).toISOString(),
        until: new Date(w.untilMs).toISOString(),
        retentionDays: store.retentionDays,
        model,
        models,
        bucketMs: BUCKET_MS,
        minTokens,
        minSamples: MIN_SAMPLES,
        series,
      };
    } catch (e) {
      throw storeError(e, 'the perf store');
    }
  }),

  turns: b.turns.use(withTurns).handler(({ context, input }) => {
    const turns = context.turns;
    const w = perfWindow(input, DAY_MS, turns.retentionDays);
    const minTokens = minTokensParam(input?.minTokens, DEFAULT_MIN_TOKENS);
    try {
      return turns.report(
        {
          ...w,
          ...filters(input, ['agent', 'model', 'provider', 'location'] as const),
          tenant: context.tenant,
        },
        minTokens,
      );
    } catch (e) {
      throw storeError(e, 'the perf store');
    }
  }),

  sharePreview: b.sharePreview.use(withShare).handler(async ({ context }) => {
    try {
      return { ...(await context.share.preview()) };
    } catch (e) {
      throw shareError(e, context);
    }
  }),

  shareSend: b.shareSend
    .use(withShare)
    .use(validJson)
    .handler(async ({ context, input }) => {
      try {
        return { ...(await context.share.send({ force: input?.force === true })) };
      } catch (e) {
        throw shareError(e, context);
      }
    }),

  // The hub machine's GLOBAL config, as `agentbox config set bench.share on
  // --global` writes it; the sender reads it on every hourly tick.
  setShare: b.setShare.use(validJson).handler(async ({ input }) => {
    try {
      await setConfigValue('global', 'bench.share', input.share, homedir());
      return { share: input.share };
    } catch (e) {
      throw apiError(
        'internal',
        `bench.share could not be written: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
  }),

  deleteShares: b.deleteShares.use(withShare).handler(async ({ context }) => {
    try {
      return { ...(await context.share.deleteAll()) };
    } catch (e) {
      throw shareError(e, context);
    }
  }),

  labRuns: b.labRuns.use(withLab).handler(({ context, input }) => {
    const raw = input?.limit;
    const limit = raw === undefined ? 20 : Number(raw);
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
      throw apiError('invalid_request', 'limit must be an integer from 1 to 200');
    }
    const send = globalThis.__AGENTBOX_HUB_BENCH_LAB_SEND;
    const runs = context.lab.list(limit, context.tenant);
    if (!send) return { runs };
    const states = send.states(runs.map((r) => r.id));
    return { runs: runs.map((r) => ({ ...r, submission: states.get(r.id) })) };
  }),

  labStart: b.labStart
    .use(withLab)
    .use(validJson)
    .handler(async ({ context, input }) => {
      const opts = {
        ...(input?.matrix?.trim() ? { matrix: input.matrix.trim() } : {}),
        ...(input?.providers?.length ? { providers: input.providers } : {}),
      };
      try {
        if (input?.dryRun === true) {
          return { status: 200 as const, body: { plan: { ...(await context.lab.plan(opts)) } } };
        }
        const run = await context.lab.run(opts, context.tenant);
        return { status: 202 as const, body: { run: { ...run } } };
      } catch (e) {
        throw labError(e);
      }
    }),

  labRun: b.labRun.use(withLab).handler(({ context, input }) => {
    const run = context.lab.get(input.id, context.tenant);
    if (!run) throw apiError('not_found', `lab run ${input.id} not found`);
    const send = globalThis.__AGENTBOX_HUB_BENCH_LAB_SEND;
    return { run: send ? { ...run, submission: send.view(input.id) } : { ...run } };
  }),

  labCancel: b.labCancel.use(withLab).handler(({ context, input }) => {
    const { id } = input;
    if (!context.lab.get(id, context.tenant))
      throw apiError('not_found', `lab run ${id} not found`);
    if (!context.lab.cancel(id)) throw apiError('conflict', `lab run ${id} is not running`);
    return { cancelled: true as const };
  }),

  labSubmission: b.labSubmission
    .use(withLab)
    .use(withSender)
    .handler(({ context, input }) => {
      const { id } = input;
      if (!context.lab.get(id, context.tenant)) {
        throw apiError('not_found', `lab run ${id} not found`);
      }
      const body = context.sender.body(id);
      return { submission: { ...context.sender.view(id) }, body: body ? { ...body } : null };
    }),

  labSend: b.labSend
    .use(withLab)
    .use(withSender)
    .handler(async ({ context, input }) => {
      const { id } = input;
      if (!context.lab.get(id, context.tenant)) {
        throw apiError('not_found', `lab run ${id} not found`);
      }
      const view = context.sender.view(id);
      if (
        view.state === 'not-built' ||
        view.state === 'empty' ||
        view.state === 'invalid' ||
        view.state === 'expired'
      ) {
        throw apiError(
          'conflict',
          view.state === 'not-built'
            ? `lab run ${id} has not been built for sending yet (it is built a few minutes after the run ends)`
            : view.state === 'expired'
              ? `lab run ${id} is older than the site takes`
              : `lab run ${id} has nothing to send (${view.state}${view.lastError ? `: ${view.lastError}` : ''})`,
        );
      }
      return { submission: { ...(await context.sender.sendNow(id)) } };
    }),

  labToken: b.labToken
    .use(withLab)
    .use(withSender)
    .handler(({ context }) => ({ set: context.sender.tokenSet() })),

  // Stored in the hub machine's ~/.agentbox/secrets.env (0600); pending runs
  // retry at the next tick. Never answered back.
  labSetToken: b.labSetToken
    .use(withLab)
    .use(withSender)
    .use(rejectInvalidJson('body must be JSON'))
    .handler(({ context, input }) => {
      try {
        context.sender.setToken(input.token);
      } catch (e) {
        throw tokenError(e);
      }
      return { set: true as const };
    }),

  labDeleteToken: b.labDeleteToken
    .use(withLab)
    .use(withSender)
    .handler(({ context }) => {
      try {
        context.sender.setToken(null);
      } catch (e) {
        throw tokenError(e);
      }
      return { set: false as const };
    }),

  labSchedule: b.labSchedule
    .use(withLab)
    .handler(async ({ context }) => ({ ...(await context.lab.scheduleView()) })),

  // `bench.lab.schedule` (and `bench.lab.at`) in the hub machine's GLOBAL
  // config; the hub reads it every few minutes, and the first scheduled run is
  // the first slot after the change, never at once.
  labSetSchedule: b.labSetSchedule
    .use(withLab)
    .use(validJson)
    .handler(async ({ context, input }) => {
      try {
        // One write: the hub never reads a schedule paired with an hour nobody set.
        await setConfigValues(
          'global',
          [
            { key: 'bench.lab.schedule', value: input.schedule },
            ...(input.at !== undefined ? [{ key: 'bench.lab.at', value: input.at }] : []),
          ],
          homedir(),
        );
      } catch (e) {
        throw apiError(
          'internal',
          `the schedule could not be written: ${e instanceof Error ? e.message : String(e)}`,
        );
      }
      return { ...(await context.lab.scheduleView()) };
    }),
});
