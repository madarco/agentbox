// The devices procedures: enrollment (RFC 8628 device codes), and listing,
// renaming and revoking the PCs enrolled on this hub. Served at
// /api/v1/devices/* and /api/rpc/devices/* (lib/orpc-handlers.ts).
import { apiError } from '@agentbox/hub-api';
import type { DeviceApprover, DeviceRecord, DeviceService } from '@/app/(devices)/lib/devices';
import { firstOwner, userNames } from '@/app/(devices)/lib/device-owners';
import { authMode } from '@/lib/auth-config';
import { getAuthDb } from '@/lib/db/index';
import { hub, memberProcedure, type HubRpcContext } from '@/lib/orpc';
import { SOURCE_IP_HEADER } from '@/lib/peer';
import { canApproveDevices, canManageAllDevices, canManageDevice } from '@/lib/permissions';
import { pendingCodeVisible } from './pending-view';
import { twoFactorRequirementUnmet } from '@/lib/two-factor-requirement';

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
 * Approve or deny a code: any signed-in member (the device becomes theirs), or
 * the API key together with the admin token. Never the API key alone (it
 * travels to the tray and thin clients, and a device token is an elevated
 * credential) and never a device token (a stolen laptop must not be able to
 * enroll a spare before it is revoked).
 */
function enroller(action: string) {
  return hub.middleware(async ({ context, next }) => {
    if (!canApproveDevices(context, { adminToken: context.adminToken })) {
      throw apiError(
        'forbidden',
        `only a signed-in member, or the API key with the admin token, can ${action}`,
      );
    }
    return next();
  });
}

/** Every device at once: a signed-in owner, or the API key with the admin token. */
function ownerOnly(action: string) {
  return hub.middleware(async ({ context, next }) => {
    if (!canManageAllDevices(context, { adminToken: context.adminToken })) {
      throw apiError(
        'forbidden',
        `only the hub owner (signed in, or the API key with the admin token) can ${action}`,
      );
    }
    return next();
  });
}

/**
 * An owner may touch any device; a member their own; a device only itself
 * (`agentbox hub logout`). An unknown id passes here and answers 404 in the
 * handler, as it always has.
 */
function ownerOrSelf(verb: string) {
  return hub.middleware(async ({ context, next }, input: unknown) => {
    const raw = (input as { id?: unknown } | undefined)?.id;
    const id = typeof raw === 'string' ? raw : '';
    const devices = (context as HubRpcContext & { devices: DeviceService }).devices;
    const row = devices.list().find((x) => x.id === id);
    const proof = { adminToken: context.adminToken };
    if (canManageDevice(context, { id, userId: row?.userId ?? null }, proof)) return next();
    // A signed-in member learns nothing about devices that are not theirs:
    // someone else's and an unknown id answer alike.
    if (context.actor.kind === 'session') throw apiError('not_found', `no device ${id}`);
    throw apiError(
      'forbidden',
      `a device can only ${verb} itself, a member only their own devices; the hub owner can ${verb} any device`,
    );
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
function deviceJson(d: DeviceRecord, names?: Map<string, string>) {
  const iso = (t: number | null): string | null => (t === null ? null : new Date(t).toISOString());
  const name = d.userId ? names?.get(d.userId) : undefined;
  return {
    id: d.id,
    label: d.label,
    createdAt: new Date(d.createdAt).toISOString(),
    lastSeenAt: iso(d.lastSeenAt),
    revokedAt: iso(d.revokedAt),
    userId: d.userId,
    ...(d.userId && name !== undefined ? { user: { id: d.userId, name } } : {}),
    ...(d.ownerUnconfirmed ? { ownerUnconfirmed: true } : {}),
  };
}

/** Owners' display names; none on a hub without users (no auth database to ask). */
async function namesOf(rows: DeviceRecord[]): Promise<Map<string, string>> {
  if (authMode() !== 'password') return new Map();
  const ids = rows.flatMap((r) => (r.userId ? [r.userId] : []));
  return userNames(await getAuthDb(), ids);
}

/**
 * Who a code approved now belongs to. A signed-in member: themselves, once they
 * have met the organization's two-step rule (a device is a credential of
 * theirs that never asks for the second factor). The operator's API key with
 * the admin token: the organization's first owner (none on a hub with no
 * owner, whose devices act as admins as before).
 */
async function approverOf(context: HubRpcContext): Promise<DeviceApprover | null> {
  if (context.actor.kind === 'session') {
    if (!context.userId) throw apiError('unauthorized', 'Sign in first.');
    if (
      authMode() === 'password' &&
      (await twoFactorRequirementUnmet(await getAuthDb(), {
        userId: context.userId,
        organizationId: context.organizationId,
      }))
    ) {
      throw apiError(
        'forbidden',
        'Your organization requires two-step sign-in. Set it up in My profile > Security before you enroll a computer.',
      );
    }
    return { userId: context.userId, role: context.role };
  }
  if (authMode() !== 'password') return null;
  const first = await firstOwner(await getAuthDb(), context.organizationId);
  return first ? { userId: first.userId, role: 'owner' } : null;
}

const d = hub.devices;

export const devicesRouter = hub.devices.router({
  list: memberProcedure.devices.list.use(withDevices).handler(async ({ context }) => {
    const rows = context.devices.list().filter((x) => x.organizationId === context.organizationId);
    const names = await namesOf(rows);
    return {
      devices: rows.map((r) => deviceJson(r, names)),
      current: context.actor.kind === 'device' ? context.actor.deviceId : null,
    };
  }),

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

  pending: memberProcedure.devices.pending.use(withDevices).handler(({ context }) => {
    const caller = {
      userId: context.userId,
      organizationId: context.organizationId,
      managesAll: canManageAllDevices(context, { adminToken: context.adminToken }),
    };
    const enrolled = new Map(context.devices.list().map((x) => [x.id, x]));
    const device = (id: string) => enrolled.get(id) ?? null;
    return {
      pending: context.devices.listPending().map((p) => ({
        ...p,
        userCode: pendingCodeVisible(p, caller, device) ? p.userCode : '',
        createdAt: new Date(p.createdAt).toISOString(),
        expiresAt: new Date(p.expiresAt).toISOString(),
      })),
    };
  }),

  clearPending: d.clearPending
    .use(withDevices)
    .use(ownerOnly('clear codes'))
    .handler(({ context }) => ({ denied: context.devices.clearPending() })),

  approve: d.approve
    .use(withDevices)
    .use(enroller('approve devices'))
    .handler(async ({ context, input }) => {
      const owner = await approverOf(context);
      const res = context.devices.approve(input.userCode, context.tenant, owner);
      if (!res.ok) throw apiError(res.code, res.error);
      return { device: deviceJson(res.device, await namesOf([res.device])) };
    }),

  deny: d.deny
    .use(withDevices)
    .use(enroller('deny devices'))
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

  confirmOwner: d.confirmOwner
    .use(withDevices)
    .use(ownerOnly('confirm owners'))
    .handler(({ context, input }) => {
      if (
        foreign(context.devices, input.id, context.organizationId) ||
        !context.devices.confirmOwner(input.id)
      ) {
        throw apiError('not_found', `no device ${input.id}`);
      }
      return { ok: true as const };
    }),
});
