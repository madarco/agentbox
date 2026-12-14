import { describe, expect, it } from 'vitest';
import { HostReachQueue, type HostReachRoute } from '../src/host-reach.js';
import { hostReachRouteFor } from '../src/checkouts/route.js';
import { candidateBoxFromRegistration } from '../src/checkouts/resolve.js';
import { mergeRegistrationOrigin } from '../src/registration-origin.js';

/**
 * Multi-PC Phase 4: a routed action goes to the box's origin PC first, then to
 * another online PC with the repo, and never to a PC outside its candidates.
 * Every test ends in a settled outcome, as in host-reach.test.ts.
 */

const route: HostReachRoute = {
  repoKey: 'github.com/acme/app',
  candidates: [
    { deviceId: 'pc-a', label: 'laptop', folder: '/Users/a/app' },
    { deviceId: 'pc-b', label: 'desk', folder: '/home/b/app' },
  ],
};

/** A queue with pollers already identified and present. */
function setup(devices: Record<string, string>, opts: { graceMs?: number } = {}) {
  let now = 1_000;
  const q = new HostReachQueue({
    graceMs: opts.graceMs ?? 10_000,
    reachTimeoutMs: 100,
    sweepIntervalMs: 10,
    now: () => now,
  });
  for (const [poller, device] of Object.entries(devices)) {
    q.identify(poller, device);
    q.touch(poller);
  }
  return { q, advance: (ms: number) => (now += ms) };
}

