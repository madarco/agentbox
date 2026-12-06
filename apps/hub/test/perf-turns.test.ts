import { ALL_ORGANIZATIONS } from '@agentbox/core';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  registerAgentHistoryModule,
  type AgentHistoryModule,
  type HistoryFrame,
  type HistoryRecord,
} from '@agentbox/core';
import {
  createHistoryService,
  type BoxPlacement,
  type HistoryArchive,
} from '../app/(history)/lib/history';
import type { PerfBucketView } from '../app/(benchmarks)/lib/perf';
import {
  aggregateTurns,
  createPerfTurnsService,
  mergeSpans,
  withAgentShare,
  type PerfTurnRow,
} from '../app/(benchmarks)/lib/perf-turns';
import { placementFromLedger, placementOfBox } from '../app/(benchmarks)/lib/perf-placement';
import { openSqliteHistoryRepo } from '../lib/history-sqlite';
import { openSqlitePerfTurnsRepo } from '../lib/perf-turns-sqlite';

// Its own agent id: the registry is process-wide.
const AGENT = 'perf-turns-test';
const SID = 'pppppppp-1111-2222-3333-444444444444';
const PATH = `sessions/${SID}.jsonl`;
const NOW = Date.parse('2026-11-29T12:00:00.000Z');

/** One JSON record per line, passed through as-is (with `at`). */
const passThrough: AgentHistoryModule = {
  id: AGENT,
  parserVersion: 1,
  identify: () => ({ sessionId: SID }),
  parse(chunk, state) {
    const records: HistoryRecord[] = [];
    let at = chunk.offset;
    for (const raw of Buffer.from(chunk.bytes).toString('utf8').split('\n')) {
      if (raw) records.push({ ...(JSON.parse(raw) as HistoryRecord), at });
      at += Buffer.byteLength(raw) + 1;
    }
    return { records, state };
  },
};

function memArchive(): HistoryArchive {
  const m = new Map<string, Buffer>();
  return {
    put: async (k, b) => void m.set(k, Buffer.from(b)),
    get: async (k) => m.get(k)!,
    delete: async (k) => void m.delete(k),
  };
}

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

async function setup(placementOf: (boxId: string) => Promise<BoxPlacement | null>) {
  registerAgentHistoryModule(passThrough);
  const dir = mkdtempSync(join(tmpdir(), 'perf-turns-'));
  dirs.push(dir);
  const db = join(dir, 'history.db');
  const repo = await openSqliteHistoryRepo(db, { perfRetentionDays: 7, now: () => NOW });
  const svc = createHistoryService({
    repo,
    archive: memArchive(),
    retentionDays: 90,
    placementOf,
    now: () => NOW,
  });
  const turns = createPerfTurnsService({
    repo: await openSqlitePerfTurnsRepo(db),
    retentionDays: 7,
    now: () => NOW,
  });
  let offset = 0;
  let prefix = '';
  const ship = async (records: object[], reset = false): Promise<void> => {
    const body = records.map((r) => JSON.stringify(r)).join('\n') + '\n';
    if (reset) {
      offset = 0;
      prefix = '';
    }
    const all = prefix + body;
    const frame: HistoryFrame = {
      origin: { boxId: 'box1', provider: 'cloud' },
      agent: AGENT,
      path: PATH,
      offset,
      sha256Prefix: offset ? createHash('sha256').update(prefix).digest('hex') : '',
      sha256: createHash('sha256').update(all).digest('hex'),
      data: Buffer.from(body).toString('base64'),
      ...(reset ? { reset: true } : {}),
    };
    expect(await svc.ingest(frame)).toMatchObject({ ok: true });
    offset += Buffer.byteLength(body);
    prefix = all;
  };
  return { repo, svc, turns, ship };
}

const t0 = NOW - 3_600_000;
const turn = (out: number, endOff: number, extra: object = {}) => ({
  kind: 'throughput',
  turnId: 'msg_1:req',
  model: 'claude-opus-5-5',
  outputTokens: out,
  startMs: t0,
  endMs: t0 + endOff,
  ...extra,
});
const usage = (out: number) => ({
  kind: 'usage',
  messageId: 'msg_1',
  model: 'claude-opus-5-5',
  inputTokens: 3,
  outputTokens: out,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  ts: new Date(t0).toISOString(),
});

