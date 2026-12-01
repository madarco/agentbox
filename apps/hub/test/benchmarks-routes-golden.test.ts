// Golden responses of the fourteen /api/v1/perf/* and /api/v1/bench/lab/* route
// files: status, body and error envelope for every success and error path,
// recorded from the hand-written routes before they moved onto the oRPC
// contract. The fixture is the proof the move changed nothing on the wire;
// regenerate it only on a deliberate change
// (`UPDATE_GOLDEN=1 pnpm vitest run test/benchmarks-routes-golden.test.ts`).
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { ActivityEvent, ActivityQuery } from '@agentbox/relay';
import type { BoxResources } from '@agentbox/core';
import { createPerfService, foldSample, minuteOf } from '../app/(benchmarks)/lib/perf';
import { createPerfTurnsService } from '../app/(benchmarks)/lib/perf-turns';
import { openSqlitePerfRepo } from '../lib/perf-sqlite';
import { openSqlitePerfTurnsRepo } from '../lib/perf-turns-sqlite';
import { dispatchBenchmarks } from './_benchmarks-dispatch';

const { configWrites, configFail } = vi.hoisted(() => ({
  configWrites: [] as unknown[][],
  configFail: { on: false },
}));
vi.mock('@agentbox/config', async (orig) => ({
  ...(await orig<typeof import('@agentbox/config')>()),
  setConfigValue: (...args: unknown[]) => {
    if (configFail.on) return Promise.reject(new Error('disk full'));
    configWrites.push(['setConfigValue', ...args.slice(0, 3)]);
    return Promise.resolve({});
  },
  setConfigValues: (...args: unknown[]) => {
    if (configFail.on) return Promise.reject(new Error('disk full'));
    configWrites.push(['setConfigValues', ...args.slice(0, 2)]);
    return Promise.resolve({});
  },
}));
vi.mock('@/lib/boxes/source', () => ({
  getDashboardData: () =>
    Promise.resolve({
      boxes: [{ id: 'box-a', name: 'alpha', provider: 'docker', state: 'running' }],
      projects: [],
      approvals: [],
    }),
}));

const FIXTURE = join(
  dirname(fileURLToPath(import.meta.url)),
  'fixtures',
  'benchmarks-routes.golden.json',
);

const NOW = Date.parse('2026-11-28T12:00:00.000Z');
const MIN = 60_000;
const HOUR = 3_600_000;

interface Call {
  method: string;
  path: string;
  body?: unknown;
  rawBody?: string;
}

interface Recorded {
  call: string;
  status: number;
  retryAfter?: string;
  body: unknown;
}

const iso = (ms: number): string => new Date(ms).toISOString();

const EVENTS: ActivityEvent[] = [
  {
    id: 'e1',
    type: 'box.ready',
    at: iso(NOW - 2 * HOUR),
    source: 'live',
    boxId: 'box-a',
    provider: 'docker',
    location: 'local',
    landedLocation: 'local',
    durationMs: 4000,
    steps: [
      { step: 'image', ms: 1500, ok: true },
      { step: 'container', ms: 2500, ok: true },
    ],
  } as ActivityEvent,
  ...[40_000, 42_000, 45_000, 50_000, 61_000, 39_000].map(
    (ms, i) =>
      ({
        id: `h${String(i)}`,
        type: 'box.ready',
        at: iso(NOW - (3 + i) * HOUR),
        source: 'live',
        boxId: `box-h${String(i)}`,
        boxName: i === 0 ? 'bench-lab-r1-1' : undefined,
        provider: 'hetzner',
        size: 'cx23',
        location: 'nbg1',
        landedLocation: 'nbg1',
        durationMs: ms,
      }) as ActivityEvent,
  ),
  {
    id: 'f1',
    type: 'box.failed',
    at: iso(NOW - 4 * HOUR),
    source: 'live',
    provider: 'hetzner',
    size: 'cx23',
    errorCategory: 'provider',
    steps: [{ step: 'server', ms: 9000, ok: false }],
  } as unknown as ActivityEvent,
  {
    id: 'f2',
    type: 'box.failed',
    at: iso(NOW - 5 * HOUR),
    source: 'live',
    provider: 'docker',
    errorCategory: 'config',
  } as ActivityEvent,
  {
    id: 'o1',
    type: 'box.started',
    at: iso(NOW - HOUR),
    source: 'live',
    boxId: 'box-a',
    provider: 'docker',
    durationMs: 800,
  } as ActivityEvent,
  {
    id: 'o2',
    type: 'box.op-failed',
    at: iso(NOW - HOUR),
    source: 'live',
    boxId: 'box-a',
    provider: 'docker',
    op: 'stop',
    errorCategory: 'unknown',
  } as ActivityEvent,
  {
    id: 'old',
    type: 'box.ready',
    at: iso(NOW - 20 * 86_400_000),
    source: 'live',
    provider: 'vercel',
    durationMs: 9000,
  } as ActivityEvent,
];

