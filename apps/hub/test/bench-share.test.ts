import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { API_ERROR_CATEGORIES, LIFECYCLE_ERROR_CATEGORIES, LIFECYCLE_STEPS } from '@agentbox/core';
import type { ActivityEvent } from '@agentbox/relay';
import {
  BENCH_API_ERRORS,
  BENCH_LIFECYCLE_ERRORS,
  BENCH_STEPS,
  BenchSubmission,
  histCount,
} from '@agentbox/usage-view';
import {
  benchDays,
  benchModel,
  benchProvider,
  buildBenchDay,
  createBenchShareService,
  type LabRefs,
  type BenchShareDeps,
  fileBenchShareStore,
  fitDay,
  minuteState,
  parseBenchEndpoint,
  type BenchBucketInput,
  type BenchInputs,
  type BenchShareConfig,
  type BenchSource,
} from '../app/(benchmarks)/lib/bench-share';
import type { PerfBucketData } from '../app/(benchmarks)/lib/perf';
import type { MachineInfo } from '../app/(benchmarks)/lib/docker-machine';

const DAY = '2026-11-27';
const T0 = Date.parse(`${DAY}T10:00:00Z`);
const NOW = Date.parse('2026-11-29T12:00:00Z');

const ledgerRow = (over: Partial<ActivityEvent>): ActivityEvent => ({
  id: Math.random().toString(36),
  type: 'box.ready',
  at: new Date(T0).toISOString(),
  boxId: 'box-secret-id-1',
  boxName: 'acme-payroll-box',
  provider: 'hetzner',
  agent: 'claude',
  repoUrl: 'git@github.com:acme/payroll.git',
  projectKey: 'github.com/acme/payroll',
  branch: 'feat/secret-thing',
  size: 'cx23',
  location: 'nbg1',
  durationMs: 90_000,
  steps: [
    { step: 'image', ms: 1000, ok: true },
    { step: 'provision', ms: 40_000, ok: true },
    { step: 'agent-relogin', ms: 120_000, ok: true },
    { step: 'agent-start', ms: 5000, ok: true },
  ],
  source: 'live',
  ...over,
});

const bucket = (boxId: string, over: Partial<PerfBucketData> = {}): BenchBucketInput => ({
  boxId,
  minute: T0,
  data: {
    n: 4,
    dtMs: 60_000,
    cpus: 2,
    cpuSrc: 'quota',
    busy: { min: 1, sum: 20, max: 8 },
    steal: { min: 0, sum: 4, max: 2 },
    iow: { min: 0, sum: 0, max: 0 },
    cpuMs: 1000,
    periods: 400,
    periodsN: 4,
    thr: 40,
    psi: { cpu: { some: { min: 0, sum: 8, max: 4 }, full: { min: 0, sum: 0, max: 0 } } },
    load1: { min: 0, sum: 1, max: 1 },
    tasks: { idle: 4 },
    agent: { working: 2, idle: 2 },
    costUs: { min: 1, sum: 4, max: 1 },
    ...over,
  },
});

const inputs = (over: Partial<BenchInputs> = {}): BenchInputs => ({
  ledger: [
    ledgerRow({}),
    ledgerRow({ boxId: 'box-2' }),
    ledgerRow({
      type: 'box.failed',
      boxId: 'box-3',
      errorCategory: 'capacity',
      steps: [
        { step: 'image', ms: 900, ok: true },
        { step: 'provision', ms: 3000, ok: false },
      ],
    }),
    ledgerRow({ source: 'backfill', boxId: 'box-4' }),
  ],
  turns: [
    {
      boxId: 'box-secret-id-1',
      agent: 'claude',
      model: 'claude-opus-5-5',
      provider: 'hetzner',
      size: 'cx23',
      location: 'nbg1',
      outputTokens: 1000,
      startMs: T0,
      endMs: T0 + 10_000,
      ttftMs: null,
    },
    {
      boxId: 'box-secret-id-1',
      agent: 'claude',
      model: 'claude-opus-5-5',
      provider: 'hetzner',
      size: 'cx23',
      location: 'nbg1',
      outputTokens: 50,
      startMs: T0,
      endMs: T0 + 1000,
      ttftMs: null,
    },
  ],
  errors: [
    {
      boxId: 'box-secret-id-1',
      agent: 'claude',
      model: 'claude-opus-5-5',
      provider: 'hetzner',
      size: 'cx23',
      location: 'nbg1',
      category: 'overloaded',
      fatal: false,
      count: 2,
    },
  ],
  buckets: [bucket('box-secret-id-1'), bucket('box-gone')],
  scores: new Map([['box-secret-id-1', [250, 260, 900]]]),
  io: new Map([
    [
      'box-secret-id-1',
      [
        { at: 1, w: 50, r: 80 },
        { at: 2, w: 420, r: 910 },
      ],
    ],
  ]),
  places: new Map([
    ['box-secret-id-1', { provider: 'hetzner', size: 'CX23', location: 'nbg1', agent: 'claude' }],
    ['box-gone', null],
  ]),
  ...over,
});

