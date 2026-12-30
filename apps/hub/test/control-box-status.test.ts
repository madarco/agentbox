import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ListedBox } from '@agentbox/sandbox-docker';
import {
  ACTIVE_REFRESH_MS,
  STALE_AFTER_MS,
  createControlBoxStatus,
  withAgentStatus,
} from '../app/(boxes)/lib/control-box-status';
import { mapBox } from '../app/(boxes)/lib/box-view';
import type { Box } from '../lib/boxes/types';

const TARGET = { url: 'https://hub.test', apiKey: 'k' };

function box(over: Partial<Box> = {}): Box {
  return {
    id: 'b1',
    name: 'lab-126',
    task: 'lab-126',
    status: 'running',
    topology: 'control-plane',
    agentStatus: {},
    ...over,
  } as Box;
}

const idle = { state: 'idle', sessionTitle: 'LAB-126', updatedAt: '2026-12-30T17:57:16Z' };

function answering(body: unknown, status = 200) {
  return vi.fn(async () => new Response(JSON.stringify(body), { status }));
}

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

describe('createControlBoxStatus', () => {
  it('fills in a control-plane box from the control box, without holding the listing', async () => {
    const notify = vi.fn();
    const fetchImpl = answering({ boxes: [{ id: 'b1', agentStatus: { claude: idle } }] });
    const s = createControlBoxStatus({ target: async () => TARGET, notify, fetchImpl });

    expect(s.apply(box()).agentStatus).toEqual({});
    await s.refresh();
    expect(notify).toHaveBeenCalledTimes(1);
    const next = s.apply(box());
    expect(next.agentStatus).toEqual({ claude: idle });
    expect(next.claudeSessionTitle).toBe('LAB-126');
    expect(next.claudeActivity).toBe('idle');
    expect(next.task).toBe('LAB-126');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(fetchImpl.mock.calls[0]).toMatchObject([
      'https://hub.test/api/v1/boxes',
      { headers: { Authorization: 'Bearer k' } },
    ]);
    s.stop();
  });

  it('asks nothing for a box that reports to this hub', () => {
    const target = vi.fn(async () => TARGET);
    const s = createControlBoxStatus({ target, notify: vi.fn(), fetchImpl: answering({}) });
    const own = box({ topology: 'cloud' });
    expect(s.apply(own)).toBe(own);
    expect(target).not.toHaveBeenCalled();
  });

  it('keeps refreshing between listings, and notifies only on a change', async () => {
    let entry: Record<string, unknown> = { ...idle };
    const fetchImpl = vi.fn(
      async () =>
        new Response(JSON.stringify({ boxes: [{ id: 'b1', agentStatus: { claude: entry } }] })),
    );
    const notify = vi.fn();
    const s = createControlBoxStatus({ target: async () => TARGET, notify, fetchImpl });
    s.apply(box());
    await s.refresh();
    entry = { ...idle, updatedAt: '2026-12-30T18:00:00Z' };
    await vi.advanceTimersByTimeAsync(ACTIVE_REFRESH_MS);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(notify).toHaveBeenCalledTimes(1);
    entry = { ...idle, state: 'working' };
    await vi.advanceTimersByTimeAsync(ACTIVE_REFRESH_MS);
    expect(notify).toHaveBeenCalledTimes(2);
    s.stop();
  });

  it('keeps the last answer through a short outage and drops it after a long one', async () => {
    let up = true;
    const fetchImpl = vi.fn(async () => {
      if (!up) throw new Error('ECONNREFUSED');
      return new Response(JSON.stringify([{ id: 'b1', agentStatus: { claude: idle } }]));
    });
    const s = createControlBoxStatus({ target: async () => TARGET, notify: vi.fn(), fetchImpl });
    s.apply(box());
    await s.refresh();
    up = false;
    await vi.advanceTimersByTimeAsync(ACTIVE_REFRESH_MS);
    expect(s.apply(box()).agentStatus).toEqual({ claude: idle });
    await vi.advanceTimersByTimeAsync(STALE_AFTER_MS + ACTIVE_REFRESH_MS);
    expect(s.apply(box()).agentStatus).toEqual({});
    s.stop();
  });

  it('reads the skill set the control box served, and null when it cannot say', async () => {
    const body = { boxId: 'other', recordedAt: '2026-12-17T16:38:47Z', skills: [] };
    const deps = { target: async () => TARGET, notify: vi.fn() };
    expect(
      await createControlBoxStatus({ ...deps, fetchImpl: answering(body) }).skills('b1'),
    ).toEqual({ ...body, boxId: 'b1' });
    expect(
      await createControlBoxStatus({ ...deps, fetchImpl: answering({}, 404) }).skills('b1'),
    ).toBeNull();
    expect(
      await createControlBoxStatus({ target: async () => null, notify: vi.fn() }).skills('b1'),
    ).toBeNull();
  });
});

describe('withAgentStatus', () => {
  it('keeps a user-set label and raises an agent error', () => {
    const next = withAgentStatus(box({ displayName: 'Mine', task: 'Mine' }), {
      claude: { state: 'error', sessionTitle: 'T' },
    });
    expect(next.task).toBe('Mine');
    expect(next.status).toBe('error');
    expect(next.error).toBe('T');
  });
});

describe('Box.vncEnabled', () => {
  const listed = (over: Partial<ListedBox>): ListedBox =>
    ({
      id: 'b1',
      name: 'x',
      state: 'running',
      createdAt: '',
      agentStatus: {},
      shellSessions: [],
      ...over,
    }) as ListedBox;

  it('is absent for a cloud record that does not say, and false for a docker one', () => {
    const cloud = { backend: 'hetzner', sandboxId: '1' } as ListedBox['cloud'];
    expect(mapBox(listed({ provider: 'hetzner', cloud })).vncEnabled).toBeUndefined();
    expect(mapBox(listed({ provider: 'hetzner', cloud, vncEnabled: false })).vncEnabled).toBe(
      false,
    );
    expect(mapBox(listed({ provider: 'docker' })).vncEnabled).toBe(false);
  });
});
