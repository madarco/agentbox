import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ActivityEvent } from '@agentbox/relay';
import type { BoxResources } from '@agentbox/core';
import { createPerfService, foldSample, minuteOf } from '../app/(benchmarks)/lib/perf';
import { rankingGroups } from '../app/(benchmarks)/lib/perf-report';
import { openSqlitePerfRepo } from '../lib/perf-sqlite';

// The share route writes the hub machine's global config: record what it was handed.
const { writes } = vi.hoisted(() => ({ writes: [] as unknown[][] }));
vi.mock('@agentbox/config', async (orig) => ({
  ...(await orig<typeof import('@agentbox/config')>()),
  setConfigValue: (...args: unknown[]) => {
    writes.push(args);
    return Promise.resolve({});
  },
}));
const ranking = await import('../app/(benchmarks)/api/v1/perf/ranking/route');
const share = await import('../app/(benchmarks)/api/v1/perf/share/route');

const T0 = Date.parse('2026-11-28T10:00:00Z');

const ready = (over: Partial<ActivityEvent>): ActivityEvent =>
  ({ ts: new Date(T0).toISOString(), type: 'box.ready', ...over }) as ActivityEvent;

describe('rankingGroups', () => {
  it('groups boots and machines by provider, size and landed location', () => {
    const groups = rankingGroups(
      [
        ready({ provider: 'hetzner', size: 'cx23', location: 'nbg1', durationMs: 40_000 }),
        // A browser re-login is a person's wait, not boot time.
        ready({
          provider: 'hetzner',
          size: 'cx23',
          location: 'fsn1',
          landedLocation: 'nbg1',
          durationMs: 50_000,
          steps: [{ step: 'agent-relogin', ms: 20_000, ok: true }],
        }),
        ready({ provider: 'docker', location: 'local' }),
        { ...ready({ provider: 'docker' }), type: 'box.failed' },
      ],
      [
        {
          boxId: 'a',
          place: { provider: 'hetzner', size: 'cx23', location: 'nbg1' },
          score: 900,
          io: { w: 400, r: 600 },
        },
        { boxId: 'b', place: { provider: 'docker', location: 'local' }, score: 1400, io: null },
        { boxId: 'gone', place: null, score: 1, io: null },
      ],
    );
    expect(groups).toEqual([
      {
        provider: 'hetzner',
        size: 'cx23',
        location: 'nbg1',
        boots: [40_000, 30_000],
        boxes: 1,
        scores: [900],
        ioW: [400],
        ioR: [600],
      },
      {
        provider: 'docker',
        size: null,
        location: 'local',
        boots: [],
        boxes: 1,
        scores: [1400],
        ioW: [],
        ioR: [],
      },
    ]);
  });
});

describe('rankingGroups providers', () => {
  it('names ledger providers as box placements do', () => {
    const groups = rankingGroups(
      [ready({ provider: 'docker:devbox', durationMs: 7000 }), ready({ durationMs: 3000 })],
      [],
    );
    expect(groups.map((g) => [g.provider, g.boots])).toEqual([
      ['remote-docker', [7000]],
      ['docker', [3000]],
    ]);
  });
});

