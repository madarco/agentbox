import { describe, expect, it } from 'vitest';
import {
  createLabService,
  LAB_PROMPT,
  labBoxName,
  lastSlot,
  nextSlot,
  namesCell,
  type LabCreate,
  type LabDeps,
  type LabHub,
  type LabJob,
  type LabMeasure,
} from '../app/(benchmarks)/lib/bench-lab';
import {
  LAB_MAX_CELLS,
  parseCell,
  parseMatrix,
  planCells,
  pluginCell,
  presetCells,
} from '../app/(benchmarks)/lib/bench-lab-matrix';
import { openSqliteLabRepo } from '../lib/bench-lab-sqlite';
import { withoutLab, type BenchInputs } from '../app/(benchmarks)/lib/bench-share';

describe('lab matrix', () => {
  it('parses cells, presets and remote-docker hosts', () => {
    expect(parseCell('hetzner:cx23@hel1')).toEqual({
      provider: 'hetzner',
      size: 'cx23',
      location: 'hel1',
    });
    expect(parseCell('vercel:4')).toEqual({ provider: 'vercel', size: '4' });
    expect(parseCell('daytona@eu')).toEqual({ provider: 'daytona', location: 'eu' });
    expect(parseCell('docker:gpu-box')).toEqual({ provider: 'docker:gpu-box' });
    expect(parseMatrix('smoke')).toEqual([{ provider: 'docker' }]);
    expect(parseMatrix(' docker , vercel:2,docker ')).toEqual([
      { provider: 'docker' },
      { provider: 'vercel', size: '2' },
    ]);
  });

  it('refuses junk and oversized matrices', () => {
    expect(() => parseCell('Hetzner')).toThrow(/provider/);
    expect(() => parseCell('hetzner:cx 23')).toThrow(/size/);
    expect(() => parseCell('hetzner@../x')).toThrow(/location/);
    expect(() => parseMatrix(' , ')).toThrow(/empty/);
    const many = Array.from({ length: LAB_MAX_CELLS + 1 }, (_, i) => `vercel:${String(i + 1)}`);
    expect(() => parseMatrix(many.join(','))).toThrow(/at most/);
  });

  it('standard spreads the clouds on a server, docker and plugins on a local hub', () => {
    const std = presetCells('standard');
    expect(new Set(std.map((c) => c.provider))).toEqual(
      new Set(['hetzner', 'digitalocean', 'daytona', 'e2b', 'vercel']),
    );
    const local = presetCells('standard', undefined, {
      role: 'local',
      plugins: [{ provider: 'islo' }, { provider: 'tenki', size: 'small', location: 'eu' }],
    });
    expect(local).toEqual([
      { provider: 'docker' },
      { provider: 'islo' },
      { provider: 'tenki', size: 'small', location: 'eu' },
    ]);
    // smoke and explicit cells run whatever the role.
    expect(presetCells('smoke')).toEqual([{ provider: 'docker' }]);
    expect(parseMatrix('hetzner:cx23', undefined, { role: 'local', plugins: [] })).toEqual([
      { provider: 'hetzner', size: 'cx23' },
    ]);
  });

  it("a plugin cell takes the descriptor's (default) size and location", () => {
    expect(
      pluginCell({
        id: 'sprites',
        sizes: [
          { key: 'sm', label: 'Small' },
          { key: 'md', label: 'Medium (default)' },
        ],
        regions: [{ key: 'ord', label: 'ord - Chicago (default)' }],
      }),
    ).toEqual({ provider: 'sprites', size: 'md', location: 'ord' });
    expect(pluginCell({ id: 'islo' })).toEqual({ provider: 'islo' });
  });

  it('full on a local hub sweeps the plugin sizes', () => {
    const full = presetCells(
      'full',
      (p) => (p === 'sprites' ? { sizes: ['sm', 'md'], sizeAtCreate: true } : null),
      { role: 'local', plugins: [{ provider: 'sprites', size: 'md' }, { provider: 'islo' }] },
    );
    expect(full).toEqual([
      { provider: 'docker' },
      { provider: 'sprites', size: 'md' },
      { provider: 'islo' },
      { provider: 'sprites', size: 'sm' },
    ]);
  });

  it('full adds per-create sizes on a server', () => {
    const full = presetCells('full', (p) =>
      p === 'vercel'
        ? { sizes: ['1', '2', '4', '8'], sizeAtCreate: true }
        : p === 'hetzner'
          ? { sizes: ['cx23'], sizeAtCreate: true }
          : null,
    );
    expect(full.filter((c) => c.provider === 'vercel').map((c) => c.size)).toEqual([
      '2',
      '4',
      '1',
      '8',
    ]);
    // cx23 at the default location is a new cell; the standard ones stay.
    expect(full.some((c) => c.provider === 'hetzner' && c.size === 'cx23' && !c.location)).toBe(
      true,
    );
  });

  it('skips unconfigured providers with a reason and filters by --providers', () => {
    const cells = parseMatrix('docker,hetzner:cx23,vercel:2,docker:mybox');
    const p = planCells(cells, new Set(['docker', 'vercel']));
    expect(p.cells.map((c) => c.provider)).toEqual(['docker', 'vercel', 'docker:mybox']);
    expect(p.skipped).toEqual([
      {
        cell: { provider: 'hetzner', size: 'cx23' },
        reason: 'hetzner is not configured on this hub',
      },
    ]);
    expect(planCells(cells, new Set(['docker', 'vercel']), ['vercel']).cells).toEqual([
      { provider: 'vercel', size: '2' },
    ]);
  });
});

