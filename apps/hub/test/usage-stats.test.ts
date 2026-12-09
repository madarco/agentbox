import { ALL_ORGANIZATIONS, DEFAULT_TENANT_SCOPE } from '@agentbox/core';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it, beforeEach } from 'vitest';
import type { ActivityEvent, ActivityQuery } from '@agentbox/relay';
import { DEFAULT_TAIL_MS, UsageStats, activeIntervals, turnKindOf } from '@agentbox/usage-view';
import { isInjectedPrompt, type HistoryRecord } from '@agentbox/core';
import type { HistoryRepo } from '../app/(history)/lib/history';
import { openSqliteHistoryRepo } from '../lib/history-sqlite';
import {
  boxRunsOf,
  clearUsageStatsCache,
  computeUsageStats,
  countedPushes,
  parseUsageStatsQuery,
  usageStats,
} from '../app/(usage)/lib/usage-stats';

const MIN = 60_000;
const HOUR = 60 * MIN;
/** 2026-11-20T00:00Z plus `h` hours. */
const at = (h: number): number => Date.UTC(2026, 10, 20) + h * HOUR;
const iso = (ms: number): string => new Date(ms).toISOString();
const NOW = at(30); // 2026-11-21T06:00Z

let fileSeq = 0;
async function session(
  repo: HistoryRepo,
  o: {
    id: string;
    agent?: string;
    boxId: string | null;
    provider?: string;
    account?: string;
    project?: string;
    turns: number[];
    /** Instead of `turns`: the exact records. */
    records?: HistoryRecord[];
    tokens?: Array<{ at: number; n: number }>;
  },
): Promise<string> {
  const agent = o.agent ?? 'claude';
  const key = `${agent}:${o.id}`;
  await repo.upsertSession(
    {
      key,
      agent,
      sessionId: o.id,
      boxId: o.boxId,
      boxName: o.boxId ? `${o.boxId}-name` : null,
      provider: o.boxId ? (o.provider ?? 'docker') : null,
      hostId: o.boxId ? null : 'pc-1',
      projectRepoUrl: o.project ?? 'https://github.com/acme/api.git',
      account: o.account ?? `${agent}/default`,
      userId: null,
      parentSessionId: null,
      firstTs: null,
      lastTs: null,
      title: null,
      turns: 0,
      inputTokens: 0,
      outputTokens: 0,
      parserVersion: 1,
      createdAt: NOW,
      updatedAt: NOW,
    },
    DEFAULT_TENANT_SCOPE,
  );
  const file = await repo.createFile(
    {
      originKey: `o${String(++fileSeq)}`,
      agent,
      path: `/x/${o.id}.jsonl`,
      sessionKey: key,
      generation: 0,
      offset: 0,
      sha256: '',
      parseState: null,
      child: false,
      updatedAt: NOW,
    },
    DEFAULT_TENANT_SCOPE,
  );
  // One prompt, then the agent's replies: continuous work.
  const records: HistoryRecord[] =
    o.records ??
    o.turns.map((t, i) => ({
      kind: 'turn',
      role: i === 0 ? 'user' : 'assistant',
      text: 'secret prompt text',
      ts: iso(t),
      at: i,
    }));
  for (const [i, t] of (o.tokens ?? []).entries()) {
    records.push({
      kind: 'usage',
      messageId: `m${String(i)}`,
      model: 'x',
      inputTokens: t.n,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      ts: iso(t.at),
      at: 10_000 + i,
    });
  }
  await repo.insertRecords(key, file.id, records, DEFAULT_TENANT_SCOPE);
  return key;
}

/** Turns every 2 minutes from `fromH` to `toH`. */
const every = (fromH: number, toH: number): number[] => {
  const out: number[] = [];
  for (let t = at(fromH); t <= at(toH); t += 2 * MIN) out.push(t);
  return out;
};

function fakeLedger(events: ActivityEvent[]) {
  const calls: ActivityQuery[] = [];
  return {
    calls,
    list: async (q: ActivityQuery = {}) => {
      calls.push(q);
      return events
        .filter((e) => {
          const t = Date.parse(e.at);
          return (
            (q.sinceMs === undefined || t >= q.sinceMs) &&
            (q.untilMs === undefined || t < q.untilMs)
          );
        })
        .slice(0, q.limit ?? 1000);
    },
  };
}

