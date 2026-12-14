import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  ACTIVITY_TYPES,
  configureActivityBoxContext,
  configureActivityLedger,
  recordBoxPushed,
  SqliteActivityStore,
  type ActivityStore,
} from '@agentbox/relay';
import { LIFECYCLE_ERROR_CATEGORIES, LIFECYCLE_STEPS } from '@agentbox/core';
import {
  ACTIVITY_EVENT_TYPE_VALUES,
  LIFECYCLE_ERROR_CATEGORY_NAMES,
  LIFECYCLE_STEP_NAMES,
} from '@agentbox/hub-api';
import {
  activityBoxContext,
  sweepActivityPrs,
  withBoxActivity,
} from '../app/(approvals)/lib/activity';
import { GET as getActivity } from '../app/(approvals)/api/v1/activity/route';
import { backgroundSettled } from '../lib/background';
import { measurePushResult } from '../app/(boxes)/lib/push-measure';
import type { BackendDeps, GhExec, TimelineBoxFact } from '../lib/backend-deps';
import type { HubBackend } from '../lib/boxes/backend-types';
import { timelineMeta } from '../lib/timeline-actor';

let store: ActivityStore;

const FACT: TimelineBoxFact = {
  id: 'box1',
  name: 'smoke',
  branches: ['agentbox/smoke'],
  agent: 'claude',
  provider: 'docker',
  account: 'claude/work',
  projectRoot: '/nonexistent/agentbox-activity-test',
  projectId: 'p1',
  originUrl: 'git@github.com:acme/storefront.git',
};

function deps(over: Partial<BackendDeps> = {}): BackendDeps {
  return {
    notify: () => {},
    liveBoxIds: async () => new Set(['box1']),
    jobs: async () => [],
    hostname: () => 'laptop',
    machineId: () => 'm-laptop',
    boxFact: async (id: string) => (id === 'box1' ? FACT : undefined),
    ...over,
  };
}

/** The routes the ledger wraps, all succeeding; `destroy` drops the record like the real one. */
/** What git prints for a push of the box's branch from `a1b2c3d` to `e4f5a6b`. */
const PUSHED =
  'To github.com:acme/storefront.git\n   a1b2c3d..e4f5a6b  agentbox/smoke -> agentbox/smoke\n';

function fakeHub(
  onDestroy?: () => void,
  output: { push?: string; land?: string } = {},
): HubBackend {
  const ok = async () => ({ ok: true as const });
  return {
    create: async () => ({ ok: true as const, jobId: 'j42' }),
    start: ok,
    stop: ok,
    pause: ok,
    resume: ok,
    destroy: async () => {
      onDestroy?.();
      return { ok: true as const };
    },
    gitPush: async () => ({ ok: true as const, stdout: '', stderr: output.push ?? PUSHED }),
    gitPushHost: async () => ({ ok: true as const, stdout: '', stderr: output.land ?? '' }),
    createCheckpoint: async () => ({
      ok: true as const,
      name: 'c1',
      kind: 'layered',
      ref: 'r',
      provider: 'docker',
    }),
  } as unknown as HubBackend;
}

beforeEach(async () => {
  store = new SqliteActivityStore(':memory:');
  await store.migrate();
  configureActivityLedger(store);
});

afterEach(async () => {
  configureActivityLedger(null);
  configureActivityBoxContext(null);
  await store.close();
});

