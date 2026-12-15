/**
 * Enroll the machine that deployed a control box as a device on it, at the end
 * of `hub setup` / `hub deploy` / `hub update`.
 *
 * The operator PC talks to its hub with the shared keys in `control-plane.env`,
 * so it never ran `agentbox hub login` and the hub had no device for it. Anything
 * the hub asks a PC over host-reach (a skills comparison runs `pcskills.*` on an
 * enrolled, connected device) could not pick it. This runs the same device-code
 * flow as `hub login`, approving the code itself with the API key and admin token
 * it holds.
 *
 * No local hub restart: the relay already polling here presents this machine's
 * id (`X-Agentbox-Device`, honored for the shared admin token), so the hub binds
 * that poller to the new device at once; a relay started later presents the
 * device token instead (`applyHostReachEnvAtStartup`).
 */
import type { Device } from '@agentbox/hub-api';
import { getMachineId, getMachineLabel } from '@agentbox/config';
import {
  normalizeHubUrl,
  deviceCredentialFor,
  writeDeviceCredential,
  type DeviceCredential,
} from '@agentbox/sandbox-core';
import type { HubContractClient } from './hub-contract-client.js';
import type { OwnerCredentials } from './owner-credentials.js';

type WireDevice = Pick<Device, 'id' | 'label' | 'revokedAt'>;

export type OperatorEnrollDecision =
  | { action: 'skip'; reason: 'this-machine' | 'no-owner-credentials' | 'enrolled' }
  | { action: 'revoked'; label: string }
  | { action: 'enroll'; rotate: boolean };

/**
 * What to do, from what the hub and this machine know. Pure.
 *
 * - The control box is this machine (`hub expose`): nothing to enroll on.
 * - No API key + admin token here: this machine cannot approve itself.
 * - Revoked on the hub: someone revoked it on purpose; never undone silently.
 * - Listed and the local token still works: already enrolled, leave it.
 * - Otherwise enroll. `rotate` when the hub lists it but the local token is gone
 *   or no longer accepted (a new token replaces the lost one).
 */
export function decideOperatorEnrollment(input: {
  controlBoxIsThisMachine: boolean;
  hasOwnerCredentials: boolean;
  listed: WireDevice | undefined;
  localTokenValid: boolean;
}): OperatorEnrollDecision {
  if (input.controlBoxIsThisMachine) return { action: 'skip', reason: 'this-machine' };
  if (!input.hasOwnerCredentials) return { action: 'skip', reason: 'no-owner-credentials' };
  if (input.listed?.revokedAt) return { action: 'revoked', label: input.listed.label };
  if (input.listed && input.localTokenValid) return { action: 'skip', reason: 'enrolled' };
  return { action: 'enroll', rotate: input.listed !== undefined };
}

export interface EnrollOperatorResult {
  decision: OperatorEnrollDecision;
  /** Set when this run wrote a new device credential. */
  enrolled?: { deviceId: string; label: string; path: string };
}

export interface EnrollOperatorDeps {
  url: string;
  owner: OwnerCredentials | null;
  controlBoxIsThisMachine: boolean;
  fetch?: typeof fetch;
  home?: string;
  deviceId?: string;
  label?: string;
}
/** A non-2xx answer, with the envelope's message when it carries one. */
class Refused extends Error {
  constructor(
    readonly status: number,
    message: string | undefined,
  ) {
    super(message ?? 'unexpected answer');
  }
}

async function refuse(res: Response): Promise<Response> {
  if (res.ok) return (await import('./hub-contract-client.js')).bodyOrEmpty(res);
  const body = (await res.json().catch(() => null)) as { error?: { message?: string } } | null;
  throw new Refused(res.status, body?.error?.message);
}

/**
 * Run the decision against the hub at `url` and, when it says enroll, enroll.
 * Throws on a network failure or an unexpected answer; the caller warns.
 */
export async function enrollOperatorDevice(
  deps: EnrollOperatorDeps,
): Promise<EnrollOperatorResult> {
  const url = normalizeHubUrl(deps.url);
  const { contractClient } = await import('./hub-contract-client.js');
  const client = (bearer?: string, adminToken?: string): HubContractClient =>
    contractClient(url, {
      fetchImpl: deps.fetch,
      headers: () => ({
        accept: 'application/json',
        ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
        ...(adminToken ? { 'x-agentbox-admin-token': adminToken } : {}),
      }),
      timeoutMs: 15_000,
      settle: refuse,
    });
  const unexpected = (what: string, err: unknown): unknown =>
    err instanceof Refused
      ? new Error(`${what} answered ${String(err.status)}: ${err.message}`)
      : err;
  const named = <T>(what: string, call: Promise<T>): Promise<T> =>
    call.catch((err: unknown) => {
      throw unexpected(what, err);
    });

  const early = decideOperatorEnrollment({
    controlBoxIsThisMachine: deps.controlBoxIsThisMachine,
    hasOwnerCredentials: deps.owner !== null,
    listed: undefined,
    localTokenValid: false,
  });
  if (early.action === 'skip' || !deps.owner) return { decision: early };
  const owner = deps.owner;
  const deviceId = deps.deviceId ?? getMachineId();
  const label = deps.label ?? getMachineLabel();

  const asOwner = client(owner.apiKey, owner.adminToken);
  const listed = await named('GET /api/v1/devices', client(owner.apiKey).devices.list());
  const mine = listed.devices.find((d) => d.id === deviceId);

  // The local token counts only if the hub still takes it as this device.
  const cred = deviceCredentialFor(url, deps.home);
  let localTokenValid = false;
  if (mine && !mine.revokedAt && cred && cred.hubUrl === url && cred.deviceId === deviceId) {
    try {
      localTokenValid = (await client(cred.token).devices.list()).current === deviceId;
    } catch (err) {
      // Only a refusal proves the token dead. A restarting hub's 502/503 must not
      // rotate it: a rotation closes every stream this PC holds open.
      if (!(err instanceof Refused) || (err.status !== 401 && err.status !== 403)) {
        throw unexpected('GET /api/v1/devices (device token)', err);
      }
    }
  }

  const decision = decideOperatorEnrollment({
    controlBoxIsThisMachine: false,
    hasOwnerCredentials: true,
    listed: mine,
    localTokenValid,
  });
  if (decision.action !== 'enroll') return { decision };

  const anonymous = client();
  const started = await named(
    'POST /api/v1/devices/code',
    anonymous.devices.code({ deviceId, label }),
  );
  try {
    await asOwner.devices.approve({ userCode: started.userCode });
  } catch (err) {
    // Withdraw the code, or each failed setup leaves one more waiting code
    // labelled like this computer (and three of them rate-limit `hub login`).
    if (err instanceof Refused) {
      await asOwner.devices.deny({ userCode: started.userCode }).catch(() => undefined);
    }
    throw unexpected('POST /api/v1/devices/approve', err);
  }
  const claimed = await named(
    'POST /api/v1/devices/token',
    anonymous.devices.token({ deviceCode: started.deviceCode }),
  );
  if (!claimed.token) {
    throw new Error('POST /api/v1/devices/token answered 200: unexpected answer');
  }
  const record: DeviceCredential = {
    hubUrl: url,
    deviceId: claimed.device.id,
    label: claimed.device.label,
    token: claimed.token,
    enrolledAt: new Date().toISOString(),
  };
  const path = writeDeviceCredential(record, deps.home);
  return { decision, enrolled: { deviceId: record.deviceId, label: record.label, path } };
}
