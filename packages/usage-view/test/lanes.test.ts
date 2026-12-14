import { describe, expect, it } from 'vitest';
import { groupLanes, laneRows } from '../src/index.js';
import type { LaneNode } from '../src/index.js';

interface L {
  id: string;
  start: number;
  project?: string;
  manager?: string;
}
const opts = {
  project: (l: L) => (l.project ? { key: l.project, label: l.project } : null),
  manager: (l: L) => (l.manager ? { key: l.manager, label: `session ${l.manager}` } : null),
  start: (l: L) => l.start,
};
const shape = (nodes: LaneNode<L>[]): unknown =>
  nodes.map((n) => (n.type === 'lane' ? n.lane.id : { [n.group.label]: shape(n.group.children) }));

describe('groupLanes', () => {
  const lanes: L[] = [
    { id: 'a', start: 5, project: 'web', manager: 'm1' },
    { id: 'b', start: 1, project: 'web' },
    { id: 'c', start: 3, project: 'web', manager: 'm1' },
    { id: 'd', start: 2, project: 'api', manager: 'm2' },
    { id: 'e', start: 0 },
    { id: 'f', start: 4, project: 'web', manager: 'm3' },
  ];

  it('nests boxes under their project, then their manager session, in start order', () => {
    expect(shape(groupLanes(lanes, opts))).toEqual([
      { web: ['b', { 'session m1': ['c', 'a'] }, { 'session m3': ['f'] }] },
      // A project's only session and nothing else: no row of its own.
      { api: ['d'] },
      // No project: under Other, last whatever its start.
      { Other: ['e'] },
    ]);
  });

  it('keeps every lane of a group, at any depth', () => {
    const web = groupLanes(lanes, opts)[0]!;
    expect(web.type === 'group' && web.group.lanes.map((l) => l.id)).toEqual(['b', 'c', 'f', 'a']);
    expect(web.type === 'group' && web.group.key).toBe('project:p:web');
  });

  it('is flat when no lane names a project or a manager (an old share)', () => {
    const flat = groupLanes(
      lanes.map((l) => ({ id: l.id, start: l.start })),
      opts,
    );
    expect(flat.every((n) => n.type === 'lane')).toBe(true);
    expect(shape(flat)).toEqual(['e', 'b', 'd', 'c', 'f', 'a']);
  });

  it('lays out rows with depth, skipping what a collapsed group hides', () => {
    const tree = groupLanes(lanes, opts);
    const all = laneRows(tree, new Set());
    expect(
      all.map((r) =>
        r.type === 'lane' ? `${r.depth}:${r.lane.id}` : `${r.depth}:[${r.group.label}]`,
      ),
    ).toEqual([
      '0:[web]',
      '1:b',
      '1:[session m1]',
      '2:c',
      '2:a',
      '1:[session m3]',
      '2:f',
      '0:[api]',
      '1:d',
      '0:[Other]',
      '1:e',
    ]);
    const shut = laneRows(tree, new Set(['project:p:web/manager:m1', 'project:p:api']));
    expect(shut.map((r) => (r.type === 'lane' ? r.lane.id : r.group.label))).toEqual([
      'web',
      'b',
      'session m1',
      'session m3',
      'f',
      'api',
      'Other',
      'e',
    ]);
    expect(shut.find((r) => r.type === 'group' && r.group.label === 'api')).toMatchObject({
      collapsed: true,
    });
  });
});

describe('grouped lanes in the stats and the share', () => {
  const H = 3_600_000;
  const t0 = Date.UTC(2026, 10, 19, 9);
  const sess = (box: string | null, start: number, end: number, managerId?: string) => ({
    sessionId: `s-${box ?? 'host'}-${start}`,
    boxId: box,
    agent: 'claude' as const,
    provider: 'docker' as const,
    turns: [],
    spans: [{ start: t0 + start * H, end: t0 + end * H }],
    ...(managerId ? { managerId } : {}),
  });

  it('links only boxes this hub names, and has no tokens for a host session', async () => {
    const { buildUsageStats } = await import('../src/index.js');
    const stats = buildUsageStats({
      range: { id: '7d', since: '2026-11-17', until: '2026-11-23', today: '2026-11-23', tz: 'UTC' },
      now: t0 + 100 * H,
      sessions: [sess('mine', 0, 2, 'm1'), sess('other-pc', 1, 3), sess(null, 0.5, 1)],
      events: [],
      boxes: [
        {
          boxId: 'mine',
          name: 'fix-it',
          agent: 'claude',
          provider: 'docker',
          project: 'web',
          managerId: 'm1',
        },
        { boxId: 'other-pc', name: 'other-pc', agent: 'claude', provider: 'docker', remote: true },
      ],
      tokens: [
        { at: t0 + 0.5 * H, agent: 'claude', provider: 'docker', boxId: 'mine', tokens: 100 },
        // Later that day: still the day's lane.
        { at: t0 + 5 * H, agent: 'claude', provider: 'docker', boxId: 'mine', tokens: 900 },
        // The next day: not this lane's.
        { at: t0 + 20 * H, agent: 'claude', provider: 'docker', boxId: 'mine', tokens: 5000 },
      ],
      sessionTitles: { m1: 'Ship it' },
    });
    const lanes = stats.gantt[0]!.lanes;
    const mine = lanes.find((l) => l.box === 'fix-it')!;
    expect(mine).toMatchObject({
      boxId: 'mine',
      project: 'web',
      manager: { id: 'm1', title: 'Ship it' },
      tokens: 1000,
    });
    expect(lanes.find((l) => l.box === 'other-pc')!.boxId).toBeNull();
    expect(lanes.find((l) => l.boxId === null && l.box.startsWith('session:'))!.tokens).toBeNull();
  });

  it("numbers a share's projects and sessions per day, never past the lane limit", async () => {
    const { buildUsageStats, toShare, SHARE_LIMITS } = await import('../src/index.js');
    // Three days, each with 16 boxes in 16 different sessions.
    const sessions = [0, 1, 2].flatMap((d) =>
      Array.from({ length: 16 }, (_, i) =>
        sess(`d${d}b${i}`, d * 24 + i * 0.1, d * 24 + i * 0.1 + 2, `m${d}-${i}`),
      ),
    );
    const stats = buildUsageStats({
      range: { id: '7d', since: '2026-11-17', until: '2026-11-23', today: '2026-11-23', tz: 'UTC' },
      now: t0 + 200 * H,
      sessions,
      events: [],
    });
    const share = toShare(stats);
    expect(share.gantt).toHaveLength(3);
    for (const g of share.gantt) {
      const ms = g.lanes.map((l) => l.group![1]);
      expect(new Set(ms).size).toBe(16);
      expect(Math.max(...ms)).toBe(SHARE_LIMITS.lanes);
    }
  });
});
