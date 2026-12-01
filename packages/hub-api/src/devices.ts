// Devices: the PCs enrolled on a hub with `agentbox hub login` (an RFC 8628
// device-code flow), served at /api/v1/devices/* and /api/rpc/devices/*.
//
// The input schemas carry the hand-written routes' own messages, because a
// validation failure answers `invalid_request` with the first issue's message
// and old CLIs show it as is.
import { z } from 'zod';
import { hubContract, NO_SECURITY } from './base.js';
import { apiErrors } from './errors.js';

const isoDate = z.iso.datetime();

export const deviceSchema = z
  .object({
    id: z.string(),
    label: z.string(),
    createdAt: isoDate,
    lastSeenAt: isoDate.nullable(),
    revokedAt: isoDate.nullable(),
    userId: z.string().nullable().describe('Reserved for team hubs; null'),
  })
  .describe('A PC enrolled with `agentbox hub login`; `id` is its machine id.');
export type Device = z.infer<typeof deviceSchema>;

export const pendingCodeSchema = z.object({
  userCode: z.string(),
  deviceId: z.string(),
  label: z.string(),
  createdAt: isoDate,
  expiresAt: isoDate,
  // Key order is the service's own (app/(devices)/lib/devices.ts): zod emits keys in
  // schema order, and the wire kept that order before the contract.
  proven: z.boolean().describe("The request carried that device's current token"),
  sourceIp: z.string().describe('Address the code was opened from (empty when unknown)'),
  reenroll: z.boolean().describe('Approving replaces the token of an enrolled device'),
});
export type PendingCode = z.infer<typeof pendingCodeSchema>;

const okSchema = z.object({ ok: z.literal(true) });

const CODE_BODY = 'body must be a JSON object {deviceId, label}';
const USER_CODE_BODY = 'body must be {userCode}';
const DEVICE_CODE_BODY = 'body must be {deviceCode}';
const LABEL = 'label must be a non-empty string';

const userCodeInput = z.object(
  { userCode: z.string({ error: USER_CODE_BODY }).min(1, USER_CODE_BODY) },
  { error: USER_CODE_BODY },
);

const OWNER =
  'Owner only: the owner (a signed-in session, or the API key together with the admin token in `X-Agentbox-Admin-Token`; the API key alone gets 403).';

