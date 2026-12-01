// Lab benchmark runs (docs/bench-lab-plan.md, Phase 1): the hub creates boxes
// across a matrix of providers, sizes and locations, measures each one the way
// user boxes are measured (create steps and failures, one short claude turn, the
// work score and disk probe ctl runs once the box is quiet, the list price), and
// destroys it.
//
// Cleanup is the contract: a cell's journal row, with its deterministic box name,
// is written before anything is created; every cell ends in a destroy that is
// retried; a sweep after the run (and at hub start, for a run a crash cut short)
// destroys anything the journal names that is still alive, matched by box id, by
// the hub's box list and by the provider's own sandbox list. Nothing is destroyed
// that this hub's journal does not name.
//
// The measurements are read from the stores that already hold them (the job's
// steps, `perf_turns`, `perf_scores`, `perf_io`, `perf_buckets`) and copied into
// the lab tables, which outlive the 7-day perf retention.
import { randomBytes } from 'node:crypto';
import { DEFAULT_TENANT_SCOPE, type TenantFilter, type TenantScope } from '@agentbox/core';
import type { BenchHost, BenchRuntime } from '@agentbox/usage-view';
import type { EngineClass, MachineInfo } from './docker-machine';
import {
  cellLabel,
  LabMatrixError,
  parseMatrix,
  planCells,
  providerKind,
  type LabCellSpec,
  type MatrixContext,
  type ProviderSizes,
} from './bench-lab-matrix';

// ── stored shapes ──

export type LabTrigger = 'manual' | 'schedule';
export type LabRunState = 'running' | 'done' | 'cancelled' | 'interrupted';
export type LabCellState =
  | 'pending'
  | 'creating'
  | 'measuring'
  | 'destroying'
  | 'done'
  | 'failed'
  | 'leaked'
  | 'cancelled';

export interface LabRunRow {
  id: string;
  trigger: LabTrigger;
  /** The matrix as asked for (a preset name or cells). */
  matrix: string;
  /** Cells the plan left out, with why. */
  skipped: Array<{ cell: string; reason: string }>;
  state: LabRunState;
  createdAt: number;
  finishedAt?: number;
  error?: string;
}

export interface LabCellResult {
  create: {
    ok: boolean;
    durationMs?: number;
    steps?: Array<{ step: string; ms: number; ok: boolean }>;
    errorCategory?: string;
    /** The job's failure text, cut short. Stays on this hub. */
    error?: string;
  };
  /** Where the box landed (the provider's default when none was asked for). */
  size?: string;
  location?: string;
  /** Docker and remote-docker only: the engine's runtime and host class. */
  runtime?: BenchRuntime;
  host?: BenchHost;
  workScore?: number;
  io?: { w: number; r?: number };
  turn?: {
    model: string | null;
    outputTokens: number;
    durationMs: number;
    tps: number;
    ttftMs?: number;
  };
  apiErrors: Record<string, number>;
  minutes?: { total: number; boot: number; agent: number; idle: number };
  price?: { usdPerHour: number; idleUsdPerHour?: number; size: string };
  /** From the create request to the confirmed destroy. */
  lifetimeMs?: number;
  /** Measurements that did not arrive in time. */
  timedOut: Array<'turn' | 'score' | 'io'>;
}

export interface LabCellRow {
  runId: string;
  n: number;
  provider: string;
  size?: string;
  location?: string;
  boxName: string;
  state: LabCellState;
  jobId?: string;
  boxId?: string;
  startedAt?: number;
  destroyedAt?: number;
  destroyError?: string;
  result?: LabCellResult;
}

/**
 * Tenancy: a new run takes `scope` (default: the default organization) and its
 * cells and send take the run's. `getRun`, `listRuns`, `labRefs` and
 * `boxesBetween` read `filter`'s organization (the same default). The rest is
 * the lab's own machinery, by run id or across every organization.
 */
export interface LabRepo {
  putRun(run: LabRunRow, scope?: TenantScope): void;
  getRun(id: string, filter?: TenantFilter): LabRunRow | null;
  /** Newest first. */
  listRuns(limit: number, filter?: TenantFilter): LabRunRow[];
  putCell(cell: LabCellRow): void;
  listCells(runId: string): LabCellRow[];
  /** Runs still `running` (a hub that stopped mid-run). */
  runningRuns(): LabRunRow[];
  /** Cells whose box was never confirmed destroyed, any run. */
  undestroyedCells(): LabCellRow[];
  /** Every box id, job id and box name a lab run ever made: never user data. */
  labRefs(filter?: TenantFilter): { boxIds: Set<string>; jobIds: Set<string>; names: Set<string> };
  /** Delete runs created before `beforeMs` (and their cells); how many runs. */
  prune(beforeMs: number): number;
  /** Each run's cells counted by state (one query, for the listing). */
  countCells(runIds: string[]): Map<string, Map<string, number>>;
  /** Box ids of lab cells started in `[sinceMs, untilMs)`. */
  boxesBetween(sinceMs: number, untilMs: number, filter?: TenantFilter): string[];
  /** Small persisted state (the schedule's bookkeeping); null deletes. */
  getMeta(key: string): string | null;
  setMeta(key: string, value: string | null): void;
}

// ── what the runner drives ──