describe('HostReachQueue routing', () => {
  it("offers a routed action to the origin PC, with that PC's own checkout", async () => {
    const { q } = setup({ pa: 'pc-a', pb: 'pc-b', pz: 'pc-z' });
    const pending = q.request('box1', 'cp.fromHost', { sources: ['x'], dest: '/w' }, { route });
    // pc-z has no checkout of the repo: it is never offered the action.
    expect(await q.poll(5, 'pz')).toEqual([]);
    // pc-b is a candidate but not the current one while the origin is online.
    expect(await q.poll(5, 'pb')).toEqual([]);
    const [action] = await q.poll(5, 'pa');
    expect(action?.route).toEqual({ repoKey: 'github.com/acme/app', folder: '/Users/a/app' });
    q.resolve(action!.id, { exitCode: 0, stdout: 'from a', stderr: '' }, 'pa');
    await expect(pending).resolves.toMatchObject({ kind: 'result', result: { stdout: 'from a' } });
  });

  it('goes to the next PC with the repo when the origin is offline', async () => {
    const { q } = setup({ pb: 'pc-b' });
    const pending = q.request('box1', 'cp.fromHost', {}, { route });
    const [action] = await q.poll(5, 'pb');
    expect(action?.route?.folder).toBe('/home/b/app');
    q.resolve(action!.id, { exitCode: 0, stdout: 'from b', stderr: '' }, 'pb');
    await expect(pending).resolves.toMatchObject({ result: { stdout: 'from b' } });
  });

  it('moves on when the origin declines, and reports why', async () => {
    const { q } = setup({ pa: 'pc-a', pb: 'pc-b' });
    const pending = q.request('box1', 'cp.fromHost', {}, { route });
    const [first] = await q.poll(5, 'pa');
    q.decline(first!.id, 'pa', 'no checkout of github.com/acme/app here');
    const [second] = await q.poll(5, 'pb');
    expect(second?.id).toBe(first!.id);
    q.decline(second!.id, 'pb', 'checkout folder /home/b/app is gone');
    // Every candidate tried: settles at once instead of waiting out the grace.
    await expect(pending).resolves.toEqual({
      kind: 'unreachable',
      reason: 'declined',
      tried: [
        {
          deviceId: 'pc-a',
          label: 'laptop',
          reason: 'declined',
          detail: 'no checkout of github.com/acme/app here',
        },
        {
          deviceId: 'pc-b',
          label: 'desk',
          reason: 'declined',
          detail: 'checkout folder /home/b/app is gone',
        },
      ],
    });
  });

  it('times out to the cache with every candidate named offline when none connects', async () => {
    const { q } = setup({ pz: 'pc-z' }, { graceMs: 20 });
    const pending = q.request('box1', 'cp.fromHost', {}, { route });
    expect(await q.poll(5, 'pz')).toEqual([]);
    const out = await pending;
    expect(out).toMatchObject({ kind: 'unreachable', reason: 'never-connected' });
    expect(out.kind === 'unreachable' && out.tried?.map((t) => t.reason)).toEqual([
      'offline',
      'offline',
    ]);
  });

  it('fails over when the origin takes the action and then goes away', async () => {
    const { q, advance } = setup({ pa: 'pc-a', pb: 'pc-b' });
    const pending = q.request('box1', 'cp.fromHost', {}, { route });
    const [taken] = await q.poll(5, 'pa');
    expect(taken).toBeDefined();
    // pc-a stops polling; pc-b keeps polling and picks the action up.
    advance(150);
    const [again] = await q.poll(5, 'pb');
    expect(again?.id).toBe(taken!.id);
    expect(again?.route?.folder).toBe('/home/b/app');
    // A late answer from the machine that went away does not settle it.
    expect(q.resolve(taken!.id, { exitCode: 0, stdout: 'late a', stderr: '' }, 'pa')).toBe(false);
    q.resolve(again!.id, { exitCode: 0, stdout: 'from b', stderr: '' }, 'pb');
    await expect(pending).resolves.toMatchObject({ result: { stdout: 'from b' } });
  });

  it('re-offers to a restarted relay on the same PC instead of skipping that PC', async () => {
    const { q, advance } = setup({ pa: 'pc-a', pb: 'pc-b' });
    const pending = q.request('box1', 'cp.fromHost', {}, { route });
    const [taken] = await q.poll(5, 'pa');
    advance(150);
    // The origin's relay restarted: a new poller id on the same device.
    q.identify('pa2', 'pc-a');
    q.touch('pb');
    const [again] = await q.poll(5, 'pa2');
    expect(again?.id).toBe(taken!.id);
    q.resolve(again!.id, { exitCode: 0, stdout: 'a again', stderr: '' }, 'pa2');
    await expect(pending).resolves.toMatchObject({ result: { stdout: 'a again' } });
  });

  it('does not let any caller settle a routed action without naming its poller', async () => {
    const { q } = setup({ pa: 'pc-a' });
    const pending = q.request('box1', 'cp.fromHost', {}, { route });
    const [action] = await q.poll(5, 'pa');
    expect(q.resolve(action!.id, { exitCode: 0, stdout: 'forged', stderr: '' })).toBe(false);
    expect(q.decline(action!.id)).toBe(false);
    expect(q.resolve(action!.id, { exitCode: 0, stdout: 'real', stderr: '' }, 'pb')).toBe(false);
    q.resolve(action!.id, { exitCode: 0, stdout: 'real', stderr: '' }, 'pa');
    await expect(pending).resolves.toMatchObject({ result: { stdout: 'real' } });
  });

  it('goes straight to the fallback when no machine may serve it', async () => {
    const { q } = setup({ pz: 'pc-z' });
    await expect(
      q.request('box1', 'cp.fromHost', {}, { route: { candidates: [] } }),
    ).resolves.toEqual({
      kind: 'unreachable',
      reason: 'never-connected',
      tried: [],
    });
  });

  it('waits for a present candidate between polls when the owner goes away', async () => {
    const { q, advance } = setup({ pa: 'pc-a', pb: 'pc-b' });
    const pending = q.request('box1', 'cp.fromHost', {}, { route });
    const [taken] = await q.poll(5, 'pa');
    // pc-a goes silent; pc-b is present but has no poll open when the sweep runs.
    advance(150);
    q.touch('pb');
    await new Promise((r) => setTimeout(r, 40));
    let settled = false;
    void pending.then(() => (settled = true));
    await new Promise((r) => setImmediate(r));
    expect(settled).toBe(false);
    const [again] = await q.poll(5, 'pb');
    expect(again?.id).toBe(taken!.id);
    q.resolve(again!.id, { exitCode: 0, stdout: 'b', stderr: '' }, 'pb');
    await expect(pending).resolves.toMatchObject({ result: { stdout: 'b' } });
  });

  it('never hands a routed action to a poller with no verified device', async () => {
    const { q } = setup({}, { graceMs: 20 });
    const pending = q.request('box1', 'cp.fromHost', {}, { route });
    expect(await q.poll(5, 'anonymous')).toEqual([]);
    await expect(pending).resolves.toMatchObject({ kind: 'unreachable' });
  });

  it('leaves an unrouted action open to any poller (boxes from before Phase 4)', async () => {
    const { q } = setup({ pz: 'pc-z' });
    const pending = q.request('box1', 'cp.fromHost', {});
    const [action] = await q.poll(5, 'pz');
    expect(action?.route).toBeUndefined();
    q.resolve(action!.id, { exitCode: 0, stdout: '', stderr: '' }, 'pz');
    await expect(pending).resolves.toMatchObject({ kind: 'result' });
  });
});

