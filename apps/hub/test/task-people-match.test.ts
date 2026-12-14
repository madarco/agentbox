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
  it('a name two members share is refused, listing them by email', () => {
    const r = matchMember(members, { idOrName: 'bob' });
    expect(r).toMatchObject({
      ok: false,
      error: 'bob could mean bob@example.com, bob2@example.com; name them by email',
    });
  });

  it('a display name someone chose to look like another member is refused', () => {
    const team = [
      { id: 'u-alice', email: 'alice@example.com', name: 'Alice Smith' },
      { id: 'u-mallory', email: 'mallory@example.com', name: 'alice' },
    ];
    expect(matchMember(team, { idOrName: 'alice' })).toEqual({
      ok: false,
      error: 'alice could mean mallory@example.com, alice@example.com; name them by email',
    });
    expect(matchMember(team, { idOrName: 'Alice Smith' })).toEqual({ ok: true, id: 'u-alice' });
  });

  it('a name only part of a display name matches nobody', () => {
    expect(matchMember(members, { idOrName: 'An' })).toMatchObject({ ok: false });
  });
  it('nobody: says what it takes', () => {
    expect(matchMember(members, { idOrName: 'carol' })).toMatchObject({
      ok: false,
      error: expect.stringMatching(/email, user id or display name/),
    });
  });
});