describe('the schema copies of the core vocabularies', () => {
  it('match @agentbox/core', () => {
    const createSteps = LIFECYCLE_STEPS.filter(
      (s) => !['start', 'stop', 'pause', 'resume', 'checkpoint', 'push'].includes(s),
    );
    expect([...BENCH_STEPS]).toEqual([...createSteps]);
    expect([...BENCH_LIFECYCLE_ERRORS]).toEqual([...LIFECYCLE_ERROR_CATEGORIES]);
    expect([...BENCH_API_ERRORS]).toEqual([...API_ERROR_CATEGORIES]);
  });
});

describe('buildBenchDay', () => {
  const d = buildBenchDay(DAY, inputs());

  it('builds a valid day', () => {
    expect(() =>
      BenchSubmission.parse({ v: 1, submitter: 'A'.repeat(22), days: [d] }),
    ).not.toThrow();
  });

  it('carries no box, project, repo, branch or account identifier', () => {
    const text = JSON.stringify(d);
    for (const s of ['box-secret-id-1', 'box-2', 'acme', 'payroll', 'secret-thing', 'github']) {
      expect(text).not.toContain(s);
    }
  });

  it('times successful creates without a re-login, and counts failures by category and step', () => {
    expect(d.boot).toHaveLength(2); // two work buckets: box 1 has a score, the rest do not
    const all = d.boot.reduce((a, r) => ({ ok: a.ok + r.ok, failed: a.failed + r.failed }), {
      ok: 0,
      failed: 0,
    });
    expect(all).toEqual({ ok: 2, failed: 1 }); // the backfill row is left out
    const scored = d.boot.find((r) => r.work === '200-399')!;
    // 1000 + 40000 + 5000 = 46 s, in the [45 s, 60 s) bin.
    expect(scored.total!.findIndex((c) => c > 0)).toBe(13);
    expect(histCount(scored.steps['agent-relogin']!)).toBe(1);
    const failed = d.boot.find((r) => r.failed > 0)!;
    expect(failed.failedBy).toEqual({ capacity: 1 });
    expect(failed.failedAt).toEqual({ provision: 1 });
    // Failed creates add no step samples: only the ok ones on that row do.
    expect(histCount(failed.steps.provision!)).toBe(failed.ok);
  });

  it('measures tokens/s over 200+ token turns and counts errors', () => {
    const t = d.turns[0]!;
    expect(t).toMatchObject({ turns: 2, measured: 1, errors: { overloaded: 2 }, fatal: 0 });
    expect(histCount(t.tps!)).toBe(1);
  });

  it('places resource minutes through the box, skipping unplaceable ones', () => {
    expect(d.resources).toHaveLength(1);
    const r = d.resources[0]!;
    expect(r).toMatchObject({ size: 'cx23', state: 'agent', minutes: 1, work: '200-399' });
    // thr/periods = 10%, psi cpu avg 2%.
    expect(histCount(r.throttle!)).toBe(1);
    expect(histCount(r.psiCpu!)).toBe(1);
    expect(r.psiIo).toBeUndefined();
  });

  it('adds one machine sample per box: median score and latest disk probe', () => {
    expect(d.machines).toHaveLength(1);
    const m = d.machines[0]!;
    expect(m).toMatchObject({ provider: 'hetzner', size: 'cx23', location: 'nbg1', boxes: 1 });
    // median of 250, 260, 900 = 260 is in [250, 300); the latest probe is 420 / 910.
    expect(m.score!.findIndex((c) => c > 0)).toBe(5);
    expect(m.ioW!.findIndex((c) => c > 0)).toBe(9);
    expect(m.ioR!.findIndex((c) => c > 0)).toBe(11);
  });

  it('maps unknown vocabulary to other, and drops sizes that are not catalog ids', () => {
    const odd = buildBenchDay(
      DAY,
      inputs({
        ledger: [
          ledgerRow({ provider: 'aws', agent: 'aider', size: 'My Big Box', location: undefined }),
        ],
        turns: [],
        errors: [],
        buckets: [],
      }),
    );
    expect(odd.boot[0]).toMatchObject({
      provider: 'other',
      agent: 'other',
      size: null,
      location: null,
    });
    // An unknown provider carries no place, even a valid-looking one.
    const other = buildBenchDay(
      DAY,
      inputs({
        ledger: [ledgerRow({ provider: 'aws', size: 't3.small', location: 'us-east-1' })],
        turns: [],
        errors: [],
        buckets: [],
      }),
    );
    expect(other.boot[0]).toMatchObject({ provider: 'other', size: null, location: null });
  });

  it('names the known plugin providers, the luxor alias as tenki, with their place', () => {
    const day = buildBenchDay(
      DAY,
      inputs({
        ledger: [
          ledgerRow({ provider: 'luxor', size: '4-8-20', location: undefined }),
          ledgerRow({ provider: 'sprites', size: undefined, location: undefined }),
        ],
        turns: [],
        errors: [],
        buckets: [],
      }),
    );
    expect(day.boot.map((r) => r.provider).sort()).toEqual(['sprites', 'tenki']);
    expect(day.boot.find((r) => r.provider === 'tenki')).toMatchObject({ size: '4-8-20' });
  });

  it('never resolves an inherited key as a provider', () => {
    for (const p of ['constructor', 'toString', '__proto__', 'hasOwnProperty'])
      expect(benchProvider(p)).toBe('other');
  });
});

