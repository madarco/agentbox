// Opt-in anonymous benchmark submission (docs/sandbox-benchmark-plan.md, Phase 5).
// When `bench.share` is on, the hub builds one `BenchDay` per complete UTC day
// from what it already stores (the activity ledger's create rows, the Phase 2
// resource buckets and the Phase 3 turns and API errors) and posts the days that
// changed to `bench.endpoint` (agent-box.sh/api/bench) once a day.
//
// What leaves the hub is `BenchSubmission` from `@agentbox/usage-view`: counts,
// histograms over fixed edges, enums and short catalog ids. Box ids are used
// here only to join a row to its box's placement and work score; they are never
// in the output.
//
// The submitter id is per (endpoint, the day's month): a day sent again later
// replaces its first copy on the site instead of counting twice. Each id has its
// own secret, minted here; it goes out only as the bearer of that id's posts and
// delete. State: `~/.agentbox/hub/bench-share.json` (0600).
import { createHash, randomBytes } from 'node:crypto';
import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { ActivityEvent, ActivityStore } from '@agentbox/relay';
import {
  AGENT_IDS,
  BENCH_API_ERRORS,
  BENCH_LIFECYCLE_ERRORS,
  BENCH_LIMITS,
  BENCH_LOCATION_RE,
  BENCH_MAX_BYTES,
  BENCH_MODEL_RE,
  BENCH_SIZE_RE,
  BENCH_STEPS,
  BENCH_VERSION,
  BenchSubmission,
  PROVIDER_IDS,
  bootKey,
  emptyHist,
  histAdd,
  resourceKey,
  turnKey,
  workBucket,
  type BenchAgent,
  type BenchApiError,
  type BenchBootRow,
  type BenchDay,
  type BenchLifecycleError,
  type BenchResourceRow,
  type BenchState,
  type BenchStep,
  type BenchTurnRow,
  type HistKind,
  type ProviderId,
  type WorkBucket,
} from '@agentbox/usage-view';
import type { PerfBucketData } from './perf';
import { siteUrlProblem } from './usage-share';

export const DEFAULT_BENCH_ENDPOINT = 'https://agent-box.sh/api/bench';
const DAY_MS = 86_400_000;
/** The site refuses days older than this; the hub never builds them anyway. */
const MAX_DAYS_BACK = 7;
/** Phase 0 counted turns of 200+ output tokens for tokens/s. */
const MIN_TOKENS = 200;
const POST_TIMEOUT_MS = 20_000;
/** A run at most this often, unless asked for. */
const RUN_EVERY_MS = DAY_MS;
const TICK_MS = 60 * 60_000;
const FIRST_RUN_DELAY_MS = 2 * 60_000;

// ── inputs ──

export interface BenchTurnInput {
  boxId: string | null;
  agent: string;
  model: string | null;
  provider: string | null;
  size: string | null;
  location: string | null;
  outputTokens: number;
  startMs: number;
  endMs: number;
  ttftMs: number | null;
}

export interface BenchErrorInput {
  boxId: string | null;
  agent: string;
  model: string | null;
  provider: string | null;
  size: string | null;
  location: string | null;
  category: string;
  fatal: boolean;
  count: number;
}

export interface BenchBucketInput {
  boxId: string;
  minute: number;
  data: PerfBucketData;
}

/** The stored perf tables, read across boxes (`../bench-share-sqlite.ts`). */
export interface BenchSource {
  turns(sinceMs: number, untilMs: number): BenchTurnInput[];
  errors(sinceMs: number, untilMs: number): BenchErrorInput[];
  buckets(sinceMs: number, untilMs: number): BenchBucketInput[];
  /** Every stored work score per box. */
  scores(): Map<string, number[]>;
}

export interface BoxPlace {
  provider: string;
  size?: string;
  location?: string;
  agent?: string;
}

export interface BenchInputs {
  ledger: ActivityEvent[];
  turns: BenchTurnInput[];
  errors: BenchErrorInput[];
  buckets: BenchBucketInput[];
  scores: Map<string, number[]>;
  /** Placement and agent of the boxes the buckets name. */
  places: Map<string, BoxPlace | null>;
}

// ── normalizing to the schema's vocabulary ──