// ── the runner, with a fake hub ──

interface FakeBox {
  id: string;
  name: string;
  provider: string;
  createdAt: number;
}

function harness(opts: {
  /** Per box name: how the create ends. */
  outcome?: (req: LabCreate) => 'ok' | 'fail' | 'reject' | 'hang';
  destroyFails?: (boxId: string, attempt: number) => boolean;
  /** Sandboxes the provider lists that the hub never recorded. */
  orphans?: Array<{ provider: string; sandboxId: string; name: string }>;
  configured?: string[];
  measure?: Partial<LabMeasure>;
  concurrency?: number;
  perProvider?: number;
}) {
  let clock = 1_700_000_000_000;
  const boxes = new Map<string, FakeBox>();
  const jobs = new Map<string, LabJob & { name: string }>();
  const destroyed: string[] = [];
  const destroyCalls: string[] = [];
  let lists = 0;
  const destroyAttempts = new Map<string, number>();
  const orphans = [...(opts.orphans ?? [])];
  const creates: LabCreate[] = [];
  let live = 0;
  let maxLive = 0;
  const livePer = new Map<string, number>();
  let maxPer = 0;
  let n = 0;
  const hub: LabHub = {
    async create(req) {
      creates.push(req);
      const o = opts.outcome?.(req) ?? 'ok';
      if (o === 'reject') return { ok: false, error: 'provider not configured' };
      const jobId = `job-${String(++n)}`;
      live++;
      maxLive = Math.max(maxLive, live);
      const kind = req.provider;
      livePer.set(kind, (livePer.get(kind) ?? 0) + 1);
      maxPer = Math.max(maxPer, livePer.get(kind)!);
      if (o === 'ok') {
        const id = `box-${String(n)}`;
        boxes.set(id, { id, name: req.name, provider: req.provider, createdAt: clock });
        jobs.set(jobId, {
          name: req.name,
          status: 'done',
          boxId: id,
          startedAt: new Date(clock).toISOString(),
          finishedAt: new Date(clock + 42_000).toISOString(),
          steps: [{ step: 'provision', ms: 42_000, ok: true }],
        });
      } else if (o === 'fail') {
        jobs.set(jobId, {
          name: req.name,
          status: 'failed',
          error: 'Hetzner: server type not available',
          errorCategory: 'capacity',
          steps: [{ step: 'provision', ms: 1000, ok: false }],
        });
      } else {
        jobs.set(jobId, { name: req.name, status: 'running' });
      }
      return { ok: true, jobId };
    },
    getJob: async (id) => jobs.get(id) ?? null,
    async destroy(boxId) {
      destroyCalls.push(boxId);
      if (boxId.startsWith('job:')) return { ok: true };
      const a = (destroyAttempts.get(boxId) ?? 0) + 1;
      destroyAttempts.set(boxId, a);
      const box = boxes.get(boxId);
      if (!box) return { ok: false, error: `box ${boxId} not found` };
      if (opts.destroyFails?.(boxId, a)) return { ok: false, error: 'provider 503' };
      boxes.delete(boxId);
      destroyed.push(boxId);
      live--;
      livePer.set(box.provider, (livePer.get(box.provider) ?? 1) - 1);
      return { ok: true };
    },
    boxes: async () => [...boxes.values()].map((b) => ({ id: b.id, name: b.name })),
    async sandboxes(provider) {
      lists++;
      return {
        list: orphans.filter((o) => o.provider === provider),
        async destroy(id) {
          const i = orphans.findIndex((o) => o.sandboxId === id);
          if (i >= 0) orphans.splice(i, 1);
        },
      };
    },
    configuredProviders: async () =>
      new Set(opts.configured ?? ['docker', 'hetzner', 'vercel', 'daytona']),
  };
  const measure: LabMeasure = {
    turns: () => [
      {
        model: 'claude-opus-5-5',
        outputTokens: 600,
        startMs: clock,
        endMs: clock + 6000,
        ttftMs: null,
      },
    ],
    apiErrors: () => [{ category: 'overloaded' }],
    scores: () => [880],
    io: () => [{ w: 420, r: 610 }],
    minutes: (): Array<{ tasks: Record<string, number>; agent: Record<string, number> }> => [
      { tasks: { boot: 2 }, agent: {} },
      { tasks: { idle: 4 }, agent: { working: 3 } },
      { tasks: { idle: 4 }, agent: { idle: 4 } },
    ],
    placeOf: async () => ({ size: 'cx23', location: 'nbg1' }),
    ...opts.measure,
  };
  return {
    clock: () => clock,
    boxes,
    jobs,
    destroyed,
    destroyCalls,
    lists: () => lists,
    destroyAttempts,
    orphans,
    creates,
    stats: () => ({ maxLive, maxPer }),
    async service(extra: Partial<LabDeps> = {}) {
      const repo = await openSqliteLabRepo(':memory:');
      const svc = createLabService({
        repo,
        hub,
        measure,
        config: async () => ({
          matrix: 'smoke',
          concurrency: opts.concurrency ?? 4,
          perProvider: opts.perProvider ?? 2,
          retentionDays: 400,
        }),
        price: (provider, size) =>
          provider === 'hetzner' ? { usdPerHour: 0.0114, size: size ?? 'cx23' } : null,
        timeouts: { pollMs: 1, createMs: 50, turnMs: 20, probeMs: 20, runMs: 60_000 },
        now: () => clock,
        sleep: async (ms) => {
          clock += ms;
          await Promise.resolve();
        },
        ...extra,
      });
      return { svc, repo };
    },
  };
}

