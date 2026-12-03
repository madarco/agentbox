import { describe, expect, it } from 'vitest';
import { BENCH_LAB_RUN_RE, parseBenchLabBody } from '@agentbox/usage-view';
import type { ActivityEvent } from '@agentbox/relay';
import type { LabCellRow, LabRunRow } from '../app/(benchmarks)/lib/bench-lab';
import {
  buildLabSubmission,
  createLabSender,
  runRefs,
  type LabSendDeps,
  type LabSendRow,
} from '../app/(benchmarks)/lib/bench-lab-send';
import type { BenchSource } from '../app/(benchmarks)/lib/bench-share';
import { openSqliteLabRepo } from '../lib/bench-lab-sqlite';

const T0 = Date.parse('2026-11-29T15:00:00Z');
const TOKEN = 'lab-token-0123456789abcdef';

const run: LabRunRow = {
  id: '0e9c7e3a0f70',
  trigger: 'manual',
  matrix: 'docker,hetzner:cx23',
  skipped: [],
  state: 'done',
  createdAt: T0,
  finishedAt: T0 + 5 * 60_000,
};

const cells: LabCellRow[] = [
  {
    runId: run.id,
    n: 1,
    provider: 'docker',
    boxName: 'bl-0e9c7e3a-01',
    state: 'done',
    jobId: 'job-a',
    boxId: 'box-a',
  },
  {
    runId: run.id,
    n: 2,
    provider: 'hetzner',
    size: 'cx23',
    boxName: 'bl-0e9c7e3a-02',
    state: 'failed',
    jobId: 'job-b',
  },
];

const ledger: ActivityEvent[] = [
  {
    id: '1',
    type: 'box.ready',
    source: 'live',
    at: new Date(T0 + 60_000).toISOString(),
    boxId: 'box-a',
    jobId: 'job-a',
    provider: 'docker',
    location: 'local',
    agent: 'claude',
    steps: [
      { step: 'image', ms: 1000, ok: true },
      { step: 'provision', ms: 26_000, ok: true },
    ],
  },
  {
    id: '2',
    type: 'box.failed',
    source: 'live',
    at: new Date(T0 + 70_000).toISOString(),
    jobId: 'job-b',
    provider: 'hetzner',
    size: 'cx23',
    location: 'nbg1',
    agent: 'claude',
    errorCategory: 'capacity',
    steps: [{ step: 'provision', ms: 900, ok: false }],
  },
  // A user's box in the same window: never in the lab body.
  {
    id: '3',
    type: 'box.ready',
    source: 'live',
    at: new Date(T0 + 80_000).toISOString(),
    boxId: 'user-box',
    provider: 'vercel',
    size: '2',
    location: 'iad1',
    agent: 'codex',
    steps: [{ step: 'provision', ms: 5000, ok: true }],
  },
];

const agg = (v: number) => ({ min: v / 4, sum: v, max: v / 4 });

const source: BenchSource = {
  turns: () => [
    {
      boxId: 'box-a',
      agent: 'claude',
      model: 'claude-opus-5-5',
      provider: 'docker',
      size: null,
      location: 'local',
      outputTokens: 817,
      startMs: T0 + 90_000,
      endMs: T0 + 99_391,
      ttftMs: null,
    },
    {
      boxId: 'user-box',
      agent: 'codex',
      model: 'gpt-6',
      provider: 'vercel',
      size: '2',
      location: 'iad1',
      outputTokens: 900,
      startMs: T0 + 90_000,
      endMs: T0 + 95_000,
      ttftMs: null,
    },
  ],
  errors: () => [],
  buckets: () =>
    ['box-a', 'user-box'].map((boxId) => ({
      boxId,
      minute: T0 + 120_000,
      data: {
        n: 4,
        dtMs: 60_000,
        cpus: 2,
        cpuSrc: 'nproc' as const,
        busy: agg(40),
        steal: agg(0),
        iow: agg(0.4),
        cpuMs: 1200,
        load1: agg(0.4),
        tasks: { idle: 4 },
        agent: { idle: 4 },
        costUs: agg(1600),
      },
    })),
  scores: () =>
    new Map([
      ['box-a', [299]],
      ['user-box', [500]],
    ]),
  io: () => new Map([['box-a', [{ at: T0 + 200_000, w: 277.2, r: 659.1 }]]]),
};

function deps(over: Partial<LabSendDeps> & { repo: LabSendDeps['repo'] }): LabSendDeps {
  return {
    source: async () => source,
    ledger: () => ({ list: async () => ledger }),
    placeOf: async (id) =>
      id === 'box-a' ? { provider: 'docker', location: 'local', agent: 'claude' } : null,
    enabled: () => true,
    endpoint: async () => 'http://localhost:3000/api/bench/lab',
    token: () => TOKEN,
    now: () => T0 + 10 * 60_000,
    ...over,
  };
}