export const devicesContract = {
  list: hubContract
    .route({
      method: 'GET',
      path: '/devices',
      tags: ['Devices'],
      summary: 'List enrolled devices',
      description:
        "Revoked devices included. `current` is the caller's own device id when it called with a device token.",
      successDescription: 'Devices',
    })
    .errors(apiErrors('unauthorized', 'backend_unavailable'))
    .output(z.object({ devices: z.array(deviceSchema), current: z.string().nullable() })),

  code: hubContract
    .meta({ access: 'public' })
    .route({
      method: 'POST',
      path: '/devices/code',
      successStatus: 201,
      tags: ['Devices'],
      summary: 'Start enrolling a device',
      description:
        'Unauthenticated: the PC has no credential yet. Returns a `userCode` the owner approves at `verificationPath` in the web UI, and a secret `deviceCode` the PC polls `/devices/token` with every `interval` seconds until `expiresIn`. At most 3 codes can wait per source address (50 overall); the owner can clear the list.',
      successDescription: 'Code opened',
      spec: NO_SECURITY,
    })
    .errors(apiErrors('invalid_request', 'rate_limited', 'backend_unavailable'))
    .input(
      z.object(
        {
          deviceId: z
            .string({ error: 'deviceId must be the machine id' })
            .describe("The PC's machine id"),
          // Anything but a string falls back to the id's prefix, as it always has.
          label: z
            .string()
            .optional()
            .catch(undefined)
            .describe('Display name, usually the hostname'),
          currentToken: z
            .string()
            .optional()
            .catch(undefined)
            .describe(
              "A re-login's current device token: marks the code `proven` (it comes from that computer)",
            ),
        },
        { error: CODE_BODY },
      ),
    )
    .output(
      z.object({
        deviceCode: z.string(),
        userCode: z.string().describe('XXXX-XXXX'),
        verificationPath: z.string(),
        expiresIn: z.number(),
        interval: z.number(),
      }),
    ),

  token: hubContract
    .meta({ access: 'public' })
    .route({
      method: 'POST',
      path: '/devices/token',
      tags: ['Devices'],
      summary: 'Poll for the device token',
      description:
        'Unauthenticated: the `deviceCode` is the proof. 400 with code `authorization_pending` until the owner decides, then the token exactly once; `access_denied` or `expired_token` end the poll.',
      successDescription: 'Approved',
      spec: NO_SECURITY,
    })
    .errors(
      apiErrors(
        'invalid_request',
        'authorization_pending',
        'access_denied',
        'expired_token',
        'backend_unavailable',
      ),
    )
    .input(
      z.object(
        { deviceCode: z.string({ error: DEVICE_CODE_BODY }).min(1, DEVICE_CODE_BODY) },
        { error: DEVICE_CODE_BODY },
      ),
    )
    .output(z.object({ token: z.string(), device: deviceSchema })),

  pending: hubContract
    .route({
      method: 'GET',
      path: '/devices/pending',
      tags: ['Devices'],
      summary: 'List enrollment codes waiting for approval',
      successDescription: 'Pending codes',
    })
    .errors(apiErrors('unauthorized', 'backend_unavailable'))
    .output(z.object({ pending: z.array(pendingCodeSchema) })),

  clearPending: hubContract
    .route({
      method: 'DELETE',
      path: '/devices/pending',
      tags: ['Devices'],
      summary: 'Deny every waiting enrollment code',
      description: `${OWNER} The way out of a flood of unsolicited codes; their polls get \`access_denied\`.`,
      successDescription: 'Denied',
    })
    .errors(apiErrors('unauthorized', 'forbidden', 'backend_unavailable'))
    .output(z.object({ denied: z.number() })),

  approve: hubContract
    .route({
      method: 'POST',
      path: '/devices/approve',
      tags: ['Devices'],
      summary: 'Approve an enrollment code',
      description: `${OWNER} A device token gets 403: a stolen laptop must not mint a spare, and a device token reads custody, so the API key alone must not mint one either.`,
      successDescription: 'Approved',
    })
    .errors(
      apiErrors('invalid_request', 'unauthorized', 'forbidden', 'not_found', 'backend_unavailable'),
    )
    .input(userCodeInput)
    .output(z.object({ device: deviceSchema })),

  deny: hubContract
    .route({
      method: 'POST',
      path: '/devices/deny',
      tags: ['Devices'],
      summary: 'Deny an enrollment code',
      description: 'Owner only, like approve. The polling PC gets `access_denied`.',
      successDescription: 'Denied',
    })
    .errors(
      apiErrors('invalid_request', 'unauthorized', 'forbidden', 'not_found', 'backend_unavailable'),
    )
    .input(userCodeInput)
    .output(okSchema),

  rename: hubContract
    .route({
      method: 'PATCH',
      path: '/devices/{id}',
      tags: ['Devices'],
      summary: 'Rename a device',
      description: `The owner may rename any device (${OWNER}); a device token only itself.`,
      successDescription: 'Renamed',
    })
    .errors(
      apiErrors('invalid_request', 'unauthorized', 'forbidden', 'not_found', 'backend_unavailable'),
    )
    .input(z.object({ id: z.string(), label: z.string({ error: LABEL }) }))
    .output(okSchema),

  revoke: hubContract
    .route({
      method: 'POST',
      path: '/devices/{id}/revoke',
      tags: ['Devices'],
      summary: 'Revoke a device',
      description: `Immediate: the device's next request is a 401, and any stream it holds open is closed. Idempotent. The owner may revoke any device (${OWNER}); a device token may revoke only itself (403 otherwise).`,
      successDescription: 'Revoked',
    })
    .errors(apiErrors('unauthorized', 'forbidden', 'not_found', 'backend_unavailable'))
    .input(z.object({ id: z.string() }))
    .output(okSchema),
};