describe('lab runner', () => {
  it('creates, measures and destroys one box per cell', async () => {
    const h = harness({});
    const { svc } = await h.service();
    const started = await svc.run({ matrix: 'docker,hetzner:cx23@nbg1' });
    expect(started.cells.map((c) => c.boxName)).toEqual([
      labBoxName(started.id, 1),
      labBoxName(started.id, 2),
    ]);
    await svc.idle();
    const run = svc.get(started.id)!;
    expect(run.state).toBe('done');
    expect(h.creates.every((c) => c.prompt === LAB_PROMPT)).toBe(true);
    expect(h.creates[1]).toMatchObject({ provider: 'hetzner', size: 'cx23', location: 'nbg1' });
    expect(h.boxes.size).toBe(0);
    const hz = run.cells[1]!;
    expect(hz.state).toBe('done');
    expect(hz.destroyedAt).toBeTypeOf('number');
    expect(hz.result).toMatchObject({
      create: { ok: true, durationMs: 42_000 },
      size: 'cx23',
      location: 'nbg1',
      workScore: 880,
      io: { w: 420, r: 610 },
      turn: { model: 'claude-opus-5-5', outputTokens: 600, durationMs: 6000, tps: 100 },
      apiErrors: { overloaded: 1 },
      minutes: { total: 3, boot: 1, agent: 1, idle: 1 },
      price: { usdPerHour: 0.0114 },
      timedOut: [],
    });
    // docker has no price.
    expect(run.cells[0]!.result?.price).toBeUndefined();
  });

  it("a docker cell's size is the machine it ran on", async () => {
    const h = harness({ measure: { placeOf: async () => ({ location: 'local' }) } });
    const { svc } = await h.service({
      dockerMachine: async () => ({ label: 'apple-m3-8c-8g', runtime: 'orbstack', host: 'local' }),
    });
    const { id } = await svc.run({ matrix: 'docker' });
    await svc.idle();
    expect(svc.get(id)!.cells[0]!.result).toMatchObject({
      size: 'apple-m3-8c-8g',
      location: 'local',
      runtime: 'orbstack',
      host: 'local',
    });
  });

  it('records a failed create as data and leaves nothing behind', async () => {
    const h = harness({ outcome: (r) => (r.provider === 'hetzner' ? 'fail' : 'ok') });
    const { svc } = await h.service();
    const { id } = await svc.run({ matrix: 'hetzner:cx23,docker' });
    await svc.idle();
    const cells = svc.get(id)!.cells;
    expect(cells[0]!.state).toBe('failed');
    expect(cells[0]!.result?.create).toMatchObject({ ok: false, errorCategory: 'capacity' });
    expect(cells[1]!.state).toBe('done');
    expect(h.boxes.size).toBe(0);
  });

  it('destroys a box whose measurements never arrive', async () => {
    const h = harness({ measure: { turns: () => [], scores: () => [], io: () => [] } });
    const { svc } = await h.service();
    const { id } = await svc.run({ matrix: 'docker' });
    await svc.idle();
    const c = svc.get(id)!.cells[0]!;
    expect(c.state).toBe('done');
    expect(c.result?.timedOut).toEqual(['turn', 'score', 'io']);
    expect(h.boxes.size).toBe(0);
  });

  it('retries a failing destroy, then marks the cell leaked and retries it on recover', async () => {
    let failing = true;
    const h = harness({ destroyFails: () => failing });
    const { svc } = await h.service();
    const { id } = await svc.run({ matrix: 'docker' });
    await svc.idle();
    const leaked = svc.get(id)!.cells[0]!;
    expect(leaked.state).toBe('leaked');
    expect(leaked.destroyError).toContain('provider 503');
    // Three attempts in the cell, three more in the after-run sweep.
    expect(h.destroyAttempts.get(leaked.boxId!)).toBe(6);
    failing = false;
    await svc.recover();
    const fixed = svc.get(id)!.cells[0]!;
    expect(fixed.state).toBe('done');
    expect(fixed.destroyError).toBeUndefined();
    expect(h.boxes.size).toBe(0);
  });

  it('sweeps a provider sandbox with the cell name that the hub never recorded', async () => {
    // The create dies after the provider made the server: the job fails with no box id.
    const h = harness({ outcome: () => 'fail' });
    const { svc } = await h.service();
    const p = svc.run({ matrix: 'hetzner:cx23' });
    const { id } = await p;
    // The orphan appears under the cell's name, as the backend's list would show it.
    h.orphans.push({ provider: 'hetzner', sandboxId: '4242', name: labBoxName(id, 1) });
    h.orphans.push({ provider: 'hetzner', sandboxId: '9', name: 'my-own-box' });
    await svc.idle();
    expect(h.orphans.map((o) => o.name)).toEqual(['my-own-box']);
    expect(svc.get(id)!.cells[0]!.state).toBe('failed');
  });

  it('a create that never finishes keeps the cell open until its box can be destroyed', async () => {
    const h = harness({ outcome: () => 'hang' });
    const { svc } = await h.service();
    const { id } = await svc.run({ matrix: 'docker' });
    await svc.idle();
    let c = svc.get(id)!.cells[0]!;
    expect(c.state).toBe('leaked');
    expect(c.destroyError).toMatch(/still running/);
    // The job ends later with a box: the next recover destroys it.
    const job = h.jobs.get(c.jobId!)!;
    h.boxes.set('late-box', { id: 'late-box', name: c.boxName, provider: 'docker', createdAt: 0 });
    Object.assign(job, { status: 'done', boxId: 'late-box' });
    await svc.recover();
    c = svc.get(id)!.cells[0]!;
    expect(c.destroyedAt).toBeTypeOf('number');
    expect(h.boxes.size).toBe(0);
  });

  it('bounds concurrency globally and per provider', async () => {
    const h = harness({ concurrency: 3, perProvider: 1 });
    const { svc } = await h.service();
    await svc.run({ matrix: 'docker,hetzner:cx23,hetzner:cx33,vercel:2,vercel:4,daytona' });
    await svc.idle();
    expect(h.stats().maxPer).toBe(1);
    expect(h.stats().maxLive).toBeLessThanOrEqual(3);
    expect(h.creates).toHaveLength(6);
  });

  it('one run at a time; a plan with nothing to run is refused', async () => {
    const h = harness({ configured: ['docker'] });
    const { svc } = await h.service();
    await svc.run({ matrix: 'docker' });
    await expect(svc.run({ matrix: 'docker' })).rejects.toMatchObject({ name: 'LabBusyError' });
    await svc.idle();
    await expect(svc.run({ matrix: 'hetzner:cx23' })).rejects.toThrow(/not configured/);
  });

  it('cancel starts no more cells and still destroys the running ones', async () => {
    const h = harness({ perProvider: 1, concurrency: 1 });
    const { svc } = await h.service();
    const { id } = await svc.run({ matrix: 'docker,hetzner:cx23,vercel:2' });
    expect(svc.cancel(id)).toBe(true);
    await svc.idle();
    const run = svc.get(id)!;
    expect(run.state).toBe('cancelled');
    expect(h.boxes.size).toBe(0);
    expect(run.cells.filter((c) => c.state === 'cancelled').length).toBeGreaterThanOrEqual(2);
    expect(svc.cancel(id)).toBe(false);
  });

  it('recover marks a run a stopped hub left as interrupted and cleans its boxes', async () => {
    const h = harness({});
    const { svc, repo } = await h.service();
    // What a hub killed mid-cell leaves in the journal.
    repo.putRun({
      id: 'deadbeef0000',
      trigger: 'manual',
      matrix: 'docker',
      skipped: [],
      state: 'running',
      createdAt: 1,
    });
    h.boxes.set('box-x', { id: 'box-x', name: 'bl-deadbeef-01', provider: 'docker', createdAt: 1 });
    repo.putCell({
      runId: 'deadbeef0000',
      n: 1,
      provider: 'docker',
      boxName: 'bl-deadbeef-01',
      state: 'measuring',
      boxId: 'box-x',
    });
    repo.putCell({
      runId: 'deadbeef0000',
      n: 2,
      provider: 'docker',
      boxName: 'bl-deadbeef-02',
      state: 'pending',
    });
    await svc.recover();
    expect(svc.get('deadbeef0000')!.state).toBe('interrupted');
    expect(svc.get('deadbeef0000')!.cells.map((c) => c.state)).toEqual(['cancelled', 'cancelled']);
    expect(h.boxes.size).toBe(0);
    expect(repo.undestroyedCells()).toEqual([]);
    expect(repo.labRefs()).toEqual({
      boxIds: new Set(['box-x']),
      jobIds: new Set(),
      names: new Set(['bl-deadbeef-01', 'bl-deadbeef-02']),
    });
  });

  it('dry-run plan estimates list prices with Hetzner billed by the started hour', async () => {
    const h = harness({});
    const { svc } = await h.service();
    const plan = await svc.plan({ matrix: 'docker,hetzner:cx23,vercel:2,e2b' });
    expect(plan.cells).toHaveLength(3);
    expect(plan.skipped).toEqual([{ cell: 'e2b', reason: 'e2b is not configured on this hub' }]);
    expect(plan.estimateUsd).toBe(0.011);
    expect(plan.unpriced).toEqual(['vercel:2']);
    expect(h.creates).toHaveLength(0);
  });

  it('prune keeps a run whose box was never destroyed', async () => {
    const h = harness({});
    const { repo } = await h.service();
    repo.putRun({
      id: 'old1',
      trigger: 'manual',
      matrix: 'x',
      skipped: [],
      state: 'done',
      createdAt: 1,
    });
    repo.putCell({
      runId: 'old1',
      n: 1,
      provider: 'docker',
      boxName: 'a',
      state: 'done',
      destroyedAt: 2,
    });
    repo.putRun({
      id: 'old2',
      trigger: 'manual',
      matrix: 'x',
      skipped: [],
      state: 'done',
      createdAt: 1,
    });
    repo.putCell({ runId: 'old2', n: 1, provider: 'docker', boxName: 'b', state: 'leaked' });
    expect(repo.prune(10)).toBe(1);
    expect(repo.getRun('old1')).toBeNull();
    expect(repo.getRun('old2')).not.toBeNull();
  });
});

