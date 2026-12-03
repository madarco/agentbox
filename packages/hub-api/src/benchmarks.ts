// Benchmarks: this hub's own boot, throughput and resource numbers
// (/api/v1/perf/*), the anonymous benchmark share, and the owner-only lab
// benchmark runs (/api/v1/bench/lab/*). Served at /api/rpc/benchmarks/* too.
//
// The window and filter query parameters stay strings: the procedures parse
// them with the hand-written routes' own messages (`since must be before
// until`, ...). Responses documented as a bare object in the hand-written
// description are records here, so the wire keeps every key in its order.
import { z } from 'zod';
import { hubContract } from './base.js';
import { apiErrors } from './errors.js';

const isoDate = z.iso.datetime();
const int = () => z.number().int();
// `any`, not `unknown`: the services' own interfaces fit it without a cast.
const anyObject = z.record(z.string(), z.any());

export const perfSpreadSchema = z.object({
  n: int(),
  p50: z.number().nullable().describe('Null below `minSamples`.'),
  p90: z.number().nullable(),
});

const counts = z.record(z.string(), int());

const SINCE_7D =
  'ISO-8601 time or a duration back from now (`30m`, `24h`, `7d`). Default 7 days ago.';
const SINCE_24H =
  'ISO-8601 time or a duration back from now (`30m`, `24h`, `7d`). Default 24 hours ago; clamped to the retention.';
const UNTIL = 'ISO-8601 time or a duration back from now. Default now; exclusive.';

// Fields of a nested object the hand-written description leaves unrequired are
// optional here too: the generated document must not claim more than it did.
export const perfBootSchema = z.object({
  since: isoDate,
  until: isoDate,
  minSamples: int(),
  groups: z.array(
    z.object({
      provider: z.string().optional(),
      size: z.string().nullable().optional(),
      location: z.string().nullable().optional(),
      ready: int().optional(),
      totalMs: perfSpreadSchema.optional(),
      steps: z.array(z.intersection(z.object({ step: z.string() }), perfSpreadSchema)).optional(),
    }),
  ),
  failures: z.array(
    z.object({
      provider: z.string().optional(),
      ready: int().optional(),
      failed: int().describe('Every category but `config`.').optional(),
      configFailed: int().optional(),
      failureRate: z.number().nullable().optional(),
      errors: counts.optional(),
      steps: counts.describe('The step each failed create ended on.').optional(),
    }),
  ),
  ops: z.array(
    z.object({
      provider: z.string().optional(),
      op: z
        .string()
        .describe('`start`, `stop`, `pause`, `resume`, `checkpoint` or `push`.')
        .optional(),
      ok: int().optional(),
      failed: int().optional(),
      errors: counts.optional(),
      ms: perfSpreadSchema.optional(),
    }),
  ),
  truncated: z.boolean().describe('The window held more than 50 000 rows; the newest were used.'),
});

export const perfThroughputSchema = z.object({
  since: isoDate,
  until: isoDate,
  retentionDays: int().optional(),
  model: z.string().nullable(),
  models: z.array(z.object({ model: z.string().optional(), turns: int().optional() })),
  bucketMs: int(),
  minTokens: int(),
  minSamples: int(),
  series: z.array(
    z.object({
      provider: z.string().nullable().optional(),
      location: z.string().nullable().optional(),
      turns: int().optional(),
      measured: int().optional(),
      tps: perfSpreadSchema.optional(),
      errors: int().optional(),
      points: z
        .array(
          z.object({
            t: isoDate.optional(),
            turns: int().optional(),
            measured: int().optional(),
            tpsP50: z.number().nullable().optional(),
            errors: int().optional(),
            planLimit: int().optional(),
            errorRate: z.number().nullable().optional(),
          }),
        )
        .optional(),
    }),
  ),
});