const PROVIDERS = new Set<string>(PROVIDER_IDS);
const AGENTS = new Set<string>(AGENT_IDS);
const STEPS = new Set<string>(BENCH_STEPS);
const LIFE_ERRORS = new Set<string>(BENCH_LIFECYCLE_ERRORS);
const API_ERRORS = new Set<string>(BENCH_API_ERRORS);

export const benchProvider = (p: string | null | undefined): ProviderId =>
  p && PROVIDERS.has(p) ? (p as ProviderId) : 'other';
export const benchAgent = (a: string | null | undefined): BenchAgent =>
  !a ? 'none' : AGENTS.has(a) ? (a as BenchAgent) : 'other';
/** A catalog id as the schema admits it, else null (unknown): never passed through raw. */
const catalogId = (v: string | null | undefined, re: RegExp): string | null => {
  const s = v?.trim().toLowerCase();
  return s && re.test(s) ? s : null;
};
export const benchSize = (v: string | null | undefined) => catalogId(v, BENCH_SIZE_RE);
export const benchLocation = (v: string | null | undefined) => catalogId(v, BENCH_LOCATION_RE);
/**
 * Public model families. A model id outside them (a fine-tune, a self-hosted or
 * renamed model, which can carry an org or project name) is sent as `other`.
 */
const PUBLIC_MODEL_RE =
  /^(claude|gpt|o[1-9]|codex|chatgpt|gemini|gemma|grok|deepseek|qwen|qwq|llama|mistral|mixtral|codestral|devstral|magistral|kimi|glm|minimax|command|sonar|nova|phi)([.-]|$)/;

/**
 * A model id as the submission carries it: the provider routing prefix
 * (`anthropic/`, `openrouter/openai/`) dropped, a fine-tune (`ft:...`, any `:`)
 * refused, and only public families kept.
 */
export const benchModel = (v: string | null | undefined): string => {
  if (!v) return 'unknown';
  const raw = v.trim().toLowerCase();
  if (raw.includes(':')) return 'other';
  const id = catalogId(raw.slice(raw.lastIndexOf('/') + 1), BENCH_MODEL_RE);
  return id && PUBLIC_MODEL_RE.test(id) ? id : 'other';
};

function median(xs: readonly number[]): number | null {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
}

/**
 * A minute's state: booting beats agent working beats a failed task (often a
 * crash loop rebuilding, so not idle) beats idle. A task that stays failed for a
 * whole agent session must not turn its agent minutes into boot minutes.
 */
export function minuteState(d: Pick<PerfBucketData, 'tasks' | 'agent'>): BenchState {
  if ((d.tasks.boot ?? 0) > 0) return 'boot';
  if ((d.agent.working ?? 0) > 0) return 'agent';
  if ((d.tasks.failed ?? 0) > 0) return 'boot';
  return 'idle';
}

const addHist = (cur: number[] | undefined, kind: HistKind, v: number): number[] =>
  histAdd(cur ?? emptyHist(kind), kind, v);

const rowWeight = (r: BenchBootRow | BenchTurnRow | BenchResourceRow): number =>
  'ok' in r ? r.ok + r.failed : 'turns' in r ? r.turns : r.minutes;

/** The heaviest rows up to the schema's cap, then in key order (stable JSON, stable hash). */
function sortedRows<R extends BenchBootRow | BenchTurnRow | BenchResourceRow>(
  m: Map<string, R>,
): R[] {
  let entries = [...m.entries()];
  if (entries.length > BENCH_LIMITS.rows) {
    entries = entries
      .sort(([ka, a], [kb, b]) => rowWeight(b) - rowWeight(a) || (ka < kb ? -1 : 1))
      .slice(0, BENCH_LIMITS.rows);
  }
  return entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([, r]) => r);
}

/**
 * One UTC day as the submission carries it. Pure: the inputs are already that
 * day's rows. Counts are omitted when zero and histograms when empty, as the
 * schema requires.
 */