describe('minuteState', () => {
  it('boot beats agent beats idle', () => {
    expect(minuteState({ tasks: { boot: 1, idle: 3 }, agent: { working: 4 } })).toBe('boot');
    expect(minuteState({ tasks: { failed: 1 }, agent: {} })).toBe('boot');
    expect(minuteState({ tasks: { idle: 4 }, agent: { working: 1 } })).toBe('agent');
    expect(minuteState({ tasks: { idle: 4 }, agent: { idle: 4 } })).toBe('idle');
    // A task that stays failed does not turn agent minutes into boot minutes.
    expect(minuteState({ tasks: { failed: 4 }, agent: { working: 4 } })).toBe('agent');
  });
});

describe('benchModel', () => {
  it('keeps public model ids and drops anything that could name an org', () => {
    expect(benchModel('claude-opus-5-5')).toBe('claude-opus-5-5');
    expect(benchModel('anthropic/claude-sonnet-5-5')).toBe('claude-sonnet-5-5');
    expect(benchModel('openrouter/openai/gpt-6-astra')).toBe('gpt-6-astra');
    expect(benchModel('ft:gpt-4o:acme-corp:internal-coder')).toBe('other');
    expect(benchModel('gpt-4o-acme-prod')).toBe('gpt-4o');
    expect(benchModel('llama-3-acme-ft')).toBe('llama-3');
    expect(benchModel('acme-secret-model')).toBe('other');
    expect(benchModel(null)).toBe('unknown');
  });
});

describe('benchDays', () => {
  it('lists complete days wholly inside the retention, at most 7', () => {
    expect(benchDays(NOW, 7)).toEqual([
      '2026-11-23',
      '2026-11-24',
      '2026-11-25',
      '2026-11-26',
      '2026-11-27',
      '2026-11-28',
    ]);
    expect(benchDays(NOW, 2)).toEqual(['2026-11-28']);
    expect(benchDays(NOW, 30)).toHaveLength(7);
  });
});