describe('HostReachQueue poller binding', () => {
  it('binds a poller id to the first device that uses it', () => {
    const q = new HostReachQueue();
    expect(q.identify('p1', 'pc-a')).toBe(true);
    expect(q.identify('p1', 'pc-a')).toBe(true);
    // Another device reusing the id is refused, and does not relabel it.
    expect(q.identify('p1', 'pc-b')).toBe(false);
    expect(q.deviceOf('p1')).toBe('pc-a');
  });

  it("a device cannot take another device's routed work by reusing its poller id", async () => {
    const { q } = setup({ pa: 'pc-a' });
    const pending = q.request('box1', 'cp.fromHost', {}, { route });
    expect(q.identify('pa', 'pc-z')).toBe(false);
    const [action] = await q.poll(5, 'pa');
    // Still pc-a's poller (the server refuses pc-z's request before polling).
    expect(action?.route?.folder).toBe('/Users/a/app');
    q.resolve(action!.id, { exitCode: 0, stdout: '', stderr: '' }, 'pa');
    await pending;
  });
});

describe('hostReachRouteFor', () => {
  const KEY = 'github.com/acme/app';
  const reg = {
    boxId: 'box1',
    repoKey: KEY,
    originUrl: 'git@github.com:acme/app.git',
    originMachineId: 'pc-a',
    originMachineLabel: 'laptop',
  };
  const checkouts = [
    {
      repoKey: KEY,
      machineId: 'pc-a',
      folder: '/Users/a/app',
      label: 'laptop',
      seenAt: '2026-11-20T00:00:00Z',
    },
    {
      repoKey: KEY,
      machineId: 'pc-b',
      folder: '/home/b/app',
      label: 'desk',
      seenAt: '2026-11-21T00:00:00Z',
    },
    {
      repoKey: 'github.com/acme/other',
      machineId: 'pc-c',
      folder: '/srv/other',
      label: 'srv',
      seenAt: '2026-11-22T00:00:00Z',
    },
  ];

  it('routes a repo-relative copy to the origin, then PCs with the repo', () => {
    const r = hostReachRouteFor(
      reg,
      'cp.fromHost',
      { sources: ['data.csv'], dest: '/workspace' },
      checkouts,
    );
    expect(r).toEqual({
      kind: 'routed',
      route: {
        repoKey: KEY,
        candidates: [
          { deviceId: 'pc-a', role: 'origin', label: 'laptop', folder: '/Users/a/app' },
          { deviceId: 'pc-b', role: 'has-repo', label: 'desk', folder: '/home/b/app' },
        ],
      },
    });
  });

  it('routes a host-absolute path to the origin only, and refuses a copy mixing one in', () => {
    const abs = hostReachRouteFor(
      reg,
      'cp.toHost',
      { sources: ['/workspace/out'], dest: '/Users/a/Downloads' },
      checkouts,
    );
    expect(abs.kind === 'routed' && abs.route.candidates.map((c) => c.deviceId)).toEqual(['pc-a']);
    const mixed = hostReachRouteFor(
      reg,
      'cp.fromHost',
      { sources: ['data.csv', '/Users/a/.npmrc'], dest: '/workspace' },
      checkouts,
    );
    // No single machine may serve both a repo file and an outside one.
    expect(mixed.kind).toBe('refused');
  });

  it('sends host tools to the origin only', () => {
    const r = hostReachRouteFor(reg, 'tool.exec', { tool: 'gh' }, checkouts);
    expect(r.kind === 'routed' && r.route.candidates).toEqual([
      { deviceId: 'pc-a', role: 'origin', label: 'laptop' },
    ]);
  });

  it('serves a hub-built box (no origin) from any PC with the repo', () => {
    const hub = { boxId: 'hb', repoKey: KEY };
    const r = hostReachRouteFor(
      hub,
      'cp.fromHost',
      { sources: ['x'], dest: '/workspace' },
      checkouts,
    );
    expect(r.kind === 'routed' && r.route.candidates.map((c) => c.deviceId)).toEqual([
      'pc-b',
      'pc-a',
    ]);
  });

  it('leaves a hub-built box nobody reported unrouted, and refuses an unservable mix', () => {
    const hub = { boxId: 'hb', repoKey: KEY };
    expect(hostReachRouteFor(hub, 'cp.fromHost', { sources: ['x'], dest: '/w' }, [])).toEqual({
      kind: 'unrouted',
    });
    const mixed = hostReachRouteFor(
      hub,
      'cp.fromHost',
      { sources: ['x', '/abs/y'], dest: '/w' },
      checkouts,
    );
    expect(mixed.kind).toBe('refused');
  });

  describe('an owned box', () => {
    // pc-a is Ada's, pc-b Bo's; pc-c is no device (the hub's own machine).
    const owners: Record<string, string | null> = { 'pc-a': 'u-a', 'pc-b': 'u-b' };
    const machineOwner = (id: string) => owners[id];
    const cp = { sources: ['data.csv'], dest: '/workspace' };

    it("asks only its owner's PCs, origin first", () => {
      const r = hostReachRouteFor(
        { ...reg, ownerUserId: 'u-a' },
        'cp.fromHost',
        cp,
        checkouts,
        machineOwner,
      );
      expect(r.kind === 'routed' && r.route.candidates.map((c) => c.deviceId)).toEqual(['pc-a']);
    });

    it("skips the old owner's origin PC after a reassign", () => {
      const r = hostReachRouteFor(
        { ...reg, ownerUserId: 'u-b' },
        'cp.fromHost',
        cp,
        checkouts,
        machineOwner,
      );
      expect(r.kind === 'routed' && r.route.candidates.map((c) => c.deviceId)).toEqual(['pc-b']);
    });

    it('goes to the cache when no PC of the owner holds the repo', () => {
      const r = hostReachRouteFor(
        { ...reg, ownerUserId: 'u-z' },
        'cp.fromHost',
        cp,
        checkouts,
        machineOwner,
      );
      expect(r).toEqual({ kind: 'routed', route: { repoKey: KEY, candidates: [] } });
    });

    it("refuses an origin-only request whose origin is someone else's now", () => {
      const r = hostReachRouteFor(
        { ...reg, ownerUserId: 'u-b' },
        'tool.exec',
        { tool: 'gh' },
        checkouts,
        machineOwner,
      );
      expect(r.kind).toBe('refused');
      const mine = hostReachRouteFor(
        { ...reg, ownerUserId: 'u-a' },
        'tool.exec',
        { tool: 'gh' },
        checkouts,
        machineOwner,
      );
      expect(mine.kind === 'routed' && mine.route.candidates.map((c) => c.deviceId)).toEqual([
        'pc-a',
      ]);
    });

    // Each person's enrolled computers, as the hub's `devicesOf` lists them.
    const devices: Record<string, { id: string; label: string }[]> = {
      'u-a': [{ id: 'pc-a', label: 'laptop' }],
      'u-b': [
        { id: 'pc-b', label: 'desk' },
        { id: 'pc-b2', label: 'b-laptop' },
      ],
    };

    // Bug: a box created through the API has no creating computer, and its
    // owner's PC never reported the repo: the copy was left to "any PC", every
    // PC declined it as unknown, and the box got `never-connected`.
    it("routes a box made through the API to its owner's computers, then the cache", () => {
      const api = { boxId: 'api', repoKey: KEY, ownerUserId: 'u-b' };
      const r = hostReachRouteFor(api, 'cp.fromHost', cp, [], machineOwner, devices['u-b']);
      expect(r).toEqual({
        kind: 'routed',
        route: {
          repoKey: KEY,
          candidates: [
            { deviceId: 'pc-b', role: 'owner', label: 'desk' },
            { deviceId: 'pc-b2', role: 'owner', label: 'b-laptop' },
          ],
        },
      });
      // A reported checkout still goes first, with its folder; no one else's PC.
      const withRepo = hostReachRouteFor(
        api,
        'cp.fromHost',
        cp,
        checkouts,
        machineOwner,
        devices['u-b'],
      );
      expect(withRepo.kind === 'routed' && withRepo.route.candidates).toEqual([
        { deviceId: 'pc-b', role: 'has-repo', label: 'desk', folder: '/home/b/app' },
        { deviceId: 'pc-b2', role: 'owner', label: 'b-laptop' },
      ]);
      // A host path, with no creating computer to own it: the owner's computers.
      const abs = hostReachRouteFor(
        api,
        'cp.fromHost',
        { sources: ['/home/b/notes.txt'], dest: '/workspace' },
        [],
        machineOwner,
        devices['u-b'],
      );
      expect(abs.kind === 'routed' && abs.route.candidates.map((c) => c.deviceId)).toEqual([
        'pc-b',
        'pc-b2',
      ]);
    });

    it("after a reassign, asks the new owner's computers and never the old owner's", () => {
      const moved = { ...reg, ownerUserId: 'u-b' };
      const rel = hostReachRouteFor(moved, 'cp.fromHost', cp, [], machineOwner, devices['u-b']);
      expect(rel.kind === 'routed' && rel.route.candidates.map((c) => c.deviceId)).toEqual([
        'pc-b',
        'pc-b2',
      ]);
      // A host path was refused outright before; now it is the new owner's to serve.
      const abs = hostReachRouteFor(
        moved,
        'cp.toHost',
        { sources: ['/workspace/out'], dest: '/home/b/out' },
        checkouts,
        machineOwner,
        devices['u-b'],
      );
      expect(abs.kind === 'routed' && abs.route.candidates.map((c) => c.deviceId)).toEqual([
        'pc-b',
        'pc-b2',
      ]);
      // The creating computer is still first while it is the owner's.
      const own = hostReachRouteFor(
        { ...reg, ownerUserId: 'u-a' },
        'cp.toHost',
        { sources: ['/workspace/out'], dest: '/Users/a/out' },
        checkouts,
        machineOwner,
        devices['u-a'],
      );
      expect(own.kind === 'routed' && own.route.candidates).toEqual([
        { deviceId: 'pc-a', role: 'origin', label: 'laptop' },
      ]);
    });

    it('keeps the previous routing for an owner with no enrolled computers, and for host tools', () => {
      // An owner whose computers enrolled before devices had owners: unchanged.
      const api = { boxId: 'api', repoKey: KEY, ownerUserId: 'u-z' };
      expect(hostReachRouteFor(api, 'cp.fromHost', cp, [], machineOwner, [])).toEqual({
        kind: 'unrouted',
      });
      // A host tool runs only where its grant is; the owner's other computers are
      // a different program, so a box with no origin is routed as before.
      const tool = { boxId: 'api', repoKey: KEY, ownerUserId: 'u-b' };
      expect(
        hostReachRouteFor(tool, 'tool.exec', { tool: 'gh' }, [], machineOwner, devices['u-b']),
      ).toEqual({ kind: 'unrouted' });
    });

    it('routes as before without device owners, or for a box with no owner', () => {
      const unowned = hostReachRouteFor(reg, 'cp.fromHost', cp, checkouts, machineOwner);
      expect(unowned.kind === 'routed' && unowned.route.candidates.map((c) => c.deviceId)).toEqual([
        'pc-a',
        'pc-b',
      ]);
      const noDevices = hostReachRouteFor(
        { ...reg, ownerUserId: 'u-b' },
        'cp.fromHost',
        cp,
        checkouts,
      );
      expect(
        noDevices.kind === 'routed' && noDevices.route.candidates.map((c) => c.deviceId),
      ).toEqual(['pc-a', 'pc-b']);
    });
  });

  it('leaves a box with neither an origin nor a checkout unrouted', () => {
    expect(
      hostReachRouteFor({ boxId: 'old' }, 'cp.fromHost', { sources: ['x'], dest: '/w' }, []),
    ).toEqual({
      kind: 'unrouted',
    });
    expect(hostReachRouteFor({ boxId: 'old' }, 'tool.exec', {}, checkouts)).toEqual({
      kind: 'unrouted',
    });
  });
});