export function buildBenchDay(day: string, inp: BenchInputs): BenchDay {
  const workOf = (boxId: string | null | undefined): WorkBucket =>
    boxId ? workBucket(median(inp.scores.get(boxId) ?? [])) : 'unknown';

  // Boot and failures: the ledger's live create outcomes.
  const boot = new Map<string, BenchBootRow>();
  for (const e of inp.ledger) {
    if (e.source !== 'live' || (e.type !== 'box.ready' && e.type !== 'box.failed')) continue;
    const base = {
      provider: benchProvider(e.provider),
      size: benchSize(e.size),
      location: benchLocation(e.landedLocation ?? e.location),
      agent: benchAgent(e.agent),
      work: workOf(e.boxId),
    };
    const k = bootKey(base);
    const row = boot.get(k) ?? {
      ...base,
      ok: 0,
      failed: 0,
      failedBy: {},
      failedAt: {},
      steps: {},
    };
    const steps = (e.steps ?? []).filter((s) => STEPS.has(s.step) && Number.isFinite(s.ms));
    if (e.type === 'box.ready') {
      row.ok++;
      if (steps.length > 0) {
        let total = 0;
        for (const s of steps) {
          const step = s.step as BenchStep;
          row.steps[step] = addHist(row.steps[step], 'ms', s.ms);
          // A browser re-login is a person's wait, not the sandbox's.
          if (step !== 'agent-relogin') total += s.ms;
        }
        row.total = addHist(row.total, 'ms', total);
      }
    } else {
      row.failed++;
      const cat = (
        e.errorCategory && LIFE_ERRORS.has(e.errorCategory) ? e.errorCategory : 'unknown'
      ) as BenchLifecycleError;
      row.failedBy[cat] = (row.failedBy[cat] ?? 0) + 1;
      const at = [...steps].reverse().find((s) => !s.ok);
      if (at) {
        const step = at.step as BenchStep;
        row.failedAt[step] = (row.failedAt[step] ?? 0) + 1;
      }
    }
    boot.set(k, row);
  }

  // Turns and API errors.
  const turns = new Map<string, BenchTurnRow>();
  const turnRow = (r: {
    boxId: string | null;
    agent: string;
    model: string | null;
    provider: string | null;
    size: string | null;
    location: string | null;
  }): BenchTurnRow => {
    const base = {
      provider: benchProvider(r.provider),
      size: benchSize(r.size),
      location: benchLocation(r.location),
      agent: benchAgent(r.agent),
      work: workOf(r.boxId),
      model: benchModel(r.model),
    };
    const k = turnKey(base);
    let row = turns.get(k);
    if (!row) {
      row = { ...base, turns: 0, measured: 0, errors: {}, fatal: 0 };
      turns.set(k, row);
    }
    return row;
  };
  for (const t of inp.turns) {
    const row = turnRow(t);
    row.turns++;
    const secs = (t.endMs - t.startMs) / 1000;
    if (t.outputTokens >= MIN_TOKENS && secs > 0) {
      row.measured++;
      row.tps = addHist(row.tps, 'tps', t.outputTokens / secs);
    }
    if (t.ttftMs !== null && t.ttftMs > 0) row.ttft = addHist(row.ttft, 'ttft', t.ttftMs);
  }
  for (const e of inp.errors) {
    if (e.count <= 0) continue;
    const row = turnRow(e);
    const cat = (API_ERRORS.has(e.category) ? e.category : 'unknown') as BenchApiError;
    row.errors[cat] = (row.errors[cat] ?? 0) + e.count;
    if (e.fatal) row.fatal += e.count;
  }

  // Resource pressure: one value per minute per signal.
  const resources = new Map<string, BenchResourceRow>();
  for (const b of inp.buckets) {
    const place = inp.places.get(b.boxId);
    if (!place) continue;
    const d = b.data;
    const n = Math.max(1, d.n);
    const base = {
      provider: benchProvider(place.provider),
      size: benchSize(place.size),
      location: benchLocation(place.location),
      agent: benchAgent(place.agent),
      work: workOf(b.boxId),
      state: minuteState(d),
    };
    const k = resourceKey(base);
    const prev = resources.get(k);
    const row: BenchResourceRow = prev ?? {
      ...base,
      minutes: 0,
      steal: emptyHist('pct'),
      iow: emptyHist('pct'),
    };
    row.minutes++;
    histAdd(row.steal, 'pct', d.steal.sum / n);
    histAdd(row.iow, 'pct', d.iow.sum / n);
    // As the box route: the ratio only when every sample of the minute carried periods.
    if (d.periods !== undefined && d.periodsN === d.n && d.periods > 0) {
      row.throttle = addHist(row.throttle, 'pct', ((d.thr ?? 0) / d.periods) * 100);
    }
    if (d.psi?.cpu) row.psiCpu = addHist(row.psiCpu, 'pct', d.psi.cpu.some.sum / n);
    if (d.psi?.io) row.psiIo = addHist(row.psiIo, 'pct', d.psi.io.some.sum / n);
    if (d.psi?.mem) row.psiMem = addHist(row.psiMem, 'pct', d.psi.mem.some.sum / n);
    resources.set(k, row);
  }

  return {
    day,
    boot: sortedRows(boot),
    turns: sortedRows(turns),
    resources: sortedRows(resources),
  };
}