describe('the box routes, recorded for a box in no workspace', () => {
  it('records a pause/resume pair with the box context, in order', async () => {
    const d = deps();
    configureActivityBoxContext(activityBoxContext(d));
    const hub = withBoxActivity(fakeHub(), d);
    await hub.pause('box1');
    await backgroundSettled();
    // Rows of one millisecond tie on `at` and break by id, so start the resume
    // in a later millisecond than the pause.
    const pausedAt = Date.parse((await store.list())[0]!.at);
    while (Date.now() <= pausedAt) await new Promise((r) => setImmediate(r));
    await hub.resume('box1', { stamp: { actor: 'manager', managerId: 'm1' } });
    await backgroundSettled();
    const rows = await store.list();
    expect(rows.map((r) => r.type)).toEqual(['box.paused', 'box.resumed']);
    expect(rows[0]).toMatchObject({
      boxId: 'box1',
      boxName: 'smoke',
      provider: 'docker',
      agent: 'claude',
      account: 'claude/work',
      branch: 'agentbox/smoke',
      projectKey: 'github.com/acme/storefront',
      actor: 'human',
    });
    expect(rows[1]?.actor).toBe('manager');
  });

  it('records a failed op as box.op-failed, and nothing for a create still in flight', async () => {
    const d = deps();
    const failing = {
      ...fakeHub(),
      stop: async () => ({ ok: false as const, error: 'nope' }),
      resume: async () => ({
        ok: false as const,
        error: 'ssh: connect to host 1.2.3.4 port 22: Connection timed out',
      }),
      createCheckpoint: async () => ({
        ok: false as const,
        error: 'hetzner 403 resource_limit_exceeded: image limit exceeded',
      }),
    } as unknown as HubBackend;
    const hub = withBoxActivity(failing, d);
    await hub.stop('box1');
    await hub.resume('box1');
    await hub.createCheckpoint('box1', {});
    await hub.start('job:abc');
    // The hub's own refusal is flagged and never recorded.
    const refusing = withBoxActivity(
      {
        ...fakeHub(),
        pause: async () => ({
          ok: false as const,
          error: 'box box1 not found',
          refused: true as const,
        }),
      } as unknown as HubBackend,
      d,
    );
    await refusing.pause('box1');
    await hub.stop('job:abc');
    await backgroundSettled();
    const rows = await store.list();
    // Rows of one millisecond tie on `at` and break by a random id.
    expect(rows.map((r) => [r.type, r.op, r.errorCategory]).sort()).toEqual([
      ['box.op-failed', 'checkpoint', 'quota'],
      ['box.op-failed', 'resume', 'network'],
      ['box.op-failed', 'stop', 'unknown'],
    ]);
    for (const r of rows) expect(r.durationMs).toEqual(expect.any(Number));
    // The free text stays off the ledger.
    expect(JSON.stringify(rows)).not.toContain('1.2.3.4');
  });

  it('records failures whose text only looks like a refusal', async () => {
    const d = deps();
    const failing = {
      ...fakeHub(),
      start: async () => ({
        ok: false as const,
        error: 'ssh: connect to host 203.0.113.7 port 22: Connection refused',
      }),
      stop: async () => ({
        ok: false as const,
        error: 'Error response from daemon: container agentbox-smoke is not running',
      }),
      gitPush: async () => ({
        ok: false as const,
        error:
          '! [remote rejected] agentbox/smoke -> agentbox/smoke (refusing to allow an OAuth App to create or update workflow `.github/workflows/ci.yml` without `workflow` scope)',
      }),
    } as unknown as HubBackend;
    const hub = withBoxActivity(failing, d);
    await hub.start('box1');
    await hub.stop('box1');
    await hub.gitPush('box1');
    await backgroundSettled();
    const rows = await store.list();
    expect(rows.map((r) => [r.type, r.op, r.errorCategory]).sort()).toEqual([
      ['box.op-failed', 'push', 'auth'],
      ['box.op-failed', 'start', 'network'],
      ['box.op-failed', 'stop', 'unknown'],
    ]);
  });

  it('a remote-docker create records remote-docker, never the alias, and no location', async () => {
    const hub = withBoxActivity(fakeHub(), deps());
    await hub.create({ projectId: 'p1', agent: 'none', provider: 'docker:buildbox' });
    await hub.create({
      projectId: 'p1',
      agent: 'none',
      provider: 'docker',
      opts: { remoteHost: 'buildbox' },
    });
    await backgroundSettled();
    const rows = await store.list();
    expect(rows).toHaveLength(1); // both creates answered the same job id
    expect(rows[0]).toMatchObject({ type: 'box.created', provider: 'remote-docker' });
    expect(rows[0]?.location).toBeUndefined();
    expect(JSON.stringify(rows)).not.toContain('buildbox');
  });

  it('times a lifecycle op and records a checkpoint', async () => {
    const d = deps();
    const hub = withBoxActivity(fakeHub(), d);
    await hub.start('box1');
    await hub.createCheckpoint('box1', {});
    await backgroundSettled();
    const rows = await store.list();
    expect(rows.map((r) => r.type).sort()).toEqual(['box.checkpointed', 'box.started']);
    for (const r of rows) expect(r.durationMs).toEqual(expect.any(Number));
  });

  it('names a destroyed box from the record it read before the destroy', async () => {
    let gone = false;
    const d = deps({ boxFact: async (id) => (id === 'box1' && !gone ? FACT : undefined) });
    configureActivityBoxContext(activityBoxContext(d));
    const hub = withBoxActivity(
      fakeHub(() => (gone = true)),
      d,
    );
    await hub.destroy('box1');
    await backgroundSettled();
    const rows = await store.list();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ type: 'box.destroyed', boxName: 'smoke', provider: 'docker' });
  });

  it('records a create under the timeline key, and a host push measured in the box', async () => {
    const d = deps({
      boxPushStat: async () => ({ additions: 5, deletions: 1, commits: 2, filesChanged: 3 }),
    });
    const hub = withBoxActivity(
      fakeHub(undefined, { land: ' * [new branch]      agentbox/smoke -> review/one\n' }),
      d,
    );
    await hub.create({
      agent: 'codex',
      name: 'n1',
      provider: 'hetzner',
      repoUrl: 'https://github.com/acme/x',
    });
    await hub.gitPushHost('box1', { as: 'review/one' });
    await backgroundSettled();
    const rows = await store.list();
    expect(rows.find((r) => r.type === 'box.created')).toMatchObject({
      id: 'job:j42:created',
      jobId: 'j42',
      boxName: 'n1',
      agent: 'codex',
      provider: 'hetzner',
    });
    expect(rows.find((r) => r.type === 'git.push')).toMatchObject({
      boxId: 'box1',
      branch: 'review/one',
      hostOnly: true,
      commits: 2,
      filesChanged: 3,
      additions: 5,
      deletions: 1,
    });
  });
});

