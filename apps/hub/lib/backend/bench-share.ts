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
  BENCH_HOSTS,
  BENCH_RUNTIMES,
  BENCH_LIFECYCLE_ERRORS,
  BENCH_LIMITS,
  BENCH_LOCATION_RE,
  BENCH_MAX_BYTES,
  BENCH_SIZE_RE,
  BENCH_STEPS,
  BENCH_VERSION,
  BenchSubmission,
  canonicalModel,
  machineKey,
  type BenchMachineRow,
  BENCH_PROVIDERS,
  bootKey,
  emptyHist,
  histAdd,
  resourceKey,
  turnKey,
  workBucket,
  type BenchAgent,
  type BenchApiError,
  type BenchHost,
  type BenchRuntime,
  type BenchBootRow,
  type BenchDay,
  type BenchLifecycleError,
  type BenchResourceRow,
  type BenchState,
  type BenchStep,
  type BenchTurnRow,
  type HistKind,
  type BenchProvider,
  type WorkBucket,
} from '@agentbox/usage-view';
import type { PerfBucketData } from './perf';
import type { EngineClass, MachineInfo } from './docker-machine';
import { siteUrlProblem } from '../../app/(usage)/lib/usage-share';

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
  /** Every stored disk probe per box, oldest first (MB/s). */
  io(): Map<string, Array<{ at: number; w: number; r?: number }>>;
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
  /** Disk probes per box, oldest first; absent before Phase 6b. */
  io?: Map<string, Array<{ at: number; w: number; r?: number }>>;
  /** Placement and agent of the boxes the buckets name. */
  places: Map<string, BoxPlace | null>;
  /**
   * This hub's docker engine (docker-machine.ts): its machine label
   * (`apple-m3-8c-8g`) is the size of every docker row, which otherwise has
   * none, and its runtime and host class ride on those rows. Absent: neither.
   */
  docker?: MachineInfo | null;
  /** Each remote-docker box's engine class (runtime, host), by box id. */
  remote?: ReadonlyMap<string, EngineClass>;
}

// ── normalizing to the schema's vocabulary ──

const RUNTIMES = new Set<string>(BENCH_RUNTIMES);
const HOSTS = new Set<string>(BENCH_HOSTS);
/** The engine class, keeping only values the schema admits. */
function engineOf(m: { runtime?: unknown; host?: unknown }): EngineClass {
  return {
    ...(typeof m.runtime === 'string' && RUNTIMES.has(m.runtime)
      ? { runtime: m.runtime as BenchRuntime }
      : {}),
    ...(typeof m.host === 'string' && HOSTS.has(m.host) ? { host: m.host as BenchHost } : {}),
  };
}

const PROVIDERS = new Set<string>(BENCH_PROVIDERS);
/** Plugin providers registered under a second name: one benchmark row each. */
const PROVIDER_ALIASES: Record<string, BenchProvider> = { luxor: 'tenki' };
const AGENTS = new Set<string>(AGENT_IDS);
const STEPS = new Set<string>(BENCH_STEPS);
const LIFE_ERRORS = new Set<string>(BENCH_LIFECYCLE_ERRORS);
const API_ERRORS = new Set<string>(BENCH_API_ERRORS);

export const benchProvider = (p: string | null | undefined): BenchProvider =>
  !p
    ? 'other'
    : Object.hasOwn(PROVIDER_ALIASES, p)
      ? PROVIDER_ALIASES[p]!
      : PROVIDERS.has(p)
        ? (p as BenchProvider)
        : 'other';
export const benchAgent = (a: string | null | undefined): BenchAgent =>
  !a ? 'none' : AGENTS.has(a) ? (a as BenchAgent) : 'other';
/** A catalog id as the schema admits it, else null (unknown): never passed through raw. */
const catalogId = (v: string | null | undefined, re: RegExp): string | null => {
  const s = v?.trim().toLowerCase();
  return s && re.test(s) ? s : null;
};
export const benchSize = (v: string | null | undefined) => catalogId(v, BENCH_SIZE_RE);
export const benchLocation = (v: string | null | undefined) => catalogId(v, BENCH_LOCATION_RE);