export interface LabJob {
  status: string;
  boxId?: string;
  error?: string;
  steps?: Array<{ step: string; ms: number; ok: boolean }>;
  errorCategory?: string;
  startedAt?: string;
  finishedAt?: string;
}

export interface LabCreate {
  provider: string;
  size?: string;
  location?: string;
  name: string;
  prompt: string;
}

/** The hub surface a run needs; wired to `HubBackend` in server.ts. */
export interface LabHub {
  create(req: LabCreate): Promise<{ ok: true; jobId: string } | { ok: false; error: string }>;
  getJob(id: string): Promise<LabJob | null>;
  destroy(boxId: string): Promise<{ ok: boolean; error?: string }>;
  /** Boxes the hub knows, to find a box by its name when its id was never seen. */
  boxes(): Promise<Array<{ id: string; name?: string }>>;
  /** The provider's own sandbox list (null when it cannot enumerate). */
  sandboxes(provider: string): Promise<{
    list: Array<{ sandboxId: string; name?: string }>;
    destroy(sandboxId: string): Promise<void>;
  } | null>;
  configuredProviders(): Promise<Set<string>>;
}

/** Reads of the stores that hold a box's measurements. */
export interface LabMeasure {
  turns(
    boxId: string,
    sinceMs: number,
  ): Array<{
    model: string | null;
    outputTokens: number;
    startMs: number;
    endMs: number;
    ttftMs: number | null;
  }>;
  apiErrors(boxId: string, sinceMs: number): Array<{ category: string }>;
  /** Work scores, oldest first. */
  scores(boxId: string): number[];
  /** Disk probes (MB/s), oldest first. */
  io(boxId: string): Array<{ w: number; r?: number }>;
  /** The box's resource minutes with their task and agent sample counts. */
  minutes(
    boxId: string,
    sinceMs: number,
  ): Array<{ tasks: Record<string, number>; agent: Record<string, number> }>;
  placeOf(boxId: string): Promise<{ size?: string; location?: string } | null>;
}

export type LabRoleSetting = 'auto' | 'server' | 'local';

export interface LabConfig {
  matrix: string;
  /** `bench.lab.role`; absent: `auto`. */
  role?: LabRoleSetting;
  concurrency: number;
  perProvider: number;
  retentionDays: number;
}

export type LabSchedule = 'off' | 'daily' | 'monthly';

export interface LabScheduleConfig {
  schedule: LabSchedule;
  /** UTC hour, 0-23. */
  at: number;
}

export interface LabScheduleView extends LabScheduleConfig {
  /** When this schedule was first seen on (slots before it never run). */
  since: string | null;
  /** The next time a scheduled run starts (a past slot when `due`); null while off. */
  nextRunAt: string | null;
  /** A slot is due now and starts within minutes. */
  due: boolean;
  /** The last slot a scheduled run was started (or tried) for. */
  lastRunAt: string | null;
  lastRunId: string | null;
  /** Why the last scheduled attempt did not start a run. */
  lastError: string | null;
}

const HOUR_MS = 3_600_000;
const clampHour = (h: number): number => (Number.isInteger(h) && h >= 0 && h <= 23 ? h : 3);

/** The latest schedule slot at or before `nowMs` (UTC), or null while off. Pure. */
export function lastSlot(nowMs: number, cfg: LabScheduleConfig): number | null {
  if (cfg.schedule === 'off') return null;
  const at = clampHour(cfg.at);
  const d = new Date(nowMs);
  if (cfg.schedule === 'daily') {
    const today = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), at);
    return today <= nowMs ? today : today - 24 * HOUR_MS;
  }
  const first = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1, at);
  return first <= nowMs ? first : Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - 1, 1, at);
}

/** The first schedule slot after `nowMs` (UTC), or null while off. Pure. */
export function nextSlot(nowMs: number, cfg: LabScheduleConfig): number | null {
  const last = lastSlot(nowMs, cfg);
  if (last === null) return null;
  if (cfg.schedule === 'daily') return last + 24 * HOUR_MS;
  const d = new Date(last);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1, clampHour(cfg.at));
}

export interface LabTimeouts {
  /** A create job that has not finished by then is given up on (the sweep still destroys it). */
  createMs: number;
  turnMs: number;
  probeMs: number;
  /** No new cell starts after this. */
  runMs: number;
  pollMs: number;
}

export const DEFAULT_LAB_TIMEOUTS: LabTimeouts = {
  createMs: 25 * 60_000,
  turnMs: 5 * 60_000,
  probeMs: 6 * 60_000,
  runMs: 2 * 3_600_000,
  pollMs: 10_000,
};

