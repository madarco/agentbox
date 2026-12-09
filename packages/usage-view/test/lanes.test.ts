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
      { api: [{ 'session m2': ['d'] }] },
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
      '1:[session m2]',
      '2:d',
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
