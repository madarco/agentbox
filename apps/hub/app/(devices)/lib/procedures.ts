// The devices procedures: enrollment (RFC 8628 device codes), and listing,
// renaming and revoking the PCs enrolled on this hub. Served at
// /api/v1/devices/* and /api/rpc/devices/* (lib/orpc-handlers.ts).
import { apiError } from '@agentbox/hub-api';
import type { DeviceRecord, DeviceService } from '@/app/(devices)/lib/devices';
import { hub, memberProcedure, requireRole } from '@/lib/orpc';
import { SOURCE_IP_HEADER } from '@/lib/peer';
import { canApproveDevices, canManageDevice } from '@/lib/permissions';

/** The service the custom server built; a hub without one (a local single-PC hub, or vercel) answers 503. */
const withDevices = hub.middleware(async ({ next }) => {
  const devices = globalThis.__AGENTBOX_HUB_DEVICES;
  if (!devices) {
    throw apiError(
      'backend_unavailable',
      'device enrollment needs a deployed or exposed hub (a local hub needs no login)',
    );
  }
  return next({ context: { devices } });
});

/**
 * Owner only: a signed-in owner, or the API key together with the admin
 * token. Never the API key alone (it travels to the tray and thin clients, and
 * a device token is an elevated credential) and never a device token (a stolen
 * laptop must not be able to enroll a spare before it is revoked).
 */
function ownerOnly(action: string) {
  return hub.middleware(async ({ context, next }) => {
    if (!canApproveDevices(context, { adminToken: context.adminToken })) {
      throw apiError(
        'forbidden',
        `only the hub owner (signed in, or the API key with the admin token) can ${action}`,
      );
    }
    return next();
  });
}

/** The owner may touch any device; a device only itself (`agentbox hub logout`). */
function ownerOrSelf(verb: string) {
  return hub.middleware(async ({ context, next }, input: unknown) => {
    const id = (input as { id?: unknown } | undefined)?.id;
    if (
      !canManageDevice(context, typeof id === 'string' ? id : '', {
        adminToken: context.adminToken,
      })
    ) {
      throw apiError(
        'forbidden',
        `a device can only ${verb} itself; the hub owner can ${verb} any device`,
      );
    }
    return next();
  });
}

/**
 * A device of another organization: answered as missing. Only an owner of that
 * organization manages it, and its existence is not theirs to learn.
 */
function foreign(devices: DeviceService, id: string, organizationId: string): boolean {
  const d = devices.list().find((x) => x.id === id);
  return d !== undefined && d.organizationId !== organizationId;
}

/** The wire shape: epoch-ms fields as ISO strings, nulls kept. */
function deviceJson(d: DeviceRecord) {
  const iso = (t: number | null): string | null => (t === null ? null : new Date(t).toISOString());
  return {
    id: d.id,
    label: d.label,
    createdAt: new Date(d.createdAt).toISOString(),
    lastSeenAt: iso(d.lastSeenAt),
    revokedAt: iso(d.revokedAt),
    userId: d.userId,
  };
}

const d = hub.devices;

export const devicesRouter = hub.devices.router({
  list: memberProcedure.devices.list.use(withDevices).handler(({ context }) => ({
    devices: context.devices
      .list()
      .filter((x) => x.organizationId === context.organizationId)
      .map(deviceJson),
    current: context.actor.kind === 'device' ? context.actor.deviceId : null,
  })),

  code: d.code.use(withDevices).handler(({ context, input }) => {
    const res = context.devices.startCode({
      deviceId: input.deviceId,
      label: input.label,
      currentToken: input.currentToken,
      sourceIp: context.headers.get(SOURCE_IP_HEADER) ?? '',
    });
    if (!res.ok) throw apiError(res.code, res.message);
    return {
      deviceCode: res.deviceCode,
      userCode: res.userCode,
      verificationPath: `/settings/devices?code=${encodeURIComponent(res.userCode)}`,
      expiresIn: res.expiresIn,
      interval: res.interval,
    };
  }),

  token: d.token.use(withDevices).handler(({ context, input }) => {
    const res = context.devices.claim(input.deviceCode);
    switch (res.status) {
      case 'approved':
        return { token: res.token, device: deviceJson(res.device) };
      case 'authorization_pending':
        throw apiError(res.status, 'waiting for the owner to approve this device in the hub');
      case 'access_denied':
        throw apiError(res.status, 'the owner denied this device');
      case 'expired_token':
        throw apiError(res.status, 'this enrollment code expired; run `agentbox hub login` again');
    }
  }),

  pending: d.pending
    .use(withDevices)
    .use(requireRole('admin'))
    .handler(({ context }) => ({
      pending: context.devices.listPending().map((p) => ({
        ...p,
        createdAt: new Date(p.createdAt).toISOString(),
        expiresAt: new Date(p.expiresAt).toISOString(),
      })),
    })),

  clearPending: d.clearPending
    .use(withDevices)
    .use(ownerOnly('clear codes'))
    .handler(({ context }) => ({ denied: context.devices.clearPending() })),

  approve: d.approve
    .use(withDevices)
    .use(ownerOnly('approve devices'))
    .handler(({ context, input }) => {
      const res = context.devices.approve(input.userCode, context.tenant);
      if (!res.ok) throw apiError('not_found', res.error);
      return { device: deviceJson(res.device) };
    }),

  deny: d.deny
    .use(withDevices)
    .use(ownerOnly('deny devices'))
    .handler(({ context, input }) => {
      if (!context.devices.deny(input.userCode)) {
        throw apiError('not_found', 'no pending code matches');
      }
      return { ok: true as const };
    }),

  rename: d.rename
    .use(withDevices)
    .use(ownerOrSelf('rename'))
    .handler(({ context, input }) => {
      if (foreign(context.devices, input.id, context.organizationId)) {
        throw apiError('not_found', 'device not found');
      }
      const res = context.devices.rename(input.id, input.label);
      if (!res.ok) {
        throw apiError(
          res.error === 'device not found' ? 'not_found' : 'invalid_request',
          res.error,
        );
      }
      return { ok: true as const };
    }),

  revoke: d.revoke
    .use(withDevices)
    .use(ownerOrSelf('revoke'))
    .handler(({ context, input }) => {
      if (
        foreign(context.devices, input.id, context.organizationId) ||
        !context.devices.revoke(input.id)
      ) {
        throw apiError('not_found', `no device ${input.id}`);
      }
      return { ok: true as const };
    }),
});