describe('HostReachQueue presence over a stream', () => {
  it('counts a device with an open stream as present, however long since its heartbeat', async () => {
    let now = 1_000;
    const q = new HostReachQueue({ graceMs: 10_000, reachTimeoutMs: 100, now: () => now });
    q.identify('sa', 'pc-a');
    const got: string[] = [];
    const unsubscribe = q.subscribe('sa', (actions) => got.push(...actions.map((a) => a.id)));
    // Longer than the reach window with no heartbeat (a 15s heartbeat against a
    // 10s `relay.hostReachTimeoutMs`): the open stream still makes it present.
    now += 500;
    const pending = q.request(
      'box1',
      'cp.fromHost',
      {},
      {
        route: { candidates: [{ deviceId: 'pc-a', folder: '/a' }] },
      },
    );
    await new Promise((r) => setImmediate(r));
    expect(got).toHaveLength(1);
    q.resolve(got[0]!, { exitCode: 0, stdout: '', stderr: '' }, 'sa');
    await expect(pending).resolves.toMatchObject({ kind: 'result' });
    unsubscribe();
  });
});

describe('HostReachQueue failover when the origin dies silently', () => {
  it('hands the action to an already-connected PC once the origin lapses (no poll announces it)', async () => {
    let now = 1_000;
    const q = new HostReachQueue({
      graceMs: 10_000,
      reachTimeoutMs: 100,
      sweepIntervalMs: 10,
      now: () => now,
    });
    // pc-a polled a moment ago (so it still counts as present), then its relay died.
    q.identify('pa', 'pc-a');
    q.touch('pa');
    // pc-b is connected over the stream and stays that way.
    q.identify('sb', 'pc-b');
    const got: string[] = [];
    q.subscribe('sb', (actions) => got.push(...actions.map((a) => a.route?.folder ?? '?')));
    const pending = q.request(
      'box1',
      'cp.fromHost',
      {},
      {
        route: {
          candidates: [
            { deviceId: 'pc-a', folder: '/a' },
            { deviceId: 'pc-b', folder: '/b' },
          ],
        },
      },
    );
    await new Promise((r) => setTimeout(r, 20));
    // pc-a is the target while it looks present: pc-b is not offered it yet.
    expect(got).toEqual([]);
    now += 150; // pc-a lapses
    await new Promise((r) => setTimeout(r, 40)); // a sweep runs
    expect(got).toEqual(['/b']);
    void pending;
    q.stop();
  });
});