const ledger = {
  fail: false,
  list(q: ActivityQuery = {}): Promise<ActivityEvent[]> {
    if (this.fail) return Promise.reject(new Error('database is locked'));
    let rows = EVENTS.filter((e) => {
      const t = Date.parse(e.at);
      return (
        (q.sinceMs === undefined || t >= q.sinceMs) &&
        (q.untilMs === undefined || t < q.untilMs) &&
        (!q.types || q.types.includes(e.type)) &&
        (q.boxId === undefined || e.boxId === q.boxId)
      );
    }).sort((a, b) => a.at.localeCompare(b.at));
    if (q.order === 'desc' && q.limit !== undefined) rows = rows.slice(-q.limit);
    return Promise.resolve(rows);
  },
};

function sample(t: number, busy: number): BoxResources {
  return {
    v: 1,
    t,
    dt: 15_000,
    cpus: 2,
    cpuSrc: 'quota',
    busy,
    steal: busy > 50 ? 12 : 0,
    iow: 1,
    use: busy * 2,
    cpuMs: 1000,
    periods: 100,
    thr: busy > 50 ? 30 : 0,
    thrMs: 10,
    load: [0.5, 0.4, 0.3],
    memAvailMiB: 1024,
    memTotalMiB: 4096,
    memSrc: 'cgroup',
    st: { tasks: 'idle', agent: busy > 50 ? 'working' : 'none' },
    costUs: 2,
  } as BoxResources;
}

let dir = '';

async function seedPerf() {
  const repo = await openSqlitePerfRepo(':memory:');
  for (const [boxId, busy, ago] of [
    ['box-a', 20, 10],
    ['box-a', 80, 5],
    ['box-gone', 40, 30],
    ['box-h0', 10, 50],
  ] as const) {
    const t = NOW - ago * MIN;
    repo.putBucket({ boxId, minute: minuteOf(t), data: foldSample(null, sample(t, busy)) });
  }
  repo.putBucket({
    boxId: 'box-old',
    minute: minuteOf(NOW - 30 * HOUR),
    data: foldSample(null, sample(NOW - 30 * HOUR, 5)),
  });
  repo.putScore({ boxId: 'box-a', at: NOW - 9 * MIN, score: 1250.5, ms: 204.7 });
  repo.putScore({ boxId: 'box-h0', at: NOW - 50 * MIN, score: 980, ms: 261.2 });
  repo.putIo({ boxId: 'box-a', at: NOW - 9 * MIN, w: 410.2, r: 900.1 });
  repo.putIo({ boxId: 'box-h0', at: NOW - 50 * MIN, w: 120 });
  return createPerfService({
    repo,
    retentionDays: 7,
    placeOf: (id) =>
      Promise.resolve(
        id === 'box-a'
          ? { provider: 'docker', location: 'local' }
          : id === 'box-h0'
            ? { provider: 'hetzner', size: 'cx23', location: 'nbg1' }
            : null,
      ),
  });
}

async function seedTurns() {
  const path = join(dir, 'history.db');
  const repo = await openSqlitePerfTurnsRepo(path);
  const db = new DatabaseSync(path);
  const turn = db.prepare(
    `INSERT INTO perf_turns (session_key, turn_id, file_id, box_id, agent, model, provider, size,
       location, output_tokens, start_ms, end_ms, ttft_ms, minute)
     VALUES (?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const err = db.prepare(
    `INSERT INTO perf_api_errors (file_id, at, session_key, box_id, agent, model, provider, size,
       location, category, fatal, status, ts_ms, minute)
     VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  let n = 0;
  for (const [agent, model, provider, location, tokens, secs, ttft, ago] of [
    ['claude', 'claude-opus', 'docker', 'local', 800, 10, null, 2],
    ['claude', 'claude-opus', 'docker', 'local', 1200, 12, null, 3],
    ['claude', 'claude-opus', 'hetzner', 'nbg1', 600, 15, null, 4],
    ['claude', 'claude-opus', 'hetzner', 'nbg1', 90, 3, null, 4],
    ['codex', 'gpt-5', 'docker', 'local', 1500, 20, 900, 5],
    ['codex', 'gpt-5', 'docker', 'local', 700, 7, 1100, 30],
  ] as const) {
    const start = NOW - ago * HOUR;
    turn.run(
      `s-${agent}`,
      `t${String(++n)}`,
      provider === 'docker' ? 'box-a' : 'box-h0',
      agent,
      model,
      provider,
      provider === 'hetzner' ? 'cx23' : null,
      location,
      tokens,
      start,
      start + secs * 1000,
      ttft,
      minuteOf(start),
    );
  }
  for (const [model, category, fatal, ago] of [
    ['claude-opus', 'rate-limit', 0, 2],
    ['claude-opus', 'plan-limit', 1, 3],
    ['gpt-5', 'overloaded', 0, 5],
    [null, 'connection', 0, 6],
  ] as const) {
    const ts = NOW - ago * HOUR;
    err.run(
      ++n,
      'claude' + String(n),
      'box-a',
      model === 'gpt-5' ? 'codex' : 'claude',
      model,
      'docker',
      null,
      'local',
      category,
      fatal,
      429,
      ts,
      minuteOf(ts),
    );
  }
  db.close();
  return createPerfTurnsService({ repo, retentionDays: 7 });
}

class BenchShareError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly retryAfter?: number,
  ) {
    super(message);
    this.name = 'BenchShareError';
  }
}