/** Provider, size and location as sent: a provider the schema does not know carries no place. */
export function benchPlace(
  provider: string | null | undefined,
  size: string | null | undefined,
  location: string | null | undefined,
): { provider: BenchProvider; size: string | null; location: string | null } {
  const p = benchProvider(provider);
  if (p === 'other') return { provider: p, size: null, location: null };
  return { provider: p, size: benchSize(size), location: benchLocation(location) };
}
/**
 * A model id as the submission carries it: its public family, tiers and version
 * (`canonicalModel`), else `other`. A custom name can carry an org's or a project's.
 */
export const benchModel = (v: string | null | undefined): string => canonicalModel(v);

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

type AnyBenchRow = BenchBootRow | BenchTurnRow | BenchResourceRow | BenchMachineRow;
const rowWeight = (r: AnyBenchRow): number =>
  'ok' in r ? r.ok + r.failed : 'turns' in r ? r.turns : 'boxes' in r ? r.boxes : r.minutes;

/** The heaviest rows up to the schema's cap, then in key order (stable JSON, stable hash). */
function sortedRows<R extends AnyBenchRow>(m: Map<string, R>): R[] {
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
  // A docker box has no size of its own: it runs on this machine's engine, whose
  // label is its size. Docker and remote-docker rows carry their engine's class.
  const placed = (
    provider: string | null | undefined,
    size: string | null | undefined,
    location: string | null | undefined,
    boxId: string | null | undefined,
  ): ReturnType<typeof benchPlace> & EngineClass => {
    const r = benchPlace(provider, size, location);
    const eng: EngineClass | undefined =
      r.provider === 'docker'
        ? (inp.docker ?? undefined)
        : r.provider === 'remote-docker' && boxId
          ? inp.remote?.get(boxId)
          : undefined;
    return {
      ...r,
      ...(r.provider === 'docker' && !r.size && inp.docker?.label
        ? { size: inp.docker.label }
        : {}),
      ...(eng?.runtime ? { runtime: eng.runtime } : {}),
      ...(eng?.host ? { host: eng.host } : {}),
    };
  };
  const workOf = (boxId: string | null | undefined): WorkBucket =>
    boxId ? workBucket(median(inp.scores.get(boxId) ?? [])) : 'unknown';

  // Boot and failures: the ledger's live create outcomes.
  const boot = new Map<string, BenchBootRow>();
  for (const e of inp.ledger) {
    if (e.source !== 'live' || (e.type !== 'box.ready' && e.type !== 'box.failed')) continue;
    const base = {
      ...placed(e.provider, e.size, e.landedLocation ?? e.location, e.boxId),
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
      ...placed(r.provider, r.size, r.location, r.boxId),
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
      ...placed(place.provider, place.size, place.location, b.boxId),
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

  // Machines: one sample per box that reported that day, its median work score
  // and its latest disk probe.
  const machines = new Map<string, BenchMachineRow>();
  const seen = new Set<string>();
  for (const b of inp.buckets) {
    if (seen.has(b.boxId)) continue;
    seen.add(b.boxId);
    const place = inp.places.get(b.boxId);
    if (!place) continue;
    const base = placed(place.provider, place.size, place.location, b.boxId);
    const k = machineKey(base);
    const row: BenchMachineRow = machines.get(k) ?? { ...base, boxes: 0 };
    row.boxes++;
    const score = median(inp.scores.get(b.boxId) ?? []);
    if (score !== null && score > 0) row.score = addHist(row.score, 'score', score);
    const io = inp.io?.get(b.boxId)?.at(-1);
    if (io && io.w > 0) row.ioW = addHist(row.ioW, 'mbps', io.w);
    if (io?.r && io.r > 0) row.ioR = addHist(row.ioR, 'mbps', io.r);
    machines.set(k, row);
  }

  return {
    day,
    boot: sortedRows(boot),
    turns: sortedRows(turns),
    resources: sortedRows(resources),
    machines: sortedRows(machines),
  };
}

export const isEmptyDay = (d: BenchDay): boolean =>
  d.boot.length === 0 &&
  d.turns.length === 0 &&
  d.resources.length === 0 &&
  d.machines.length === 0;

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
  /** The site accepted a post under this id, so it may hold days. */
  used?: boolean;
  /**
   * Why this month is no longer sent: the site refused the id's secret (403)
   * and a new id would count the month's days twice.
   */
  blocked?: string;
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
  /** A scheduled run posts one month; the next tick sends the rest without waiting a day. */
  pending?: boolean;
  /**
   * When each month was last posted (or tried): a scheduled run takes a month
   * not tried in the last day, so one month that keeps failing cannot starve
   * the other, nor turn the daily run into an hourly one.
   */
  monthTried?: Record<string, string>;
  /**
   * The docker engine seen on each UTC day (recorded hourly): its label, runtime
   * and host class, so a day is sent with the machine it was measured on, not
   * the one the docker VM was resized to since. Pruned to the days a run can
   * still send.
   */
  dockerMachines?: Record<string, MachineInfo>;
  /**
   * Each remote-docker box's engine class, probed over its host's SSH while the
   * box is alive (at most daily), so its rows keep it after the box is gone.
   * Pruned with the days a run can still send.
   */
  remoteEngines?: Record<string, EngineClass & { at: number }>;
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
        ...(j.pending === true ? { pending: true } : {}),
        ...(j.monthTried && typeof j.monthTried === 'object' ? { monthTried: j.monthTried } : {}),
        // Read back as the enums they were written with; anything else is dropped.
        ...(j.dockerMachines && typeof j.dockerMachines === 'object'
          ? {
              dockerMachines: Object.fromEntries(
                Object.entries(j.dockerMachines as Record<string, unknown>).flatMap(([d, v]) => {
                  const m = v as Partial<MachineInfo> | null;
                  if (!m || typeof m !== 'object') return [];
                  return [
                    [
                      d,
                      {
                        label: typeof m.label === 'string' ? m.label : null,
                        ...engineOf(m),
                      },
                    ],
                  ];
                }),
              ),
            }
          : {}),
        ...(j.remoteEngines && typeof j.remoteEngines === 'object'
          ? {
              remoteEngines: Object.fromEntries(
                Object.entries(j.remoteEngines as Record<string, unknown>).flatMap(([id, v]) => {
                  const m = v as (EngineClass & { at?: unknown }) | null;
                  if (!m || typeof m !== 'object' || typeof m.at !== 'number') return [];
                  return [[id, { ...engineOf(m), at: m.at }]];
                }),
              ),
            }
          : {}),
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
  /**
   * The boxes, create jobs and box names of lab benchmark runs
   * (docs/bench-lab-plan.md): our own synthetic boxes, never sent as user data.
   */
  exclude?: () => Promise<LabRefs | null>;
  /** This hub's docker engine: label (docker rows' size), runtime and host class. */
  dockerMachine?: () => Promise<MachineInfo | null>;
  /** Live remote-docker boxes (id), to note their engine while they exist. */
  remoteBoxes?: () => Promise<string[]>;
  /** A remote-docker box's engine class, probed over its host's SSH; null when it does not answer. */
  remoteEngine?: (boxId: string) => Promise<EngineClass | null>;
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
  posted: Array<{
    month: string;
    days: string[];
    stored: string[];
    unchanged: string[];
    /** Days the site left out (too many distinct cells from this address); retried later. */
    refused: string[];
  }>;
  /** Days skipped because the endpoint already holds them unchanged. */
  skipped: string[];
}

export interface LabRefs {
  boxIds: ReadonlySet<string>;
  jobIds: ReadonlySet<string>;
  names: ReadonlySet<string>;
}

/** Whether a row belongs to a lab box: its box id, or for a failed create its job id or box name. */
export function isLabRow(
  lab: LabRefs,
  row: { boxId?: string | null; jobId?: string | null; boxName?: string | null },
): boolean {
  return (
    (!!row.boxId && lab.boxIds.has(row.boxId)) ||
    (!!row.jobId && lab.jobIds.has(row.jobId)) ||
    (!!row.boxName && lab.names.has(row.boxName))
  );
}

/** Drop every row of a lab box from a day's inputs. Pure. */
export function withoutLab(inputs: BenchInputs, lab: LabRefs | null): BenchInputs {
  if (!lab || (lab.boxIds.size === 0 && lab.jobIds.size === 0 && lab.names.size === 0)) {
    return inputs;
  }
  const isLab = (id: string | null | undefined): boolean => !!id && lab.boxIds.has(id);
  const drop = <V>(m: Map<string, V> | undefined): Map<string, V> | undefined =>
    m ? new Map([...m].filter(([id]) => !isLab(id))) : m;
  return {
    ...inputs,
    // A failed create may have no box id: its job id or box name still marks it.
    ledger: inputs.ledger.filter((e) => !isLabRow(lab, e)),
    turns: inputs.turns.filter((r) => !isLab(r.boxId)),
    errors: inputs.errors.filter((r) => !isLab(r.boxId)),
    buckets: inputs.buckets.filter((r) => !isLab(r.boxId)),
    scores: drop(inputs.scores)!,
    ...(inputs.io ? { io: drop(inputs.io) } : {}),
  };
}

export interface BenchShareService {
  preview(): Promise<BenchPreview>;
  /** Build and post now. `force` resends unchanged days too. Refused while off. */
  send(opts?: { force?: boolean }): Promise<BenchRunResult>;
  /** Delete every submission this hub made; stop resending older days. */
  deleteAll(): Promise<{ deleted: string[]; failed: string[] }>;
  /** One scheduler tick (the hourly timer's); exposed for tests. */
  tick(): Promise<void>;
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
    const io = source?.io() ?? new Map<string, Array<{ at: number; w: number; r?: number }>>();
    // One lookup per box per run, shared by every day.
    const places = new Map<string, BoxPlace | null>();
    const lab = deps.exclude ? await deps.exclude() : null;
    const dockerNow = (await deps.dockerMachine?.().catch(() => null)) ?? null;
    const st = await deps.store.read();
    const machinesByDay = st.dockerMachines ?? {};
    const remote = new Map(Object.entries(st.remoteEngines ?? {}));
    const out: BenchDay[] = [];
    for (const day of days) {
      const since = dayStartMs(day);
      const until = since + DAY_MS;
      const buckets = source?.buckets(since, until) ?? [];
      for (const b of buckets) {
        if (places.has(b.boxId)) continue;
        places.set(b.boxId, await deps.placeOf(b.boxId).catch(() => null));
      }
      const built = buildBenchDay(
        day,
        withoutLab(
          {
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
            io,
            places,
            // The label recorded that day; a day from before labels were
            // recorded takes today's.
            docker: machinesByDay[day] ?? dockerNow,
            remote,
          },
          lab,
        ),
      );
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
      if (rec.blocked) return [];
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
  ): Promise<{ stored: string[]; unchanged: string[]; refused: string[] }> {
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
        refused?: unknown;
      } | null;
      const list = (v: unknown): string[] =>
        Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
      return { stored: list(j?.stored), unchanged: list(j?.unchanged), refused: list(j?.refused) };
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
        res.status,
        res.status === 410
          ? `${site} deleted the ${rec.month} submitter; its days go out again under a new id`
          : `${site} refused the ${rec.month} submitter's secret; that month is no longer sent (a new id would count its days twice)`,
      );
    }
    if (res.status === 413) {
      throw new PersistentRefusal('upstream_error', `${site} refused the submission as too large`);
    }
    if (res.status === 400) {
      throw new PersistentRefusal(
        'upstream_error',
        `${site} refused the submission (${String(res.status)}): its benchmark schema may differ from this hub's (update agentbox)`,
      );
    }
    if (res.status === 503) {
      throw new BenchShareError('upstream_error', `the benchmark is not configured on ${site}`);
    }
    throw new BenchShareError('upstream_error', `${site} answered ${String(res.status)}`);
  }

  /** `maxMonths`: a scheduled run posts one month, so two months' ids never arrive together. */
  async function sendNow(force: boolean, maxMonths = Infinity): Promise<BenchRunResult> {
    const cfg = await deps.config();
    if (cfg.share !== 'on') {
      throw new BenchShareError('conflict', 'bench.share is off: nothing is sent');
    }
    const endpoint = parseBenchEndpoint(cfg.endpoint).href;
    const days = await buildDays();
    // Ids are minted and saved before anything is posted, so a delete knows every id used.
    const { bodies, skipped } = await deps.store.update((s) => {
      const planned = planInto(s, days, endpoint, force);
      const t = now();
      const fresh = (m: string): boolean => {
        const at = s.monthTried?.[m];
        return !at || t - Date.parse(at) >= RUN_EVERY_MS;
      };
      // A scheduled run takes months not tried in the last day, oldest first.
      const months = [...new Set(planned.bodies.map((b) => b.rec.month))].filter(
        (m) => maxMonths === Infinity || fresh(m),
      );
      const sendNowMonths = months.slice(0, maxMonths);
      if (months.length > sendNowMonths.length) s.pending = true;
      else delete s.pending;
      s.monthTried ??= {};
      for (const m of sendNowMonths) s.monthTried[m] = new Date(t).toISOString();
      for (const m of Object.keys(s.monthTried)) {
        if (t - Date.parse(s.monthTried[m]!) > 40 * DAY_MS) delete s.monthTried[m];
      }
      return {
        bodies: planned.bodies.filter((b) => sendNowMonths.includes(b.rec.month)),
        skipped: planned.skipped,
      };
    });
    const posted: BenchRunResult['posted'] = [];
    const errors: string[] = [];
    let stop: BenchShareError | null = null;
    let persistent = false;
    /** Partial refusals: recorded, but the run itself succeeded. */
    const warnings: string[] = [];
    for (const { rec, body, hashes } of bodies) {
      try {
        const r = await post(endpoint, rec, body);
        // Stored or unchanged alike: the site holds this content. A refused day
        // (too many distinct cells from this address, e.g. hubs behind one NAT)
        // stays unsent and is tried again on a later run.
        if (r.refused.length) {
          warnings.push(
            `${new URL(endpoint).host} left out ${r.refused.join(', ')}: too many distinct cells from this address that day`,
          );
        }
        await deps.store.update((s) => {
          for (const [day, h] of hashes) {
            if (!r.refused.includes(day)) s.sent[sentKey(endpoint, day)] = h;
          }
          const held = s.submitters.find((x) => x.submitter === rec.submitter);
          if (held) held.used = true;
        });
        posted.push({ month: rec.month, days: body.days.map((d) => d.day), ...r });
      } catch (e) {
        errors.push(e instanceof Error ? e.message : String(e));
        if (e instanceof RejectedSubmitter) {
          await deps.store.update((s) => {
            if (e.status === 410) {
              // Deleted on the site, so nothing of this month counts there any
              // more: a fresh id and every day of the month again. Days before
              // a delete from this hub stay out (`notBefore`).
              s.submitters = s.submitters.filter((x) => x.submitter !== rec.submitter);
              for (const k of Object.keys(s.sent)) {
                if (k.startsWith(`${endpoint} ${rec.month}-`)) delete s.sent[k];
              }
            } else {
              // The site still holds this id's days and refuses its secret: a
              // new id would count them twice, so the month stops.
              const held = s.submitters.find((x) => x.submitter === rec.submitter);
              if (held) held.blocked = e.message;
            }
          });
          continue;
        }
        if (e instanceof BenchShareError && e.code === 'rate_limited') {
          stop = e;
          break;
        }
        if (e instanceof PersistentRefusal) persistent = true;
        // Another month may still go through.
      }
    }
    await deps.store.update((s) => {
      if (errors.length === 0) {
        s.lastRunAt = new Date(now()).toISOString();
        if (warnings.length) s.lastError = warnings.join('; ');
        else delete s.lastError;
      } else {
        s.lastError = errors.join('; ');
        // A schema refusal will not pass on the next hourly tick: wait a day.
        if (persistent) s.lastRunAt = new Date(now()).toISOString();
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
        await res.body?.cancel().catch(() => undefined);
        if (res.status === 429) {
          const n = Number(res.headers.get('retry-after'));
          const wait =
            Number.isFinite(n) && n > 0 ? ` in ${String(Math.ceil(n / 60))} min` : ' later';
          // Every later delete from this address would be refused too.
          for (const r of s.submitters.slice(s.submitters.indexOf(rec))) {
            failed.push(`${r.month} (${new URL(r.endpoint).host}): rate limited, try again${wait}`);
          }
          break;
        }
        // The site answers 403 alike for an id it never saw and a wrong secret.
        // An id no post ever landed under holds nothing there: forget it.
        if (res.status === 200 || (res.status === 403 && !rec.used)) {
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

  /**
   * Note today's docker engine and the engine of each live remote-docker box not
   * probed in the last day (local state only). Called only while sharing is on:
   * a hub that shares nothing never opens SSH to a remote host for it. The
   * probes run in parallel and outside the send lock; a host that does not
   * answer is noted too (no class), so it is asked again a day later, not hourly.
   */
  async function recordDockerLabel(): Promise<void> {
    const t = now();
    const machine = await deps.dockerMachine?.().catch(() => null);
    const known = (await deps.store.read()).remoteEngines ?? {};
    const due = ((await deps.remoteBoxes?.().catch(() => [])) ?? []).filter(
      (id) => (known[id]?.at ?? 0) <= t - DAY_MS,
    );
    const fresh: Array<[string, EngineClass]> = await Promise.all(
      due.map(
        async (id) =>
          [id, (await deps.remoteEngine?.(id).catch(() => null)) ?? {}] as [string, EngineClass],
      ),
    );
    const today = dayOf(t);
    const oldestDay = dayOf(t - (MAX_DAYS_BACK + 2) * DAY_MS);
    const oldestAt = t - (MAX_DAYS_BACK + 2) * DAY_MS;
    await deps.store.update((st) => {
      const days = Object.entries(st.dockerMachines ?? {}).filter(([d]) => d >= oldestDay);
      st.dockerMachines = {
        ...Object.fromEntries(days),
        ...(machine ? { [today]: machine } : {}),
      };
      const boxes = Object.entries(st.remoteEngines ?? {}).filter(([, e]) => e.at >= oldestAt);
      st.remoteEngines = {
        ...Object.fromEntries(boxes),
        ...Object.fromEntries(fresh.map(([id, e]) => [id, { ...e, at: t }])),
      };
    });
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
      // Its own SSH probes run before the send lock is taken.
      await recordDockerLabel().catch(() => undefined);
      await exclusive(async () => {
        const s = await deps.store.read();
        const last = s.lastRunAt ? Date.parse(s.lastRunAt) : 0;
        if (now() - last < RUN_EVERY_MS && !s.pending) return;
        const r = await sendNow(false, 1);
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
    tick,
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

/** The site refused a submitter id: 410 (deleted there) or 403 (wrong secret). */
class RejectedSubmitter extends Error {
  constructor(
    readonly status: 403 | 410,
    message: string,
  ) {
    super(message);
  }
}

/** A refusal retrying will not fix today (400, 413: a schema mismatch). */
class PersistentRefusal extends BenchShareError {}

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
    machines: [...d.machines],
  };
  while (Buffer.byteLength(JSON.stringify(out)) > max) {
    let pick: { sec: 'boot' | 'turns' | 'resources' | 'machines'; i: number; w: number } | null =
      null;
    for (const sec of ['boot', 'turns', 'resources', 'machines'] as const) {
      out[sec].forEach((r, i) => {
        const w = rowWeight(r);
        if (!pick || w < pick.w) pick = { sec, i, w };
      });
    }
    if (!pick) break;
    const { sec, i } = pick as { sec: 'boot' | 'turns' | 'resources' | 'machines'; i: number };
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
