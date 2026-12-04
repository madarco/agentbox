import { describe, expect, it } from 'vitest';
import type { DeviceRecord } from '../app/(devices)/lib/devices';
import { pendingCodeVisible } from '../app/(devices)/lib/pending-view';

const ORG = 'org_default';
const laptop: DeviceRecord = {
  id: 'dev-laptop',
  label: 'laptop',
  createdAt: 1,
  lastSeenAt: null,
  revokedAt: null,
  userId: 'u-member',
  organizationId: ORG,
  teamId: null,
};
const devices = (id: string) => (id === laptop.id ? laptop : null);
const member = { userId: 'u-member', organizationId: ORG, managesAll: false };

describe('who reads a waiting enrollment code', () => {
  it('a member sees the code of their own computer logging in again', () => {
    expect(pendingCodeVisible({ deviceId: 'dev-laptop', proven: true }, member, devices)).toBe(
      true,
    );
  });

  it('owners and admins see every code', () => {
    expect(
      pendingCodeVisible(
        { deviceId: 'dev-new', proven: false },
        { ...member, userId: 'u-admin', managesAll: true },
        devices,
      ),
    ).toBe(true);
  });

  it("never another person's computer, a claim to an id without its token, or a revoked one", () => {
    const other = { ...member, userId: 'u-other' };
    expect(pendingCodeVisible({ deviceId: 'dev-laptop', proven: true }, other, devices)).toBe(
      false,
    );
    expect(pendingCodeVisible({ deviceId: 'dev-laptop', proven: false }, member, devices)).toBe(
      false,
    );
    const revoked = (id: string) => (id === laptop.id ? { ...laptop, revokedAt: 2 } : null);
    expect(pendingCodeVisible({ deviceId: 'dev-laptop', proven: true }, member, revoked)).toBe(
      false,
    );
    expect(
      pendingCodeVisible(
        { deviceId: 'dev-laptop', proven: true },
        { ...member, organizationId: 'o2' },
        devices,
      ),
    ).toBe(false);
  });

  it("a first login is nobody's yet: its person reads the code on that computer", () => {
    expect(pendingCodeVisible({ deviceId: 'dev-new', proven: false }, member, devices)).toBe(false);
  });
});