describe('lab runner review fixes', () => {
  it('matches DigitalOcean droplet names and nothing else', () => {
    expect(namesCell('bl-abc-01', 'bl-abc-01')).toBe(true);
    expect(namesCell('agentbox-bl-abc-01-mf3k2-x7y8z9', 'bl-abc-01')).toBe(true);
    expect(namesCell('agentbox-bl-abc-010-mf3k2-x7y8z9', 'bl-abc-01')).toBe(false);
    expect(namesCell('bl-abc-012', 'bl-abc-01')).toBe(false);
    expect(namesCell(undefined, 'bl-abc-01')).toBe(false);
  });

  it('dismisses the failed-create entry and sweeps a DigitalOcean orphan', async () => {
    const h = harness({ outcome: () => 'fail', configured: ['digitalocean'] });
    const { svc } = await h.service();
    const { id } = await svc.run({ matrix: 'digitalocean:c-2' });
    h.orphans.push({
      provider: 'digitalocean',
      sandboxId: '77',
      name: `agentbox-${labBoxName(id, 1)}-mf3k2-abc123`,
    });
    await svc.idle();
    expect(h.destroyCalls).toContain('job:job-1');
    expect(h.orphans).toEqual([]);
  });

  it('does not list provider sandboxes after a confirmed teardown', async () => {
    const h = harness({});
    const { svc } = await h.service();
    await svc.run({ matrix: 'hetzner:cx23,vercel:2' });
    await svc.idle();
    expect(h.lists()).toBe(0);
  });

  it('a box the cancel cut short is cancelled, not measured', async () => {
    const h = harness({ measure: { turns: () => [], scores: () => [], io: () => [] } });
    const { svc } = await h.service();
    const { id } = await svc.run({ matrix: 'docker' });
    svc.cancel(id);
    await svc.idle();
    expect(svc.get(id)!.cells[0]!.state).toBe('cancelled');
    expect(h.boxes.size).toBe(0);
  });

  it('a run stopped by its deadline says so', async () => {
    const h = harness({ concurrency: 1, perProvider: 1 });
    const { svc } = await h.service({
      timeouts: { pollMs: 1, createMs: 50, turnMs: 20, probeMs: 20, runMs: 1 },
    });
    const { id } = await svc.run({ matrix: 'docker,vercel:2,vercel:4' });
    await svc.idle();
    const run = svc.get(id)!;
    expect(run.state).toBe('done');
    expect(run.error).toMatch(/run deadline.*not started/);
    expect(h.boxes.size).toBe(0);
  });
});

