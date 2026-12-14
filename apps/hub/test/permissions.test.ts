import { describe, expect, it } from 'vitest';
import {
  canManageMember,
  getAssignableRoles,
  hasPermission,
  permissions,
  toMemberRole,
  type Permission,
} from '../lib/permissions';

describe('permissions', () => {
  it('lets a member read, create and work on boxes, answer approvals, enroll their own computers, keep their own skills, subscriptions and custody logins', () => {
    // Custody is metadata to a member; each person keeps their own logins there.
    const work = new Set([
      'manageBoxes',
      'answerApprovals',
      'enrollDevices',
      'manageOwnSkills',
      'manageOwnSubscriptions',
      // A box runs on its owner's subscription and git identity (MEMBERS_CREATE_BOXES).
      'createBoxes',
      'switchBoxAccounts',
      'readCustody',
    ]);
    for (const p of Object.keys(permissions) as Permission[]) {
      const isRead = (/^view|^openBox$/.test(p) && p !== 'viewOrganizationSettings') || work.has(p);
      expect({ p, allowed: hasPermission('member', p) }).toEqual({ p, allowed: isRead });
    }
  });

  it('gives an owner every permission', () => {
    for (const p of Object.keys(permissions) as Permission[])
      expect(hasPermission('owner', p)).toBe(true);
  });

  it('keeps roles, devices and the organization itself to owners', () => {
    for (const p of ['editMemberRole', 'manageDevices', 'manageOrganization'] as const) {
      expect(hasPermission('admin', p)).toBe(false);
      expect(hasPermission('owner', p)).toBe(true);
    }
    expect(hasPermission('admin', 'manageBoxes')).toBe(true);
  });

  it('never lets an admin act on an owner or hand out ownership', () => {
    expect(canManageMember('admin', 'owner')).toBe(false);
    expect(canManageMember('admin', 'admin')).toBe(true);
    expect(canManageMember('owner', 'owner')).toBe(true);
    expect(canManageMember('member', 'member')).toBe(false);
    expect(getAssignableRoles('admin')).toEqual(['admin', 'member']);
    expect(getAssignableRoles('owner')).toEqual(['owner', 'admin', 'member']);
    expect(getAssignableRoles('member')).toEqual([]);
  });

  it('falls back to the least privileged role', () => {
    expect(toMemberRole('owner')).toBe('owner');
    expect(toMemberRole('superuser')).toBe('member');
    expect(toMemberRole(null)).toBe('member');
  });

  it('takes the highest role of a comma list, as better-auth stores several', () => {
    expect(toMemberRole('owner,admin')).toBe('owner');
    expect(toMemberRole('member, admin')).toBe('admin');
    expect(toMemberRole('admin,superuser')).toBe('admin');
    expect(toMemberRole('superuser,')).toBe('member');
  });
});