describe('parseBenchEndpoint', () => {
  it('takes https, or http to localhost only', () => {
    expect(parseBenchEndpoint(undefined).href).toBe('https://agent-box.sh/api/bench');
    expect(parseBenchEndpoint('http://localhost:3000/api/bench').host).toBe('localhost:3000');
    expect(() => parseBenchEndpoint('http://example.com/api/bench')).toThrow(/https/);
    expect(() => parseBenchEndpoint('https://u:p@example.com/api/bench')).toThrow();
  });
});

describe('fitDay', () => {
  it('drops the smallest rows of an oversized day', () => {
    const d = buildBenchDay(DAY, inputs());
    const fitted = fitDay(d, JSON.stringify(d).length - 10);
    expect(JSON.stringify(fitted).length).toBeLessThan(JSON.stringify(d).length);
  });
});

// ── the service against a fake site ──

let dirs: string[] = [];
afterEach(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs = [];
});

function harness(
  cfg: BenchShareConfig = { share: 'on', endpoint: 'http://localhost:3000/api/bench' },
  exclude?: () => Promise<LabRefs | null>,
  dockerMachine?: () => Promise<MachineInfo | null>,
  more: Partial<BenchShareDeps> = {},
) {
  const dir = mkdtempSync(join(tmpdir(), 'bench-share-'));
  dirs.push(dir);
  const file = join(dir, 'bench-share.json');
  const calls: Array<{ method: string; url: string; auth: string | null; body: unknown }> = [];
  const site = new Map<string, unknown>(); // `${submitter} ${day}`
  let nextStatus: number | null = null;
  const refuse = new Set<string>();
  const fakeFetch = (async (url: string, init: RequestInit) => {
    const auth = new Headers(init.headers).get('authorization');
    const body = init.body ? (JSON.parse(String(init.body)) as unknown) : null;
    calls.push({ method: init.method ?? 'GET', url, auth, body });
    if (nextStatus) {
      const s = nextStatus;
      nextStatus = null;
      return new Response(JSON.stringify({ error: 'x' }), {
        status: s,
        headers: s === 429 ? { 'retry-after': '600' } : {},
      });
    }
    if (init.method === 'DELETE') {
      return Response.json({ deleted: [] }, { status: 200 });
    }
    const sub = body as { submitter: string; days: Array<{ day: string }> };
    const stored: string[] = [];
    const unchanged: string[] = [];
    const refused: string[] = [];
    for (const d of sub.days) {
      if (refuse.has(d.day)) {
        refused.push(d.day);
        continue;
      }
      const k = `${sub.submitter} ${d.day}`;
      if (JSON.stringify(site.get(k)) === JSON.stringify(d)) unchanged.push(d.day);
      else {
        site.set(k, d);
        stored.push(d.day);
      }
    }
    return Response.json(
      { stored, unchanged, ...(refused.length ? { refused } : {}) },
      { status: 200 },
    );
  }) as unknown as typeof fetch;

  let data = inputs();
  const source: BenchSource = {
    turns: (s, u) => data.turns.filter((t) => t.startMs >= s && t.startMs < u),
    errors: (s, u) => (s <= T0 && T0 < u ? data.errors : []),
    buckets: (s, u) => data.buckets.filter((b) => b.minute >= s && b.minute < u),
    scores: () => data.scores,
    io: () => data.io ?? new Map(),
  };
  let now = NOW;
  const service = createBenchShareService({
    store: fileBenchShareStore(file),
    source: async () => source,
    ledger: () => ({
      list: async (q) =>
        data.ledger.filter((e) => {
          const t = Date.parse(e.at);
          return t >= (q?.sinceMs ?? 0) && t < (q?.untilMs ?? Infinity);
        }),
    }),
    placeOf: async (id) => data.places.get(id) ?? null,
    config: async () => cfg,
    retentionDays: async () => 7,
    fetch: fakeFetch,
    now: () => now,
    ...(exclude ? { exclude } : {}),
    ...(dockerMachine ? { dockerMachine } : {}),
    ...more,
  });
  return {
    file,
    service,
    calls,
    site,
    fail: (s: number) => (nextStatus = s),
    refuse,
    setData: (d: BenchInputs) => (data = d),
    setNow: (t: number) => (now = t),
  };
}

