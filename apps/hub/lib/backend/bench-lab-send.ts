// The lab run sender (docs/bench-lab-plan.md, Phase 3): each finished lab run
// goes to agent-box.sh as one `BenchLabSubmission` (`@agentbox/usage-view`),
// `POST /api/bench/lab` with `Authorization: Bearer <AGENTBOX_BENCH_LAB_TOKEN>`.
//
// The body is built once, when the run ends, from the stores that then hold the
// run's boxes (the ledger's create rows, perf turns and API errors, resource
// buckets, work scores and disk probes), with the same row builder as the user
// data (`buildBenchDay`), fed only that run's boxes. It is checked against the
// site's own parser (`parseBenchLabBody`) and kept as it is, so a retry posts the
// same bytes even after the 7-day perf tables let the boxes go.
//
// Owner-only, like the rest of the lab: nothing is sent while AGENTBOX_BENCH_LAB
// is off. The token is read from ~/.agentbox/secrets.env (else the environment)
// at every send and goes out only as the bearer of the lab endpoint: never in a
// log line, an error, the store or an API answer.
import { BENCH_VERSION, parseBenchLabBody, type BenchLabSubmission } from '@agentbox/usage-view';
import { BUILT_IN_DEFAULTS } from '@agentbox/config';
import type { ActivityStore } from '@agentbox/relay';
import {
  buildBenchDay,
  isLabRow,
  type BenchSource,
  type BoxPlace,
  type LabRefs,
} from './bench-share';
import type { LabCellRow, LabRunRow } from './bench-lab';
import { providerKind } from './bench-lab-matrix';
import type { EngineClass, MachineInfo } from './docker-machine';
import { siteUrlProblem } from '../../app/(usage)/lib/usage-share';

export const DEFAULT_BENCH_LAB_ENDPOINT = BUILT_IN_DEFAULTS.bench.lab.endpoint;
/** The site takes runs whose day is at most this old (`BENCH_LAB_MAX_AGE_DAYS`). */
export const LAB_SEND_MAX_AGE_DAYS = 35;
const POST_TIMEOUT_MS = 20_000;
const RETRY_MS = 60 * 60_000;
/**
 * Rows of a run's boxes land a little after the run's own end (the last minute's
 * bucket, a turn shipped late): the body is built only this long after it.
 */
export const AFTER_RUN_MS = 3 * 60_000;
const DAY_MS = 86_400_000;
/** How old a finished run may be and still be built (inside perf.retentionDays' default 7). */
const BUILD_WINDOW_MS = 6 * DAY_MS;

export type LabSendState =
  /** Built, not landed yet; retried. */
  | 'pending'
  | 'sent'
  /** The site refused the body (400/413): a bug to fix, not retried. */
  | 'refused'
  /** Older than the site takes. */
  | 'expired'
  /** The run's boxes left nothing to send (every cell skipped before a create). */
  | 'empty'
  /** The body failed the contract here: never posted. */
  | 'invalid';

export interface LabSendRow {
  runId: string;
  day: string;
  state: LabSendState;
  /** The exact JSON posted. Absent for `empty` and `invalid`. */
  body?: string;
  bytes?: number;
  attempts: number;
  lastAttemptAt?: number;
  /** Not before this (a 429's Retry-After, or the hourly retry). */
  nextAttemptAt?: number;
  sentAt?: number;
  /** Whether the site already had the run (a resend replaced it). */
  replaced?: boolean;
  /** Why the last attempt did not land. Never carries the token. */
  lastError?: string;
  /** The host the last attempt went to. */
  site?: string;
  /** Why the last attempt did not land, as a code (`lastError` is the text). */
  reason?:
    | 'no-token'
    | 'unauthorized'
    | 'rate-limited'
    | 'unreachable'
    | 'unavailable'
    | 'endpoint'
    | 'other';
}

export interface LabSendRepo {
  getSend(runId: string): LabSendRow | null;
  putSend(row: LabSendRow): void;
  /** Rows still to post (`pending`). */
  pendingSends(): LabSendRow[];
  /** Each run's send state, without reading the bodies (the listing). */
  sendStates(runIds: readonly string[]): Map<string, LabSendState>;
}

