// Who may read a library skill's CONTENT (the diff, SKILL.md, the tarball).
// Custody's elevated byte read (admin token, an enrolled device's token, or
// loopback on a token hub) — plus a signed-in owner session. A skill is
// instructions the owner wrote or chose, not a credential: the person logged in
// to the hub's web UI may read it, whatever their role (members see the
// library), so the update diff and the SKILL.md editor work on a password hub. Custody itself keeps the stricter rule
// (`custodyByteReadAuthorized`): it holds SSH private keys and agent logins.
// The plain API key still never reads skill content.
import { custodyByteReadAuthorized } from '../../../lib/custody-auth';
import { hasPermission, type MemberRole } from '../../../lib/permissions';
import type { RequestActor } from '../../../lib/request-actor';

export function skillContentReadAuthorized(
  args: Parameters<typeof custodyByteReadAuthorized>[0] & { actor: RequestActor },
): boolean {
  if (args.actor.kind === 'session') return true;
  return custodyByteReadAuthorized(args);
}

/**
 * Who may pull or send skills with a machine (`/api/v1/skill-machines`); compare
 * goes through {@link skillMachineCompareAuthorized}, which adds one exception.
 * Stricter than reading content: these act ON a PC (read its skill dirs, write
 * into `~/.agents/skills`), and the hub's own machine runs them with no confirm.
 * So only the owner — a session whose role is owner, the admin token, or
 * loopback on a token hub. An enrolled device's own token is refused: it identifies one PC,
 * not the owner, and must not act on the owner's machine or the library.
 */
export function skillMachineActAuthorized(
  args: Parameters<typeof custodyByteReadAuthorized>[0] & { actor: RequestActor; role: MemberRole },
): boolean {
  if (args.actor.kind === 'session') return hasPermission(args.role, 'actOnMachines');
  return custodyByteReadAuthorized({ ...args, providedTokenIsDevice: false });
}

/**
 * Who may run the read-only comparison with machine `machineId`: everyone
 * {@link skillMachineActAuthorized} allows, plus that machine's own device
 * token. A PC asking about itself learns only its own skill dirs next to the
 * library metadata its token can already read (the tray's skills row does
 * this). Another machine stays owner-only, and so do pull and send.
 */
export function skillMachineCompareAuthorized(
  args: Parameters<typeof skillMachineActAuthorized>[0] & { machineId: string },
): boolean {
  if (args.actor.kind === 'device' && args.actor.deviceId === args.machineId) return true;
  return skillMachineActAuthorized(args);
}