describe('GET /api/v1/activity', () => {
  const get = (q: string): Promise<Response> =>
    getActivity(new Request(`http://hub/api/v1/activity${q}`));

  afterEach(() => {
    globalThis.__AGENTBOX_HUB_ACTIVITY = undefined;
  });

  it('answers 503 with no ledger, filters by type, and keeps the newest with order=desc', async () => {
    expect((await get('')).status).toBe(503);
    globalThis.__AGENTBOX_HUB_ACTIVITY = store;
    const hub = withBoxActivity(fakeHub(), deps());
    for (const op of ['pause', 'resume', 'pause', 'resume'] as const) {
      await hub[op]('box1');
      await backgroundSettled();
      await new Promise((r) => setTimeout(r, 2));
    }
    const resumed = (await (await get('?type=box.resumed')).json()) as {
      events: { type: string; at: string }[];
    };
    expect(resumed.events.map((e) => e.type)).toEqual(['box.resumed', 'box.resumed']);
    const all = (await (await get('?limit=2')).json()) as { events: { at: string }[] };
    const newest = (await (await get('?limit=2&order=desc')).json()) as {
      events: { at: string; type: string }[];
      truncated: boolean;
    };
    expect(newest.truncated).toBe(true);
    expect(newest.events.map((e) => e.type)).toEqual(['box.paused', 'box.resumed']);
    expect(newest.events[0]!.at > all.events[1]!.at).toBe(true);
  });

  it('refuses a malformed time, type, order or limit', async () => {
    globalThis.__AGENTBOX_HUB_ACTIVITY = store;
    for (const q of [
      '?since=7',
      '?until=yesterday',
      '?type=box.exploded',
      '?order=up',
      '?limit=0',
    ]) {
      expect((await get(q)).status, q).toBe(400);
    }
    expect((await get('?since=7d&until=2099-01-01')).status).toBe(200);
  });

  it('answers a failing store with the error envelope', async () => {
    globalThis.__AGENTBOX_HUB_ACTIVITY = {
      ...store,
      list: () => Promise.reject(new Error('pg down')),
    } as ActivityStore;
    const res = await get('');
    expect(res.status).toBe(503);
    expect(((await res.json()) as { error: { message: string } }).error.message).toMatch(/pg down/);
  });

  it('documents exactly the ledger types', () => {
    expect([...ACTIVITY_EVENT_TYPE_VALUES]).toEqual([...ACTIVITY_TYPES]);
  });

  it("documents exactly core's step names and error categories", () => {
    expect(LIFECYCLE_STEP_NAMES).toEqual([...LIFECYCLE_STEPS]);
    expect(LIFECYCLE_ERROR_CATEGORY_NAMES).toEqual([...LIFECYCLE_ERROR_CATEGORIES]);
  });
});