export interface LabSendDeps {
  repo: LabSendRepo;
  source: () => Promise<BenchSource | null>;
  ledger: () => Pick<ActivityStore, 'list'> | null;
  placeOf: (boxId: string) => Promise<BoxPlace | null>;
  /** This hub's docker engine: label (docker rows' size), runtime and host class. */
  dockerMachine?: () => Promise<MachineInfo | null>;
  /** The owner-only switch: nothing is built or posted while it is off. */
  enabled: () => boolean;
  /** `bench.lab.endpoint` from the hub machine's global config, or unset. */
  endpoint: () => Promise<string | undefined>;
  /** AGENTBOX_BENCH_LAB_TOKEN, read at every send. */
  token: () => string | undefined;
  /**
   * Finished runs not built yet (a hub stopped between a run's end and its
   * build): the tick builds them. Absent: only runs that end while it runs.
   */
  unbuilt?: () => Array<{ run: LabRunRow; cells: LabCellRow[] }>;
  /** Write (or with null remove) AGENTBOX_BENCH_LAB_TOKEN in ~/.agentbox/secrets.env. */
  writeToken?: (token: string | null) => void;
  fetch?: typeof fetch;
  now?: () => number;
  /** setTimeout, injectable for tests. */
  schedule?: (fn: () => void, ms: number) => unknown;
  log?: (line: string) => void;
}

export interface LabSendView {
  state: LabSendState | 'not-built';
  attempts: number;
  bytes?: number;
  sentAt?: string;
  nextAttemptAt?: string;
  replaced?: boolean;
  lastError?: string;
  /** The host the run went (or last tried to go) to. */
  site?: string;
}

export interface LabSender {
  /** Build and keep the run's body (once), then try to post it. */
  runFinished(run: LabRunRow, cells: LabCellRow[]): Promise<void>;
  /** Post every pending body that is due (the hourly tick). */
  tick(): Promise<void>;
  /** Post this run's body now, due or not (a pending, refused or sent one again). */
  sendNow(runId: string): Promise<LabSendView>;
  view(runId: string): LabSendView;
  /** Each run's state for the listing, bodies unread (`not-built` when none). */
  states(runIds: readonly string[]): Map<string, LabSendView['state']>;
  /** The body a run posted or would post, parsed. */
  body(runId: string): BenchLabSubmission | null;
  /** Whether a token is set (never the token). */
  tokenSet(): boolean;
  /** Store the token (or remove it); refused when it could break the env file. */
  setToken(token: string | null): void;
}

/** A token that is safe in a `KEY=value` line and long enough to be a secret. */
export const LAB_TOKEN_RE = /^[A-Za-z0-9._~+/=-]{16,512}$/;

export class LabTokenError extends Error {
  readonly code = 'invalid_request';
  constructor(message: string) {
    super(message);
    this.name = 'LabTokenError';
  }
}

const dayOf = (ms: number): string => new Date(ms).toISOString().slice(0, 10);
const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** The run's boxes, jobs and names: what marks its rows in the shared stores. */
export function runRefs(cells: readonly LabCellRow[]): LabRefs {
  const refs = { boxIds: new Set<string>(), jobIds: new Set<string>(), names: new Set<string>() };
  for (const c of cells) {
    refs.names.add(c.boxName);
    if (c.boxId) refs.boxIds.add(c.boxId);
    if (c.jobId) refs.jobIds.add(c.jobId);
  }
  return refs;
}

/**
 * The run's submission, from the stores as they are now. Pure but for the
 * reads. Null when the run's boxes left no row at all; throws when a store is
 * not open, so the build is tried again rather than recorded as empty.
 */