export interface LabDeps {
  repo: LabRepo;
  hub: LabHub;
  measure: LabMeasure;
  config: () => Promise<LabConfig>;
  /**
   * The owner-only switch (`AGENTBOX_BENCH_LAB=1`, env or secrets.env), read on
   * every call. Off: no run starts, manual or scheduled. Cleanup of boxes an
   * earlier run left still runs, and `labRefs` still keeps lab boxes out of
   * `bench.share`. Absent: on (tests).
   */
  enabled?: () => boolean;
  /** Called when a run ends (done, cancelled, interrupted), for the sender. */
  onRunFinished?: (run: LabRunRow, cells: LabCellRow[]) => void;
  /** `bench.lab.schedule` / `bench.lab.at`; absent: never scheduled. */
  schedule?: () => Promise<LabScheduleConfig>;
  sizesOf?: (provider: string) => ProviderSizes | null;
  /**
   * The matrix context: this hub's role (server: the cloud cells; local: docker
   * and plugin providers) and its plugin providers' default cells. Absent: a
   * server with no plugins.
   */
  matrixContext?: (role: LabRoleSetting) => Promise<MatrixContext>;
  /** This hub's docker engine: a docker cell's size (`apple-m3-8c-8g`), runtime and host class. */
  dockerMachine?: () => Promise<MachineInfo | null>;
  /** A remote-docker box's engine class, probed over its host's SSH while the box is alive. */
  remoteEngine?: (boxId: string) => Promise<EngineClass | null>;
  /** The list price (`listPrice` from @agentbox/usage-view). */
  price?: (
    provider: string,
    size: string | null,
    location: string | null,
  ) => { usdPerHour: number; idleUsdPerHour?: number; size: string } | null;
  timeouts?: Partial<LabTimeouts>;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  log?: (line: string) => void;
}

/**
 * The turn every lab box runs: plain text, no tools, well over the 200 output
 * tokens tokens/s is measured over, done in well under a minute.
 */
export const LAB_PROMPT =
  'Without using any tools or reading any files, write about 400 words of plain prose explaining how a hash table handles collisions (chaining and open addressing), then stop.';

/** Minutes a box is assumed to bill when the estimate has no measured lifetime. */
export const LAB_ESTIMATE_MINUTES = 10;
/** Providers that bill each started hour of a VM, whatever it ran for. */
const HOURLY_BILLED = new Set(['hetzner']);
const DESTROY_ATTEMPTS = 3;
const SCHEDULE_TICK_MS = 5 * 60_000;
const MAX_ERROR_CHARS = 300;

export class LabDisabledError extends Error {
  readonly code = 'disabled';
  constructor() {
    super('lab benchmark runs are not enabled on this hub');
    this.name = 'LabDisabledError';
  }
}

export class LabBusyError extends Error {
  readonly code = 'busy';
  constructor(readonly runId: string) {
    super(`lab run ${runId} is still running`);
    this.name = 'LabBusyError';
  }
}

export interface LabPlan {
  matrix: string;
  /** This hub's lab role, when it picked the preset's cells (`standard`, `full`). */
  role?: 'server' | 'local';
  cells: LabCellSpec[];
  skipped: Array<{ cell: string; reason: string }>;
  /** List-price estimate in USD (docker and unpriced cells count 0). */
  estimateUsd: number;
  unpriced: string[];
}

export interface LabRunView extends LabRunRow {
  cells: LabCellRow[];
}

/** A run in the listing: its cells counted by state, no cell bodies. */
export interface LabRunListItem extends LabRunRow {
  counts: Partial<Record<LabCellState, number>> & { total: number };
}

export interface LabService {
  /** The owner-only switch, as the routes and the page check it. */
  enabled(): boolean;
  plan(opts?: { matrix?: string; providers?: string[] }): Promise<LabPlan>;
  /**
   * Start a run in the background; refused (LabBusyError) while one runs. The
   * run is `scope`'s (default: the default organization, as a scheduled run is).
   */
  run(
    opts?: { matrix?: string; providers?: string[]; trigger?: LabTrigger },
    scope?: TenantScope,
  ): Promise<LabRunView>;
  /** `filter`'s runs (default: the default organization), as `get`. */
  list(limit?: number, filter?: TenantFilter): LabRunListItem[];
  get(id: string, filter?: TenantFilter): LabRunView | null;
  cancel(id: string): boolean;
  /** Box ids of lab boxes started in the window (the ranking's lab view). */
  boxesBetween(sinceMs: number, untilMs: number, filter?: TenantFilter): string[];
  /** Every box id, job id and box name lab runs made (kept out of `bench.share`). */
  labRefs(filter?: TenantFilter): { boxIds: Set<string>; jobIds: Set<string>; names: Set<string> };
  /** Finish what a stopped hub left: mark its runs interrupted and destroy their boxes. */
  recover(): Promise<void>;
  /** The schedule as configured and what it did last. */
  scheduleView(): Promise<LabScheduleView>;
  /** One scheduler tick: start a run when a slot is due. Exposed for tests. */
  scheduleTick(): Promise<void>;
  /** The background run, for tests and shutdown. */
  idle(): Promise<void>;
  start(): void;
  stop(): void;
}

const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const cut = (s: string): string =>
  s.length > MAX_ERROR_CHARS ? `${s.slice(0, MAX_ERROR_CHARS)}...` : s;
const TERMINAL_JOB = new Set(['done', 'failed', 'cancelled']);
const GONE = /not found|404|does not exist/i;