describe('perf service machines', () => {
  it("returns each box's median score and latest probe up to the window's end, with its place", async () => {
    const repo = await openSqlitePerfRepo(':memory:');
    const perf = createPerfService({
      repo,
      retentionDays: 7,
      now: () => T0 + 3_600_000,
      placeOf: (id) => Promise.resolve(id === 'a' ? { provider: 'e2b', size: '2-4' } : null),
    });
    const data = foldSample(null, {
      v: 1,
      t: T0,
      dt: 15_000,
      cpus: 2,
      cpuSrc: 'nproc',
      busy: 1,
      steal: 0,
      iow: 0,
      cpuMs: 10,
      load: [0, 0, 0],
      st: { tasks: 'idle', agent: 'none' },
      costUs: 1,
    } as BoxResources);
    repo.putBucket({ boxId: 'a', minute: minuteOf(T0), data });
    repo.putBucket({ boxId: 'b', minute: minuteOf(T0), data });
    repo.putBucket({ boxId: 'quiet', minute: minuteOf(T0), data });
    for (const [at, score] of [
      // Measured once per boot: a score from before the window still counts.
      [T0 - 86_400_000, 900],
      [T0, 1000],
      [T0 + 1, 1200],
      // After the window: not this window's.
      [T0 + 7_200_000, 50],
    ] as const) {
      repo.putScore({ boxId: 'a', at, score, ms: 1 });
    }
    repo.putIo({ boxId: 'a', at: T0, w: 300 });
    repo.putIo({ boxId: 'a', at: T0 + 5, w: 500, r: 700 });
    repo.putScore({ boxId: 'b', at: T0, score: 800, ms: 1 });
    const out = await perf.machines(T0 - 60_000, T0 + 3_600_000);
    expect(out.sort((x, y) => x.boxId.localeCompare(y.boxId))).toEqual([
      { boxId: 'a', place: { provider: 'e2b', size: '2-4' }, score: 1000, io: { w: 500, r: 700 } },
      { boxId: 'b', place: null, score: 800, io: null },
    ]);
  });
});

describe('GET /api/v1/perf/ranking', () => {
  afterEach(() => {
    globalThis.__AGENTBOX_HUB_ACTIVITY = undefined;
    globalThis.__AGENTBOX_HUB_PERF = undefined;
  });

  it('answers 503 with neither store', async () => {
    const res = await ranking.GET(new Request('http://hub/api/v1/perf/ranking'));
    expect(res.status).toBe(503);
  });

  it('ranks the ledger boots and the boxes, with no samples for a missing store', async () => {
    const asked: unknown[] = [];
    globalThis.__AGENTBOX_HUB_ACTIVITY = {
      list: (q: unknown) => {
        asked.push(q);
        return Promise.resolve([
          ready({ provider: 'vercel', size: '2', location: 'iad1', durationMs: 9000 }),
          ready({ provider: 'docker', location: 'local', durationMs: 4000 }),
        ]);
      },
    } as never;
    const res = await ranking.GET(new Request('http://hub/api/v1/perf/ranking?since=30d'));
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      minSpread: number;
      sources: unknown;
      rankings: Record<string, { bars: Array<{ provider: string; value: number }> }>;
    };
    expect(body.minSpread).toBe(5);
    expect(body.sources).toEqual({ ledger: true, perf: false });
    expect(body.rankings.boot!.bars.map((b) => [b.provider, b.value])).toEqual([
      ['docker', 4000],
      ['vercel', 9000],
    ]);
    expect(body.rankings.cpu!.bars).toEqual([]);
    expect(body.rankings.cost!.bars.map((b) => b.provider)).toEqual(['vercel']);
    expect(asked[0]).toMatchObject({ types: ['box.ready'] });
  });

  it('refuses a bad window', async () => {
    globalThis.__AGENTBOX_HUB_PERF = { machines: () => Promise.resolve([]) } as never;
    const res = await ranking.GET(new Request('http://hub/api/v1/perf/ranking?since=soon'));
    expect(res.status).toBe(400);
  });
});

describe('PUT /api/v1/perf/share', () => {
  const put = (body: unknown) =>
    share.PUT(
      new Request('http://hub/api/v1/perf/share', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: typeof body === 'string' ? body : JSON.stringify(body),
      }),
    );

  it("writes bench.share to the hub machine's global config", async () => {
    writes.length = 0;
    const res = await put({ share: 'on' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ share: 'on' });
    expect(writes).toEqual([['global', 'bench.share', 'on', expect.any(String)]]);
    expect((await put({ share: 'off' })).status).toBe(200);
    expect(writes[1]![2]).toBe('off');
  });

  it('refuses anything but on or off, and writes nothing', async () => {
    writes.length = 0;
    expect((await put({ share: true })).status).toBe(400);
    expect((await put({})).status).toBe(400);
    expect((await put('not json')).status).toBe(400);
    expect(writes).toEqual([]);
  });
});