describe('review 426: routing classification', () => {
  const KEY = 'github.com/acme/app';
  const rows = [
    {
      repoKey: KEY,
      machineId: 'pc-a',
      folder: '/Users/a/app',
      label: 'laptop',
      seenAt: '2026-11-22T00:00:00Z',
    },
    {
      repoKey: KEY,
      machineId: 'pc-a',
      folder: '/Users/a/app-feature',
      label: 'laptop',
      seenAt: '2026-11-20T00:00:00Z',
    },
    {
      repoKey: KEY,
      machineId: 'pc-b',
      folder: '/home/b/app',
      label: 'desk',
      seenAt: '2026-11-21T00:00:00Z',
    },
  ];
  const reg = {
    boxId: 'box1',
    repoKey: KEY,
    originMachineId: 'pc-a',
    worktrees: [{ containerPath: '/workspace', hostMainRepo: '/Users/a/app-feature', branch: 'b' }],
  };
  const cp = (sources: string[]) => ({ sources, dest: '/workspace' });

  it('gives the origin the checkout the box was seeded from, not its newest row (1)', () => {
    const r = hostReachRouteFor(reg, 'cp.fromHost', cp(['data.csv']), rows);
    expect(r.kind === 'routed' && r.route.candidates[0]).toMatchObject({
      deviceId: 'pc-a',
      role: 'origin',
      folder: '/Users/a/app-feature',
    });
    expect(r.kind === 'routed' && r.route.candidates[1]).toMatchObject({
      deviceId: 'pc-b',
      role: 'has-repo',
    });
  });

  it('routes ~ and ~/x to the origin only (2)', () => {
    for (const p of ['~/.ssh/id_rsa', '~']) {
      const r = hostReachRouteFor(reg, 'cp.fromHost', cp([p]), rows);
      expect(r.kind === 'routed' && r.route.candidates.map((c) => c.deviceId), p).toEqual(['pc-a']);
    }
  });

  it('routes a host path spelled /workspace/x to the origin only, like any absolute path (8)', () => {
    const r = hostReachRouteFor(
      reg,
      'cp.toHost',
      { sources: ['/workspace/out'], dest: '/workspace/x' },
      rows,
    );
    expect(r.kind === 'routed' && r.route.candidates.map((c) => c.deviceId)).toEqual(['pc-a']);
  });

  it('keeps a pre-#424 registration WITH an originUrl unrouted when no PC reported its repo (3)', () => {
    const old = { boxId: 'old', originUrl: 'git@github.com:acme/app.git' };
    expect(hostReachRouteFor(old, 'cp.fromHost', cp(['data.csv']), [])).toEqual({
      kind: 'unrouted',
    });
    expect(hostReachRouteFor(old, 'cp.fromHost', cp(['/abs/x']), [])).toEqual({ kind: 'unrouted' });
    // ...and routes it to the PCs that did report the repo once one has.
    const routed = hostReachRouteFor(old, 'cp.fromHost', cp(['data.csv']), rows);
    expect(routed.kind === 'routed' && routed.route.candidates.map((c) => c.deviceId)).toEqual([
      'pc-a',
      'pc-b',
    ]);
  });
});

