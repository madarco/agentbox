import { describe, expect, it } from 'vitest';
import { AUTHZ_ACTIONS, can, type AuthzCaller } from '../lib/authz';

const ORG = 'org_default';
const person = (userId: string, role: AuthzCaller['role'] = 'member'): AuthzCaller => ({
  actor: { kind: 'session' },
  role,
  userId,
  organizationId: ORG,
});
const operator: AuthzCaller = {
  actor: { kind: 'api-key' },
  role: 'owner',
  userId: null,
  organizationId: ORG,
};

describe('can', () => {
  it('lets any member work on any box and answer any approval', () => {
    for (const action of [
      'box.view',
      'box.manage',
      'box.push',
      'box.destroy',
      'box.reassign',
      'approval.answer',
    ]) {
      expect([action, can(person('b'), action, { ownerUserId: 'a' })]).toEqual([action, true]);
    }
  });

  it("keeps attach to the owner; a box with no owner is anyone's", () => {
    expect(can(person('a'), 'box.attach', { ownerUserId: 'a' })).toBe(true);
    expect(can(person('b'), 'box.attach', { ownerUserId: 'a' })).toBe(false);
    expect(can(person('b', 'owner'), 'box.attach', { ownerUserId: 'a' })).toBe(false);
    expect(can(person('b'), 'box.attach', {})).toBe(true);
  });

  it('refuses everyone, the owner too, while a reassign runs', () => {
    expect(can(person('a'), 'box.attach', { ownerUserId: 'a', reassigning: true })).toBe(false);
    expect(can(operator, 'box.attach', { ownerUserId: 'a', reassigning: true })).toBe(false);
  });

  it('refuses every person, the new owner too, after a reassign that did not finish', () => {
    const half = { ownerUserId: 'a', assignIncomplete: true };
    expect(can(person('a'), 'box.attach', half)).toBe(false);
    expect(can(person('b', 'owner'), 'box.attach', half)).toBe(false);
    // An operator key still attaches, to repair the box.
    expect(can(operator, 'box.attach', half)).toBe(true);
    // Only attach: the box is still everyone's to manage and reassign.
    expect(can(person('b'), 'box.reassign', half)).toBe(true);
  });

  it('lets an operator key and a caller with no person pass', () => {
    for (const action of AUTHZ_ACTIONS)
      expect(can(operator, action, { ownerUserId: 'a' })).toBe(true);
    const device: AuthzCaller = {
      actor: { kind: 'device', deviceId: 'd' },
      role: 'admin',
      userId: null,
      organizationId: ORG,
    };
    expect(can(device, 'box.attach', { ownerUserId: 'a' })).toBe(true);
  });

  it("refuses another organization's object", () => {
    expect(can(person('a'), 'box.view', { organizationId: 'org_other' })).toBe(false);
    expect(can(person('a'), 'box.attach', { organizationId: 'org_other', ownerUserId: 'a' })).toBe(
      false,
    );
  });

  it('keeps hub-wide accounts with admins and devices with their owners', () => {
    expect(can(person('a'), 'account.use')).toBe(false);
    expect(can(person('a', 'admin'), 'account.use')).toBe(true);
    expect(can(person('a'), 'device.manage', { ownerUserId: 'a' })).toBe(true);
    expect(can(person('a'), 'device.manage', { ownerUserId: 'b' })).toBe(false);
    expect(can(person('a', 'owner'), 'device.manage', { ownerUserId: 'b' })).toBe(true);
  });

  it('refuses an unknown action', () => {
    expect(can(operator, 'box.teleport')).toBe(false);
    expect(can(person('a', 'owner'), 'box.teleport')).toBe(false);
  });
});