let seq = 0;
const ev = (
  type: ActivityEvent['type'],
  t: number,
  extra: Partial<ActivityEvent> = {},
): ActivityEvent => ({
  id: `e${String(++seq)}`,
  type,
  at: iso(t),
  source: 'live',
  ...extra,
});

const q = parseUsageStatsQuery({ since: '2026-11-20', until: '2026-11-21', tz: 'UTC' }, NOW);
if (!q.ok) throw new Error(q.message);
const window = q.query;

beforeEach(() => clearUsageStatsCache());

describe('parseUsageStatsQuery', () => {
  it('defaults to the last 30 days in UTC, and names the range by its length and start', () => {
    const r = parseUsageStatsQuery({}, NOW);
    expect(r).toEqual({
      ok: true,
      query: {
        id: '30d',
        since: '2026-10-23',
        until: '2026-11-21',
        today: '2026-11-21',
        tz: 'UTC',
      },
    });
    const y = parseUsageStatsQuery({ since: '365d', tz: 'Europe/Rome' }, NOW);
    expect(y.ok && y.query.id).toBe('year');
  });

  it('takes a Gantt day inside the window only', () => {
    const r = parseUsageStatsQuery({ since: '7d', day: '2026-11-18' }, NOW);
    expect(r.ok && r.query.day).toBe('2026-11-18');
    for (const day of ['2026-11-01', '2026-11-22', 'tuesday']) {
      expect(parseUsageStatsQuery({ since: '7d', day }, NOW).ok).toBe(false);
    }
  });

  it('refuses a year 9999, a window over a year, a bad zone and free text', () => {
    const bad = [
      { since: '2026-01-01', until: '9999-12-31' },
      { since: '2024-01-01', until: '2026-01-01' },
      { since: '400d' },
      { since: 'yesterday' },
      { since: '2026-11-20', until: '2026-11-19' },
      { since: '2026-12-20', until: '2026-12-21' },
      { tz: '+01:00' },
      { tz: 'Mars/Olympus' },
      { tz: 'x'.repeat(200) },
      { range: 'decade' },
      { subscription: 'no slash' },
      { until: '2026-13-01' },
      { until: '2026-01-32' },
      { since: '2026-02-30', until: '2026-03-02' },
    ];
    for (const raw of bad)
      expect(parseUsageStatsQuery(raw, NOW).ok, JSON.stringify(raw)).toBe(false);
  });

  it('names a window from the 1st a month only while it stays in that month', () => {
    const id = (since: string, until: string) => {
      const r = parseUsageStatsQuery({ since, until }, NOW);
      return r.ok ? r.query.id : r.message;
    };
    expect(id('2026-11-01', '2026-11-21')).toBe('month');
    expect(id('2026-10-01', '2026-10-31')).toBe('month');
    // 30 days from 1 February runs into March.
    expect(id('2026-02-01', '2026-03-02')).toBe('30d');
    expect(id('2026-10-23', '2026-11-21')).toBe('30d');
  });

  it('keeps today inside a past window', () => {
    const r = parseUsageStatsQuery({ since: '2026-11-01', until: '2026-11-07' }, NOW);
    expect(r.ok && r.query.today).toBe('2026-11-07');
  });
});

describe('countedPushes', () => {
  it('drops a host-only landing a published push of the same box follows', () => {
    const rows = [
      ev('git.push', at(1), { boxId: 'a', hostOnly: true, commits: 3 }),
      ev('git.push', at(2), { boxId: 'a', commits: 3 }),
      ev('git.push', at(3), { boxId: 'b', hostOnly: true, commits: 2 }),
      ev('git.push', at(4), { boxId: 'a', hostOnly: true, commits: 1 }),
    ];
    expect(countedPushes(rows).map((e) => e.commits)).toEqual([3, 2, 1]);
  });

  it('keeps a landing when the push after it published nothing (up to date)', () => {
    const rows = [
      ev('git.push', at(1), { boxId: 'a', hostOnly: true, commits: 5 }),
      ev('git.push', at(2), { boxId: 'a' }),
    ];
    expect(countedPushes(rows).reduce((n, e) => n + (e.commits ?? 0), 0)).toBe(5);
  });
});

