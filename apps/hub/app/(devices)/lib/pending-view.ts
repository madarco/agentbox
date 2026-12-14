// Who may read a waiting enrollment code. The code is the proof of a computer's
// own screen: whoever reads it could approve that computer as theirs. So it is
// shown to those who manage every device, and to the person a code provably
// belongs to: a re-login that presented the token of a device they own (the
// computer is already theirs). A first login is anonymous until approved: its
// person reads the code on the computer itself and approves through the link.
import type { DeviceRecord, PendingCode } from './devices';

export function pendingCodeVisible(
  p: Pick<PendingCode, 'deviceId' | 'proven'>,
  caller: { userId: string | null; organizationId: string; managesAll: boolean },
  device: (id: string) => DeviceRecord | null,
): boolean {
  if (caller.managesAll) return true;
  if (!p.proven || !caller.userId) return false;
  const d = device(p.deviceId);
  return (
    d !== null &&
    d.revokedAt === null &&
    d.userId === caller.userId &&
    d.organizationId === caller.organizationId
  );
}