type Call = { url: string; auth: string | null; body: string };

function fakeSite(
  answers: Array<{ status: number; body?: unknown; headers?: Record<string, string> }>,
) {
  const calls: Call[] = [];
  const f = (async (url: URL | string, init: RequestInit) => {
    calls.push({
      url: String(url),
      auth: new Headers(init.headers).get('authorization'),
      body: String(init.body),
    });
    const a = answers.shift() ?? { status: 200, body: { stored: 'x', replaced: false } };
    return new Response(JSON.stringify(a.body ?? {}), { status: a.status, headers: a.headers });
  }) as unknown as typeof fetch;
  return { calls, fetch: f };
}

describe('the lab submission', () => {
  it("holds only the run's boxes and passes the site's own parser", async () => {
    const sub = (await buildLabSubmission(run, cells, deps({ repo: null as never })))!;
    expect(sub.run).toEqual({ id: run.id, day: '2026-11-29' });
    expect(BENCH_LAB_RUN_RE.test(sub.run.id)).toBe(true);
    // The contract: what the site parses is what we built.
    expect(parseBenchLabBody(JSON.stringify(sub))).toEqual(sub);
    const providers = new Set([
      ...sub.day.boot.map((r) => r.provider),
      ...sub.day.turns.map((r) => r.provider),
      ...sub.day.machines.map((r) => r.provider),
    ]);
    expect(providers).toEqual(new Set(['docker', 'hetzner']));
    const hz = sub.day.boot.find((r) => r.provider === 'hetzner')!;
    expect(hz).toMatchObject({
      ok: 0,
      failed: 1,
      failedBy: { capacity: 1 },
      failedAt: { provision: 1 },
    });
    expect(sub.day.turns).toHaveLength(1);
    expect(sub.day.turns[0]).toMatchObject({ model: 'claude-opus-5-5', turns: 1, measured: 1 });
    expect(sub.day.machines).toHaveLength(1);
    expect(sub.day.machines[0]).toMatchObject({ provider: 'docker', boxes: 1 });
    expect(sub.day.resources).toHaveLength(1);
    // No box, job or run-box name anywhere in the body.
    const text = JSON.stringify(sub);
    for (const s of ['box-a', 'job-a', 'bl-0e9c7e3a', 'user-box']) expect(text).not.toContain(s);
  });

  it("docker rows carry the hub's machine label as their size, no other provider's do", async () => {
    const sub = (await buildLabSubmission(
      run,
      cells,
      deps({
        repo: null as never,
        dockerMachine: async () => ({
          label: 'apple-m3-8c-8g',
          runtime: 'docker-desktop',
          host: 'local',
        }),
      }),
    ))!;
    const docker = [
      ...sub.day.boot,
      ...sub.day.turns,
      ...sub.day.machines,
      ...sub.day.resources,
    ].filter((r) => r.provider === 'docker');
    expect(docker.length).toBeGreaterThan(0);
    expect(new Set(docker.map((r) => r.size))).toEqual(new Set(['apple-m3-8c-8g']));
    expect(docker.every((r) => r.runtime === 'docker-desktop' && r.host === 'local')).toBe(true);
    const hz = sub.day.boot.find((r) => r.provider === 'hetzner')!;
    expect(hz.size).toBe('cx23');
    expect(hz).not.toHaveProperty('runtime');
    expect(parseBenchLabBody(JSON.stringify(sub))).toEqual(sub);
  });

  it("docker rows use the engine the docker cell recorded, not the hub's current one", async () => {
    const measured = cells.map((c) =>
      c.provider === 'docker'
        ? {
            ...c,
            result: {
              create: { ok: true },
              size: 'apple-m3-8c-8g',
              runtime: 'docker-desktop' as const,
              host: 'local' as const,
              apiErrors: {},
              timedOut: [],
            },
          }
        : c,
    );
    const sub = (await buildLabSubmission(
      run,
      measured,
      deps({
        repo: null as never,
        dockerMachine: async () => ({
          label: 'apple-m3-8c-16g',
          runtime: 'orbstack',
          host: 'local',
        }),
      }),
    ))!;
    const docker = sub.day.boot.find((r) => r.provider === 'docker')!;
    expect(docker).toMatchObject({ size: 'apple-m3-8c-8g', runtime: 'docker-desktop' });
  });

  it('runRefs names every box, job and box name of the run', () => {
    expect(runRefs(cells)).toEqual({
      boxIds: new Set(['box-a']),
      jobIds: new Set(['job-a', 'job-b']),
      names: new Set(['bl-0e9c7e3a-01', 'bl-0e9c7e3a-02']),
    });
  });
});