export const perfBoxesSchema = z.object({
  since: isoDate,
  until: isoDate,
  retentionDays: int(),
  clamped: z
    .boolean()
    .describe('The window asked for was longer than 24 hours; `since` is where it was cut.'),
  boxes: z.array(
    z.object({
      id: z.string().optional(),
      name: z.string().nullable().optional(),
      provider: z.string().nullable().optional(),
      state: z.string().nullable().optional(),
      minute: isoDate.optional(),
      n: int().optional(),
      cpus: z.number().optional(),
      use: z
        .number()
        .describe("The box's own cgroup CPU, % of one CPU; absent without cgroup v2.")
        .optional(),
      busy: z
        .number()
        .describe('`/proc/stat` busy, % of every visible CPU (a container sees the host).')
        .optional(),
      steal: z.number().optional(),
      throttled: z.number().optional(),
      psi: z
        .object({
          cpu: z.number().optional(),
          io: z.number().optional(),
          mem: z.number().optional(),
        })
        .optional(),
      memUsed: z.number().optional(),
      activity: z.enum(['boot', 'failed', 'agent', 'idle']).optional(),
      flags: z.array(z.enum(['steal', 'throttled', 'io-stall', 'mem-pressure'])).optional(),
      minutes: int().describe('Minutes with samples in the window.').optional(),
      stalledMinutes: int().describe('Minutes in the window with any flag.').optional(),
      flagged: counts.describe('Minutes in the window per flag.').optional(),
      score: z.object({ score: z.number().optional(), at: isoDate.optional() }).optional(),
    }),
  ),
});

export const perfTurnGroupSchema = z.object({
  agent: z.string(),
  model: z.string().nullable(),
  provider: z.string().nullable(),
  location: z.string().nullable(),
  turns: int().describe('Every turn in the window.'),
  measured: int().describe('Turns with at least `minTokens` output.'),
  outputTokens: int(),
  tps: z
    .object({ p10: z.number().optional(), p50: z.number().optional(), p90: z.number().optional() })
    .nullable(),
  ttftMs: z.object({ p50: int().optional(), n: int().optional() }).nullable(),
  errors: counts.describe('API errors per category.'),
  fatalErrors: int(),
});

export const perfTurnsSchema = z.object({
  since: isoDate,
  until: isoDate,
  retentionDays: int(),
  minTokens: int(),
  groups: z.array(perfTurnGroupSchema),
});

const query = z.string().optional();

// ── the lab (owner-only, out of the published document) ──

/** `{matrix?, providers?, dryRun?}`; the hand-written route's messages, in its order. */
export function labRequestProblem(v: unknown): string | null {
  if (v === null || v === undefined) return null;
  if (typeof v !== 'object' || Array.isArray(v)) return 'body must be an object';
  const o = v as Record<string, unknown>;
  for (const k of Object.keys(o)) {
    if (!['matrix', 'providers', 'dryRun'].includes(k)) return `unknown field ${k}`;
  }
  if (o.matrix !== undefined && (typeof o.matrix !== 'string' || o.matrix.length > 2000)) {
    return 'matrix must be a string';
  }
  if (
    o.providers !== undefined &&
    (!Array.isArray(o.providers) ||
      o.providers.length > 20 ||
      o.providers.some((p) => typeof p !== 'string' || !/^[a-z][a-z0-9:-]{0,59}$/.test(p)))
  ) {
    return 'providers must be a list of provider ids';
  }
  // Anything but a real boolean is refused: a `"true"` read as false would start
  // a billed run when an estimate was asked for.
  if (o.dryRun !== undefined && typeof o.dryRun !== 'boolean') return 'dryRun must be a boolean';
  return null;
}

export interface LabStartInput {
  matrix?: string;
  providers?: string[];
  dryRun?: boolean;
}

const labStartInput = z.custom<LabStartInput | null | undefined>(
  (v) => labRequestProblem(v) === null,
  { error: (iss) => labRequestProblem(iss.input) ?? 'invalid body' },
);

const SCHEDULES = ['off', 'daily', 'monthly'] as const;

export interface LabScheduleInput {
  schedule: (typeof SCHEDULES)[number];
  /** The UTC hour, 0 to 23. */
  at?: number;
}