export async function buildLabSubmission(
  run: LabRunRow,
  cells: readonly LabCellRow[],
  deps: Pick<LabSendDeps, 'source' | 'ledger' | 'placeOf' | 'dockerMachine'>,
): Promise<BenchLabSubmission | null> {
  const refs = runRefs(cells);
  const since = run.createdAt - 60_000;
  const until = (run.finishedAt ?? run.createdAt) + AFTER_RUN_MS;
  const source = await deps.source();
  const ledger = deps.ledger();
  // A store that is not open is not "no data": the build is tried again later.
  if (!source || !ledger) throw new Error('the perf store or the activity ledger is not open');
  const mine = (id: string | null | undefined): boolean => !!id && refs.boxIds.has(id);
  const events = ledger
    ? (
        await ledger.list({
          sinceMs: since,
          untilMs: until,
          types: ['box.ready', 'box.failed'],
          limit: 50_000,
        })
      ).filter((e) => isLabRow(refs, e))
    : [];
  const buckets = (source?.buckets(since, until) ?? []).filter((b) => mine(b.boxId));
  const pick = <V>(m: Map<string, V> | undefined): Map<string, V> =>
    new Map([...(m ?? new Map<string, V>())].filter(([id]) => mine(id)));
  const places = new Map<string, BoxPlace | null>(
    await Promise.all(
      [...refs.boxIds].map(
        async (id) => [id, await deps.placeOf(id).catch(() => null)] as [string, BoxPlace | null],
      ),
    ),
  );
  const day = buildBenchDay(dayOf(run.createdAt), {
    ledger: events,
    turns: (source?.turns(since, until) ?? []).filter((t) => mine(t.boxId)),
    errors: (source?.errors(since, until) ?? []).filter((e) => mine(e.boxId)),
    buckets,
    scores: pick(source?.scores()),
    io: pick(source?.io()),
    places,
    // The engine a docker cell recorded while it ran, not the one the hub has
    // now (a resend after a switch to another runtime must not relabel it).
    docker: dockerOf(cells) ?? (await deps.dockerMachine?.().catch(() => null)) ?? null,
    // A remote-docker cell noted its engine while its box was alive.
    remote: new Map(
      cells.flatMap((c) =>
        c.boxId &&
        providerKind(c.provider) === 'remote-docker' &&
        (c.result?.runtime || c.result?.host)
          ? [
              [
                c.boxId,
                {
                  ...(c.result.runtime ? { runtime: c.result.runtime } : {}),
                  ...(c.result.host ? { host: c.result.host } : {}),
                },
              ] as [string, EngineClass],
            ]
          : [],
      ),
    ),
  });
  if (
    day.boot.length === 0 &&
    day.turns.length === 0 &&
    day.resources.length === 0 &&
    day.machines.length === 0
  ) {
    return null;
  }
  return {
    v: BENCH_VERSION,
    run: { id: run.id, day: day.day },
    day: { boot: day.boot, turns: day.turns, resources: day.resources, machines: day.machines },
  };
}

/** The docker engine as the run's first measured docker cell recorded it. */
function dockerOf(cells: readonly LabCellRow[]): MachineInfo | null {
  const c = cells.find((x) => x.provider === 'docker' && x.result?.create.ok && x.result.size);
  if (!c?.result) return null;
  return {
    label: c.result.size ?? null,
    ...(c.result.runtime ? { runtime: c.result.runtime } : {}),
    ...(c.result.host ? { host: c.result.host } : {}),
  };
}

/** The endpoint as a URL: https, or http only to this machine (a local `next dev`). */
export function parseLabEndpoint(raw: string | undefined): { url?: URL; problem?: string } {
  return siteUrlProblem('bench.lab.endpoint', raw?.trim() || DEFAULT_BENCH_LAB_ENDPOINT);
}