describe('boxRunsOf', () => {
  it('runs from ready to stop, a pause ends a run, a resume starts one, a lone stop counts nothing', () => {
    const rows = [
      ev('box.ready', at(1), { boxId: 'a' }),
      ev('box.paused', at(2), { boxId: 'a' }),
      ev('box.resumed', at(3), { boxId: 'a' }),
      ev('box.destroyed', at(4), { boxId: 'a' }),
      ev('box.stopped', at(5), { boxId: 'b' }),
      ev('box.started', at(6), { boxId: 'c' }),
    ];
    const runs = boxRunsOf(rows, () => 'docker', at(8));
    expect(runs.map((r) => [r.boxId, (r.end - r.start) / HOUR])).toEqual([
      ['a', 1],
      ['a', 1],
      ['c', 2],
    ]);
  });
});

describe('computeUsageStats', () => {
  it('counts overlap, peak, commits and lines, with host sessions as "host"', async () => {
    const repo = await openSqliteHistoryRepo(':memory:');
    // Box a: 09:00-12:00. Box b: 10:00-11:00, two sessions in one box. PC: 11:30-12:30.
    await session(repo, {
      id: 's1',
      boxId: 'a',
      turns: every(9, 12),
      tokens: [{ at: at(9.5), n: 1000 }],
    });
    await session(repo, { id: 's2', boxId: 'b', provider: 'hetzner', turns: every(10, 11) });
    await session(repo, {
      id: 's3',
      boxId: 'b',
      provider: 'hetzner',
      agent: 'codex',
      turns: every(10, 10.5),
    });
    await session(repo, { id: 's4', boxId: null, turns: every(11.5, 12.5) });
    const ledger = fakeLedger([
      ev('box.created', at(8.9), {
        boxId: 'a',
        managerId: 'm1',
        projectKey: 'github.com/acme/api',
      }),
      ev('box.ready', at(9), { boxId: 'a', managerId: 'm1', provider: 'docker', agent: 'claude' }),
      ev('box.ready', at(10), {
        boxId: 'b',
        managerId: 'm1',
        provider: 'hetzner',
        agent: 'claude',
      }),
      ev('git.push', at(11), {
        boxId: 'a',
        commits: 4,
        filesChanged: 3,
        additions: 120,
        deletions: 7,
      }),
      // Up to date: a row with no counts.
      ev('git.push', at(11.1), { boxId: 'a' }),
      ev('git.push', at(11.2), { boxId: 'b', hostOnly: true, commits: 2, additions: 10 }),
      ev('pr.merged', at(12), { boxId: 'a', pr: { repo: 'acme/api', number: 7 } }),
      ev('pr.merged', at(12.1), { boxId: 'a', pr: { repo: 'acme/api', number: 7 }, id: 'dup' }),
      ev('box.stopped', at(13), { boxId: 'a' }),
    ]);
    await repo.refreshSpans(1000);
    const stats = await computeUsageStats(
      { scope: ALL_ORGANIZATIONS, history: repo, ledger, now: () => NOW },
      window,
    );
    expect(() => UsageStats.parse(stats)).not.toThrow();
    // a 3h1m + b 1h1m + host 1h1m.
    expect(stats.hero.agentHours).toBeCloseTo(5.1, 1);
    // 09:00 to 12:31.
    expect(stats.hero.wallHours).toBeCloseTo(3.5, 1);
    // a, b, and box a still runs at 11:30 with the PC session.
    expect(stats.hero.peakAtOnce).toBe(2);
    expect(stats.hero.commits).toBe(6);
    expect(stats.hero.additions).toBe(130);
    expect(stats.hero.prsMerged).toBe(1);
    expect(stats.providers.map((p) => p.id).sort()).toEqual(['docker', 'hetzner', 'host']);
    // Both boxes ran under manager m1: one session of 2 boxes; the PC session is its own.
    expect(stats.sessions[0]!.boxes).toBe(2);
    expect(stats.kpis.boxHours.value).toBeCloseTo(4.1 + (NOW - at(10)) / HOUR, 0);
    expect(stats.kpis.peak.runningNow).toBe(1);
    expect(stats.daily.find((d) => d.date === '2026-11-20')!.tokens).toBe(1000);
    // No transcript text reaches the stats.
    expect(JSON.stringify(stats)).not.toContain('secret prompt text');
  });

  it('names every merged PR in "Recently merged": the timeline title, else the branch', async () => {
    const ledger = fakeLedger([
      ev('box.ready', at(9), { boxId: 'a', provider: 'docker', agent: 'claude' }),
      ev('pr.merged', at(10), {
        boxId: 'a',
        branch: 'feat/a',
        pr: { repo: 'Acme/API', number: 7 },
      }),
      ev('pr.merged', at(11), {
        boxId: 'a',
        branch: 'feat/b',
        pr: { repo: 'acme/api', number: 8 },
      }),
    ]);
    const prDetails = async () =>
      new Map([['acme/api#7', { title: 'Add the thing', additions: 40, deletions: 2 }]]);
    // The ledger's repo spelled differently from GitHub's still matches.
    const stats = await computeUsageStats(
      { scope: ALL_ORGANIZATIONS, history: null, ledger, prDetails, now: () => NOW },
      window,
    );
    expect(stats.feedTotal).toBe(2);
    expect(stats.feed.map((f) => [f.number, f.title, f.additions])).toEqual([
      [8, 'feat/b', 0],
      [7, 'Add the thing', 40],
    ]);
    // The same PR spelled in another case is one merge, not two.
    const twice = await computeUsageStats(
      {
        scope: ALL_ORGANIZATIONS,
        history: null,
        ledger: fakeLedger([
          ev('pr.merged', at(10), { boxId: 'a', pr: { repo: 'Acme/API', number: 7 } }),
          ev('pr.merged', at(10.5), { boxId: 'a', pr: { repo: 'acme/api', number: 7 } }),
        ]),
        now: () => NOW,
      },
      window,
    );
    expect(twice.hero.prsMerged).toBe(1);
    // Without timelines the branch still names each one: the list matches the count.
    const bare = await computeUsageStats(
      { scope: ALL_ORGANIZATIONS, history: null, ledger, now: () => NOW },
      window,
    );
    expect(bare.feed).toHaveLength(2);
  });

  it('shows no live counters on a past window', async () => {
    const ledger = fakeLedger([ev('box.ready', at(1), { boxId: 'a' })]);
    const past = parseUsageStatsQuery({ since: '2026-11-19', until: '2026-11-20' }, NOW);
    if (!past.ok) throw new Error(past.message);
    const stats = await computeUsageStats(
      { scope: ALL_ORGANIZATIONS, history: null, ledger, now: () => NOW },
      past.query,
    );
    expect(stats.kpis.peak.runningNow).toBe(0);
  });

  it('filters by subscription', async () => {
    const repo = await openSqliteHistoryRepo(':memory:');
    await session(repo, { id: 's1', boxId: 'a', account: 'claude/work', turns: every(9, 10) });
    await session(repo, { id: 's2', boxId: 'b', account: 'claude/home', turns: every(9, 11) });
    const ledger = fakeLedger([
      ev('git.push', at(10), { boxId: 'a', account: 'claude/work', commits: 1 }),
      ev('git.push', at(10), { boxId: 'b', account: 'claude/home', commits: 5 }),
    ]);
    await repo.refreshSpans(1000);
    const stats = await computeUsageStats(
      { scope: ALL_ORGANIZATIONS, history: repo, ledger, now: () => NOW },
      { ...window, subscription: 'claude/work' },
    );
    expect(stats.hero.agentHours).toBeCloseTo(1, 1);
    expect(stats.hero.commits).toBe(1);
  });

  it('reads only stored intervals; the refresh brings new turns in', async () => {
    const repo = await openSqliteHistoryRepo(':memory:');
    await session(repo, { id: 's1', boxId: 'a', turns: every(9, 10) });
    const win = {
      scope: ALL_ORGANIZATIONS as typeof ALL_ORGANIZATIONS,
      sinceMs: at(0),
      untilMs: at(24),
      idleGapMs: 10 * MIN,
    };
    expect(await repo.usageSpans(win)).toEqual([]);
    expect(await repo.refreshSpans(1000)).toBe(1);
    expect(await repo.usageSpans(win)).toHaveLength(1);
    expect(await repo.refreshSpans(1000)).toBe(0);
  });

  it('keeps the hours of a purged session', async () => {
    const repo = await openSqliteHistoryRepo(':memory:');
    const key = await session(repo, {
      id: 's1',
      boxId: 'a',
      turns: [...every(9, 10), ...every(11, 12)],
    });
    await repo.refreshSpans(1000);
    const before = await computeUsageStats(
      { scope: ALL_ORGANIZATIONS, history: repo, ledger: null, now: () => NOW },
      window,
    );
    await repo.purgeSession(key, NOW);
    const after = await computeUsageStats(
      { scope: ALL_ORGANIZATIONS, history: repo, ledger: null, now: () => NOW },
      window,
    );
    expect(after.hero.agentHours).toBe(before.hero.agentHours);
    expect(after.daily).toEqual(before.daily);
  });

  it('buckets days in the zone asked for', async () => {
    const repo = await openSqliteHistoryRepo(':memory:');
    // 23:30-23:50 UTC is 00:30-00:50 the next day in Rome.
    await session(repo, { id: 's1', boxId: 'a', turns: every(23.5, 23.8) });
    const rome = parseUsageStatsQuery(
      { since: '2026-11-20', until: '2026-11-21', tz: 'Europe/Rome' },
      NOW,
    );
    if (!rome.ok) throw new Error(rome.message);
    await repo.refreshSpans(1000);
    const stats = await computeUsageStats(
      { scope: ALL_ORGANIZATIONS, history: repo, ledger: null, now: () => NOW },
      rome.query,
    );
    expect(stats.daily.find((d) => d.date === '2026-11-21')!.agentHours).toBeGreaterThan(0);
    expect(stats.daily.find((d) => d.date === '2026-11-20')!.agentHours).toBe(0);
  });

  it('pages a ledger past one read, and caches a window for a minute', async () => {
    const rows = Array.from({ length: 50_010 }, (_, i) =>
      ev('git.push', at(1) + i, { boxId: 'a', commits: 1 }),
    );
    const ledger = fakeLedger(rows);
    let now = NOW;
    const deps = {
      scope: ALL_ORGANIZATIONS as typeof ALL_ORGANIZATIONS,
      history: null,
      ledger,
      now: () => now,
    };
    const a = await usageStats(deps, window);
    expect(a.hero.commits).toBe(50_010);
    const calls = ledger.calls.length;
    expect(calls).toBeGreaterThan(1);
    await usageStats(deps, window);
    expect(ledger.calls.length).toBe(calls);
    now += 61_000;
    await usageStats(deps, window);
    expect(ledger.calls.length).toBeGreaterThan(calls);
  });
});