const PREVIEW = {
  share: 'on',
  endpoint: 'https://bench.example.test/api/bench',
  retentionDays: 7,
  lastRunAt: iso(NOW - 3 * HOUR),
  lastError: null,
  sentDays: ['2026-11-26'],
  submissions: [
    {
      v: 1,
      submitter: 'sub-1',
      month: '2026-11',
      days: [{ day: '2026-11-27', boot: [{ provider: 'docker', n: 2 }] }],
    },
  ],
  bytes: 321,
};

const share = {
  mode: 'ok' as 'ok' | 'conflict' | 'rate' | 'upstream' | 'boom',
  throwIf() {
    if (this.mode === 'conflict') throw new BenchShareError('conflict', 'bench.share is off');
    if (this.mode === 'rate') {
      throw new BenchShareError('rate_limited', 'the site rate limited this hub', 120);
    }
    if (this.mode === 'upstream') throw new BenchShareError('upstream_error', 'site said 500');
    if (this.mode === 'boom') throw new Error('socket hang up');
  },
  preview() {
    this.throwIf();
    return Promise.resolve(PREVIEW);
  },
  send(opts?: { force?: boolean }) {
    this.throwIf();
    return Promise.resolve({
      posted: [
        {
          month: '2026-11',
          days: ['2026-11-27'],
          stored: ['2026-11-27'],
          unchanged: opts?.force ? ['2026-11-26'] : [],
          refused: [],
        },
      ],
      skipped: opts?.force ? [] : ['2026-11-26'],
    });
  },
  deleteAll() {
    this.throwIf();
    return Promise.resolve({ deleted: ['sub-1'], failed: ['sub-0'] });
  },
};

const RUN_DONE = {
  id: 'r1',
  trigger: 'manual',
  matrix: 'quick',
  skipped: [{ cell: 'vercel/2', reason: 'not configured' }],
  state: 'done',
  createdAt: NOW - 5 * HOUR,
  finishedAt: NOW - 4 * HOUR,
};
const RUN_LIVE = {
  id: 'r2',
  trigger: 'schedule',
  matrix: 'docker,hetzner:cx23',
  skipped: [],
  state: 'running',
  createdAt: NOW - 10 * MIN,
};
const CELLS = {
  r1: [
    {
      runId: 'r1',
      n: 1,
      provider: 'hetzner',
      size: 'cx23',
      location: 'nbg1',
      boxName: 'bench-lab-r1-1',
      state: 'done',
      jobId: 'job-1',
      boxId: 'box-h0',
      startedAt: NOW - 5 * HOUR,
      destroyedAt: NOW - 4 * HOUR,
      result: {
        create: { ok: true, durationMs: 40_000, steps: [{ step: 'server', ms: 30_000, ok: true }] },
        workScore: 980,
        io: { w: 120 },
        apiErrors: { 'rate-limit': 1 },
        price: { usdPerHour: 0.008, size: 'cx23' },
        timedOut: [],
      },
    },
  ],
  r2: [
    {
      runId: 'r2',
      n: 1,
      provider: 'docker',
      boxName: 'bench-lab-r2-1',
      state: 'running',
      jobId: 'job-2',
      startedAt: NOW - 9 * MIN,
    },
  ],
} as Record<string, unknown[]>;

function labError(name: string, message: string, extra: Record<string, unknown> = {}) {
  return Object.assign(new Error(message), { name }, extra);
}