export function createLabSender(deps: LabSendDeps): LabSender {
  const now = deps.now ?? Date.now;
  const log = deps.log ?? (() => undefined);
  // One post at a time: a tick and a "send now" never post the same run twice at once.
  let lock: Promise<unknown> = Promise.resolve();
  const exclusive = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = lock.then(fn);
    lock = run.catch(() => undefined);
    return run;
  };

  function view(runId: string): LabSendView {
    const r = deps.repo.getSend(runId);
    if (!r) return { state: 'not-built', attempts: 0 };
    return {
      state: r.state,
      attempts: r.attempts,
      ...(r.bytes !== undefined ? { bytes: r.bytes } : {}),
      ...(r.sentAt ? { sentAt: new Date(r.sentAt).toISOString() } : {}),
      ...(r.nextAttemptAt && r.state === 'pending'
        ? { nextAttemptAt: new Date(r.nextAttemptAt).toISOString() }
        : {}),
      ...(r.replaced !== undefined ? { replaced: r.replaced } : {}),
      ...(r.lastError ? { lastError: r.lastError } : {}),
      ...(r.site ? { site: r.site } : {}),
    };
  }

  /** One post of a stored body; updates and returns its row. */
  async function attempt(row: LabSendRow): Promise<LabSendRow> {
    const t = now();
    if (row.day < dayOf(t - LAB_SEND_MAX_AGE_DAYS * DAY_MS)) {
      row.state = 'expired';
      row.lastError = `the site takes runs up to ${String(LAB_SEND_MAX_AGE_DAYS)} days old`;
      deps.repo.putSend(row);
      return row;
    }
    const fail = (
      reason: NonNullable<LabSendRow['reason']>,
      message: string,
      retryAt = t + RETRY_MS,
    ): LabSendRow => {
      row.reason = reason;
      row.lastError = message;
      row.nextAttemptAt = retryAt;
      deps.repo.putSend(row);
      return row;
    };
    const token = deps.token();
    if (!token) {
      return fail(
        'no-token',
        'no lab token: set AGENTBOX_BENCH_LAB_TOKEN in ~/.agentbox/secrets.env',
      );
    }
    const { url, problem } = parseLabEndpoint(await deps.endpoint());
    if (!url) return fail('endpoint', problem!);
    const site = url.host;
    row.site = site;
    row.attempts++;
    row.lastAttemptAt = t;
    let res: Response;
    try {
      res = await (deps.fetch ?? fetch)(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: row.body,
        redirect: 'error',
        signal: AbortSignal.timeout(POST_TIMEOUT_MS),
      });
    } catch (e) {
      return fail('unreachable', `${site} could not be reached (${errText(e)})`);
    }
    // The site's error bodies are fixed strings; read one only to say why.
    const answer = (await res.json().catch(() => null)) as {
      error?: unknown;
      replaced?: unknown;
    } | null;
    const why = typeof answer?.error === 'string' ? `: ${answer.error.slice(0, 200)}` : '';
    if (res.status === 200) {
      row.state = 'sent';
      row.sentAt = t;
      row.replaced = answer?.replaced === true;
      delete row.lastError;
      delete row.reason;
      delete row.nextAttemptAt;
      deps.repo.putSend(row);
      log(`bench lab: run ${row.runId} sent to ${site}${row.replaced ? ' (replaced)' : ''}`);
      return row;
    }
    if (res.status === 429) {
      const n = Number(res.headers.get('retry-after'));
      const wait = Number.isFinite(n) && n > 0 ? Math.ceil(n) * 1000 : RETRY_MS;
      return fail('rate-limited', `${site} is rate limiting lab posts${why}`, t + wait);
    }
    if (res.status === 400 || res.status === 413) {
      row.state = 'refused';
      row.lastError = `${site} refused the run (${String(res.status)})${why}`;
      row.reason = 'other';
      delete row.nextAttemptAt;
      deps.repo.putSend(row);
      log(`bench lab: run ${row.runId} refused by ${site} (${String(res.status)})${why}`);
      return row;
    }
    if (res.status === 401) {
      return fail('unauthorized', `${site} did not accept the lab token (401)`);
    }
    if (res.status === 503) {
      return fail('unavailable', `${site} takes no lab runs right now (503)${why}`);
    }
    return fail('other', `${site} answered ${String(res.status)}${why}`);
  }

  /** Build and keep the run's body once; the row to post, or null. */
  async function build(run: LabRunRow, cells: LabCellRow[]): Promise<LabSendRow | null> {
    if (deps.repo.getSend(run.id)) return null;
    const base: LabSendRow = {
      runId: run.id,
      day: dayOf(run.createdAt),
      state: 'pending',
      attempts: 0,
    };
    let sub: BenchLabSubmission | null;
    try {
      sub = await buildLabSubmission(run, cells, deps);
    } catch (e) {
      // A store that could not be read: try the whole build again next tick.
      log(`bench lab: run ${run.id} could not be built for sending: ${errText(e)}`);
      return null;
    }
    if (!sub) {
      // The stores were open and hold nothing of this run (every cell skipped).
      deps.repo.putSend({ ...base, state: 'empty' });
      return null;
    }
    const body = JSON.stringify(sub);
    try {
      // The site's own parser: what it refuses is never posted.
      parseBenchLabBody(body);
    } catch (e) {
      deps.repo.putSend({ ...base, state: 'invalid', lastError: errText(e).slice(0, 500) });
      log(`bench lab: run ${run.id} did not pass the lab contract; not sent`);
      return null;
    }
    const row: LabSendRow = { ...base, body, bytes: Buffer.byteLength(body), nextAttemptAt: now() };
    deps.repo.putSend(row);
    return row;
  }

  /** Whether the run's late rows have had time to land. */
  const settled = (run: LabRunRow): boolean =>
    now() >= (run.finishedAt ?? run.createdAt) + AFTER_RUN_MS;

  async function buildAndSend(run: LabRunRow, cells: LabCellRow[]): Promise<void> {
    if (!deps.enabled()) return;
    await exclusive(async () => {
      const row = await build(run, cells);
      if (row) await attempt(row);
    });
  }

  async function runFinished(run: LabRunRow, cells: LabCellRow[]): Promise<void> {
    if (!deps.enabled()) return;
    if (settled(run)) return buildAndSend(run, cells);
    // Built once the run's last rows are in; the tick catches it if the hub
    // stops before then.
    const wait = (run.finishedAt ?? run.createdAt) + AFTER_RUN_MS - now();
    const t = (deps.schedule ?? setTimeout)(() => {
      void buildAndSend(run, cells).catch((e: unknown) =>
        log(`bench lab: sending run ${run.id} failed: ${errText(e)}`),
      );
    }, wait);
    (t as { unref?: () => void }).unref?.();
  }

  return {
    runFinished,
    tick: () =>
      exclusive(async () => {
        if (!deps.enabled()) return;
        for (const { run, cells } of deps.unbuilt?.() ?? []) {
          // Past the perf tables' 7 days its turns and minutes are gone: a build
          // now would post only part of the run.
          if ((run.finishedAt ?? run.createdAt) < now() - BUILD_WINDOW_MS) continue;
          if (!settled(run)) continue;
          await build(run, cells);
        }
        const t = now();
        for (const row of deps.repo.pendingSends()) {
          if ((row.nextAttemptAt ?? 0) > t) continue;
          const r = await attempt(row);
          // A rate limit applies to the next ones too.
          if (r.state === 'pending' && r.reason === 'rate-limited') break;
        }
      }),
    sendNow: (runId) =>
      exclusive(async () => {
        const row = deps.repo.getSend(runId);
        // Nothing to post, or too old for the site.
        if (!row?.body || row.state === 'expired') return view(runId);
        const before = { state: row.state, sentAt: row.sentAt, nextAttemptAt: row.nextAttemptAt };
        row.state = 'pending';
        const r = await attempt(row);
        // A manual retry that did not land leaves a sent run sent and a refused
        // one refused (the hourly retry is for runs never landed), with why.
        if (r.state === 'pending' && before.state !== 'pending') {
          r.state = before.state;
          if (before.sentAt !== undefined) r.sentAt = before.sentAt;
          if (before.nextAttemptAt === undefined) delete r.nextAttemptAt;
          deps.repo.putSend(r);
        }
        return view(runId);
      }),
    view,
    states: (runIds) => {
      const got = deps.repo.sendStates(runIds);
      return new Map(runIds.map((id) => [id, got.get(id) ?? ('not-built' as const)]));
    },
    body: (runId) => {
      const r = deps.repo.getSend(runId);
      return r?.body ? (JSON.parse(r.body) as BenchLabSubmission) : null;
    },
    tokenSet: () => !!deps.token(),
    setToken: (token) => {
      if (!deps.writeToken) throw new LabTokenError('this hub cannot store the lab token');
      if (token !== null && !LAB_TOKEN_RE.test(token)) {
        throw new LabTokenError(
          'the token must be 16 to 512 characters of letters, digits and . _ ~ + / = -',
        );
      }
      deps.writeToken(token);
      // Pending runs waiting on a token try again at the next tick.
      for (const row of deps.repo.pendingSends()) {
        if (row.reason === 'no-token' || row.reason === 'unauthorized') {
          delete row.nextAttemptAt;
          deps.repo.putSend(row);
        }
      }
    },
  };
}
