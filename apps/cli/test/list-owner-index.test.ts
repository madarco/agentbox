import { describe, expect, it } from 'vitest';
import type { HubApiBox } from '../src/control-plane/hub-api-client.js';
import { ownerCell, subscriptionSummary, withLocalIndices } from '../src/commands/list.js';

function box(p: Partial<HubApiBox>): HubApiBox {
  return { id: 'b', name: 'b', task: 'b', provider: 'docker', status: 'running', branch: '', ...p };
}

describe('the N column', () => {
  // A remote hub numbers each box inside its own throwaway clone folder: every one is 1.
  const remote = [
    box({ id: 'a', projectIndex: 1 }),
    box({ id: 'b', projectIndex: 1 }),
    box({ id: 'c', projectIndex: 1 }),
  ];

  it("shows this machine's index for a remote hub's boxes, none for one never adopted here", () => {
    const local = new Map<string, number | undefined>([
      ['a', 2],
      ['b', 3],
    ]);
    const out = withLocalIndices(remote, local, false);
    expect(out.map((b) => b.projectIndex)).toEqual([2, 3, undefined]);
    expect(out[2]).not.toHaveProperty('projectIndex');
  });

  it("keeps the local hub's numbers, which are this machine's", () => {
    const local = new Map<string, number | undefined>([['a', 1]]);
    const boxes = [box({ id: 'a', projectIndex: 1 }), box({ id: 'b', projectIndex: 2 })];
    expect(withLocalIndices(boxes, local, true).map((b) => b.projectIndex)).toEqual([1, 2]);
  });
});

describe('the OWNER cell', () => {
  it('says when a reassign did not finish', () => {
    const owner = { id: 'u-b', name: 'Bo' };
    expect(ownerCell({ owner })).toBe('Bo');
    expect(
      ownerCell({
        owner,
        assignIncomplete: { to: owner, step: 'subscriptions', error: 'x' },
      }),
    ).toBe('Bo (assign incomplete)');
    expect(ownerCell({})).toBe('-');
  });
});

describe('the SUBSCRIPTION column', () => {
  it('shows none for an account the hub deleted', () => {
    expect(subscriptionSummary({ subscriptions: { claude: 'none' } })).toBe('none');
  });
});