describe('the lab sender', () => {
  async function setup(
    over: Partial<LabSendDeps> = {},
    answers: Parameters<typeof fakeSite>[0] = [],
  ) {
    const repo = await openSqliteLabRepo(':memory:');
    const site = fakeSite(answers);
    const lines: string[] = [];
    let now = T0 + 10 * 60_000;
    const sender = createLabSender(
      deps({ repo, fetch: site.fetch, log: (l) => lines.push(l), now: () => now, ...over }),
    );
    return { repo, site, lines, sender, advance: (ms: number) => (now += ms) };
  }

  it('posts the body with the bearer once the run ends, and never leaks the token', async () => {
    const h = await setup({}, [{ status: 200, body: { stored: run.id, replaced: false } }]);
    await h.sender.runFinished(run, cells);
    expect(h.site.calls).toHaveLength(1);
    expect(h.site.calls[0]!.url).toBe('http://localhost:3000/api/bench/lab');
    expect(h.site.calls[0]!.auth).toBe(`Bearer ${TOKEN}`);
    expect(parseBenchLabBody(h.site.calls[0]!.body).run.id).toBe(run.id);
    const v = h.sender.view(run.id);
    expect(v).toMatchObject({ state: 'sent', attempts: 1 });
    // Not in the store, the logs, the view or the body.
    const stored = JSON.stringify(h.repo.getSend(run.id));
    for (const where of [stored, h.lines.join('\n'), JSON.stringify(v), h.site.calls[0]!.body]) {
      expect(where).not.toContain(TOKEN);
    }
    // Built once: a second end is a no-op.
    await h.sender.runFinished(run, cells);
    expect(h.site.calls).toHaveLength(1);
  });

  it('keeps a run pending without a token, and sends it once one is set', async () => {
    let token: string | undefined;
    const written: Array<string | null> = [];
    const h = await setup({
      token: () => token,
      writeToken: (t) => {
        written.push(t);
        token = t ?? undefined;
      },
    });
    await h.sender.runFinished(run, cells);
    expect(h.site.calls).toHaveLength(0);
    expect(h.sender.view(run.id)).toMatchObject({ state: 'pending', attempts: 0 });
    expect(h.sender.view(run.id).lastError).toMatch(/no lab token/);
    expect(() => h.sender.setToken('short')).toThrow(/16 to 512/);
    expect(() => h.sender.setToken(`${TOKEN}\nEVIL=1`)).toThrow(/16 to 512/);
    h.sender.setToken(TOKEN);
    expect(written).toEqual([TOKEN]);
    await h.sender.tick();
    expect(h.sender.view(run.id).state).toBe('sent');
  });

  it('retries a 401, a 503 and a network error hourly; waits out a 429', async () => {
    const h = await setup({}, [
      { status: 401, body: { error: 'unauthorized' } },
      { status: 503, body: { error: 'lab submissions are not configured' } },
      {
        status: 429,
        body: { error: 'too many lab posts, try later' },
        headers: { 'retry-after': '120' },
      },
    ]);
    await h.sender.runFinished(run, cells);
    expect(h.sender.view(run.id).lastError).toMatch(/did not accept the lab token \(401\)/);
    await h.sender.tick();
    expect(h.site.calls).toHaveLength(1); // not due yet
    h.advance(61 * 60_000);
    await h.sender.tick();
    expect(h.sender.view(run.id).lastError).toMatch(/503/);
    h.advance(61 * 60_000);
    await h.sender.tick();
    expect(h.sender.view(run.id).lastError).toMatch(/rate limiting/);
    h.advance(60_000);
    await h.sender.tick();
    expect(h.site.calls).toHaveLength(3); // 120 s not over
    h.advance(61_000);
    await h.sender.tick();
    expect(h.sender.view(run.id)).toMatchObject({ state: 'sent', attempts: 4 });
  });

  it('a 400 is refused and not retried; send now posts it again', async () => {
    const h = await setup({}, [
      { status: 400, body: { error: 'not a valid lab submission' } },
      { status: 200, body: { stored: run.id, replaced: true } },
    ]);
    await h.sender.runFinished(run, cells);
    expect(h.sender.view(run.id)).toMatchObject({ state: 'refused' });
    expect(h.sender.view(run.id).lastError).toMatch(
      /refused the run \(400\): not a valid lab submission/,
    );
    h.advance(2 * 60 * 60_000);
    await h.sender.tick();
    expect(h.site.calls).toHaveLength(1);
    const v = await h.sender.sendNow(run.id);
    expect(v).toMatchObject({ state: 'sent', replaced: true });
  });

  it('a network failure is a retry, with the site named and no token', async () => {
    const lines: string[] = [];
    const h = await setup({
      fetch: (async () => {
        throw new Error('connect ECONNREFUSED 127.0.0.1:3000');
      }) as unknown as typeof fetch,
      log: (l) => lines.push(l),
    });
    await h.sender.runFinished(run, cells);
    const v = h.sender.view(run.id);
    expect(v.state).toBe('pending');
    expect(v.lastError).toMatch(/localhost:3000 could not be reached/);
    expect(JSON.stringify(v) + lines.join('')).not.toContain(TOKEN);
  });

  it('sends nothing while the lab is off, and nothing older than the site takes', async () => {
    let on = false;
    const h = await setup({ enabled: () => on });
    await h.sender.runFinished(run, cells);
    expect(h.sender.view(run.id).state).toBe('not-built');
    on = true;
    await h.sender.runFinished(run, cells);
    expect(h.sender.view(run.id).state).toBe('sent');
    const old: LabSendRow = {
      runId: 'oldrun000001',
      day: '2026-10-01',
      state: 'pending',
      attempts: 0,
      body: '{}',
    };
    h.repo.putSend(old);
    await h.sender.tick();
    expect(h.sender.view('oldrun000001').state).toBe('expired');
  });

  it('a run whose boxes left nothing is empty; a store not open is retried, not empty', async () => {
    const h = await setup({
      source: async () => ({
        turns: () => [],
        errors: () => [],
        buckets: () => [],
        scores: () => new Map(),
        io: () => new Map(),
      }),
      ledger: () => ({ list: async () => [] }),
      placeOf: async () => null,
    });
    await h.sender.runFinished(run, cells);
    expect(h.sender.view(run.id).state).toBe('empty');
    const g = await setup({ source: async () => null });
    await g.sender.runFinished(run, cells);
    expect(g.sender.view(run.id).state).toBe('not-built');
    expect(g.lines.join('\n')).toMatch(/could not be built/);
  });

  it('an endpoint that is not https is refused before any post', async () => {
    const g = await setup({ endpoint: async () => 'http://agent-box.sh/api/bench/lab' });
    await g.sender.runFinished(run, cells);
    expect(g.site.calls).toHaveLength(0);
    expect(g.sender.view(run.id).lastError).toMatch(/must be https/);
  });

  it('builds only once the run has been over a few minutes', async () => {
    const later: Array<() => void> = [];
    const h = await setup(
      { now: () => run.finishedAt! + 30_000, schedule: (fn) => later.push(fn) },
      [{ status: 200, body: { stored: run.id, replaced: false } }],
    );
    await h.sender.runFinished(run, cells);
    expect(h.sender.view(run.id).state).toBe('not-built');
    expect(later).toHaveLength(1);
    later[0]!();
    await new Promise((r) => setTimeout(r, 20));
    expect(h.sender.view(run.id).state).toBe('sent');
  });

  it('a manual retry that fails leaves a sent run sent; an expired run is not posted', async () => {
    const h = await setup({}, [
      { status: 200, body: { stored: run.id, replaced: false } },
      { status: 503, body: { error: 'lab submissions are not configured' } },
    ]);
    await h.sender.runFinished(run, cells);
    const v = await h.sender.sendNow(run.id);
    expect(v.state).toBe('sent');
    expect(v.sentAt).toBeDefined();
    expect(v.lastError).toMatch(/503/);
    // Not picked up by the hourly retry.
    h.advance(2 * 60 * 60_000);
    await h.sender.tick();
    expect(h.site.calls).toHaveLength(2);
    h.repo.putSend({
      runId: 'oldrun000002',
      day: '2026-09-01',
      state: 'expired',
      attempts: 1,
      body: '{}',
    });
    await h.sender.sendNow('oldrun000002');
    expect(h.site.calls).toHaveLength(2);
  });

  it('the tick builds a run the hub stopped before building, if its data is still kept', async () => {
    const recent = { ...run, id: 'recentrun001' };
    const stale = { ...run, id: 'staleerun001', finishedAt: T0 - 8 * 86_400_000 };
    const h = await setup({
      unbuilt: () => [
        { run: recent, cells },
        { run: stale, cells },
      ],
    });
    await h.sender.tick();
    expect(h.sender.view('recentrun001').state).toBe('sent');
    expect(h.sender.view('staleerun001').state).toBe('not-built');
  });
});
