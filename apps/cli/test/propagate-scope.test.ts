import { describe, expect, it } from 'vitest';
import { pairsOf, scopePropagateBoxes } from '../src/lib/propagate-scope.js';

const boxes = [
  { id: 'a1', ownerUserId: 'u-a' },
  { id: 'b1', ownerUserId: 'u-b' },
  { id: 'old' }, // from before owners: the first owner's
  { id: 'reg' }, // its owner only in the registration
];

describe('scopePropagateBoxes', () => {
  it("keeps a login to boxes whose owner owns the account (unowned: the first owner's)", () => {
    const base = { agent: 'claude', firstOwner: 'u-a', boxOwners: pairsOf(['reg=u-b']) };
    expect(
      scopePropagateBoxes(boxes, { ...base, account: 'default', accountOwner: 'u-a' }).map(
        (b) => b.id,
      ),
    ).toEqual(['a1', 'old']);
    expect(
      scopePropagateBoxes(boxes, { ...base, account: 'work_2', accountOwner: 'u-b' }).map(
        (b) => b.id,
      ),
    ).toEqual(['b1', 'reg']);
  });

  it("lets a registration's account win over the record, both ways", () => {
    const scoped = scopePropagateBoxes([{ id: 'x', accounts: { claude: 'work' } }, { id: 'y' }], {
      agent: 'claude',
      account: 'default',
      registered: pairsOf(['x=default', 'y=work']),
    });
    expect(scoped.map((b) => [b.id, b.accounts?.claude])).toEqual([
      ['x', 'default'],
      ['y', 'work'],
    ]);
  });

  it('filters nothing by owner on a hub without users', () => {
    expect(scopePropagateBoxes(boxes, { agent: 'claude', account: 'default' })).toHaveLength(4);
  });

  it('skips a malformed pair', () => {
    expect([...pairsOf(['a=b', 'nope', '=x'])]).toEqual([['a', 'b']]);
  });
});