describe('review 426: a re-offer withdraws what the previous holder raised (7)', () => {
  it('reports the poller an action was taken back from', async () => {
    let now = 1_000;
    const reoffers: Array<[string, string]> = [];
    const q = new HostReachQueue({
      graceMs: 10_000,
      reachTimeoutMs: 100,
      sweepIntervalMs: 10,
      now: () => now,
      onReoffer: (id, prev) => reoffers.push([id, prev]),
    });
    q.identify('pa', 'pc-a');
    q.touch('pa');
    q.identify('pb', 'pc-b');
    q.touch('pb');
    const pending = q.request('box1', 'cp.fromHost', {}, { route });
    const [taken] = await q.poll(5, 'pa');
    now += 150;
    const [again] = await q.poll(5, 'pb');
    expect(again?.id).toBe(taken!.id);
    expect(reoffers).toEqual([[taken!.id, 'pa']]);
    q.resolve(again!.id, { exitCode: 0, stdout: '', stderr: '' }, 'pb');
    await pending;
  });
});

describe('sign-off of #426: origin folder of a hub-built box', () => {
  it('routes to the registered origin folder, never the worker clone', () => {
    const KEY = 'github.com/acme/app';
    const b = candidateBoxFromRegistration({
      boxId: 'hb',
      repoKey: KEY,
      originMachineId: 'pc-a',
      originFolder: '/Users/a/app',
      worktrees: [
        { containerPath: '/workspace', hostMainRepo: '/tmp/agentbox-hub-worker-j1', branch: 'b' },
      ],
    });
    expect(b.repos[0]?.originFolder).toBe('/Users/a/app');
    const noFolder = candidateBoxFromRegistration({
      boxId: 'hb',
      repoKey: KEY,
      originMachineId: 'pc-a',
      worktrees: [
        { containerPath: '/workspace', hostMainRepo: '/tmp/agentbox-hub-worker-j1', branch: 'b' },
      ],
    });
    expect(noFolder.repos[0]?.originFolder).toBeUndefined();
  });

  it('keeps the first origin folder across re-registers, with its machine', () => {
    const first = mergeRegistrationOrigin(
      { originMachineId: 'pc-a', originFolder: '/Users/a/app' },
      undefined,
    );
    expect(first.originFolder).toBe('/Users/a/app');
    expect(
      mergeRegistrationOrigin({ originMachineId: 'pc-b', originFolder: '/b' }, first),
    ).toMatchObject({
      originMachineId: 'pc-a',
      originFolder: '/Users/a/app',
    });
  });
});