describe('perf turns store', () => {
  const hetzner = async (): Promise<BoxPlacement> => ({
    provider: 'hetzner',
    size: 'cx23',
    location: 'nbg1',
  });

  it('merges a turn across lines and keeps the max usage of a repeated message', async () => {
    const { repo, turns, ship } = await setup(hetzner);
    await ship([usage(7), turn(7, 2_000)]);
    await ship([usage(800), turn(800, 10_000)]);
    const r = turns.report({ sinceMs: NOW - 86_400_000, untilMs: NOW }, 200);
    expect(r.groups).toEqual([
      expect.objectContaining({
        agent: AGENT,
        model: 'claude-opus-5-5',
        provider: 'hetzner',
        location: 'nbg1',
        turns: 1,
        measured: 1,
        outputTokens: 800,
        tps: { p10: 80, p50: 80, p90: 80 },
      }),
    ]);
    expect((await repo.getSession(`${AGENT}:${SID}`, ALL_ORGANIZATIONS))?.outputTokens).toBe(800);
  });

  it('counts API errors by category with the placement, and skips rows past retention', async () => {
    const { turns, ship } = await setup(hetzner);
    const ts = new Date(t0).toISOString();
    await ship([
      { kind: 'api-error', category: 'overloaded', fatal: false, status: 529, ts },
      { kind: 'api-error', category: 'plan-limit', fatal: true, ts },
      turn(500, 5_000, {
        turnId: 'old',
        startMs: NOW - 8 * 86_400_000,
        endMs: NOW - 8 * 86_400_000 + 5_000,
      }),
    ]);
    const g = turns.report({ sinceMs: NOW - 30 * 86_400_000, untilMs: NOW }, 200).groups;
    expect(g).toHaveLength(1);
    expect(g[0]).toMatchObject({
      provider: 'hetzner',
      turns: 0,
      errors: { overloaded: 1, 'plan-limit': 1 },
      fatalErrors: 1,
    });
  });

  it('clears a file’s rows on a reset and stamps a late placement onto rows written before', async () => {
    let place: BoxPlacement | null = null;
    const { svc, turns, ship } = await setup(async () => place);
    await ship([turn(400, 4_000)]);
    let g = turns.report({ sinceMs: NOW - 86_400_000, untilMs: NOW }, 0).groups;
    expect(g[0]).toMatchObject({ provider: 'cloud', location: null });
    place = { provider: 'daytona', location: 'eu' };
    expect(await svc.backfillPlacement()).toBe(1);
    g = turns.report({ sinceMs: NOW - 86_400_000, untilMs: NOW }, 0).groups;
    expect(g[0]).toMatchObject({ provider: 'daytona', location: 'eu' });
    await ship([turn(100, 1_000, { turnId: 'other' })], true);
    g = turns.report({ sinceMs: NOW - 86_400_000, untilMs: NOW }, 0).groups;
    expect(g[0]).toMatchObject({ turns: 1, outputTokens: 100 });
  });

  it('gives an error logged before any model line the turn model once it is known', async () => {
    const { turns, ship } = await setup(hetzner);
    const ts = new Date(t0).toISOString();
    await ship([{ kind: 'api-error', category: 'connection', fatal: false, ts }]);
    await ship([turn(400, 4_000)]);
    await ship([{ kind: 'api-error', category: 'timeout', fatal: false, ts }]);
    const g = turns.report({ sinceMs: NOW - 86_400_000, untilMs: NOW }, 0).groups;
    expect(g).toHaveLength(1);
    expect(g[0]).toMatchObject({
      model: 'claude-opus-5-5',
      errors: { connection: 1, timeout: 1 },
    });
  });

  it('counts turns per model in SQL and reads only one model’s rows', async () => {
    const { turns, ship } = await setup(hetzner);
    const ts = new Date(t0).toISOString();
    await ship([
      turn(400, 4_000),
      turn(300, 3_000, { turnId: 'b', model: 'gpt-6-astra' }),
      turn(300, 3_000, { turnId: 'c', model: 'gpt-6-astra' }),
      {
        kind: 'api-error',
        category: 'overloaded',
        fatal: false,
        ts,
        model: 'claude-opus-5-5',
      },
    ]);
    const f = { sinceMs: NOW - 86_400_000, untilMs: NOW };
    expect(turns.models(f)).toEqual([
      { model: 'gpt-6-astra', turns: 2 },
      { model: 'claude-opus-5-5', turns: 1 },
    ]);
    // A model with only an API error in the window is listed with 0 turns.
    await ship([
      { kind: 'api-error', category: 'overloaded', fatal: true, ts, model: 'claude-haiku-5-5' },
    ]);
    expect(turns.models(f).at(-1)).toEqual({ model: 'claude-haiku-5-5', turns: 0 });
    const one = turns.rows({ ...f, model: 'gpt-6-astra' });
    expect(one.turns.map((t) => t.model)).toEqual(['gpt-6-astra', 'gpt-6-astra']);
    expect(one.errors).toHaveLength(0);
    expect(turns.rows({ ...f, model: 'claude-opus-5-5' }).errors).toHaveLength(1);
  });

  it('adds the box turns and the agent split to the box route data', async () => {
    const { turns, ship } = await setup(hetzner);
    await ship([turn(600, 30_000, { startMs: t0 + 15_000, endMs: t0 + 45_000 })]);
    const box = turns.boxThroughput('box1', NOW - 86_400_000, NOW, 200);
    expect(box.turns).toEqual([
      expect.objectContaining({ outputTokens: 600, durationMs: 30_000, tps: 20 }),
    ]);
    const bucket = { minute: new Date(t0).toISOString(), agent: { working: 2, idle: 2 } };
    const [b] = turns.withShares('box1', [bucket as unknown as PerfBucketView]);
    expect(b?.agentShare).toEqual({ working: 0.5, model: 0.5, tools: 0, idle: 0.5 });
  });
});