describe('usage contributions (Phase 4b)', () => {
  it("merges another PC's metrics: intervals union, sums, no transcript or name leaves the PC", async () => {
    // The PC: docker box `pc-box` 09:00-11:00, a host session 10:00-10:30, a push.
    const pc = await openSqliteHistoryRepo(':memory:');
    await session(pc, {
      id: 'pc-s1',
      boxId: 'pc-box',
      turns: every(9, 11),
      tokens: [{ at: at(9.5), n: 700 }],
      project: 'https://github.com/acme/secret-project.git',
    });
    await session(pc, { id: 'pc-host', boxId: null, turns: every(10, 10.5) });
    // A box the control box also holds: the PC's copy must not count twice.
    await session(pc, {
      id: 'pc-s2',
      boxId: 'cloud-box',
      provider: 'hetzner',
      turns: every(9, 10),
    });
    await pc.refreshSpans(1000);
    const pcLedger = fakeLedger([
      ev('box.ready', at(8.9), {
        boxId: 'pc-box',
        provider: 'docker',
        agent: 'claude',
        boxName: 'my-secret-box',
        projectKey: 'github.com/acme/secret-project',
        branch: 'secret-branch',
      }),
      ev('git.push', at(10), {
        boxId: 'pc-box',
        commits: 3,
        filesChanged: 2,
        additions: 40,
        deletions: 5,
        branch: 'secret-branch',
      }),
      ev('pr.merged', at(10.5), {
        boxId: 'pc-box',
        pr: { repo: 'acme/secret-project', number: 9 },
      }),
      ev('box.stopped', at(11.5), { boxId: 'pc-box' }),
    ]);
    const { buildContribution } = await import('../app/(usage)/lib/usage-contrib');
    const contribution = await buildContribution(
      { history: pc, ledger: pcLedger },
      { machineId: 'pc-machine-1', days: 35, tz: 'UTC', now: NOW },
    );
    const body = JSON.stringify(contribution);
    for (const secret of [
      'secret prompt text',
      'my-secret-box',
      'secret-project',
      'secret-branch',
      'acme',
    ])
      expect(body).not.toContain(secret);
    expect(contribution.intervals.filter((i) => i.boxId === null)).toHaveLength(1);

    // The control box: its own hetzner box 10:00-12:00, which it holds the sessions of.
    const control = await openSqliteHistoryRepo(':memory:');
    await session(control, {
      id: 'cb-s1',
      boxId: 'cloud-box',
      provider: 'hetzner',
      turns: every(10, 12),
    });
    await control.refreshSpans(1000);
    const stats = await computeUsageStats(
      {
        scope: ALL_ORGANIZATIONS,
        history: control,
        ledger: fakeLedger([]),
        contributions: { list: async () => [contribution] },
        selfMachineId: 'control-machine',
        now: () => NOW,
      },
      window,
    );
    expect(() => UsageStats.parse(stats)).not.toThrow();
    // cloud-box 2h1m (its PC copy dropped) + pc-box 2h1m + host 31m.
    expect(stats.hero.agentHours).toBeCloseTo(4.6, 1);
    // 09:00 to 12:01.
    expect(stats.hero.wallHours).toBeCloseTo(3.0, 1);
    expect(stats.hero.peakAtOnce).toBe(3);
    expect(stats.hero.commits).toBe(3);
    expect(stats.daily.find((d) => d.date === '2026-11-20')!.tokens).toBe(700);
    expect(stats.daily.find((d) => d.date === '2026-11-20')!.prsMerged).toBe(1);

    // Its own machine id, and a subscription view, take no contributions.
    clearUsageStatsCache();
    const self = await computeUsageStats(
      {
        scope: ALL_ORGANIZATIONS,
        history: control,
        ledger: fakeLedger([]),
        contributions: { list: async () => [{ ...contribution, machineId: 'control-machine' }] },
        selfMachineId: 'control-machine',
        now: () => NOW,
      },
      window,
    );
    expect(self.hero.agentHours).toBeCloseTo(2.0, 1);
  });
});