const lab = {
  runMode: 'ok' as 'ok' | 'busy' | 'matrix' | 'disabled' | 'boom',
  started: [] as unknown[],
  enabled: () => true,
  plan(opts?: unknown) {
    this.started.push(['plan', opts]);
    return Promise.resolve({
      matrix: 'quick',
      role: 'server',
      cells: [{ provider: 'docker' }, { provider: 'hetzner', size: 'cx23', location: 'nbg1' }],
      skipped: [{ cell: 'vercel/2', reason: 'not configured' }],
      estimateUsd: 0.02,
      unpriced: [],
    });
  },
  run(opts?: unknown) {
    this.started.push(['run', opts]);
    if (this.runMode === 'busy')
      return Promise.reject(
        labError('LabBusyError', 'lab run r2 is still running', { runId: 'r2' }),
      );
    if (this.runMode === 'matrix')
      return Promise.reject(labError('LabMatrixError', 'unknown provider nope'));
    if (this.runMode === 'disabled') return Promise.reject(labError('LabDisabledError', 'off'));
    if (this.runMode === 'boom') return Promise.reject(new Error('disk full'));
    return Promise.resolve({ ...RUN_LIVE, id: 'r3', cells: [] });
  },
  list(limit = 20) {
    return [
      { ...RUN_LIVE, counts: { running: 1, total: 1 } },
      { ...RUN_DONE, counts: { done: 1, total: 1 } },
    ].slice(0, limit);
  },
  get(id: string) {
    const r = id === 'r1' ? RUN_DONE : id === 'r2' ? RUN_LIVE : null;
    return r ? { ...r, cells: CELLS[id] } : null;
  },
  cancel(id: string) {
    return id === 'r2';
  },
  boxesBetween: () => ['box-h0'],
  labRefs: () => ({
    boxIds: new Set(['box-h0']),
    jobIds: new Set(['job-1']),
    names: new Set(['bench-lab-r1-1']),
  }),
  scheduleView: () =>
    Promise.resolve({
      schedule: 'daily',
      at: 3,
      since: iso(NOW - 86_400_000),
      nextRunAt: iso(NOW + 15 * HOUR),
      lastRunAt: null,
      lastRunId: null,
      lastError: null,
    }),
};

const SEND_VIEWS: Record<string, Record<string, unknown>> = {
  r1: {
    state: 'sent',
    attempts: 1,
    bytes: 2048,
    sentAt: iso(NOW - 3 * HOUR),
    site: 'bench.example.test',
  },
  r2: { state: 'not-built', attempts: 0 },
  r4: { state: 'empty', attempts: 0 },
  r5: { state: 'invalid', attempts: 0, lastError: 'cell 1: bad size' },
  r6: { state: 'expired', attempts: 0 },
  r7: { state: 'pending', attempts: 2, nextAttemptAt: iso(NOW + HOUR), lastError: 'site said 503' },
  r8: { state: 'invalid', attempts: 0 },
};

const sender = {
  tokenMode: 'ok' as 'ok' | 'bad' | 'boom',
  tokens: [] as Array<string | null>,
  view: (id: string) => SEND_VIEWS[id] ?? { state: 'not-built', attempts: 0 },
  states: (ids: readonly string[]) =>
    new Map(ids.flatMap((id) => (SEND_VIEWS[id] ? [[id, SEND_VIEWS[id]!.state]] : []))),
  body: (id: string) =>
    id === 'r1' ? { v: 1, run: 'r1', cells: [{ provider: 'hetzner' }] } : null,
  sendNow: (id: string) =>
    Promise.resolve({ ...SEND_VIEWS[id], state: 'sent', attempts: 3, sentAt: iso(NOW) }),
  tokenSet: () => true,
  setToken(token: string | null) {
    if (this.tokenMode === 'bad') {
      throw Object.assign(new Error('the token must be 16 to 512 URL-safe characters'), {
        name: 'LabTokenError',
      });
    }
    if (this.tokenMode === 'boom') throw new Error(`EACCES writing ${String(token)}`);
    this.tokens.push(token);
  },
};

