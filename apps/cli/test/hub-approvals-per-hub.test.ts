import { describe, expect, it, vi } from 'vitest';
import { HubApiError, type HubApiClient } from '../src/control-plane/hub-api-client.js';
import {
  answerOnHoldingHub,
  approvalsJson,
  listApprovalsPerHub,
  renderApprovals,
} from '../src/control-plane/hub-approvals.js';
import type { HubClientEntry } from '../src/control-plane/hub-targets.js';

/**
 * `hub approvals` beside a control box: a vz box raises its approvals on this
 * machine's hub, so they are listed under `This Mac` and answered there.
 */
const approval = (id: string, boxId: string) => ({
  id,
  boxId,
  message: `run ${id}?`,
  defaultAnswer: 'n',
  createdAt: '2026-12-06T00:00:00Z',
});

function fakeClient(
  held: ReturnType<typeof approval>[],
  boxes: { id: string; name: string }[] = [],
  down = false,
): HubApiClient & { answered: string[] } {
  const answered: string[] = [];
  return {
    answered,
    listApprovals: async () => {
      if (down) throw new Error('connect ECONNREFUSED');
      return held;
    },
    listBoxes: async () => boxes,
    answerApprovalOpeningLinks: async (id: string) => {
      if (down) throw new Error('connect ECONNREFUSED');
      if (!held.some((a) => a.id === id)) throw new HubApiError('gone', 'not_found', 404);
      answered.push(id);
      return undefined;
    },
  } as unknown as HubApiClient & { answered: string[] };
}

const remote = (client: HubApiClient | null): HubClientEntry => ({
  name: 'remote',
  url: 'https://cb.example.test',
  active: true,
  owns: false,
  client,
});
const local = (client: HubApiClient | null, owns = true): HubClientEntry => ({
  name: 'local',
  url: 'http://127.0.0.1:8787',
  active: false,
  owns,
  client,
});

describe('hub approvals list', () => {
  it('one hub: the same lines as before', async () => {
    const r = await listApprovalsPerHub([
      remote(fakeClient([approval('a1', 'b1')], [{ id: 'b1', name: 'web' }])),
    ]);
    expect(renderApprovals(r)).toBe('a1  [web]  run a1?');
    expect(approvalsJson(r)).toEqual([approval('a1', 'b1')]);
  });

  it("a section per hub, the vz box's approval under This Mac", async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin');
    const r = await listApprovalsPerHub([
      remote(fakeClient([approval('a1', 'b1')], [{ id: 'b1', name: 'web' }])),
      local(fakeClient([approval('a2', 'vz1')], [{ id: 'vz1', name: 'lhx-vz' }])),
    ]);
    expect(renderApprovals(r)).toBe(
      'Control box cb.example.test\n  a1  [web]  run a1?\n\nThis Mac\n  a2  [lhx-vz]  run a2?',
    );
    expect(approvalsJson(r)).toEqual([
      { ...approval('a1', 'b1'), hub: 'remote' },
      { ...approval('a2', 'vz1'), hub: 'local' },
    ]);
  });

  it('nothing pending anywhere prints nothing', async () => {
    const r = await listApprovalsPerHub([remote(fakeClient([])), local(fakeClient([]))]);
    expect(renderApprovals(r)).toBe('');
  });

  it('a stopped local hub that owns nothing here is left out', async () => {
    const r = await listApprovalsPerHub([
      remote(fakeClient([approval('a1', 'b1')])),
      local(fakeClient([], [], true), false),
    ]);
    expect(r).toHaveLength(1);
    expect(renderApprovals(r)).toBe('a1  [b1]  run a1?');
  });

  it('a hub that owns boxes and does not answer says so', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin');
    const r = await listApprovalsPerHub([remote(fakeClient([])), local(fakeClient([], [], true))]);
    expect(renderApprovals(r)).toBe(
      'Control box cb.example.test\n  (none)\n\nThis Mac\n  (unreachable: connect ECONNREFUSED)',
    );
  });
});

describe('hub approvals answer', () => {
  it('answers on the hub that holds the id', async () => {
    const cb = fakeClient([approval('a1', 'b1')]);
    const mac = fakeClient([approval('a2', 'vz1')]);
    const done = await answerOnHoldingHub([remote(cb), local(mac)], 'a2', 'y');
    expect(done?.hub.name).toBe('local');
    expect(cb.answered).toEqual([]);
    expect(mac.answered).toEqual(['a2']);
  });

  it('null when no hub holds it', async () => {
    expect(
      await answerOnHoldingHub([remote(fakeClient([])), local(fakeClient([]))], 'zz', 'y'),
    ).toBeNull();
  });

  it("the configured hub's failure is thrown, a stopped local hub's is not", async () => {
    await expect(answerOnHoldingHub([remote(fakeClient([], [], true))], 'a1', 'y')).rejects.toThrow(
      'ECONNREFUSED',
    );
    expect(
      await answerOnHoldingHub(
        [remote(fakeClient([])), local(fakeClient([], [], true))],
        'a1',
        'y',
      ),
    ).toBeNull();
  });
});