describe('user-data exclusion', () => {
  it('drops every row of a lab box, a failed lab create by job id or name included', () => {
    const inputs: BenchInputs = {
      ledger: [
        {
          id: '1',
          type: 'box.ready',
          source: 'live',
          at: '2026-11-28T10:00:00Z',
          boxId: 'lab-box',
          provider: 'docker',
        },
        {
          id: '2',
          type: 'box.failed',
          source: 'live',
          at: '2026-11-28T10:00:00Z',
          jobId: 'lab-job',
          provider: 'hetzner',
        },
        {
          id: '3',
          type: 'box.failed',
          source: 'live',
          at: '2026-11-28T10:00:00Z',
          boxName: 'bl-aaaa-01',
          provider: 'hetzner',
        },
        {
          id: '4',
          type: 'box.ready',
          source: 'live',
          at: '2026-11-28T10:00:00Z',
          boxId: 'user-box',
          provider: 'docker',
        },
      ],
      turns: [
        {
          boxId: 'lab-box',
          agent: 'claude',
          model: null,
          provider: 'docker',
          size: null,
          location: null,
          outputTokens: 1,
          startMs: 0,
          endMs: 1,
          ttftMs: null,
        },
        {
          boxId: 'user-box',
          agent: 'claude',
          model: null,
          provider: 'docker',
          size: null,
          location: null,
          outputTokens: 1,
          startMs: 0,
          endMs: 1,
          ttftMs: null,
        },
      ],
      errors: [],
      buckets: [],
      scores: new Map([
        ['lab-box', [1]],
        ['user-box', [2]],
      ]),
      io: new Map([['lab-box', [{ at: 0, w: 1 }]]]),
      places: new Map(),
    };
    const out = withoutLab(inputs, {
      boxIds: new Set(['lab-box']),
      jobIds: new Set(['lab-job']),
      names: new Set(['bl-aaaa-01']),
    });
    expect(out.ledger.map((e) => e.id)).toEqual(['4']);
    expect(out.turns.map((t) => t.boxId)).toEqual(['user-box']);
    expect([...out.scores.keys()]).toEqual(['user-box']);
    expect(out.io?.size).toBe(0);
    expect(withoutLab(inputs, null)).toBe(inputs);
  });
});