export const isEmptyDay = (d: BenchDay): boolean =>
  d.boot.length === 0 && d.turns.length === 0 && d.resources.length === 0;

export const dayOf = (ms: number): string => new Date(ms).toISOString().slice(0, 10);
const dayStartMs = (day: string): number => Date.parse(`${day}T00:00:00.000Z`);
export const dayHash = (d: BenchDay): string =>
  createHash('sha256').update(JSON.stringify(d)).digest('hex');

/**
 * The complete UTC days a run covers, oldest first: yesterday back to the oldest
 * day still wholly inside `retentionDays` (a day the hourly sweep has started
 * deleting would read low), at most MAX_DAYS_BACK.
 */
export function benchDays(nowMs: number, retentionDays: number): string[] {
  const today = dayStartMs(dayOf(nowMs));
  const oldestKept = nowMs - retentionDays * DAY_MS;
  const out: string[] = [];
  for (let i = 1; i <= MAX_DAYS_BACK; i++) {
    const start = today - i * DAY_MS;
    if (start < oldestKept) break;
    out.unshift(dayOf(start));
  }
  return out;
}

// ── state ──

export interface BenchSubmitter {
  endpoint: string;
  /** `YYYY-MM`: the month of the days this id carries. */
  month: string;
  submitter: string;
  secret: string;
  createdAt: string;
}

export interface BenchShareState {
  version: 1;
  submitters: BenchSubmitter[];
  /** Day → hash of the day last accepted by `endpoint`, keyed `<endpoint> <day>`. */
  sent: Record<string, string>;
  lastRunAt?: string;
  lastError?: string;
  /** Days before this one are never sent again (set by a delete). */
  notBefore?: string;
}

export interface BenchShareStore {
  read(): Promise<BenchShareState>;
  update<T>(fn: (s: BenchShareState) => T): Promise<T>;
}

const emptyState = (): BenchShareState => ({ version: 1, submitters: [], sent: {} });

/** One 0600 JSON file, writes serialized and atomic (as the usage share store). */
export function fileBenchShareStore(path: string): BenchShareStore {
  let chain: Promise<unknown> = Promise.resolve();
  const read = async (): Promise<BenchShareState> => {
    try {
      const j = JSON.parse(await readFile(path, 'utf8')) as Partial<BenchShareState>;
      return {
        version: 1,
        submitters: Array.isArray(j.submitters)
          ? j.submitters.filter(
              (s): s is BenchSubmitter =>
                !!s &&
                typeof s.endpoint === 'string' &&
                typeof s.month === 'string' &&
                typeof s.submitter === 'string' &&
                typeof s.secret === 'string',
            )
          : [],
        sent: j.sent && typeof j.sent === 'object' ? j.sent : {},
        ...(typeof j.lastRunAt === 'string' ? { lastRunAt: j.lastRunAt } : {}),
        ...(typeof j.lastError === 'string' ? { lastError: j.lastError } : {}),
        ...(typeof j.notBefore === 'string' ? { notBefore: j.notBefore } : {}),
      };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return emptyState();
      // Never overwrite a file that may hold delete secrets.
      throw new BenchShareError('backend_unavailable', `${path} could not be read; fix or move it`);
    }
  };
  return {
    read: () => chain.then(read),
    update<T>(fn: (s: BenchShareState) => T): Promise<T> {
      const next = chain.then(async () => {
        const s = await read();
        const out = fn(s);
        await mkdir(dirname(path), { recursive: true, mode: 0o700 });
        const tmp = `${path}.${String(process.pid)}.${randomBytes(4).toString('hex')}.tmp`;
        try {
          await writeFile(tmp, `${JSON.stringify(s, null, 2)}\n`, { mode: 0o600 });
          await chmod(tmp, 0o600);
          await rename(tmp, path);
        } catch (e) {
          await rm(tmp, { force: true }).catch(() => undefined);
          throw e;
        }
        return out;
      });
      chain = next.catch(() => undefined);
      return next;
    },
  };
}