function scheduleProblem(v: unknown): string | null {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return 'body must be an object';
  const o = v as Record<string, unknown>;
  for (const k of Object.keys(o)) {
    if (k !== 'schedule' && k !== 'at') return `unknown field ${k}`;
  }
  if (typeof o.schedule !== 'string' || !(SCHEDULES as readonly string[]).includes(o.schedule)) {
    return 'schedule must be "off", "daily" or "monthly"';
  }
  if (
    o.at !== undefined &&
    (typeof o.at !== 'number' || !Number.isInteger(o.at) || o.at < 0 || o.at > 23)
  ) {
    return 'at must be a UTC hour from 0 to 23';
  }
  return null;
}

// An empty body was `{}` to the hand-written route, so it fails on `schedule`.
const labScheduleInput = z.custom<LabScheduleInput>(
  (v) => scheduleProblem(v === undefined ? {} : v) === null,
  { error: (iss) => scheduleProblem(iss.input === undefined ? {} : iss.input) ?? 'invalid body' },
);

const TOKEN_BODY = 'body must be {token}';
const labTokenInput = z.custom<{ token: string }>(
  (v) =>
    !!v &&
    typeof v === 'object' &&
    typeof (v as { token?: unknown }).token === 'string' &&
    Object.keys(v).length === 1,
  { error: TOKEN_BODY },
);

const runId = z.object({ id: z.string() });

/** The schemas the hand-written document names, so the generated `$ref`s keep the names. */
export const benchmarksComponents = {
  PerfSpread: { schema: perfSpreadSchema },
  PerfBoot: { schema: perfBootSchema },
  PerfThroughput: { schema: perfThroughputSchema },
  PerfBoxes: { schema: perfBoxesSchema },
  PerfTurns: { schema: perfTurnsSchema },
  PerfTurnGroup: { schema: perfTurnGroupSchema },
};
const LAB = { unlisted: true } as const;

