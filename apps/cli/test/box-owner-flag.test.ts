import { describe, expect, it } from 'vitest';
import { ownerFields, ownerRouteRefusal } from '../src/lib/box-owner-flag.js';

describe('--owner', () => {
  it('sends an email as ownerEmail and anything else as ownerUserId, like tasks --for', () => {
    expect(ownerFields(' a@example.com ')).toEqual({ ownerEmail: 'a@example.com' });
    expect(ownerFields('u-123')).toEqual({ ownerUserId: 'u-123' });
    expect(ownerFields(undefined)).toEqual({});
    expect(ownerFields('  ')).toEqual({});
  });

  it('refuses a create built on this machine, which would give the box to the caller', () => {
    expect(ownerRouteRefusal(undefined, { where: 'local' })).toBeNull();
    expect(ownerRouteRefusal('a@example.com', { where: 'hub' })).toBeNull();
    expect(ownerRouteRefusal('a@example.com', { where: 'local' })).toMatch(
      /--owner needs the box built by a hub with users.*agentbox create --owner a@example.com/,
    );
    expect(
      ownerRouteRefusal('u-1', { where: 'local', fellBackReason: 'no git `origin` remote' }),
    ).toMatch(/no git `origin` remote/);
    expect(ownerRouteRefusal('u-1', { where: 'hub' }, true)).toMatch(/--resume/);
  });
});