describe('the PR sweep for boxes outside a workspace', () => {
  it("files another organization's PRs under it", async () => {
    const other = { organizationId: 'org_other', teamId: null };
    await store.append(
      [
        {
          id: 'w-other',
          type: 'git.push',
          at: new Date(Date.now() - 86_400_000).toISOString(),
          boxId: 'box-o',
          branch: 'agentbox/o',
          repoUrl: 'git@github.com:acme/o.git',
          projectKey: 'github.com/acme/o',
          source: 'live',
        },
      ],
      other,
    );
    const gh: GhExec = async () => ({
      exitCode: 0,
      stderr: '',
      stdout: JSON.stringify([
        {
          number: 1,
          title: 't',
          url: 'https://github.com/acme/o/pull/1',
          headRefName: 'agentbox/o',
          baseRefName: 'main',
          state: 'OPEN',
          createdAt: new Date().toISOString(),
        },
      ]),
    });
    expect(await sweepActivityPrs({ ledger: store, gh })).toBe(1);
    expect(await store.list({ types: ['pr.opened'] })).toEqual([]);
    expect((await store.list({ types: ['pr.opened'] }, other)).map((e) => e.boxId)).toEqual([
      'box-o',
    ]);
  });

  it('records the PRs of the branches the ledger knows, once, under the sync keys', async () => {
    await store.append([
      {
        id: 'r1',
        type: 'box.ready',
        // Before the PR below is opened and merged, as a box's work is.
        at: new Date(Date.now() - 10 * 86_400_000).toISOString(),
        boxId: 'box1',
        boxName: 'smoke',
        branch: 'agentbox/smoke',
        repoUrl: 'git@github.com:acme/storefront.git',
        projectKey: 'github.com/acme/storefront',
        source: 'live',
      },
    ]);
    const calls: string[][] = [];
    const gh: GhExec = async (args) => {
      calls.push(args);
      return {
        exitCode: 0,
        stderr: '',
        stdout: JSON.stringify([
          {
            number: 7,
            title: 't',
            url: 'https://github.com/Acme/Storefront/pull/7',
            headRefName: 'agentbox/smoke',
            baseRefName: 'main',
            state: 'MERGED',
            createdAt: new Date(Date.now() - 5 * 86_400_000).toISOString(),
            mergedAt: new Date(Date.now() - 4 * 86_400_000).toISOString(),
          },
          {
            number: 8,
            title: 'someone else',
            url: 'https://github.com/Acme/Storefront/pull/8',
            headRefName: 'feature/other',
            baseRefName: 'main',
            state: 'OPEN',
          },
        ]),
      };
    };
    expect(await sweepActivityPrs({ ledger: store, gh })).toBe(2);
    expect(calls[0]).toContain('acme/storefront');
    const prs = await store.list({ types: ['pr.opened', 'pr.merged'] });
    expect(prs.map((p) => p.id)).toEqual([
      'pr:Acme/Storefront#7:opened',
      'pr:Acme/Storefront#7:merged',
    ]);
    expect(prs[1]).toMatchObject({ boxId: 'box1', boxName: 'smoke', pr: { number: 7 } });
    // Merged: the branch is done, and gh is not asked again.
    expect(await sweepActivityPrs({ ledger: store, gh })).toBe(0);
    expect(calls).toHaveLength(1);
  });

  it('leaves a repo a workspace names to the workspace sync', async () => {
    await store.append([
      {
        id: 'r1',
        type: 'git.push',
        at: new Date().toISOString(),
        boxId: 'box1',
        branch: 'agentbox/smoke',
        repoUrl: 'git@github.com:acme/storefront.git',
        projectKey: 'github.com/acme/storefront',
        source: 'live',
      },
    ]);
    let calls = 0;
    const gh: GhExec = async () => {
      calls += 1;
      return { exitCode: 0, stderr: '', stdout: '[]' };
    };
    await sweepActivityPrs({
      ledger: store,
      gh,
      skipRepos: new Set(['github.com/acme/storefront']),
    });
    expect(calls).toBe(0);
    await sweepActivityPrs({ ledger: store, gh });
    expect(calls).toBe(1);
  });
});