describe('perf turns aggregation', () => {
  const row = (out: number, ms: number, extra: Partial<PerfTurnRow> = {}): PerfTurnRow => ({
    boxId: 'b',
    agent: 'claude',
    model: 'm',
    provider: 'docker',
    size: null,
    location: 'local',
    outputTokens: out,
    startMs: 0,
    endMs: ms,
    ttftMs: null,
    ...extra,
  });

  it('leaves short turns out of the percentiles but counts them', () => {
    const g = aggregateTurns(
      [row(1000, 10_000), row(2000, 10_000), row(3000, 10_000), row(50, 100, { ttftMs: 900 })],
      [],
      200,
    );
    expect(g[0]).toMatchObject({
      turns: 4,
      measured: 3,
      tps: { p10: 120, p50: 200, p90: 280 },
      ttftMs: { p50: 900, n: 1 },
    });
  });

  it('merges spans and splits a minute into model, tools and idle', () => {
    expect(
      mergeSpans([
        [5, 10],
        [0, 6],
        [20, 30],
      ]),
    ).toEqual([
      [0, 10],
      [20, 30],
    ]);
    const minute = (iso: string, working: number) =>
      ({ minute: iso, agent: { working, idle: 4 - working } }) as unknown as PerfBucketView;
    const m0 = Date.parse('2026-11-29T10:00:00.000Z');
    const out = withAgentShare(
      [minute('2026-11-29T10:00:00.000Z', 4), minute('2026-11-29T10:01:00.000Z', 0)],
      [[m0 + 30_000, m0 + 75_000]],
    );
    expect(out.map((b) => b.agentShare)).toEqual([
      { working: 1, model: 0.5, tools: 0.5, idle: 0 },
      // The sampler missed the turn: working is at least the model share.
      { working: 0.25, model: 0.25, tools: 0, idle: 0.75 },
    ]);
  });

  it('resolves placement from a box record or the ledger', async () => {
    expect(placementOfBox({ provider: undefined })).toEqual({
      provider: 'docker',
      location: 'local',
    });
    expect(
      placementOfBox({
        provider: 'hetzner',
        cloud: { size: 'cx23', location: 'nbg1', landedLocation: 'fsn1' },
      }),
    ).toEqual({ provider: 'hetzner', size: 'cx23', location: 'fsn1' });
    const ledger = {
      list: async () => [
        { id: '1', type: 'box.created', at: '', provider: 'e2b', source: 'live' },
        { id: '2', type: 'box.ready', at: '', provider: 'e2b', location: 'us', source: 'live' },
      ],
    } as never;
    expect(await placementFromLedger(ledger, 'gone')).toEqual({ provider: 'e2b', location: 'us' });
  });
});