/** A 22-character base64url id (128 bits). */
const newSubmitterId = (): string => randomBytes(16).toString('base64url');

/** The id for (endpoint, month), minted on first use. Mutates `s`. */
function submitterFor(s: BenchShareState, endpoint: string, month: string, now: number) {
  let rec = s.submitters.find((x) => x.endpoint === endpoint && x.month === month);
  if (!rec) {
    rec = {
      endpoint,
      month,
      submitter: newSubmitterId(),
      secret: randomBytes(32).toString('base64url'),
      createdAt: new Date(now).toISOString(),
    };
    s.submitters.push(rec);
  }
  return rec;
}

// ── errors and the endpoint ──

export type BenchShareErrorCode =
  | 'invalid_request'
  | 'conflict'
  | 'rate_limited'
  | 'backend_unavailable'
  | 'upstream_error';

export class BenchShareError extends Error {
  constructor(
    readonly code: BenchShareErrorCode,
    message: string,
    readonly retryAfter?: number,
  ) {
    super(message);
    this.name = 'BenchShareError';
  }
}

/** https, or http only to this machine (a local `next dev`); no query or fragment. */
export function parseBenchEndpoint(raw: string | undefined): URL {
  const { url, problem } = siteUrlProblem('bench.endpoint', raw?.trim() || DEFAULT_BENCH_ENDPOINT);
  if (!url) throw new BenchShareError('invalid_request', problem!);
  if (url.search || url.hash) {
    throw new BenchShareError(
      'invalid_request',
      'bench.endpoint must not carry a query or a fragment',
    );
  }
  return url;
}

// ── the service ──

export interface BenchShareConfig {
  share: 'off' | 'on';
  endpoint?: string;
}

export interface BenchShareDeps {
  store: BenchShareStore;
  source: () => Promise<BenchSource | null>;
  ledger: () => Pick<ActivityStore, 'list'> | null;
  /** A box's placement and agent: its record, else its ledger create row. */
  placeOf: (boxId: string) => Promise<BoxPlace | null>;
  config: () => Promise<BenchShareConfig>;
  retentionDays: () => Promise<number>;
  fetch?: typeof fetch;
  now?: () => number;
  log?: (line: string) => void;
}

export interface BenchPreview {
  share: 'off' | 'on';
  endpoint: string | null;
  endpointError?: string;
  retentionDays: number;
  lastRunAt: string | null;
  lastError: string | null;
  /** Days the endpoint already holds at their current content. */
  sentDays: string[];
  /** Exactly what a run now would post, one submission per month. */
  submissions: BenchSubmission[];
  /** Bytes of those bodies. */
  bytes: number;
}

export interface BenchRunResult {
  posted: Array<{ month: string; days: string[]; stored: string[]; unchanged: string[] }>;
  /** Days skipped because the endpoint already holds them unchanged. */
  skipped: string[];
}

export interface BenchShareService {
  preview(): Promise<BenchPreview>;
  /** Build and post now. `force` resends unchanged days too. Refused while off. */
  send(opts?: { force?: boolean }): Promise<BenchRunResult>;
  /** Delete every submission this hub made; stop resending older days. */
  deleteAll(): Promise<{ deleted: string[]; failed: string[] }>;
  start(): void;
  stop(): void;
}

const sentKey = (endpoint: string, day: string): string => `${endpoint} ${day}`;