describe('download.* routing (multi-PC follow-up)', () => {
  const KEY = 'github.com/acme/app';
  const rows = [
    {
      repoKey: KEY,
      machineId: 'pc-a',
      folder: '/Users/a/app',
      label: 'laptop',
      seenAt: '2026-11-22T00:00:00Z',
    },
    {
      repoKey: KEY,
      machineId: 'pc-b',
      folder: '/home/b/app',
      label: 'desk',
      seenAt: '2026-11-23T00:00:00Z',
    },
  ];
  it('goes to the origin only, never to another PC with the repo', () => {
    const r = hostReachRouteFor(
      {
        boxId: 'b',
        repoKey: KEY,
        originMachineId: 'pc-a',
        originFolder: '/Users/a/app',
      },
      'download.workspace',
      { kind: 'workspace' },
      rows,
    );
    expect(r.kind === 'routed' && r.route.candidates).toEqual([
      { deviceId: 'pc-a', role: 'origin', label: 'laptop', folder: '/Users/a/app' },
    ]);
  });
  it('is refused for a box with no origin machine: no PC is the right one to overwrite', () => {
    const r = hostReachRouteFor({ boxId: 'b', repoKey: KEY }, 'download.workspace', {}, rows);
    expect(r.kind).toBe('refused');
    expect(r.kind === 'refused' && r.error).toMatch(/no recorded computer it was created from/);
  });
});