export function createLabService(deps: LabDeps): LabService {
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const log = deps.log ?? (() => undefined);
  const t: LabTimeouts = { ...DEFAULT_LAB_TIMEOUTS, ...deps.timeouts };
  const { repo, hub, measure } = deps;
  let active: { id: string; ctl: { cancelled: boolean }; done: Promise<void> } | null = null;
  let timer: NodeJS.Timeout | null = null;
  let scheduleTimer: NodeJS.Timeout | null = null;

  const enabled = (): boolean => deps.enabled?.() ?? true;

  async function plan(opts: { matrix?: string; providers?: string[] } = {}): Promise<LabPlan> {
    if (!enabled()) throw new LabDisabledError();
    const cfg = await deps.config();
    const matrix = (opts.matrix ?? cfg.matrix).trim() || 'standard';
    const ctx = (await deps.matrixContext?.(cfg.role ?? 'auto')) ?? {
      role: 'server' as const,
      plugins: [],
    };
    // The role picked the cells only for a preset that depends on it.
    const roleApplied = matrix === 'standard' || matrix === 'full';
    const cells = parseMatrix(matrix, deps.sizesOf, ctx);
    const planned = planCells(cells, await hub.configuredProviders(), opts.providers);
    let estimateUsd = 0;
    const unpriced: string[] = [];
    for (const c of planned.cells) {
      const kind = providerKind(c.provider);
      if (kind === 'docker' || kind === 'remote-docker') continue;
      const p = deps.price?.(kind, c.size ?? null, c.location ?? null) ?? null;
      if (!p) {
        unpriced.push(cellLabel(c));
        continue;
      }
      const hours = HOURLY_BILLED.has(kind) ? 1 : LAB_ESTIMATE_MINUTES / 60;
      estimateUsd += p.usdPerHour * hours;
    }
    return {
      matrix,
      ...(roleApplied ? { role: ctx.role } : {}),
      cells: planned.cells,
      skipped: planned.skipped.map((s) => ({ cell: cellLabel(s.cell), reason: s.reason })),
      estimateUsd: Math.round(estimateUsd * 1000) / 1000,
      unpriced,
    };
  }

  function view(run: LabRunRow): LabRunView {
    return { ...run, cells: repo.listCells(run.id) };
  }

  // ── destroy and sweep ──

  /**
   * Destroy with retries. `torn` when the hub confirmed a teardown; `ok` alone
   * when the hub no longer knows the box (the provider list is what still
   * catches a live resource then).
   */
  async function destroyBox(
    boxId: string,
  ): Promise<{ ok: boolean; torn?: boolean; error?: string }> {
    let last = '';
    for (let i = 0; i < DESTROY_ATTEMPTS; i++) {
      const r = await hub.destroy(boxId).catch((e: unknown) => ({ ok: false, error: errText(e) }));
      if (r.ok) return { ok: true, torn: true };
      if (r.error && GONE.test(r.error)) return { ok: true };
      last = r.error ?? 'destroy failed';
      if (i < DESTROY_ATTEMPTS - 1) await sleep(t.pollMs * (i + 1));
    }
    return { ok: false, error: last };
  }

  /** One pass's reads, shared by the cells it sweeps: each list is read once. */
  interface SweepPass {
    boxes?: Promise<Array<{ id: string; name?: string }>>;
    lists: Map<string, ReturnType<LabHub['sandboxes']>>;
  }
  const newPass = (): SweepPass => ({ lists: new Map() });

  /**
   * Make sure nothing of a cell is alive: its box id, a hub box with its name,
   * and a provider sandbox with its name. True when the cell is clean.
   */
  async function sweepCell(cell: LabCellRow, pass: SweepPass = newPass()): Promise<boolean> {
    let clean = true;
    let lastError: string | undefined;
    let torn = false;
    // A create job still running would produce a box after the sweep: wait it
    // out only by not calling the cell clean.
    if (cell.jobId) {
      const job = await hub.getJob(cell.jobId).catch(() => null);
      if (job?.boxId && !cell.boxId) cell.boxId = job.boxId;
      if (job && !TERMINAL_JOB.has(job.status)) {
        clean = false;
        lastError = `create job ${cell.jobId} still ${job.status}`;
      } else if (job && !job.boxId) {
        // A failed create shows in the hub as a synthetic `job:` box until it is
        // dismissed: dismiss it, so lab failures do not pile up in the user's list.
        await hub.destroy(`job:${cell.jobId}`).catch(() => undefined);
      }
    }
    if (cell.boxId) {
      const r = await destroyBox(cell.boxId);
      if (!r.ok) {
        clean = false;
        lastError = r.error;
      }
      torn = r.torn === true;
    }
    pass.boxes ??= hub.boxes().catch(() => []);
    let others = false;
    for (const b of await pass.boxes) {
      if (b.name !== cell.boxName || b.id === cell.boxId) continue;
      others = true;
      const r = await destroyBox(b.id);
      if (!r.ok) {
        clean = false;
        lastError = r.error;
      }
    }
    const kind = providerKind(cell.provider);
    // After a confirmed teardown of the cell's own box the provider may still
    // list it while its delete finishes, and a second delete fails for no
    // reason. The list is for a box the hub never recorded or no longer knows.
    if (kind !== 'docker' && kind !== 'remote-docker' && (!torn || others)) {
      let listing = pass.lists.get(kind);
      if (!listing) {
        listing = hub.sandboxes(kind);
        pass.lists.set(kind, listing);
      }
      const sb = await listing.catch((e: unknown) => {
        clean = false;
        lastError = `could not list ${kind} sandboxes: ${errText(e)}`;
        return null;
      });
      for (const sandbox of sb?.list ?? []) {
        if (!namesCell(sandbox.name, cell.boxName)) continue;
        try {
          await sb!.destroy(sandbox.sandboxId);
          log(
            `bench lab: destroyed leftover ${kind} sandbox ${sandbox.sandboxId} (${cell.boxName})`,
          );
        } catch (e) {
          if (GONE.test(errText(e))) continue;
          clean = false;
          lastError = `${kind} sandbox ${sandbox.sandboxId}: ${errText(e)}`;
        }
      }
    }
    if (clean) {
      cell.destroyedAt ??= now();
      delete cell.destroyError;
      if (cell.state === 'leaked') cell.state = cell.result?.create.ok ? 'done' : 'failed';
    } else {
      cell.state = 'leaked';
      cell.destroyError = cut(lastError ?? 'destroy failed');
    }
    repo.putCell(cell);
    return clean;
  }

  // ── one cell ──

  async function waitFor<T>(
    read: () => T | null,
    timeoutMs: number,
    stop: () => boolean,
  ): Promise<T | null> {
    const deadline = now() + timeoutMs;
    for (;;) {
      const v = read();
      if (v !== null) return v;
      if (stop() || now() >= deadline) return null;
      await sleep(t.pollMs);
    }
  }

  async function measureCell(
    boxId: string,
    sinceMs: number,
    stop: () => boolean,
  ): Promise<Partial<LabCellResult>> {
    const out: Partial<LabCellResult> = {};
    const timedOut: LabCellResult['timedOut'] = [];
    // The turn first: ctl runs the work score and the disk probe only once the
    // agent is idle.
    const firstTurn = await waitFor(
      () => {
        const turns = measure.turns(boxId, sinceMs).filter((x) => x.outputTokens > 0);
        return turns.length > 0 ? turns : null;
      },
      t.turnMs,
      stop,
    );
    if (firstTurn) {
      // A turn streams in over several lines: read it again a poll later.
      if (!stop()) await sleep(t.pollMs);
      const turns = measure.turns(boxId, sinceMs).filter((x) => x.outputTokens > 0);
      const best = (turns.length > 0 ? turns : firstTurn).reduce((a, b) =>
        b.outputTokens > a.outputTokens ? b : a,
      );
      const durationMs = Math.max(1, best.endMs - best.startMs);
      out.turn = {
        model: best.model,
        outputTokens: best.outputTokens,
        durationMs,
        tps: Math.round((best.outputTokens / (durationMs / 1000)) * 10) / 10,
        ...(best.ttftMs !== null ? { ttftMs: best.ttftMs } : {}),
      };
    } else {
      timedOut.push('turn');
    }
    const score = await waitFor(
      () => {
        const s = measure.scores(boxId);
        return s.length > 0 ? s[s.length - 1]! : null;
      },
      t.probeMs,
      stop,
    );
    if (score !== null) out.workScore = score;
    else timedOut.push('score');
    // The disk probe follows the score's first quiet window.
    const io = await waitFor(
      () => {
        const p = measure.io(boxId);
        return p.length > 0 ? p[p.length - 1]! : null;
      },
      score !== null ? t.probeMs : 0,
      stop,
    );
    if (io) out.io = io.r !== undefined ? { w: io.w, r: io.r } : { w: io.w };
    else timedOut.push('io');
    const errors: Record<string, number> = {};
    for (const e of measure.apiErrors(boxId, sinceMs)) {
      errors[e.category] = (errors[e.category] ?? 0) + 1;
    }
    out.apiErrors = errors;
    const minutes = { total: 0, boot: 0, agent: 0, idle: 0 };
    for (const m of measure.minutes(boxId, sinceMs)) {
      minutes.total++;
      if ((m.agent['working'] ?? 0) > 0) minutes.agent++;
      else if ((m.tasks['boot'] ?? 0) > 0 || (m.tasks['failed'] ?? 0) > 0) minutes.boot++;
      else minutes.idle++;
    }
    if (minutes.total > 0) out.minutes = minutes;
    out.timedOut = timedOut;
    return out;
  }

  /** Poll a create job to its end (null past the create timeout), journaling its box id early. */
  async function waitJob(cell: LabCellRow, jobId: string): Promise<LabJob | null> {
    const deadline = now() + t.createMs;
    for (;;) {
      const j = await hub.getJob(jobId).catch(() => null);
      if (j?.boxId && !cell.boxId) {
        cell.boxId = j.boxId;
        repo.putCell(cell);
      }
      if (j && TERMINAL_JOB.has(j.status)) return j;
      if (now() >= deadline) return null;
      await sleep(t.pollMs);
    }
  }

  async function runCell(cell: LabCellRow, stop: () => boolean): Promise<void> {
    const kind = providerKind(cell.provider);
    const startedAt = now();
    cell.state = 'creating';
    cell.startedAt = startedAt;
    repo.putCell(cell);
    const result: LabCellResult = { create: { ok: false }, apiErrors: {}, timedOut: [] };
    try {
      const created = await hub.create({
        provider: cell.provider,
        ...(cell.size ? { size: cell.size } : {}),
        ...(cell.location ? { location: cell.location } : {}),
        name: cell.boxName,
        prompt: LAB_PROMPT,
      });
      if (!created.ok) {
        result.create = { ok: false, error: cut(created.error) };
        return;
      }
      cell.jobId = created.jobId;
      repo.putCell(cell);
      // A create is never abandoned on cancel: it would leave a box behind.
      const job = await waitJob(cell, created.jobId);
      if (!job) {
        result.create = { ok: false, error: 'the create did not finish in time' };
        return;
      }
      if (job.boxId) cell.boxId = job.boxId;
      const durationMs =
        job.startedAt && job.finishedAt
          ? Date.parse(job.finishedAt) - Date.parse(job.startedAt)
          : undefined;
      result.create = {
        ok: job.status === 'done',
        ...(durationMs !== undefined && Number.isFinite(durationMs) ? { durationMs } : {}),
        ...(job.steps ? { steps: job.steps } : {}),
        ...(job.errorCategory ? { errorCategory: job.errorCategory } : {}),
        ...(job.error ? { error: cut(job.error) } : {}),
      };
      if (!result.create.ok || !cell.boxId) return;
      cell.state = 'measuring';
      repo.putCell(cell);
      const place = await measure.placeOf(cell.boxId).catch(() => null);
      // A docker box's size is the machine it runs on; docker and remote-docker
      // cells note their engine's runtime and host class while the box exists.
      const machine =
        kind === 'docker' ? await deps.dockerMachine?.().catch(() => null) : undefined;
      // The SSH probe of a remote host runs beside the measurement, not before it.
      const remoteProbe =
        kind === 'remote-docker'
          ? (deps.remoteEngine?.(cell.boxId).catch(() => null) ?? Promise.resolve(null))
          : Promise.resolve(null);
      const size = place?.size ?? cell.size ?? machine?.label ?? undefined;
      const location = place?.location ?? cell.location;
      if (size) result.size = size;
      if (location) result.location = location;
      Object.assign(result, await measureCell(cell.boxId, startedAt, stop));
      const engine = kind === 'docker' ? machine : await remoteProbe;
      if (engine?.runtime) result.runtime = engine.runtime;
      if (engine?.host) result.host = engine.host;
    } catch (e) {
      result.create.error ??= cut(errText(e));
      log(`bench lab: cell ${cellLabel(cell)} failed: ${errText(e)}`);
    } finally {
      if (kind !== 'docker' && kind !== 'remote-docker') {
        const p = deps.price?.(
          kind,
          result.size ?? cell.size ?? null,
          result.location ?? cell.location ?? null,
        );
        if (p) result.price = p;
      }
      cell.result = result;
      cell.state = 'destroying';
      repo.putCell(cell);
      const clean = await sweepCell(cell);
      if (clean) {
        result.lifetimeMs = (cell.destroyedAt ?? now()) - startedAt;
        cell.result = result;
        // A box the cancel cut short before its measurements arrived is
        // `cancelled`, not a measured `done`; a failed create stays `failed`.
        cell.state = !result.create.ok
          ? 'failed'
          : stop() && result.timedOut.length > 0
            ? 'cancelled'
            : 'done';
        repo.putCell(cell);
      } else {
        log(
          `bench lab: cell ${cellLabel(cell)} (${cell.boxName}) LEAKED: ${cell.destroyError ?? ''}`,
        );
      }
    }
  }

  // ── the run ──

  async function execute(
    run: LabRunRow,
    cells: LabCellRow[],
    ctl: { cancelled: boolean },
  ): Promise<void> {
    const cfg = await deps.config();
    const concurrency = Math.max(1, cfg.concurrency);
    const perProvider = Math.max(1, cfg.perProvider);
    const deadline = run.createdAt + t.runMs;
    const stop = (): boolean => ctl.cancelled;
    const pending = [...cells];
    const running = new Map<number, Promise<void>>();
    const perKind = new Map<string, number>();
    try {
      while (pending.length > 0 || running.size > 0) {
        // The owner switch turned off mid-run stops it like a cancel: running
        // cells end early and are destroyed, no new cell starts.
        if (!ctl.cancelled && !enabled()) {
          ctl.cancelled = true;
          log(`bench lab: run ${run.id} stopped: lab runs were turned off`);
        }
        const closed = ctl.cancelled || now() >= deadline;
        if (closed) {
          if (!ctl.cancelled && pending.length > 0) {
            run.error = `stopped at the run deadline (${String(Math.round(t.runMs / 60_000))} min): ${String(pending.length)} cell(s) not started`;
          }
          for (const c of pending.splice(0)) {
            c.state = 'cancelled';
            c.destroyedAt = now();
            repo.putCell(c);
          }
        }
        let started = false;
        if (!closed) {
          for (let i = 0; i < pending.length && running.size < concurrency; i++) {
            const c = pending[i]!;
            const kind = providerKind(c.provider);
            if ((perKind.get(kind) ?? 0) >= perProvider) continue;
            pending.splice(i, 1);
            i--;
            perKind.set(kind, (perKind.get(kind) ?? 0) + 1);
            const p = runCell(c, stop)
              .catch((e: unknown) => log(`bench lab: ${errText(e)}`))
              .finally(() => {
                running.delete(c.n);
                perKind.set(kind, (perKind.get(kind) ?? 1) - 1);
              });
            running.set(c.n, p);
            started = true;
          }
        }
        if (running.size > 0) await Promise.race(running.values());
        else if (!started && pending.length > 0) await sleep(t.pollMs);
      }
      // The after-run sweep: every cell not confirmed destroyed gets another go.
      const pass = newPass();
      for (const c of repo.listCells(run.id)) {
        if (c.destroyedAt === undefined || c.state === 'leaked') await sweepCell(c, pass);
      }
    } catch (e) {
      run.error = cut(errText(e));
    } finally {
      run.state = ctl.cancelled ? 'cancelled' : 'done';
      run.finishedAt = now();
      repo.putRun(run);
      const final = repo.listCells(run.id);
      deps.onRunFinished?.(run, final);
      const leaked = final.filter((c) => c.state === 'leaked').length;
      log(
        `bench lab: run ${run.id} ${run.state}: ${String(final.filter((c) => c.state === 'done').length)} measured, ${String(final.filter((c) => c.state === 'failed').length)} failed${leaked ? `, ${String(leaked)} LEAKED` : ''}`,
      );
    }
  }

  async function run(
    opts: { matrix?: string; providers?: string[]; trigger?: LabTrigger } = {},
    scope: TenantScope = DEFAULT_TENANT_SCOPE,
  ): Promise<LabRunView> {
    if (active) throw new LabBusyError(active.id);
    const p = await plan(opts);
    // A second request may have started a run while this one planned.
    const racing = active as { id: string } | null;
    if (racing) throw new LabBusyError(racing.id);
    if (p.cells.length === 0) {
      throw new LabMatrixError(
        p.skipped.length > 0
          ? `nothing to run: ${p.skipped.map((s) => `${s.cell} (${s.reason})`).join(', ')}`
          : 'nothing to run',
      );
    }
    const id = randomBytes(6).toString('hex');
    const createdAt = now();
    const runRow: LabRunRow = {
      id,
      trigger: opts.trigger ?? 'manual',
      matrix: p.matrix,
      skipped: p.skipped,
      state: 'running',
      createdAt,
    };
    repo.putRun(runRow, scope);
    const cells: LabCellRow[] = p.cells.map((c, i) => ({
      runId: id,
      n: i + 1,
      provider: c.provider,
      ...(c.size ? { size: c.size } : {}),
      ...(c.location ? { location: c.location } : {}),
      boxName: labBoxName(id, i + 1),
      state: 'pending',
    }));
    // Journal every cell before the first create.
    for (const c of cells) repo.putCell(c);
    const ctl = { cancelled: false };
    const done = execute(runRow, cells, ctl).finally(() => {
      active = null;
    });
    active = { id, ctl, done };
    log(`bench lab: run ${id} started (${String(cells.length)} cells, matrix ${p.matrix})`);
    return view(runRow);
  }

  async function recover(): Promise<void> {
    const interrupted: LabRunRow[] = [];
    for (const r of repo.runningRuns()) {
      if (active?.id === r.id) continue;
      r.state = 'interrupted';
      r.finishedAt = now();
      r.error = 'the hub stopped during the run';
      repo.putRun(r);
      interrupted.push(r);
      log(`bench lab: run ${r.id} was interrupted; cleaning up its boxes`);
    }
    const pass = newPass();
    for (const c of repo.undestroyedCells()) {
      if (active?.id === c.runId) continue;
      if (c.state === 'pending') {
        // Never started: nothing was created under its name.
        c.state = 'cancelled';
        c.destroyedAt = now();
        repo.putCell(c);
        continue;
      }
      const clean = await sweepCell(c, pass).catch((e: unknown) => {
        log(`bench lab: sweep failed: ${errText(e)}`);
        return false;
      });
      // A cell the stop cut mid-flight: its box is gone, its measurements never came.
      if (clean && ['creating', 'measuring', 'destroying'].includes(c.state)) {
        c.state = 'cancelled';
        repo.putCell(c);
      }
    }
    // What the interrupted runs measured before the stop still goes out.
    for (const r of interrupted) deps.onRunFinished?.(r, repo.listCells(r.id));
  }

  // ── schedule ──
  // Meta keys: `schedule.key` + `schedule.since` (when this schedule was first
  // seen on: a slot before it never runs, so turning the schedule on at 15:00
  // does not start a billed run at once), `schedule.slot` (the last slot a run
  // was started or tried for: each slot is tried once), `schedule.run`,
  // `schedule.error`.

  async function scheduleConfig(): Promise<LabScheduleConfig> {
    const c = (await deps.schedule?.()) ?? { schedule: 'off' as const, at: 3 };
    return { schedule: c.schedule, at: clampHour(c.at) };
  }

  async function scheduleTick(): Promise<void> {
    const cfg = await scheduleConfig();
    // Off: nothing runs, and every slot passing meanwhile counts as tried, so
    // turning the lab back on does not start a catch-up run at once.
    if (!enabled()) {
      const slot = lastSlot(now(), cfg);
      if (slot !== null) repo.setMeta('schedule.slot', String(slot));
      return;
    }
    if (cfg.schedule === 'off') {
      if (repo.getMeta('schedule.key') !== null) {
        repo.setMeta('schedule.key', null);
        repo.setMeta('schedule.since', null);
      }
      return;
    }
    const key = `${cfg.schedule}@${String(cfg.at)}`;
    const t0 = now();
    if (repo.getMeta('schedule.key') !== key) {
      repo.setMeta('schedule.key', key);
      repo.setMeta('schedule.since', String(t0));
      log(
        `bench lab: schedule ${key} UTC; first run ${new Date(nextSlot(t0, cfg)!).toISOString()}`,
      );
      return;
    }
    const since = Number(repo.getMeta('schedule.since') ?? t0);
    const slot = lastSlot(t0, cfg)!;
    if (slot < since) return;
    if (Number(repo.getMeta('schedule.slot') ?? 0) >= slot) return;
    // A manual run is going: try again at the next tick, the slot still due.
    if (active) return;
    const previous = repo.getMeta('schedule.slot');
    repo.setMeta('schedule.slot', String(slot));
    try {
      const r = await run({ trigger: 'schedule' }, DEFAULT_TENANT_SCOPE);
      repo.setMeta('schedule.run', r.id);
      repo.setMeta('schedule.error', null);
    } catch (e) {
      // A manual run that started while this one planned: the slot stays due.
      if ((e as { name?: unknown })?.name === 'LabBusyError') {
        repo.setMeta('schedule.slot', previous);
        return;
      }
      repo.setMeta('schedule.error', cut(errText(e)));
      log(`bench lab: the scheduled run did not start: ${errText(e)}`);
    }
  }

  async function scheduleView(): Promise<LabScheduleView> {
    const cfg = await scheduleConfig();
    const on = cfg.schedule !== 'off';
    const since = on ? repo.getMeta('schedule.since') : null;
    const slot = repo.getMeta('schedule.slot');
    // A slot already due (missed while the hub was down, or waiting behind a
    // manual run) starts within minutes: report it, not tomorrow's. A schedule
    // not yet seen by a tick runs from its next slot.
    const t0 = now();
    const last = on ? lastSlot(t0, cfg) : null;
    const seenSince =
      since !== null && repo.getMeta('schedule.key') === `${cfg.schedule}@${String(cfg.at)}`;
    const due = last !== null && seenSince && last >= Number(since) && last > Number(slot ?? 0);
    const next = on ? (due ? last : nextSlot(t0, cfg)) : null;
    return {
      ...cfg,
      due,
      since: since ? new Date(Number(since)).toISOString() : null,
      nextRunAt: next !== null ? new Date(next).toISOString() : null,
      lastRunAt: slot ? new Date(Number(slot)).toISOString() : null,
      lastRunId: repo.getMeta('schedule.run'),
      lastError: repo.getMeta('schedule.error'),
    };
  }

  async function prune(): Promise<void> {
    const cfg = await deps.config().catch(() => null);
    const days = Math.max(1, cfg?.retentionDays ?? 400);
    const n = repo.prune(now() - days * 86_400_000);
    if (n > 0) log(`bench lab: pruned ${String(n)} run(s) past ${String(days)} days`);
  }

  return {
    enabled,
    plan,
    run,
    list: (limit = 20, filter = DEFAULT_TENANT_SCOPE) => {
      const runs = repo.listRuns(Math.max(1, Math.min(200, limit)), filter);
      const byRun = repo.countCells(runs.map((r) => r.id));
      return runs.map((r) => {
        const counts: LabRunListItem['counts'] = { total: 0 };
        for (const [state, n] of byRun.get(r.id) ?? []) {
          counts.total += n;
          counts[state as LabCellState] = n;
        }
        return { ...r, counts };
      });
    },
    boxesBetween: (sinceMs, untilMs, filter = DEFAULT_TENANT_SCOPE) =>
      repo.boxesBetween(sinceMs, untilMs, filter),
    get: (id, filter = DEFAULT_TENANT_SCOPE) => {
      const r = repo.getRun(id, filter);
      return r ? view(r) : null;
    },
    cancel: (id) => {
      if (active?.id !== id) return false;
      active.ctl.cancelled = true;
      log(`bench lab: run ${id} cancelled; running cells finish and are destroyed`);
      return true;
    },
    labRefs: (filter = DEFAULT_TENANT_SCOPE) => repo.labRefs(filter),
    recover,
    scheduleView,
    scheduleTick,
    idle: async () => {
      await active?.done;
    },
    start: () => {
      // Two minutes in, like the other hub schedulers: never on the boot path.
      const first = setTimeout(() => {
        void recover().catch((e: unknown) => log(`bench lab: recover failed: ${errText(e)}`));
        void prune().catch(() => undefined);
      }, 2 * 60_000);
      first.unref();
      timer = setInterval(() => {
        // Retry leaks hourly while no run is going.
        if (!active) void recover().catch(() => undefined);
        void prune().catch(() => undefined);
      }, 3_600_000);
      timer.unref();
      // The schedule is read every few minutes, so a change needs no restart
      // and a slot starts within minutes of its hour.
      scheduleTimer = setInterval(() => {
        void scheduleTick().catch((e: unknown) => log(`bench lab: schedule: ${errText(e)}`));
      }, SCHEDULE_TICK_MS);
      scheduleTimer.unref();
    },
    stop: () => {
      if (timer) clearInterval(timer);
      if (scheduleTimer) clearInterval(scheduleTimer);
      timer = null;
      scheduleTimer = null;
    },
  };
}

/**
 * Whether a provider sandbox name is this cell's box: the box name itself (the
 * label most backends list), or DigitalOcean's `agentbox-<name>-<stamp>`.
 */
export function namesCell(name: string | undefined, boxName: string): boolean {
  return name === boxName || (name?.startsWith(`agentbox-${boxName}-`) ?? false);
}

/** `bl-<run>-<n>`: short, valid as a provider resource name, unique per run. */
export function labBoxName(runId: string, n: number): string {
  return `bl-${runId.slice(0, 8)}-${String(n).padStart(2, '0')}`;
}
