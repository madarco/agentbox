// `tasks add --for <who>`: the member a request names, by email, id or display name.
import { describe, expect, it } from 'vitest';
import { matchMember } from '../app/(workspaces)/lib/task-people';

const members = [
  { id: 'u1', email: 'Ann@Example.com', name: 'Ann' },
  { id: 'u2', email: 'bob@example.com', name: 'Bob' },
  { id: 'u3', email: 'bob2@example.com', name: 'bob' },
  { id: 'u4', email: 'nameless@example.com', name: null },
];

describe('matchMember', () => {
  it('an email, case-blind', () => {
    expect(matchMember(members, { email: 'ann@example.com' })).toEqual({ ok: true, id: 'u1' });
  });
  it('an id first, then a unique display name', () => {
    expect(matchMember(members, { idOrName: 'u2' })).toEqual({ ok: true, id: 'u2' });
    expect(matchMember(members, { idOrName: 'ANN' })).toEqual({ ok: true, id: 'u1' });
  });
  it('a name two members share is refused with what to give instead', () => {
    const r = matchMember(members, { idOrName: 'bob' });
    expect(r).toMatchObject({ ok: false, error: '2 members are named bob; name them by email' });
  });
  it('nobody: says what it takes', () => {
    expect(matchMember(members, { idOrName: 'carol' })).toMatchObject({
      ok: false,
      error: expect.stringMatching(/email, user id or display name/),
    });
  });
});