describe('lab schedule', () => {
  const at = (iso: string): number => Date.parse(iso);

  it('finds the last and next daily and monthly slots in UTC', () => {
    const daily = { schedule: 'daily' as const, at: 3 };
    expect(lastSlot(at('2026-11-29T15:00:00Z'), daily)).toBe(at('2026-11-29T03:00:00Z'));
    expect(lastSlot(at('2026-11-29T02:59:00Z'), daily)).toBe(at('2026-11-28T03:00:00Z'));
    expect(nextSlot(at('2026-11-29T15:00:00Z'), daily)).toBe(at('2026-11-30T03:00:00Z'));
    const monthly = { schedule: 'monthly' as const, at: 0 };
    expect(lastSlot(at('2026-11-29T15:00:00Z'), monthly)).toBe(at('2026-11-01T00:00:00Z'));
    expect(nextSlot(at('2026-12-15T00:00:00Z'), monthly)).toBe(at('2027-01-01T00:00:00Z'));
    expect(lastSlot(at('2026-01-01T00:00:00Z'), { schedule: 'monthly', at: 5 })).toBe(
      at('2025-12-01T05:00:00Z'),
    );
    expect(lastSlot(at('2026-11-29T15:00:00Z'), { schedule: 'off', at: 3 })).toBeNull();
  });

  async function scheduled(cfg: { schedule: 'off' | 'daily' | 'monthly'; at: number }) {
    const h = harness({});
    let now = at('2026-11-29T15:00:00Z');
    const c = { ...cfg };
    const { svc, repo } = await h.service({
      now: () => now,
      schedule: async () => c,
      config: async () => ({
        matrix: 'docker',
        concurrency: 1,
        perProvider: 1,
        retentionDays: 400,
      }),
      sleep: async () => {
        now += 1;
        await Promise.resolve();
      },
    });
    return {
      h,
      svc,
      repo,
      c,
      set: (iso: string) => (now = at(iso)),
      runs: () => repo.listRuns(50).filter((r) => r.trigger === 'schedule'),
    };
  }

  it('turning it on never starts a run at once; the next slot does, once', async () => {
    const s = await scheduled({ schedule: 'daily', at: 3 });
    await s.svc.scheduleTick();
    expect(s.runs()).toHaveLength(0);
    expect((await s.svc.scheduleView()).nextRunAt).toBe('2026-11-30T03:00:00.000Z');
    s.set('2026-11-29T23:00:00Z');
    await s.svc.scheduleTick();
    expect(s.runs()).toHaveLength(0);
    s.set('2026-11-30T03:04:00Z');
    await s.svc.scheduleTick();
    await s.svc.idle();
    expect(s.runs()).toHaveLength(1);
    await s.svc.scheduleTick();
    await s.svc.idle();
    expect(s.runs()).toHaveLength(1);
    expect(s.h.boxes.size).toBe(0);
    const v = await s.svc.scheduleView();
    expect(v.lastRunId).toBe(s.runs()[0]!.id);
    expect(v.lastRunAt).toBe('2026-11-30T03:00:00.000Z');
  });

  it('a slot missed while the hub was down runs once when it is back', async () => {
    const s = await scheduled({ schedule: 'daily', at: 3 });
    await s.svc.scheduleTick();
    // Down from before the 30th's slot until the 2nd: one catch-up run, not three.
    s.set('2026-12-02T10:00:00Z');
    await s.svc.scheduleTick();
    await s.svc.idle();
    await s.svc.scheduleTick();
    await s.svc.idle();
    expect(s.runs()).toHaveLength(1);
  });

  it('waits for a manual run, and a changed schedule starts over from its next slot', async () => {
    const s = await scheduled({ schedule: 'daily', at: 3 });
    await s.svc.scheduleTick();
    s.set('2026-11-30T03:01:00Z');
    await s.svc.run({ matrix: 'docker' });
    await s.svc.scheduleTick();
    expect(s.runs()).toHaveLength(0);
    await s.svc.idle();
    await s.svc.scheduleTick();
    await s.svc.idle();
    expect(s.runs()).toHaveLength(1);
    s.c.at = 9;
    s.set('2026-11-30T10:00:00Z');
    await s.svc.scheduleTick();
    expect(s.runs()).toHaveLength(1);
    s.c.schedule = 'off';
    await s.svc.scheduleTick();
    expect((await s.svc.scheduleView()).nextRunAt).toBeNull();
  });

  it('a manual run racing the tick keeps the slot due', async () => {
    const s = await scheduled({ schedule: 'daily', at: 3 });
    await s.svc.scheduleTick();
    s.set('2026-11-30T03:01:00Z');
    // The tick passes its own busy check, then a manual run starts while it plans.
    const tick = s.svc.scheduleTick();
    const manual = s.svc.run({ matrix: 'docker' });
    await Promise.allSettled([tick, manual]);
    await s.svc.idle();
    const v = await s.svc.scheduleView();
    if (s.runs().length === 0) {
      expect(v.lastError).toBeNull();
      expect(v.due).toBe(true);
      await s.svc.scheduleTick();
      await s.svc.idle();
    }
    expect(s.runs()).toHaveLength(1);
  });

  it('reports a missed slot as due now, not tomorrow', async () => {
    const s = await scheduled({ schedule: 'daily', at: 3 });
    await s.svc.scheduleTick();
    s.set('2026-12-01T09:00:00Z');
    const v = await s.svc.scheduleView();
    expect(v.due).toBe(true);
    expect(v.nextRunAt).toBe('2026-12-01T03:00:00.000Z');
    await s.svc.scheduleTick();
    await s.svc.idle();
    const after = await s.svc.scheduleView();
    expect(after.due).toBe(false);
    expect(after.nextRunAt).toBe('2026-12-02T03:00:00.000Z');
  });

  it('lists runs with their boxes counted by state', async () => {
    const s = await scheduled({ schedule: 'off', at: 3 });
    await s.svc.run({ matrix: 'docker,docker:nohost' });
    await s.svc.idle();
    const [r] = s.svc.list(5);
    expect(r!.counts).toEqual({ total: 2, done: 2 });
    expect(s.repo.boxesBetween(0, Date.parse('2030-01-01'))).toHaveLength(2);
  });

  it('records why a scheduled run did not start, and tries that slot only once', async () => {
    const s = await scheduled({ schedule: 'daily', at: 3 });
    // Nothing this hub can run.
    const { svc } = s;
    await svc.scheduleTick();
    s.set('2026-11-30T03:01:00Z');
    const failing = await s.h.service({
      now: () => Date.parse('2026-11-30T03:01:00Z'),
      schedule: async () => ({ schedule: 'daily', at: 3 }),
      config: async () => ({ matrix: 'e2b', concurrency: 1, perProvider: 1, retentionDays: 400 }),
    });
    failing.repo.setMeta('schedule.key', 'daily@3');
    failing.repo.setMeta('schedule.since', String(Date.parse('2026-11-29T00:00:00Z')));
    await failing.svc.scheduleTick();
    const v = await failing.svc.scheduleView();
    expect(v.lastError).toMatch(/not configured/);
    expect(failing.repo.listRuns(10)).toHaveLength(0);
  });
});