export const benchmarksContract = {
  boot: hubContract
    .route({
      method: 'GET',
      path: '/perf/boot',
      tags: ['History'],
      summary: 'Boot time and create failure rates',
      description:
        "Boot time per provider, size and location, create failure rates per provider, and lifecycle op timings per provider (benchmark Phase 4), from the activity ledger's `box.ready`, `box.failed` and lifecycle rows. `groups` covers the creates that came up: `totalMs` is job start to ready minus any browser re-login (a human's wait), `steps` the per-step timings. `failures` is per provider, not per placement, since a failed create often never got a size or location: `steps` there counts the step each failed create ended on. `failureRate` leaves out `config` failures (a size or location that does not exist, an invalid `agentbox.yaml`: the user's own configuration, counted in `configFailed`). `size` is the one asked for, else the provider default it resolved to (recorded from Phase 4 on). `location` is where the box landed (docker `local`), null for rows written before Phase 1. Every percentile is null below `minSamples` (5) samples; every aggregate carries its count `n`. The `provider` filter applies to the window's newest 50 000 rows (`truncated`). No box, project or error text is returned.",
      successDescription: 'Boot groups and op timings',
    })
    .errors(apiErrors('invalid_request', 'unauthorized', 'backend_unavailable'))
    .input(
      z
        .object({
          since: query.describe(SINCE_7D),
          until: query.describe(UNTIL),
          provider: query.describe('Only this provider (`docker`, `hetzner`, ...).'),
        })
        .optional(),
    )
    .output(perfBootSchema),

  throughput: hubContract
    .route({
      method: 'GET',
      path: '/perf/throughput',
      tags: ['History'],
      summary: 'Throughput and API error rate by placement, per hour',
      description:
        "One model's agent throughput and API error rate per clock hour, one series per provider and location (benchmark Phase 4): the same model at the same hour side by side, which is the evidence for a model vendor throttling an egress IP. `tpsP50` is null in an hour with fewer than `minSamples` measured turns; `errorRate` is errors per 100 turns without `plan-limit` (the subscription's own usage limit, counted in `planLimit`); an error from a session that never named a model belongs to no series. With no `model`, the window's most used model is picked; `models` lists the window's models by turns. From the same per-turn rows as `GET /perf/turns`, kept for `perf.retentionDays`.",
      successDescription: 'Hourly series per placement',
    })
    .errors(apiErrors('invalid_request', 'unauthorized', 'backend_unavailable'))
    .input(
      z
        .object({
          model: query.describe("Default the window's most used model."),
          agent: query,
          since: query.describe(SINCE_24H),
          until: query.describe(UNTIL),
          minTokens: query.describe('A non-negative integer; default 200.'),
        })
        .optional(),
    )
    .output(perfThroughputSchema),

  boxes: hubContract
    .route({
      method: 'GET',
      path: '/perf/boxes',
      tags: ['History'],
      summary: 'Boxes with resource samples, latest minute and stalls',
      description:
        'Every box that reported resource samples in the window (at most 24 hours before `until`; the box timeline route reads longer ones), most recent first (benchmark Phase 4): its latest minute (`cpus`, own CPU `use` as % of one CPU, `steal`, `throttled` as % of cgroup periods, PSI `some`, memory used %), what it was doing then (`activity`: `boot` while supervisor tasks run, `failed`, `agent` working, `idle`), the stalls flagged that minute (`flags`: `steal` >= 10%, `throttled` >= 20%, `io-stall` PSI io >= 20, `mem-pressure` PSI memory >= 10), `minutes`, `stalledMinutes` (minutes with any flag) and `flagged` (minutes per flag) over the window, and the latest work score. `name`, `provider` and `state` are null for a box the hub no longer lists.',
      successDescription: 'Box summaries',
    })
    .errors(apiErrors('invalid_request', 'unauthorized', 'backend_unavailable'))
    .input(
      z
        .object({
          since: query.describe(
            'ISO-8601 time or a duration back from now (`30m`, `24h`, `7d`). Default an hour ago; clamped to the retention.',
          ),
          until: query.describe(UNTIL),
        })
        .optional(),
    )
    .output(perfBoxesSchema),

  turns: hubContract
    .route({
      method: 'GET',
      path: '/perf/turns',
      tags: ['History'],
      summary: 'Agent throughput and model API errors',
      description:
        "Per-turn throughput and API error events, derived by the hub from the transcripts it ingests (benchmark Phase 3), aggregated per agent, model, provider and location over the window (on each turn's start). `tps` is output tokens per second of generation (request sent to last token), over the turns with at least `minTokens` output tokens; `ttftMs` is the time to first token where the agent records it (codex only). `errors` counts API errors by category: `plan-limit` (the subscription's usage limit) is kept apart from `rate-limit` (throttling), `overloaded`, `server-error`, `connection`, `timeout`, `auth`, `invalid-request` and `unknown`; `fatalErrors` are the ones that ended a turn, the rest were retried. Placement is the box's at write time (docker `local`, host sessions provider `host`). Kept for `perf.retentionDays` (default 7). No session, prompt or path is returned.",
      successDescription: 'Throughput groups',
    })
    .errors(apiErrors('invalid_request', 'unauthorized', 'backend_unavailable'))
    .input(
      z
        .object({
          since: query.describe(SINCE_24H),
          until: query.describe(UNTIL),
          agent: query,
          model: query,
          provider: query.describe('`docker`, `hetzner`, ..., or `host` for sessions run on a PC.'),
          location: query,
          minTokens: query.describe(
            'Turns with fewer output tokens are counted but left out of the percentiles (they measure the wait for the first token, not generation). A non-negative integer; default 200.',
          ),
        })
        .optional(),
    )
    .output(perfTurnsSchema),

  ranking: hubContract
    .route({
      method: 'GET',
      path: '/perf/ranking',
      tags: ['History'],
      summary: 'Benchmark ranking from this hub',
      description:
        "The Benchmarks page's ranking (benchmark Phase 6b), from this hub's own data, shaped as on agent-box.sh/bench: `rankings.{boot,cpu,io,cost}`, each `{metric, bars, hidden}`, bars best first. One bar per provider (never `host`), the size and location with the most samples for that metric: `value` is the median boot time of successful creates (ms, from the activity ledger), the median of each box's median work score, the median of each box's latest disk probe (write+fsync MB/s, `extra.readMBs` the O_DIRECT read), or the list price per hour of that size, fully busy (USD, the same dated price table as the site; `extra.idleUsdPerHour` where CPU bills only when busy; docker and remote Docker have none). `spread` (p10, p90) needs `minSpread` (5) samples; `samples` counts creates or boxes. `hidden` counts providers with data but no bar for that metric. `sources` says which store this hub has. No box name or id.",
      successDescription: 'The ranking',
    })
    .errors(apiErrors('invalid_request', 'unauthorized', 'backend_unavailable'))
    .input(
      // Loose: `source` (`all`, `boxes`, `lab`) exists only while the owner-only
      // lab switch is on, and stays out of the published document.
      z.looseObject({ since: query.describe(SINCE_7D), until: query.describe(UNTIL) }).optional(),
    )
    .output(anyObject),

  sharePreview: hubContract
    .route({
      method: 'GET',
      path: '/perf/share/preview',
      tags: ['History'],
      summary: 'Preview the anonymous benchmark submission',
      description:
        "Read-only (benchmark Phase 5). `share` is the hub machine's global `bench.share` (`off` by default); `endpoint` is `bench.endpoint` (default `https://agent-box.sh/api/bench`), null with `endpointError` when invalid. `submissions` is the exact JSON a run now would post, one `BenchSubmission` per month of data (schema in `@agentbox/usage-view` `bench.ts`): per complete UTC day, counts and fixed-edge histograms of boot time per step, create failures by category, tokens/s, time to first token, model API errors and resource pressure, keyed by provider, size, location, agent, model and a work-score bucket, plus a random submitter id per month. Never box, project, repo, branch, session, host or user names, ids or paths. `sentDays` are days the endpoint already holds unchanged (left out). Posts and saves nothing: a month never sent shows a fresh `submitter`, and the first send mints the real one.",
      successDescription: 'The preview',
    })
    .errors(apiErrors('unauthorized', 'backend_unavailable'))
    .output(anyObject),

  shareSend: hubContract
    .route({
      method: 'POST',
      path: '/perf/share/send',
      tags: ['History'],
      summary: 'Send the benchmark submission now',
      description:
        'Runs the daily submission now. `{force: true}` resends days the endpoint already holds unchanged; the site de-duplicates them per submitter and day. Returns `{posted: [{month, days, stored, unchanged}], skipped}`. 409 while `bench.share` is off; 429 with `Retry-After` when the site rate limits; 502 when it refuses, is not configured or cannot be reached (a submitter id the site refuses is dropped and a new one minted for the next run).',
      successDescription: 'What was posted',
    })
    .errors(
      apiErrors(
        'invalid_request',
        'unauthorized',
        'conflict',
        'rate_limited',
        'upstream_error',
        'backend_unavailable',
      ),
    )
    .input(
      z
        .object(
          { force: z.boolean({ error: 'force must be a boolean' }).optional() },
          { error: 'body must be a JSON object' },
        )
        .optional(),
    )
    .output(anyObject),

  setShare: hubContract
    .route({
      method: 'PUT',
      path: '/perf/share',
      tags: ['History'],
      summary: 'Turn the anonymous benchmark on or off',
      description:
        "Writes `bench.share` (`on` or `off`) to the hub machine's global config, as `agentbox config set bench.share on --global` does. The sender reads it on every hourly tick, so no restart is needed. Turning it off sends nothing more; what was already sent stays until `DELETE /perf/share`. Returns `{share}`.",
      successDescription: 'The setting now in force',
    })
    .errors(apiErrors('invalid_request', 'unauthorized', 'internal'))
    .input(
      z.object(
        { share: z.enum(['on', 'off'], { error: 'share must be "on" or "off"' }) },
        { error: 'share must be "on" or "off"' },
      ),
    )
    .output(anyObject),

  deleteShares: hubContract
    .route({
      method: 'DELETE',
      path: '/perf/share',
      tags: ['History'],
      summary: 'Delete every benchmark submission this hub made',
      description:
        'Deletes, on the site that holds them, every submission this hub sent (each monthly submitter id with its own secret, kept on the hub), and stops resending any day before today. Returns `{deleted, failed}`; a failed id is kept to retry.',
      successDescription: 'What was deleted',
    })
    .errors(apiErrors('unauthorized', 'backend_unavailable'))
    .output(anyObject),

  // The lab: every route answers 404 while AGENTBOX_BENCH_LAB is off.
  labRuns: hubContract
    .meta(LAB)
    .route({ method: 'GET', path: '/bench/lab/runs', summary: 'Lab benchmark runs, newest first' })
    .errors(apiErrors('invalid_request', 'not_found', 'backend_unavailable'))
    .input(z.object({ limit: z.union([z.string(), z.number()]).optional() }).optional())
    .output(z.object({ runs: z.array(anyObject) })),

  labStart: hubContract
    .meta(LAB)
    .route({
      method: 'POST',
      path: '/bench/lab/runs',
      successStatus: 202,
      // A run answers 202 and a plan 200: the handler sets the status.
      outputStructure: 'detailed',
      summary: 'Start a lab benchmark run, or plan one (`dryRun`)',
    })
    .errors(apiErrors('invalid_request', 'not_found', 'conflict', 'backend_unavailable'))
    .input(labStartInput)
    .output(
      z.object({
        status: z.union([z.literal(200), z.literal(202)]),
        body: z.union([z.object({ run: anyObject }), z.object({ plan: anyObject })]),
      }),
    ),

  labRun: hubContract
    .meta(LAB)
    .route({ method: 'GET', path: '/bench/lab/runs/{id}', summary: 'One lab run with its cells' })
    .errors(apiErrors('not_found', 'backend_unavailable'))
    .input(runId)
    .output(z.object({ run: anyObject })),

  labCancel: hubContract
    .meta(LAB)
    .route({
      method: 'POST',
      path: '/bench/lab/runs/{id}/cancel',
      summary: 'Stop starting cells of the running lab run',
    })
    .errors(apiErrors('not_found', 'conflict', 'backend_unavailable'))
    .input(runId)
    .output(z.object({ cancelled: z.literal(true) })),

  labSubmission: hubContract
    .meta(LAB)
    .route({
      method: 'GET',
      path: '/bench/lab/runs/{id}/send',
      summary: 'What a lab run posts to the site',
    })
    .errors(apiErrors('not_found', 'backend_unavailable'))
    .input(runId)
    .output(z.object({ submission: anyObject, body: anyObject.nullable() })),

  labSend: hubContract
    .meta(LAB)
    .route({ method: 'POST', path: '/bench/lab/runs/{id}/send', summary: 'Post a lab run now' })
    .errors(apiErrors('not_found', 'conflict', 'backend_unavailable'))
    .input(runId)
    .output(z.object({ submission: anyObject })),

  labToken: hubContract
    .meta(LAB)
    .route({ method: 'GET', path: '/bench/lab/token', summary: 'Whether the hub has a lab token' })
    .errors(apiErrors('not_found', 'backend_unavailable'))
    .output(z.object({ set: z.boolean() })),

  labSetToken: hubContract
    .meta(LAB)
    .route({ method: 'PUT', path: '/bench/lab/token', summary: 'Store the lab token' })
    .errors(apiErrors('invalid_request', 'not_found', 'backend_unavailable', 'internal'))
    .input(labTokenInput)
    .output(z.object({ set: z.literal(true) })),

  labDeleteToken: hubContract
    .meta(LAB)
    .route({ method: 'DELETE', path: '/bench/lab/token', summary: 'Remove the lab token' })
    .errors(apiErrors('invalid_request', 'not_found', 'backend_unavailable', 'internal'))
    .output(z.object({ set: z.literal(false) })),

  labSchedule: hubContract
    .meta(LAB)
    .route({ method: 'GET', path: '/bench/lab/schedule', summary: 'The lab benchmark schedule' })
    .errors(apiErrors('not_found', 'backend_unavailable'))
    .output(anyObject),

  labSetSchedule: hubContract
    .meta(LAB)
    .route({ method: 'PUT', path: '/bench/lab/schedule', summary: 'Set the lab schedule' })
    .errors(apiErrors('invalid_request', 'not_found', 'backend_unavailable', 'internal'))
    .input(labScheduleInput)
    .output(anyObject),
};