describe('the bench share service', () => {
  it('sends a docker day with the machine label recorded that day, not a later one', async () => {
    let label = 'apple-m3-8c-8g';
    const h = harness(undefined, undefined, async () => ({
      label,
      runtime: 'docker-desktop' as const,
      host: 'local' as const,
    }));
    const data = inputs();
    data.ledger.push(
      ledgerRow({ boxId: 'docker-box', provider: 'docker', size: undefined, location: 'local' }),
    );
    h.setData(data);
    // A tick on the measured day records its label; the VM is resized afterwards.
    h.setNow(T0);
    await h.service.tick();
    label = 'apple-m3-8c-16g';
    h.setNow(NOW);
    const p = await h.service.preview();
    const day = p.submissions[0]!.days.find((d) => d.day === DAY)!;
    const docker = [...day.boot, ...day.turns, ...day.resources, ...day.machines].filter(
      (r) => r.provider === 'docker',
    );
    expect(docker.length).toBeGreaterThan(0);
    expect(new Set(docker.map((r) => r.size))).toEqual(new Set(['apple-m3-8c-8g']));
    expect(docker.every((r) => r.runtime === 'docker-desktop' && r.host === 'local')).toBe(true);
    // Non-docker rows keep their own sizes, and carry no engine fields.
    expect(
      day.boot.filter((r) => r.provider !== 'docker').every((r) => !r.runtime && !r.host),
    ).toBe(true);
    expect(day.boot.some((r) => r.provider === 'hetzner' && r.size === 'cx23')).toBe(true);
  });

  it("remote-docker rows carry their host's class, probed only while sharing is on", async () => {
    const probed: string[] = [];
    const more = {
      remoteBoxes: async () => ['remote-box', 'dead-host-box'],
      remoteEngine: async (id: string) => {
        probed.push(id);
        return id === 'remote-box' ? ({ runtime: 'native-vm', host: 'datacenter' } as const) : null;
      },
    };
    const off = harness(
      { share: 'off', endpoint: 'http://localhost:3000/api/bench' },
      undefined,
      undefined,
      more,
    );
    await off.service.tick();
    expect(probed).toEqual([]);
    const h = harness(undefined, undefined, undefined, more);
    const data = inputs();
    data.ledger.push(
      ledgerRow({
        boxId: 'remote-box',
        provider: 'remote-docker',
        size: undefined,
        location: undefined,
      }),
    );
    h.setData(data);
    h.setNow(T0);
    await h.service.tick();
    expect(probed.sort()).toEqual(['dead-host-box', 'remote-box']);
    // A host that did not answer is noted too: not asked again within the day.
    await h.service.tick();
    expect(probed).toHaveLength(2);
    h.setNow(NOW);
    const day = (await h.service.preview()).submissions[0]!.days.find((d) => d.day === DAY)!;
    const remote = day.boot.find((r) => r.provider === 'remote-docker')!;
    expect(remote).toMatchObject({ runtime: 'native-vm', host: 'datacenter', size: null });
  });

  it('leaves lab boxes out, and sends nothing when the lab refs cannot be read', async () => {
    const all = await harness().service.preview();
    const lab = harness(undefined, async () => ({
      boxIds: new Set(['box-secret-id-1', 'box-2', 'box-3', 'box-4']),
      jobIds: new Set<string>(),
      names: new Set<string>(),
    }));
    const kept = await lab.service.preview();
    expect(JSON.stringify(kept.submissions)).not.toEqual(JSON.stringify(all.submissions));
    const broken = harness(undefined, async () => {
      throw new Error('lab db locked');
    });
    await expect(broken.service.send()).rejects.toThrow(/lab db locked/);
    expect(broken.calls).toHaveLength(0);
  });

  it('previews exactly what it then sends, and skips unchanged days', async () => {
    const h = harness();
    const p = await h.service.preview();
    expect(p.share).toBe('on');
    expect(p.submissions).toHaveLength(1);
    expect(p.submissions[0]!.days.map((d) => d.day)).toEqual([DAY]);
    const r = await h.service.send();
    expect(r.posted).toEqual([
      { month: '2026-11', days: [DAY], stored: [DAY], unchanged: [], refused: [] },
    ]);
    // The preview wrote nothing; the send then minted the month's id.
    const sent = h.calls[0]!.body as BenchSubmission;
    expect(sent.days).toEqual(p.submissions[0]!.days);
    expect((await h.service.preview()).submissions).toEqual([]);
    expect(h.calls[0]!.auth).toMatch(/^Bearer [A-Za-z0-9_-]{43}$/);
    // The secret never rides in the body.
    expect(JSON.stringify(h.calls[0]!.body)).not.toContain(h.calls[0]!.auth!.slice(7));
    expect(statSync(h.file).mode & 0o777).toBe(0o600);

    const again = await h.service.send();
    expect(again.posted).toEqual([]);
    expect(again.skipped).toEqual([DAY]);
    expect((await h.service.preview()).sentDays).toEqual([DAY]);

    const forced = await h.service.send({ force: true });
    expect(forced.posted[0]).toMatchObject({ stored: [], unchanged: [DAY] });
  });

  it('keeps the day month id across a month boundary', async () => {
    const h = harness();
    await h.service.send();
    const first = (h.calls[0]!.body as { submitter: string }).submitter;
    // In December the November day changes: it goes out under November's id.
    h.setNow(Date.parse('2026-12-01T12:00:00Z'));
    const d = inputs();
    d.turns = [...d.turns, { ...d.turns[0]!, startMs: T0 + 5000, endMs: T0 + 9000 }];
    h.setData({ ...d, ledger: d.ledger.map((e) => ({ ...e })) });
    const r = await h.service.send();
    expect(r.posted).toHaveLength(1);
    expect((h.calls[1]!.body as { submitter: string }).submitter).toBe(first);
  });

  it('refuses to send while off, but still previews', async () => {
    const h = harness({ share: 'off', endpoint: 'http://localhost:3000/api/bench' });
    await expect(h.service.send()).rejects.toMatchObject({ code: 'conflict' });
    expect((await h.service.preview()).submissions).toHaveLength(1);
    expect(h.calls).toHaveLength(0);
    expect(() => statSync(h.file)).toThrow(); // a preview writes no state
  });

  it('records a rate-limit refusal and resends next time', async () => {
    const h = harness();
    h.fail(429);
    await expect(h.service.send()).rejects.toMatchObject({ code: 'rate_limited', retryAfter: 600 });
    const r = await h.service.send();
    expect(r.posted[0]!.stored).toEqual([DAY]);
  });

  it('blocks a month whose secret the site refuses, rather than counting it twice', async () => {
    const h = harness();
    await h.service.send();
    h.fail(403);
    await expect(h.service.send({ force: true })).rejects.toMatchObject({ code: 'upstream_error' });
    const r = await h.service.send({ force: true });
    expect(r.posted).toEqual([]);
    expect(h.calls).toHaveLength(2);
  });

  it('keeps a day the site refused unsent, and sends it on a later run', async () => {
    const h = harness();
    h.refuse.add(DAY);
    const r = await h.service.send();
    expect(r.posted[0]).toMatchObject({ stored: [], refused: [DAY] });
    const st = JSON.parse(readFileSync(h.file, 'utf8')) as { lastError?: string; sent: object };
    expect(st.lastError).toMatch(/too many distinct cells/);
    expect(Object.keys(st.sent)).toEqual([]);
    h.refuse.clear();
    const again = await h.service.send();
    expect(again.posted[0]).toMatchObject({ stored: [DAY] });
  });

  it('waits a day after a schema refusal instead of retrying every hour', async () => {
    const h = harness();
    h.fail(400);
    await expect(h.service.send()).rejects.toMatchObject({ code: 'upstream_error' });
    const st = JSON.parse(readFileSync(h.file, 'utf8')) as {
      lastRunAt?: string;
      lastError?: string;
    };
    expect(st.lastRunAt).toBeTruthy();
    expect(st.lastError).toMatch(/refused the submission/);
  });

  it('a scheduled run posts one month, the next tick the other', async () => {
    const h = harness();
    // Nov 30 and Dec 1 data, run on Dec 2.
    h.setNow(Date.parse('2026-12-02T12:00:00Z'));
    const d = inputs();
    const at = (t: number) => ({ ...d.turns[0]!, startMs: t, endMs: t + 10_000 });
    h.setData({
      ...d,
      ledger: [],
      buckets: [],
      errors: [],
      turns: [at(Date.parse('2026-11-30T10:00:00Z')), at(Date.parse('2026-12-01T10:00:00Z'))],
    });
    await h.service.tick();
    expect(h.calls).toHaveLength(1);
    await h.service.tick();
    expect(h.calls).toHaveLength(2);
    const subs = h.calls.map((c) => (c.body as { submitter: string }).submitter);
    expect(new Set(subs).size).toBe(2);
    await h.service.tick();
    expect(h.calls).toHaveLength(2); // nothing pending, and the day's run is done
  });

  it('a month that keeps failing does not starve the other month', async () => {
    const h = harness();
    h.setNow(Date.parse('2026-12-02T12:00:00Z'));
    const d = inputs();
    const at = (t: number) => ({ ...d.turns[0]!, startMs: t, endMs: t + 10_000 });
    h.setData({
      ...d,
      ledger: [],
      buckets: [],
      errors: [],
      turns: [at(Date.parse('2026-11-30T10:00:00Z')), at(Date.parse('2026-12-01T10:00:00Z'))],
    });
    h.fail(400); // November is refused
    await h.service.tick();
    await h.service.tick(); // December goes out on the next tick
    const months = h.calls.map((c) =>
      (c.body as { days: Array<{ day: string }> }).days[0]!.day.slice(0, 7),
    );
    expect(months).toEqual(['2026-11', '2026-12']);
    await h.service.tick();
    expect(h.calls).toHaveLength(2); // neither month again within the day
  });

  it('stops deleting on a rate limit and reports when to retry', async () => {
    const h = harness();
    h.setNow(Date.parse('2026-12-02T12:00:00Z'));
    const d = inputs();
    const at = (t: number) => ({ ...d.turns[0]!, startMs: t, endMs: t + 10_000 });
    h.setData({
      ...d,
      ledger: [],
      buckets: [],
      errors: [],
      turns: [at(Date.parse('2026-11-30T10:00:00Z')), at(Date.parse('2026-12-01T10:00:00Z'))],
    });
    await h.service.send();
    h.fail(429);
    const r = await h.service.deleteAll();
    expect(r.deleted).toEqual([]);
    expect(r.failed).toHaveLength(2);
    expect(r.failed[0]).toMatch(/rate limited, try again in 10 min/);
  });

  it('drops a submitter the site deleted and resends its month under a new one', async () => {
    const h = harness();
    await h.service.send();
    const first = (h.calls[0]!.body as { submitter: string }).submitter;
    h.fail(410);
    await expect(h.service.send({ force: true })).rejects.toMatchObject({ code: 'upstream_error' });
    await h.service.send({ force: true });
    const third = (h.calls[2]!.body as { submitter: string }).submitter;
    expect(third).not.toBe(first);
  });

  it('deletes every submitter and never resends the older days', async () => {
    const h = harness();
    await h.service.send();
    const sub = (h.calls[0]!.body as { submitter: string }).submitter;
    const del = await h.service.deleteAll();
    expect(del.failed).toEqual([]);
    expect(del.deleted).toHaveLength(1);
    const call = h.calls.at(-1)!;
    expect(call).toMatchObject({ method: 'DELETE', url: `http://localhost:3000/api/bench/${sub}` });
    const after = await h.service.send({ force: true });
    expect(after.posted).toEqual([]);
  });
});