describe('the owner-only lab switch', () => {
  it('off: no run and no scheduled run start, but cleanup still runs', async () => {
    const h = harness({});
    let on = true;
    const { svc, repo } = await h.service({
      enabled: () => on,
      schedule: async () => ({ schedule: 'daily', at: 3 }),
    });
    on = false;
    expect(svc.enabled()).toBe(false);
    await expect(svc.run({ matrix: 'docker' })).rejects.toMatchObject({ name: 'LabDisabledError' });
    await expect(svc.plan({ matrix: 'docker' })).rejects.toMatchObject({
      name: 'LabDisabledError',
    });
    await svc.scheduleTick();
    expect(repo.getMeta('schedule.key')).toBeNull();
    // A box an earlier run left behind is still destroyed.
    repo.putRun({
      id: 'leftover0000',
      trigger: 'manual',
      matrix: 'docker',
      skipped: [],
      state: 'running',
      createdAt: 1,
    });
    h.boxes.set('box-l', { id: 'box-l', name: 'bl-leftover-01', provider: 'docker', createdAt: 1 });
    repo.putCell({
      runId: 'leftover0000',
      n: 1,
      provider: 'docker',
      boxName: 'bl-leftover-01',
      state: 'measuring',
      boxId: 'box-l',
    });
    await svc.recover();
    expect(h.boxes.size).toBe(0);
    expect(svc.labRefs().boxIds.has('box-l')).toBe(true);
    expect(h.creates).toHaveLength(0);
  });

  it('turning the switch off mid-run stops it like a cancel, boxes destroyed', async () => {
    let on = true;
    const h = harness({ concurrency: 1, perProvider: 1 });
    const { svc } = await h.service({ enabled: () => on });
    const { id } = await svc.run({ matrix: 'docker,vercel:2,vercel:4' });
    on = false;
    await svc.idle();
    const run = svc.get(id)!;
    expect(run.state).toBe('cancelled');
    expect(h.creates.length).toBeLessThan(3);
    expect(h.boxes.size).toBe(0);
  });

  it('slots that pass while the switch is off never run on turning it back on', async () => {
    let on = true;
    const h = harness({});
    let now = Date.parse('2026-11-29T15:00:00Z');
    const { svc, repo } = await h.service({
      enabled: () => on,
      now: () => now,
      schedule: async () => ({ schedule: 'daily', at: 3 }),
      config: async () => ({
        matrix: 'docker',
        concurrency: 1,
        perProvider: 1,
        retentionDays: 400,
      }),
    });
    await svc.scheduleTick();
    on = false;
    now = Date.parse('2026-12-05T14:00:00Z');
    await svc.scheduleTick();
    on = true;
    await svc.scheduleTick();
    await svc.idle();
    expect(repo.listRuns(10)).toHaveLength(0);
    expect((await svc.scheduleView()).nextRunAt).toBe('2026-12-06T03:00:00.000Z');
  });
});