export function createBenchShareService(deps: BenchShareDeps): BenchShareService {
  const now = deps.now ?? Date.now;
  let timer: NodeJS.Timeout | null = null;
  let first: NodeJS.Timeout | null = null;
  // Sends, deletes and ticks run one at a time: a delete must never interleave
  // with a send that planned its bodies (or minted an id) before the delete.
  let lock: Promise<unknown> = Promise.resolve();
  const exclusive = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = lock.then(fn);
    lock = run.catch(() => undefined);
    return run;
  };
  let ticking = false;

  async function buildDays(): Promise<BenchDay[]> {
    const t = now();
    const retention = await deps.retentionDays();
    const days = benchDays(t, retention);
    if (days.length === 0) return [];
    const source = await deps.source();
    const ledger = deps.ledger();
    const scores = source?.scores() ?? new Map<string, number[]>();
    // One lookup per box per run, shared by every day.
    const places = new Map<string, BoxPlace | null>();
    const out: BenchDay[] = [];
    for (const day of days) {
      const since = dayStartMs(day);
      const until = since + DAY_MS;
      const buckets = source?.buckets(since, until) ?? [];
      for (const b of buckets) {
        if (places.has(b.boxId)) continue;
        places.set(b.boxId, await deps.placeOf(b.boxId).catch(() => null));
      }
      const built = buildBenchDay(day, {
        ledger: ledger
          ? await ledger.list({
              sinceMs: since,
              untilMs: until,
              types: ['box.ready', 'box.failed'],
              limit: 50_000,
            })
          : [],
        turns: source?.turns(since, until) ?? [],
        errors: source?.errors(since, until) ?? [],
        buckets,
        scores,
        places,
      });
      if (!isEmptyDay(built)) out.push(fitDay(built));
    }
    return out;
  }

  type Planned = {
    bodies: Array<{ rec: BenchSubmitter; body: BenchSubmission; hashes: Map<string, string> }>;
    skipped: string[];
  };

  /** Group the changed days into one submission per month (and byte chunk). Mutates `s` (ids). */
  function planInto(
    s: BenchShareState,
    days: BenchDay[],
    endpoint: string,
    force: boolean,
  ): Planned {
    const skipped: string[] = [];
    const byMonth = new Map<string, BenchDay[]>();
    for (const d of days) {
      if (s.notBefore && d.day < s.notBefore) continue;
      if (!force && s.sent[sentKey(endpoint, d.day)] === dayHash(d)) {
        skipped.push(d.day);
        continue;
      }
      const m = d.day.slice(0, 7);
      byMonth.set(m, [...(byMonth.get(m) ?? []), d]);
    }
    const t = now();
    const bodies = [...byMonth.entries()].sort().flatMap(([month, ds]) => {
      const rec = submitterFor(s, endpoint, month, t);
      return chunk(ds).map((part) => ({
        rec,
        body: BenchSubmission.parse({ v: BENCH_VERSION, submitter: rec.submitter, days: part }),
        hashes: new Map(part.map((d) => [d.day, dayHash(d)])),
      }));
    });
    return { bodies, skipped };
  }

  async function post(
    endpoint: string,
    rec: BenchSubmitter,
    body: BenchSubmission,
  ): Promise<{ stored: string[]; unchanged: string[] }> {
    const site = new URL(endpoint).host;
    let res: Response;
    try {
      res = await (deps.fetch ?? fetch)(endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${rec.secret}` },
        body: JSON.stringify(body),
        redirect: 'error',
        signal: AbortSignal.timeout(POST_TIMEOUT_MS),
      });
    } catch (e) {
      throw new BenchShareError(
        'upstream_error',
        `${site} could not be reached (${e instanceof Error ? e.message : String(e)})`,
      );
    }
    if (res.status === 200) {
      const j = (await res.json().catch(() => null)) as {
        stored?: unknown;
        unchanged?: unknown;
      } | null;
      const list = (v: unknown): string[] =>
        Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
      return { stored: list(j?.stored), unchanged: list(j?.unchanged) };
    }
    await res.body?.cancel().catch(() => undefined);
    if (res.status === 429) {
      const n = Number(res.headers.get('retry-after'));
      const retryAfter = Number.isFinite(n) && n > 0 ? Math.ceil(n) : undefined;
      throw new BenchShareError(
        'rate_limited',
        `${site} is rate limiting this address; try later`,
        retryAfter,
      );
    }
    if (res.status === 403 || res.status === 410) {
      throw new RejectedSubmitter(
        `${site} refused the ${rec.month} submitter (${res.status === 410 ? 'deleted there' : 'wrong secret'}); a new id is minted for the next run`,
      );
    }
    if (res.status === 400 || res.status === 413) {
      throw new BenchShareError(
        'upstream_error',
        `${site} refused the submission (${String(res.status)}): its benchmark schema may differ from this hub's (update agentbox)`,
      );
    }
    if (res.status === 503) {
      throw new BenchShareError('upstream_error', `the benchmark is not configured on ${site}`);
    }
    throw new BenchShareError('upstream_error', `${site} answered ${String(res.status)}`);
  }

  async function sendNow(force: boolean): Promise<BenchRunResult> {
    const cfg = await deps.config();
    if (cfg.share !== 'on') {
      throw new BenchShareError('conflict', 'bench.share is off: nothing is sent');
    }
    const endpoint = parseBenchEndpoint(cfg.endpoint).href;
    const days = await buildDays();
    // Ids are minted and saved before anything is posted, so a delete knows every id used.
    const { bodies, skipped } = await deps.store.update((s) => planInto(s, days, endpoint, force));
    const posted: BenchRunResult['posted'] = [];
    const errors: string[] = [];
    let stop: BenchShareError | null = null;
    for (const { rec, body, hashes } of bodies) {
      try {
        const r = await post(endpoint, rec, body);
        // Stored or unchanged alike: the site holds this content.
        await deps.store.update((s) => {
          for (const [day, h] of hashes) s.sent[sentKey(endpoint, day)] = h;
        });
        posted.push({ month: rec.month, days: body.days.map((d) => d.day), ...r });
      } catch (e) {
        errors.push(e instanceof Error ? e.message : String(e));
        if (e instanceof RejectedSubmitter) {
          // Dead on the site: forget it, so the next run mints a fresh id. Days
          // before a delete stay out (`notBefore`).
          await deps.store.update((s) => {
            s.submitters = s.submitters.filter((x) => x.submitter !== rec.submitter);
          });
          continue;
        }
        if (e instanceof BenchShareError && e.code === 'rate_limited') {
          stop = e;
          break;
        }
        // Another month may still go through.
      }
    }
    await deps.store.update((s) => {
      if (errors.length === 0) {
        s.lastRunAt = new Date(now()).toISOString();
        delete s.lastError;
      } else {
        s.lastError = errors.join('; ');
      }
      pruneSent(s, now());
    });
    if (stop) throw stop;
    if (errors.length > 0) {
      throw new BenchShareError(
        'upstream_error',
        `${errors.join('; ')}${posted.length ? ` (posted: ${posted.map((p) => p.month).join(', ')})` : ''}`,
      );
    }
    return { posted, skipped };
  }

  async function deleteNow(): Promise<{ deleted: string[]; failed: string[] }> {
    const s = await deps.store.read();
    const deleted: string[] = [];
    const failed: string[] = [];
    for (const rec of s.submitters) {
      const label = `${rec.month} (${new URL(rec.endpoint).host})`;
      try {
        const base = new URL(rec.endpoint);
        base.pathname = `${base.pathname.replace(/\/+$/, '')}/${encodeURIComponent(rec.submitter)}`;
        const res = await (deps.fetch ?? fetch)(base.href, {
          method: 'DELETE',
          headers: { authorization: `Bearer ${rec.secret}` },
          redirect: 'error',
          signal: AbortSignal.timeout(POST_TIMEOUT_MS),
        });
        const body = (await res.json().catch(() => null)) as { error?: unknown } | null;
        // Only the bench API's own 404 means the site holds nothing under that id.
        if (res.status === 200 || (res.status === 404 && body?.error === 'no such submitter')) {
          deleted.push(label);
          await deps.store.update((st) => {
            st.submitters = st.submitters.filter((x) => x.submitter !== rec.submitter);
          });
        } else {
          failed.push(`${label}: ${String(res.status)}`);
        }
      } catch (e) {
        failed.push(`${label}: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    // Days already on the site were just deleted: never send them again.
    await deps.store.update((st) => {
      st.notBefore = dayOf(now());
      st.sent = {};
    });
    return { deleted, failed };
  }

  async function tick(): Promise<void> {
    if (ticking) return;
    ticking = true;
    try {
      let cfg: BenchShareConfig;
      try {
        cfg = await deps.config();
      } catch {
        return;
      }
      if (cfg.share !== 'on') return;
      await exclusive(async () => {
        const s = await deps.store.read();
        const last = s.lastRunAt ? Date.parse(s.lastRunAt) : 0;
        if (now() - last < RUN_EVERY_MS) return;
        const r = await sendNow(false);
        const days = r.posted.flatMap((p) => p.stored);
        deps.log?.(
          `bench share: sent ${String(days.length)} changed day(s)${days.length ? ` (${days.join(', ')})` : ''}`,
        );
      });
    } catch (e) {
      deps.log?.(`bench share failed: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      ticking = false;
    }
  }

  return {
    async preview() {
      const cfg = await deps.config();
      const retentionDays = await deps.retentionDays();
      const s = await deps.store.read();
      let endpoint: string | null = null;
      let endpointError: string | undefined;
      try {
        endpoint = parseBenchEndpoint(cfg.endpoint).href;
      } catch (e) {
        endpointError = e instanceof Error ? e.message : String(e);
      }
      // Planned on a copy and never saved: a preview writes nothing. A month with
      // no id yet shows a fresh one; the real one is minted by the first send.
      const planned = endpoint
        ? planInto(structuredClone(s), await buildDays(), endpoint, false)
        : { bodies: [], skipped: [] };
      const submissions = planned.bodies.map((b) => b.body);
      return {
        share: cfg.share,
        endpoint,
        ...(endpointError ? { endpointError } : {}),
        retentionDays,
        lastRunAt: s.lastRunAt ?? null,
        lastError: s.lastError ?? null,
        sentDays: planned.skipped,
        submissions,
        bytes: submissions.reduce((n, b) => n + Buffer.byteLength(JSON.stringify(b)), 0),
      };
    },
    send: (opts = {}) => exclusive(() => sendNow(opts.force === true)),
    deleteAll: () => exclusive(deleteNow),
    start() {
      first = setTimeout(() => void tick(), FIRST_RUN_DELAY_MS);
      first.unref();
      timer = setInterval(() => void tick(), TICK_MS);
      timer.unref();
    },
    stop() {
      if (first) clearTimeout(first);
      if (timer) clearInterval(timer);
      first = null;
      timer = null;
    },
  };
}

/** The site refused a submitter id (403/410): it is dropped and a new one minted. */
class RejectedSubmitter extends Error {}

/**
 * A day under the site's byte cap: an extreme day (hundreds of placements) loses
 * its smallest rows until it fits. Real days are a few KiB.
 */
export function fitDay(d: BenchDay, max = BENCH_MAX_BYTES - 1024): BenchDay {
  if (Buffer.byteLength(JSON.stringify(d)) <= max) return d;
  const out: BenchDay = {
    ...d,
    boot: [...d.boot],
    turns: [...d.turns],
    resources: [...d.resources],
  };
  while (Buffer.byteLength(JSON.stringify(out)) > max) {
    let pick: { sec: 'boot' | 'turns' | 'resources'; i: number; w: number } | null = null;
    for (const sec of ['boot', 'turns', 'resources'] as const) {
      out[sec].forEach((r, i) => {
        const w = rowWeight(r);
        if (!pick || w < pick.w) pick = { sec, i, w };
      });
    }
    if (!pick) break;
    const { sec, i } = pick as { sec: 'boot' | 'turns' | 'resources'; i: number };
    out[sec].splice(i, 1);
  }
  return out;
}

/** Days into posts under the site's byte cap. */
function chunk(days: BenchDay[]): BenchDay[][] {
  const out: BenchDay[][] = [];
  let cur: BenchDay[] = [];
  let bytes = 200;
  for (const d of days) {
    const b = Buffer.byteLength(JSON.stringify(d)) + 1;
    if (cur.length > 0 && (bytes + b > BENCH_MAX_BYTES || cur.length >= BENCH_LIMITS.days)) {
      out.push(cur);
      cur = [];
      bytes = 200;
    }
    cur.push(d);
    bytes += b;
  }
  if (cur.length) out.push(cur);
  return out;
}

function pruneSent(s: BenchShareState, nowMs: number): void {
  const oldest = dayOf(nowMs - 40 * DAY_MS);
  for (const k of Object.keys(s.sent)) {
    const day = k.slice(k.lastIndexOf(' ') + 1);
    if (day < oldest) delete s.sent[k];
  }
}
