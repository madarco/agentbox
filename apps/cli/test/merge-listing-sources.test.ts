import { describe, expect, it } from 'vitest';
import { mergeListingSources, type HubListing } from '../src/control-plane/hub-list.js';
import type { HubApiBox } from '../src/control-plane/hub-api-client.js';

const box = (id: string, extra: Partial<HubApiBox> = {}): HubApiBox => ({
  id,
  task: id,
  provider: 'docker',
  status: 'running',
  branch: '',
  ...extra,
});

const remote = (boxes: HubApiBox[], extra: Partial<HubListing> = {}): HubListing => ({
  hub: { name: 'remote', url: 'https://cp.example', mode: 'remote' },
  boxes,
  stale: false,
  ...extra,
});
const local = (boxes: HubApiBox[], extra: Partial<HubListing> = {}): HubListing => ({
  hub: { name: 'local', url: 'http://127.0.0.1:8787', mode: 'local' },
  boxes,
  stale: false,
  ...extra,
});

describe('mergeListingSources', () => {
  it("one source: every row, tagged, nothing filtered (today's `ls`)", () => {
    const only = local([box('d1'), box('c1', { provider: 'e2b', hostedHere: false })]);
    const merged = mergeListingSources([only]);
    expect(merged.sources).toEqual([only]);
    expect(merged.boxes.map((b) => [b.id, b.hub.name])).toEqual([
      ['d1', 'local'],
      ['c1', 'local'],
    ]);
  });

  it('a remote alone is tagged remote', () => {
    const merged = mergeListingSources([remote([box('c1', { provider: 'e2b' })])]);
    expect(merged.boxes[0]?.hub).toEqual({ name: 'remote', url: 'https://cp.example' });
  });

  it('beside a remote, the local hub keeps only the boxes it runs itself', () => {
    const merged = mergeListingSources([
      remote([box('c1', { provider: 'e2b' })]),
      local([
        box('vz1', { provider: 'vz', hostedHere: true }),
        box('adopted', { provider: 'e2b', hostedHere: false }),
      ]),
    ]);
    expect(merged.boxes.map((b) => `${b.hub.name}:${b.id}`)).toEqual(['remote:c1', 'local:vz1']);
  });

  it('falls back to the ownership predicate when an older hub sends no hostedHere', () => {
    const owned = new Set(['vz1']);
    const merged = mergeListingSources(
      [
        remote([]),
        local([box('vz1', { provider: 'vz' }), box('copy', { provider: 'remote-docker' })]),
      ],
      (b) => owned.has(b.id),
    );
    expect(merged.boxes.map((b) => b.id)).toEqual(['vz1']);
  });

  it('a duplicate id is the remote row', () => {
    const merged = mergeListingSources([
      remote([box('x', { task: 'remote row' })]),
      local([box('x', { task: 'local row', hostedHere: true })]),
    ]);
    expect(merged.boxes).toHaveLength(1);
    expect(merged.boxes[0]?.task).toBe('remote row');
    expect(merged.boxes[0]?.hub.name).toBe('remote');
  });

  it('keeps staleness per source', () => {
    const merged = mergeListingSources([
      remote([box('c1')], { stale: true, fetchedAt: '2026-12-01T00:00:00.000Z' }),
      local([box('vz1', { provider: 'vz', hostedHere: true })]),
    ]);
    expect(merged.sources.map((s) => [s.hub.name, s.stale])).toEqual([
      ['remote', true],
      ['local', false],
    ]);
  });

  it('drops a live local hub with nothing of its own, so `ls` reads as one hub', () => {
    const merged = mergeListingSources([
      remote([box('c1')]),
      local([box('adopted', { hostedHere: false })]),
    ]);
    expect(merged.sources.map((s) => s.hub.name)).toEqual(['remote']);
  });

  it('keeps a stale local hub with no rows, so its outage is said', () => {
    const merged = mergeListingSources([remote([box('c1')]), local([], { stale: true })]);
    expect(merged.sources.map((s) => s.hub.name)).toEqual(['remote', 'local']);
  });
});
