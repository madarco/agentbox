// What every skills route needs from its request, whichever way it is served
// (the contract procedures, or the three byte routes that stay plain handlers):
// who may read a skill's content or act on a machine, and the SkillsError ->
// envelope mapping. The custody store is reached through globalThis, like the
// custody routes, so @agentbox/relay stays out of Next's bundle.
import type { ApiErrorCode } from '@agentbox/hub-api';
import { fail } from '@/app/(dashboard)/api/v1/lib/envelope';
import { authMode } from '@/lib/auth-config';
import { ADMIN_TOKEN_HEADER } from '@/lib/admin-token';
import { PEER_LOOPBACK_HEADER } from '@/lib/peer';
import type { Caller } from '@/lib/permissions';
import type { RequestActor } from '@/lib/request-actor';
import { SkillsError } from './skills';
import {
  skillContentReadAuthorized,
  skillMachineActAuthorized,
  skillMachineCompareAuthorized,
} from './skill-auth';

export const CUSTODY_UNAVAILABLE = 'custody is not enabled on this hub';
export const BACKEND_UNAVAILABLE = 'hub backend unavailable (run the hub server)';

function gateArgs(actor: RequestActor, headers: Headers) {
  return {
    actor,
    mode: authMode(),
    adminToken: process.env.AGENTBOX_RELAY_ADMIN_TOKEN ?? '',
    providedToken: headers.get(ADMIN_TOKEN_HEADER) ?? '',
    isLoopback: headers.get(PEER_LOOPBACK_HEADER) === '1',
  };
}

/**
 * Reading a skill's BYTES takes custody's elevated read, not the plain API key.
 * The library is in custody, and a skill can carry anything its author put in
 * it (the PC-side scan is a heuristic, and `--allow-findings` overrides it),
 * while the API key travels to the tray and every thin client. Same contract as
 * the custody blob route: the admin token, an enrolled device's own token, or
 * loopback on a local hub, or any signed-in session (skill-auth.ts). A box
 * never needs this: it reads its skills over the relay's `/rpc`, authenticated
 * as that box.
 */
export function skillBytesReadAllowed(actor: RequestActor, headers: Headers): boolean {
  const args = gateArgs(actor, headers);
  return skillContentReadAuthorized({
    ...args,
    providedTokenIsDevice:
      args.providedToken.length > 0 &&
      Boolean(globalThis.__AGENTBOX_HUB_DEVICES?.verifyToken(args.providedToken)),
  });
}

/**
 * Pulling and sending with a machine: an owner session, the admin token, or
 * loopback on a token hub. Never an enrolled device's token (see
 * `skillMachineActAuthorized`).
 */
export function skillMachineActAllowed(caller: Caller, headers: Headers): boolean {
  return skillMachineActAuthorized({ ...gateArgs(caller.actor, headers), role: caller.role });
}

/** Comparing with machine `id`: as {@link skillMachineActAllowed}, plus that machine's own device token. */
export function skillMachineCompareAllowed(caller: Caller, headers: Headers, id: string): boolean {
  return skillMachineCompareAuthorized({
    ...gateArgs(caller.actor, headers),
    role: caller.role,
    machineId: id,
  });
}

/**
 * `file:///` git sources read the hub's own disk, so only a loopback caller on
 * a local (non-password) hub may name one: that caller already owns the disk.
 */
export function fileGitAllowed(headers: Headers): boolean {
  return headers.get(PEER_LOOPBACK_HEADER) === '1' && authMode() !== 'password';
}

/** A skills operation's failure in the envelope's terms. */
export function skillsErrorParts(
  err: unknown,
  fallback: string,
): { code: ApiErrorCode; message: string; details?: unknown } {
  if (err instanceof SkillsError) {
    return {
      code: err.code,
      message: err.message,
      ...(err.details === undefined ? {} : { details: err.details }),
    };
  }
  // The proposals store is built by server.ts, not this bundle, so its
  // SkillsError is another module's class: match it by name (like the custody
  // errors below), or every refusal from it answers 500.
  if (err instanceof Error && err.name === 'SkillsError') {
    const code = (err as { code?: unknown }).code;
    if (
      code === 'invalid_request' ||
      code === 'not_found' ||
      code === 'conflict' ||
      code === 'payload_too_large'
    ) {
      return { code, message: err.message };
    }
  }
  const msg = err instanceof Error ? err.message : fallback;
  // Matched by name so the store's error class never has to be imported here.
  if (err instanceof Error && err.name === 'CustodyTooLargeError') {
    return {
      code: 'payload_too_large',
      message: `${msg}. Raise AGENTBOX_CUSTODY_MAX_BLOB_BYTES on this hub to store a bigger skill.`,
    };
  }
  if (err instanceof Error && err.name === 'CustodyPathError') {
    return { code: 'invalid_request', message: msg };
  }
  return { code: 'internal', message: msg };
}

/** {@link skillsErrorParts} as a plain route's envelope response. */
export function failFromSkills(err: unknown, fallback: string): Response {
  const { code, message, details } = skillsErrorParts(err, fallback);
  return fail(code, message, details);
}

/** The custody store the library lives in, or a plain route's 503. */
export function skillsStoreOrFail():
  | NonNullable<typeof globalThis.__AGENTBOX_HUB_CUSTODY>
  | Response {
  return globalThis.__AGENTBOX_HUB_CUSTODY ?? fail('backend_unavailable', CUSTODY_UNAVAILABLE);
}