describe('a reopened branch', () => {
  it('is asked about again once work follows its merge', async () => {
    const at = (d: number): string => new Date(Date.now() - d * 3_600_000).toISOString();
    const common = {
      boxId: 'box1',
      branch: 'agentbox/smoke',
      repoUrl: 'git@github.com:acme/storefront.git',
      projectKey: 'github.com/acme/storefront',
      source: 'live' as const,
    };
    await store.append([
      { ...common, id: 'p1', type: 'git.push', at: at(5) },
      {
        ...common,
        id: 'pr:acme/storefront#7:merged',
        type: 'pr.merged',
        at: at(4),
        pr: { repo: 'acme/storefront', number: 7 },
      },
    ]);
    let calls = 0;
    const gh: GhExec = async () => {
      calls += 1;
      return { exitCode: 0, stderr: '', stdout: '[]' };
    };
    await sweepActivityPrs({ ledger: store, gh });
    expect(calls).toBe(0);
    await store.append([{ ...common, id: 'p2', type: 'git.push', at: at(1) }]);
    await sweepActivityPrs({ ledger: store, gh });
    expect(calls).toBe(1);
  });
});

describe('a push through the hub route', () => {
  const FULL = 'e4f5a6b'.padEnd(40, '0');

  it('measures from the old tip git printed, reading nothing before the push', async () => {
    const calls: string[] = [];
    const d = deps({
      boxRefTip: async (_id, ref) => {
        calls.push(`tip ${ref}`);
        return FULL;
      },
      boxPushStat: async (_id, opts) => {
        calls.push(`stat ${opts?.before ?? '-'}`);
        return { additions: 1, deletions: 0, commits: 1, filesChanged: 1 };
      },
    });
    const hub = withBoxActivity(
      {
        ...fakeHub(),
        gitPush: async () => {
          calls.push('push');
          return { ok: true as const, stdout: '', stderr: PUSHED };
        },
      } as HubBackend,
      d,
    );
    await hub.gitPush('box1');
    await backgroundSettled();
    expect(calls).toEqual(['push', 'stat a1b2c3d', 'tip e4f5a6b']);
    const rows = await store.list({ types: ['git.push'] });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: `push:box1:${FULL}`, commits: 1, actor: 'human' });
  });

  it('keeps one row when a direct box also reports the push itself', async () => {
    const d = deps({ boxRefTip: async () => FULL });
    const hub = withBoxActivity(fakeHub(), d);
    await hub.gitPush('box1');
    await backgroundSettled();
    // The relay's row for the box's own report of the same push (`recordBoxPushed`).
    await recordBoxPushed(
      { boxId: 'box1', boxName: 'smoke', hostPath: '' },
      { branch: 'agentbox/smoke', after: FULL },
    );
    // A new ctl marks the report; the relay drops it.
    await recordBoxPushed(
      { boxId: 'box1', boxName: 'smoke', hostPath: '' },
      { branch: 'agentbox/smoke', after: 'f'.repeat(40), hostInitiated: true },
    );
    expect(await store.list({ types: ['git.push'] })).toHaveLength(1);
  });

  it('records no landing when git landed nothing', async () => {
    const hub = withBoxActivity(fakeHub(undefined, { land: '' }), deps());
    await hub.gitPushHost('box1');
    await backgroundSettled();
    expect(await store.list({ types: ['git.push'] })).toHaveLength(0);
  });

  it('measures once for the timeline and the ledger', async () => {
    let stats = 0;
    const d = deps({
      boxPushStat: async () => {
        stats += 1;
        return { additions: 1, deletions: 0, commits: 1, filesChanged: 1 };
      },
    });
    const res = { ok: true as const, stderr: PUSHED };
    const [a, b] = await Promise.all([
      measurePushResult(d, FACT, {}, res),
      measurePushResult(d, FACT, {}, res),
    ]);
    expect(stats).toBe(1);
    expect(a).toBe(b);
  });
});

