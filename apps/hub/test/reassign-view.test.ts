import { describe, expect, it, vi } from 'vitest';

vi.mock('../app/(iam)/lib/people', () => ({
  userNames: async (ids: Iterable<string>) => new Map([...ids].map((id) => [id, `N-${id}`])),
}));

const { withReassignState } = await import('../app/(boxes)/lib/reassign-view');

const member = { actor: { kind: 'session' }, role: 'member', userId: 'u-a', organizationId: 'o' };
const operator = { actor: { kind: 'api-key' }, role: 'owner', userId: null, organizationId: 'o' };
const access = { attach: true, reassign: true };
const backend = {
  boxReassigning: (id: string) => id === 'moving',
  assignIncompleteAll: async () =>
    new Map([
      ['half', { to: 'u-a', step: 'subscriptions', error: 'x' }],
      ['orphan', { to: 'u-gone', error: 'the hub stopped before the reassign finished' }],
    ]),
};

describe('withReassignState', () => {
  const rows = ['ok', 'moving', 'half', 'orphan'].map((id) => ({ id, access }));

  it('turns attach off for a running reassign and an unfinished one, an owner-less box too', async () => {
    const out = await withReassignState(rows, member as never, backend);
    expect(out.map((r) => [r.id, r.access.attach])).toEqual([
      ['ok', true],
      ['moving', false],
      ['half', false],
      ['orphan', false],
    ]);
    expect(out[2]).toMatchObject({
      assignIncomplete: { to: { id: 'u-a', name: 'N-u-a' }, step: 'subscriptions', error: 'x' },
    });
  });

  it('leaves an operator key able to attach to an unfinished one', async () => {
    const out = await withReassignState(rows, operator as never, backend);
    expect(out.find((r) => r.id === 'half')?.access.attach).toBe(true);
  });

  it('never fails a listing over the record', async () => {
    const broken = {
      boxReassigning: () => false,
      assignIncompleteAll: () => {
        throw new Error('disk');
      },
    };
    const out = await withReassignState(rows, member as never, broken as never);
    expect(out.every((r) => r.access.attach)).toBe(true);
  });
});