async function scenario(): Promise<Recorded[]> {
  const out: Recorded[] = [];
  const send = async (label: string, c: Call): Promise<void> => {
    const headers = new Headers({ 'x-agentbox-actor': 'session' });
    let body: string | undefined;
    if (c.rawBody !== undefined) body = c.rawBody;
    else if (c.body !== undefined) body = JSON.stringify(c.body);
    if (body !== undefined) headers.set('content-type', 'application/json');
    const req = new Request(`http://hub.test/api/v1${c.path}`, {
      method: c.method,
      headers,
      ...(body !== undefined ? { body } : {}),
    });
    const res = await dispatchBenchmarks(req);
    const text = await res.text();
    const retryAfter = res.headers.get('retry-after');
    out.push({
      call: `${label}: ${c.method} ${c.path}`,
      status: res.status,
      ...(retryAfter !== null ? { retryAfter } : {}),
      body: text === '' ? null : (JSON.parse(text) as unknown),
    });
  };
  const g = globalThis;
  const reset = () => {
    g.__AGENTBOX_HUB_ACTIVITY = undefined;
    g.__AGENTBOX_HUB_PERF = undefined;
    g.__AGENTBOX_HUB_PERF_TURNS = undefined;
    g.__AGENTBOX_HUB_BENCH_SHARE = undefined;
    g.__AGENTBOX_HUB_BENCH_LAB = undefined;
    g.__AGENTBOX_HUB_BENCH_LAB_ENABLED = undefined;
    g.__AGENTBOX_HUB_BENCH_LAB_SEND = undefined;
  };
  reset();
  const perf = await seedPerf();
  const turns = await seedTurns();

  // Nothing enabled: every perf route answers 503 before reading its query.
  await send('unavailable', { method: 'GET', path: '/perf/boot?since=soon' });
  await send('unavailable', { method: 'GET', path: '/perf/boxes?since=soon' });
  await send('unavailable', { method: 'GET', path: '/perf/ranking?since=soon' });
  await send('unavailable', { method: 'GET', path: '/perf/throughput?minTokens=-1' });
  await send('unavailable', { method: 'GET', path: '/perf/turns?minTokens=-1' });
  await send('unavailable', { method: 'GET', path: '/perf/share/preview' });
  await send('unavailable', { method: 'POST', path: '/perf/share/send', rawBody: 'nope' });
  await send('unavailable', { method: 'DELETE', path: '/perf/share' });

  // The lab switch off: every lab route does not exist, whatever else is set.
  g.__AGENTBOX_HUB_BENCH_LAB = lab as never;
  g.__AGENTBOX_HUB_BENCH_LAB_SEND = sender as never;
  for (const [m, p] of [
    ['GET', '/bench/lab/runs'],
    ['POST', '/bench/lab/runs'],
    ['GET', '/bench/lab/runs/r1'],
    ['POST', '/bench/lab/runs/r1/cancel'],
    ['GET', '/bench/lab/runs/r1/send'],
    ['POST', '/bench/lab/runs/r1/send'],
    ['GET', '/bench/lab/token'],
    ['PUT', '/bench/lab/token'],
    ['DELETE', '/bench/lab/token'],
    ['GET', '/bench/lab/schedule'],
    ['PUT', '/bench/lab/schedule'],
  ] as const) {
    await send('lab off', { method: m, path: p, ...(m === 'GET' ? {} : { rawBody: 'nope' }) });
  }
  g.__AGENTBOX_HUB_BENCH_LAB_ENABLED = () => false;
  await send('lab switch false', { method: 'GET', path: '/bench/lab/runs' });
  // On, with the store not open.
  g.__AGENTBOX_HUB_BENCH_LAB_ENABLED = () => true;
  g.__AGENTBOX_HUB_BENCH_LAB = undefined;
  g.__AGENTBOX_HUB_BENCH_LAB_SEND = undefined;
  for (const [m, p] of [
    ['GET', '/bench/lab/runs'],
    ['POST', '/bench/lab/runs'],
    ['GET', '/bench/lab/runs/r1'],
    ['POST', '/bench/lab/runs/r1/cancel'],
    ['GET', '/bench/lab/runs/r1/send'],
    ['POST', '/bench/lab/runs/r1/send'],
    ['GET', '/bench/lab/token'],
    ['PUT', '/bench/lab/token'],
    ['DELETE', '/bench/lab/token'],
    ['GET', '/bench/lab/schedule'],
    ['PUT', '/bench/lab/schedule'],
  ] as const) {
    await send('lab store closed', {
      method: m,
      path: p,
      ...(m === 'GET' ? {} : { rawBody: 'nope' }),
    });
  }
  g.__AGENTBOX_HUB_BENCH_LAB_ENABLED = undefined;

  // ── /perf/boot ──
  g.__AGENTBOX_HUB_ACTIVITY = ledger as never;
  await send('bad since', { method: 'GET', path: '/perf/boot?since=soon' });
  await send('bad until', { method: 'GET', path: '/perf/boot?until=later' });
  await send('since after until', { method: 'GET', path: '/perf/boot?since=1h&until=2h' });
  await send('default window', { method: 'GET', path: '/perf/boot' });
  await send('blank params', { method: 'GET', path: '/perf/boot?since=&until=%20&provider=' });
  await send('provider', { method: 'GET', path: '/perf/boot?provider=hetzner' });
  await send('iso window', {
    method: 'GET',
    path: `/perf/boot?since=${iso(NOW - 30 * 86_400_000)}&until=${iso(NOW - 4 * HOUR)}`,
  });
  ledger.fail = true;
  await send('ledger fails', { method: 'GET', path: '/perf/boot' });
  ledger.fail = false;

  // ── /perf/boxes ──
  g.__AGENTBOX_HUB_PERF = perf;
  await send('bad since', { method: 'GET', path: '/perf/boxes?since=soon' });
  await send('since after until', { method: 'GET', path: '/perf/boxes?since=1m&until=1h' });
  await send('default window', { method: 'GET', path: '/perf/boxes' });
  await send('day window', { method: 'GET', path: '/perf/boxes?since=24h' });
  await send('clamped', { method: 'GET', path: '/perf/boxes?since=3d' });
  await send('past retention', { method: 'GET', path: '/perf/boxes?since=30d&until=20d' });
  await send('empty window', { method: 'GET', path: '/perf/boxes?since=2h&until=1h' });
  g.__AGENTBOX_HUB_PERF = {
    retentionDays: 7,
    boxSummaries: () => {
      throw new Error('database is locked');
    },
    machines: () => Promise.reject(new Error('database is locked')),
  } as never;
  await send('store fails', { method: 'GET', path: '/perf/boxes' });

  // ── /perf/ranking ──
  await send('store fails', { method: 'GET', path: '/perf/ranking' });
  g.__AGENTBOX_HUB_PERF = perf;
  await send('bad since', { method: 'GET', path: '/perf/ranking?since=soon' });
  await send('default', { method: 'GET', path: '/perf/ranking' });
  await send('30d', { method: 'GET', path: '/perf/ranking?since=30d' });
  await send('source while lab off', { method: 'GET', path: '/perf/ranking?source=lab' });
  await send('source all while lab off', { method: 'GET', path: '/perf/ranking?source=all' });
  g.__AGENTBOX_HUB_BENCH_LAB = lab as never;
  await send('lab store, switch off', { method: 'GET', path: '/perf/ranking?source=boxes' });
  g.__AGENTBOX_HUB_BENCH_LAB_ENABLED = () => true;
  await send('split all', { method: 'GET', path: '/perf/ranking' });
  await send('split boxes', { method: 'GET', path: '/perf/ranking?source=boxes' });
  await send('split lab', { method: 'GET', path: '/perf/ranking?source=lab' });
  await send('split bad source', { method: 'GET', path: '/perf/ranking?source=mine' });
  g.__AGENTBOX_HUB_ACTIVITY = undefined;
  await send('perf only', { method: 'GET', path: '/perf/ranking' });
  g.__AGENTBOX_HUB_PERF = undefined;
  g.__AGENTBOX_HUB_ACTIVITY = ledger as never;
  await send('ledger only', { method: 'GET', path: '/perf/ranking?source=lab' });
  ledger.fail = true;
  await send('ledger fails', { method: 'GET', path: '/perf/ranking' });
  ledger.fail = false;
  g.__AGENTBOX_HUB_BENCH_LAB_ENABLED = undefined;
  g.__AGENTBOX_HUB_BENCH_LAB = undefined;
  g.__AGENTBOX_HUB_PERF = perf;

  // ── /perf/throughput ──
  g.__AGENTBOX_HUB_PERF_TURNS = turns;
  await send('bad since', { method: 'GET', path: '/perf/throughput?since=soon' });
  await send('negative minTokens', { method: 'GET', path: '/perf/throughput?minTokens=-1' });
  await send('text minTokens', { method: 'GET', path: '/perf/throughput?minTokens=abc' });
  await send('fraction minTokens', { method: 'GET', path: '/perf/throughput?minTokens=1.5' });
  await send('default', { method: 'GET', path: '/perf/throughput' });
  await send('model', { method: 'GET', path: '/perf/throughput?model=gpt-5&minTokens=0' });
  await send('agent', { method: 'GET', path: '/perf/throughput?agent=claude&since=7d' });
  await send('no turns', { method: 'GET', path: '/perf/throughput?since=40d&until=30d' });
  await send('unknown model', { method: 'GET', path: '/perf/throughput?model=nope' });

  // ── /perf/turns ──
  await send('bad until', { method: 'GET', path: '/perf/turns?until=never' });
  await send('negative minTokens', { method: 'GET', path: '/perf/turns?minTokens=-5' });
  await send('default', { method: 'GET', path: '/perf/turns' });
  await send('filters', {
    method: 'GET',
    path: '/perf/turns?agent=claude&model=claude-opus&provider=hetzner&location=nbg1&minTokens=0',
  });
  await send('blank filters', { method: 'GET', path: '/perf/turns?agent=&model=%20&since=48h' });
  g.__AGENTBOX_HUB_PERF_TURNS = {
    retentionDays: 7,
    report: () => {
      throw new Error('database is locked');
    },
    models: () => {
      throw new Error('database is locked');
    },
  } as never;
  await send('store fails', { method: 'GET', path: '/perf/turns' });
  await send('store fails', { method: 'GET', path: '/perf/throughput' });
  g.__AGENTBOX_HUB_PERF_TURNS = turns;

  // ── /perf/share ──
  await send('invalid json', { method: 'PUT', path: '/perf/share', rawBody: '{nope' });
  await send('empty body', { method: 'PUT', path: '/perf/share' });
  await send('null body', { method: 'PUT', path: '/perf/share', body: null });
  await send('array body', { method: 'PUT', path: '/perf/share', body: [] });
  await send('bad share', { method: 'PUT', path: '/perf/share', body: { share: 'maybe' } });
  await send('bool share', { method: 'PUT', path: '/perf/share', body: { share: true } });
  await send('on', { method: 'PUT', path: '/perf/share', body: { share: 'on', extra: 1 } });
  await send('off', { method: 'PUT', path: '/perf/share', body: { share: 'off' } });
  configFail.on = true;
  await send('config fails', { method: 'PUT', path: '/perf/share', body: { share: 'on' } });
  configFail.on = false;

  g.__AGENTBOX_HUB_BENCH_SHARE = share as never;
  await send('preview', { method: 'GET', path: '/perf/share/preview' });
  await send('delete', { method: 'DELETE', path: '/perf/share', rawBody: 'ignored' });
  await send('send invalid json', { method: 'POST', path: '/perf/share/send', rawBody: 'nope' });
  await send('send null', { method: 'POST', path: '/perf/share/send', body: null });
  await send('send array', { method: 'POST', path: '/perf/share/send', body: [true] });
  await send('send string', { method: 'POST', path: '/perf/share/send', body: 'force' });
  await send('send bad force', {
    method: 'POST',
    path: '/perf/share/send',
    body: { force: 'yes' },
  });
  await send('send null force', {
    method: 'POST',
    path: '/perf/share/send',
    body: { force: null },
  });
  await send('send empty', { method: 'POST', path: '/perf/share/send' });
  await send('send object', { method: 'POST', path: '/perf/share/send', body: { other: 1 } });
  await send('send force', { method: 'POST', path: '/perf/share/send', body: { force: true } });
  for (const mode of ['conflict', 'rate', 'upstream', 'boom'] as const) {
    share.mode = mode;
    await send(`preview ${mode}`, { method: 'GET', path: '/perf/share/preview' });
    await send(`send ${mode}`, { method: 'POST', path: '/perf/share/send', body: {} });
    await send(`delete ${mode}`, { method: 'DELETE', path: '/perf/share' });
  }
  share.mode = 'ok';

  // ── /bench/lab ──
  g.__AGENTBOX_HUB_BENCH_LAB_ENABLED = () => true;
  g.__AGENTBOX_HUB_BENCH_LAB = lab as never;
  for (const q of ['?limit=0', '?limit=201', '?limit=abc', '?limit=1.5', '?limit=']) {
    await send('bad limit', { method: 'GET', path: `/bench/lab/runs${q}` });
  }
  await send('no sender', { method: 'GET', path: '/bench/lab/runs' });
  await send('no sender', { method: 'GET', path: '/bench/lab/runs/r1' });
  await send('no sender', { method: 'GET', path: '/bench/lab/runs/r1/send' });
  await send('no sender', { method: 'POST', path: '/bench/lab/runs/r1/send' });
  await send('no sender', { method: 'GET', path: '/bench/lab/token' });
  await send('no sender', { method: 'PUT', path: '/bench/lab/token', body: { token: 'x' } });
  await send('no sender', { method: 'DELETE', path: '/bench/lab/token' });
  g.__AGENTBOX_HUB_BENCH_LAB_SEND = sender as never;
  await send('list', { method: 'GET', path: '/bench/lab/runs' });
  await send('list 1', { method: 'GET', path: '/bench/lab/runs?limit=1' });

  await send('start invalid json', { method: 'POST', path: '/bench/lab/runs', rawBody: '{' });
  await send('start array', { method: 'POST', path: '/bench/lab/runs', body: [] });
  await send('start number', { method: 'POST', path: '/bench/lab/runs', body: 5 });
  await send('start unknown field', {
    method: 'POST',
    path: '/bench/lab/runs',
    body: { matrix: 'quick', cells: 1 },
  });
  await send('start bad matrix', { method: 'POST', path: '/bench/lab/runs', body: { matrix: 5 } });
  await send('start long matrix', {
    method: 'POST',
    path: '/bench/lab/runs',
    body: { matrix: 'x'.repeat(2001) },
  });
  await send('start bad providers', {
    method: 'POST',
    path: '/bench/lab/runs',
    body: { providers: ['Docker'] },
  });
  await send('start providers not a list', {
    method: 'POST',
    path: '/bench/lab/runs',
    body: { providers: 'docker' },
  });
  await send('start string dryRun', {
    method: 'POST',
    path: '/bench/lab/runs',
    body: { dryRun: 'true' },
  });
  await send('plan', {
    method: 'POST',
    path: '/bench/lab/runs',
    body: { dryRun: true, matrix: '  quick  ', providers: ['docker', 'hetzner'] },
  });
  await send('start', { method: 'POST', path: '/bench/lab/runs' });
  await send('start null', { method: 'POST', path: '/bench/lab/runs', body: null });
  await send('start options', {
    method: 'POST',
    path: '/bench/lab/runs',
    body: { matrix: ' ', providers: [], dryRun: false },
  });
  for (const mode of ['busy', 'matrix', 'disabled', 'boom'] as const) {
    lab.runMode = mode;
    await send(`start ${mode}`, { method: 'POST', path: '/bench/lab/runs', body: {} });
  }
  lab.runMode = 'ok';

  await send('run', { method: 'GET', path: '/bench/lab/runs/r1' });
  await send('running run', { method: 'GET', path: '/bench/lab/runs/r2' });
  await send('no run', { method: 'GET', path: '/bench/lab/runs/nope' });
  await send('cancel missing', { method: 'POST', path: '/bench/lab/runs/nope/cancel' });
  await send('cancel done', { method: 'POST', path: '/bench/lab/runs/r1/cancel' });
  await send('cancel', { method: 'POST', path: '/bench/lab/runs/r2/cancel', rawBody: 'x' });

  await send('submission missing', { method: 'GET', path: '/bench/lab/runs/nope/send' });
  await send('submission', { method: 'GET', path: '/bench/lab/runs/r1/send' });
  await send('submission not built', { method: 'GET', path: '/bench/lab/runs/r2/send' });
  await send('resend missing', { method: 'POST', path: '/bench/lab/runs/nope/send' });
  await send('resend sent', { method: 'POST', path: '/bench/lab/runs/r1/send', rawBody: '{' });
  await send('resend not built', { method: 'POST', path: '/bench/lab/runs/r2/send' });
  // The other refusals need runs the lab knows.
  const get = lab.get.bind(lab);
  lab.get = (id: string) => get(id) ?? (SEND_VIEWS[id] ? { ...RUN_DONE, id, cells: [] } : null);
  for (const id of ['r4', 'r5', 'r6', 'r7', 'r8']) {
    await send(`resend ${id}`, { method: 'POST', path: `/bench/lab/runs/${id}/send` });
  }
  lab.get = get;
  await send('run with encoded id', { method: 'GET', path: '/bench/lab/runs/r%201' });

  await send('token', { method: 'GET', path: '/bench/lab/token' });
  await send('token invalid json', { method: 'PUT', path: '/bench/lab/token', rawBody: '{' });
  await send('token empty', { method: 'PUT', path: '/bench/lab/token' });
  await send('token null', { method: 'PUT', path: '/bench/lab/token', body: null });
  await send('token number', { method: 'PUT', path: '/bench/lab/token', body: { token: 1 } });
  await send('token extra', {
    method: 'PUT',
    path: '/bench/lab/token',
    body: { token: 'abcdefghijklmnop', other: 1 },
  });
  await send('token array', { method: 'PUT', path: '/bench/lab/token', body: ['x'] });
  sender.tokenMode = 'bad';
  await send('token refused', { method: 'PUT', path: '/bench/lab/token', body: { token: 'x' } });
  await send('token delete refused', { method: 'DELETE', path: '/bench/lab/token' });
  sender.tokenMode = 'boom';
  await send('token write fails', {
    method: 'PUT',
    path: '/bench/lab/token',
    body: { token: 'abcdefghijklmnop' },
  });
  await send('token delete fails', { method: 'DELETE', path: '/bench/lab/token' });
  sender.tokenMode = 'ok';
  await send('token set', {
    method: 'PUT',
    path: '/bench/lab/token',
    body: { token: 'abcdefghijklmnop' },
  });
  await send('token delete', { method: 'DELETE', path: '/bench/lab/token' });

  await send('schedule', { method: 'GET', path: '/bench/lab/schedule' });
  await send('schedule invalid json', { method: 'PUT', path: '/bench/lab/schedule', rawBody: '{' });
  await send('schedule empty', { method: 'PUT', path: '/bench/lab/schedule' });
  await send('schedule null', { method: 'PUT', path: '/bench/lab/schedule', body: null });
  await send('schedule array', { method: 'PUT', path: '/bench/lab/schedule', body: [] });
  await send('schedule unknown', {
    method: 'PUT',
    path: '/bench/lab/schedule',
    body: { schedule: 'daily', when: 1 },
  });
  await send('schedule bad', {
    method: 'PUT',
    path: '/bench/lab/schedule',
    body: { schedule: 'weekly' },
  });
  for (const at of [24, -1, 1.5, '3']) {
    await send('schedule bad at', {
      method: 'PUT',
      path: '/bench/lab/schedule',
      body: { schedule: 'daily', at },
    });
  }
  await send('schedule daily', {
    method: 'PUT',
    path: '/bench/lab/schedule',
    body: { schedule: 'daily', at: 3 },
  });
  await send('schedule off', {
    method: 'PUT',
    path: '/bench/lab/schedule',
    body: { schedule: 'off' },
  });
  configFail.on = true;
  await send('schedule write fails', {
    method: 'PUT',
    path: '/bench/lab/schedule',
    body: { schedule: 'monthly' },
  });
  configFail.on = false;

  out.push({
    call: 'side effects',
    status: 0,
    body: { configWrites, labCalls: lab.started, tokens: sender.tokens },
  });
  reset();
  return out;
}

describe('/api/v1/perf and /api/v1/bench/lab wire (golden)', () => {
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'bench-golden-'));
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
  });
  afterAll(() => {
    vi.useRealTimers();
    rmSync(dir, { recursive: true, force: true });
  });

  it('answers every path exactly as recorded', async () => {
    const recorded = await scenario();
    if (process.env.UPDATE_GOLDEN === '1') {
      writeFileSync(FIXTURE, `${JSON.stringify(recorded, null, 2)}\n`);
    }
    // Compared as text: key order is part of the wire.
    expect(`${JSON.stringify(recorded, null, 2)}\n`).toBe(readFileSync(FIXTURE, 'utf8'));
  });
});