describe('the person behind a row', () => {
  afterEach(() => {
    globalThis.__AGENTBOX_HUB_ACTIVITY = undefined;
  });

  it('records the signed-in user on every row a request causes, and none without one', async () => {
    const hub = withBoxActivity(fakeHub(), deps());
    const by = { stamp: { actor: 'human' as const }, actorUserId: 'u1' };
    await hub.create({ projectId: 'p1', agent: 'none', provider: 'docker' }, by);
    await hub.start('box1', by);
    await hub.createCheckpoint('box1', {}, by);
    await hub.gitPush('box1', undefined, by);
    await hub.destroy('box1', undefined, by);
    await hub.stop('box1');
    await backgroundSettled();
    const rows = await store.list();
    const users = Object.fromEntries(rows.map((r) => [r.type, r.actorUserId ?? null]));
    expect(users).toEqual({
      'box.created': 'u1',
      'box.started': 'u1',
      'box.checkpointed': 'u1',
      'git.push': 'u1',
      'box.destroyed': 'u1',
      'box.stopped': null,
    });
    expect(rows.find((r) => r.type === 'box.stopped')).not.toHaveProperty('actorUserId');
  });

  it('a failed op names the user too', async () => {
    const failing = {
      ...fakeHub(),
      stop: async () => ({ ok: false as const, error: 'nope' }),
    } as unknown as HubBackend;
    await withBoxActivity(failing, deps()).stop('box1', { actorUserId: 'u2' });
    await backgroundSettled();
    expect((await store.list())[0]).toMatchObject({ type: 'box.op-failed', actorUserId: 'u2' });
  });

  it('timelineMeta takes the user from the gate stamp only', async () => {
    const backend = { timelineStamp: async () => undefined };
    const stamped = new Headers({
      'x-agentbox-actor': 'session',
      'x-agentbox-organization': 'org_default',
      'x-agentbox-role': 'member',
      'x-agentbox-user': 'u1',
    });
    expect(await timelineMeta({ headers: stamped }, backend)).toEqual({
      stamp: { actor: 'human' },
      actorUserId: 'u1',
    });
    // A user header without the gate's scope is a client's, never trusted.
    const forged = new Headers({ 'x-agentbox-user': 'u_evil' });
    expect(await timelineMeta({ headers: forged }, backend)).toEqual({ stamp: { actor: 'human' } });
  });

  it('GET /api/v1/activity answers actorUserId', async () => {
    globalThis.__AGENTBOX_HUB_ACTIVITY = store;
    await withBoxActivity(fakeHub(), deps()).pause('box1', { actorUserId: 'u1' });
    await backgroundSettled();
    const res = await getActivity(new Request('http://hub/api/v1/activity'));
    const body = (await res.json()) as { events: { type: string; actorUserId?: string }[] };
    expect(body.events).toEqual([
      expect.objectContaining({ type: 'box.paused', actorUserId: 'u1' }),
    ]);
  });
});