describe('the stats cache', () => {
  it('lives on globalThis, so the server bundle clears what the route bundle reads', async () => {
    const repo = await openSqliteHistoryRepo(':memory:');
    await usageStats(
      { scope: ALL_ORGANIZATIONS, history: repo, ledger: fakeLedger([]), now: () => NOW },
      window,
    );
    const shared = (globalThis as { __AGENTBOX_USAGE_STATS_CACHE?: Map<string, unknown> })
      .__AGENTBOX_USAGE_STATS_CACHE;
    expect(shared?.size).toBe(1);
    clearUsageStatsCache();
    expect(shared?.size).toBe(0);
  });
});

describe('busy spans in the store', () => {
  let seq = 0;
  const turn = (
    t: number,
    role: 'user' | 'assistant',
    text = 'hi',
    auto?: boolean,
  ): HistoryRecord => ({
    kind: 'turn',
    role,
    text,
    ts: iso(t),
    at: ++seq,
    ...(auto === undefined ? {} : { auto }),
  });
  const tool = (t: number): HistoryRecord => ({
    kind: 'tool',
    name: 'Bash',
    ts: iso(t),
    at: ++seq,
  });
  const result = (t: number): HistoryRecord => ({ kind: 'result', ts: iso(t), at: ++seq });
  const note = '<task-notification>\n<task-id>b1</task-id>\n</task-notification>';

  /** A night of a coordinator: work, a 4-hour wait, heartbeats, a wakeup that works, a hung tool. */
  const night = (): HistoryRecord[] => {
    const r: HistoryRecord[] = [
      turn(at(20), 'user', 'ship it'),
      tool(at(20) + MIN),
      result(at(20) + MIN + 2_000),
      turn(at(20) + 3 * MIN, 'assistant'),
    ];
    for (let t = at(20) + 10 * MIN; t < at(24); t += 10 * MIN) {
      r.push(turn(t, 'user', note), turn(t + 5_000, 'assistant', 'Still waiting.'));
    }
    // Reminder-only text with no origin: automated by its text.
    r.push(
      turn(at(24) + MIN, 'user', '<system-reminder>x</system-reminder>'),
      turn(at(24) + MIN + 3_000, 'assistant'),
    );
    // The parser's flag wins over the text.
    r.push(
      turn(at(24) + 20 * MIN, 'user', 'looks typed', true),
      turn(at(24) + 20 * MIN + 2_000, 'assistant'),
    );
    r.push(
      turn(at(25), 'user', note),
      tool(at(25) + 20_000),
      result(at(25) + 2 * MIN),
      tool(at(25) + 3 * MIN),
      result(at(25) + 3 * MIN + 1_000),
      turn(at(25) + 4 * MIN, 'assistant'),
    );
    r.push(
      turn(at(28), 'user', 'next'),
      tool(at(28) + MIN),
      // A tool that hung for 3 hours.
      result(at(31)),
      tool(at(31) + MIN),
      result(at(31) + MIN + 1_000),
      turn(at(31) + 2 * MIN, 'assistant'),
    );
    return r;
  };

  it('stores the same spans as activeIntervals over the same rows', async () => {
    const repo = await openSqliteHistoryRepo(':memory:');
    const records = night();
    await session(repo, { id: 's1', boxId: 'a', turns: [], records });
    await repo.refreshSpans(1000);
    const stored = (
      await repo.usageSpans({
        scope: ALL_ORGANIZATIONS,
        sinceMs: at(0),
        untilMs: at(48),
        idleGapMs: 10 * MIN,
      })
    ).map((r) => ({ start: r.start, end: r.last + DEFAULT_TAIL_MS }));
    const ts = activeIntervals(
      records.map((r) => ({
        at: Date.parse(r.ts!),
        kind: turnKindOf(
          r.kind,
          r.kind === 'turn' ? r.role : null,
          r.kind === 'turn' && (r.auto ?? isInjectedPrompt(r.text)),
        ),
      })),
    );
    expect(stored.sort((a, b) => a.start - b.start)).toEqual(ts);
    expect(ts).toEqual([
      { start: at(20), end: at(20) + 4 * MIN },
      { start: at(25), end: at(25) + 5 * MIN },
      { start: at(28), end: at(28) + 2 * MIN },
      { start: at(31), end: at(31) + 3 * MIN },
    ]);
  });

  it('counts busy time, not the night, in agent and wall hours', async () => {
    const repo = await openSqliteHistoryRepo(':memory:');
    await session(repo, { id: 's1', boxId: 'a', turns: [], records: night() });
    await repo.refreshSpans(1000);
    const q = parseUsageStatsQuery({ since: '2026-11-20', until: '2026-11-21' }, NOW);
    if (!q.ok) throw new Error(q.message);
    const stats = await computeUsageStats(
      { scope: ALL_ORGANIZATIONS, history: repo, ledger: null, now: () => NOW },
      q.query,
    );
    expect(stats.hero.agentHours).toBeCloseTo(14 / 60, 1);
    expect(stats.hero.wallHours).toBeCloseTo(14 / 60, 1);
  });

  it('backfills auto from the text and recomputes every session once', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'busy-spans-'));
    try {
      const file = join(dir, 'history.db');
      const repo = await openSqliteHistoryRepo(file);
      await session(repo, { id: 's1', boxId: 'a', turns: [], records: night() });
      await repo.refreshSpans(1000);
      // As a hub before the rule: no auto values, no stamp, spans cut by the old gap.
      const raw = new DatabaseSync(file);
      raw.exec(
        'UPDATE history_turns SET auto = NULL; DELETE FROM history_meta; DELETE FROM history_spans',
      );
      raw.exec(
        "INSERT INTO history_spans (session_key, start_ms, last_ms) VALUES ('claude:s1', 0, 1)",
      );
      raw.close();
      const again = await openSqliteHistoryRepo(file);
      const check = new DatabaseSync(file);
      const autos = check
        .prepare("SELECT auto, COUNT(*) AS c FROM history_turns WHERE role = 'user' GROUP BY auto")
        .all() as Array<{ auto: number; c: number }>;
      check.close();
      // 23 heartbeats, the reminder and the working wakeup; the flagged prompt's flag was not in the text.
      expect(Object.fromEntries(autos.map((a) => [a.auto, a.c]))).toEqual({ 0: 3, 1: 25 });
      expect(await again.refreshSpans(1000)).toBe(1);
      const spans = await again.usageSpans({
        scope: ALL_ORGANIZATIONS,
        sinceMs: 0,
        untilMs: at(48),
        idleGapMs: 10 * MIN,
      });
      expect(spans.map((s) => s.start)).toEqual([
        0,
        at(20),
        at(24) + 20 * MIN,
        at(25),
        at(28),
        at(31),
      ]);
      // A second open changes nothing.
      await openSqliteHistoryRepo(file);
      expect(await again.refreshSpans(1000)).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('leaves the spans of a session behind its parser alone until the re-parse lands', async () => {
    const repo = await openSqliteHistoryRepo(':memory:');
    await session(repo, { id: 's1', boxId: 'a', turns: [], records: night() });
    // The helper stores parser version 1: claude at 6 makes it stale.
    expect(await repo.refreshSpans(1000, { claude: 6 })).toBe(0);
    expect(await repo.refreshSpans(1000, { claude: 1 })).toBe(1);
  });

  it('puts the spans back as they were', async () => {
    const repo = await openSqliteHistoryRepo(':memory:');
    const key = await session(repo, { id: 's1', boxId: 'a', turns: [], records: night() });
    await repo.refreshSpans(1000);
    const before = await repo.sessionSpans(key);
    await repo.clearFileRecords((await repo.filesOfSession(key, ALL_ORGANIZATIONS))[0]!.id);
    await repo.restoreSpans(key, before);
    // Clean: a refresh does not recompute them from the cleared turns.
    expect(await repo.refreshSpans(1000)).toBe(0);
    expect(await repo.sessionSpans(key)).toEqual(before);
  });

  it('classifies rows an older hub wrote after the stamp', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'busy-spans-'));
    try {
      const file = join(dir, 'history.db');
      const repo = await openSqliteHistoryRepo(file);
      await session(repo, { id: 's1', boxId: 'a', turns: [], records: night() });
      await repo.refreshSpans(1000);
      const raw = new DatabaseSync(file);
      raw.exec("UPDATE history_turns SET auto = NULL WHERE role = 'user'");
      raw.close();
      await openSqliteHistoryRepo(file);
      const check = new DatabaseSync(file);
      const nulls = check
        .prepare("SELECT COUNT(*) AS c FROM history_turns WHERE role = 'user' AND auto IS NULL")
        .get() as { c: number };
      check.close();
      expect(nulls.c).toBe(0);
      expect(await repo.refreshSpans(1000)).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps result rows out of the turns a session lists', async () => {
    const repo = await openSqliteHistoryRepo(':memory:');
    const key = await session(repo, { id: 's1', boxId: 'a', turns: [], records: night() });
    const listed = await repo.turns(key, 0, 1000, ALL_ORGANIZATIONS);
    expect(listed.length).toBe(await repo.countTurns(key, ALL_ORGANIZATIONS));
    expect(listed.every((t) => t.kind === 'tool' || t.role !== null)).toBe(true);
  });
});
