// The authenticated caller of an `/api/v1` request, as the gate decided it.
//
// proxy.ts stamps `x-agentbox-actor` on every request it lets through and
// overwrites whatever the client sent, so a route can trust it. Stage 1 knows
// devices; Stage 2 adds a user beside the device.
import type { GateActor } from './session-gate';

export const ACTOR_HEADER = 'x-agentbox-actor';

export type RequestActor =
  | { kind: 'device'; deviceId: string }
  | { kind: 'api-key' | 'session' | 'hub-token' | 'open' | 'anonymous' };

export function parseActor(raw: string | null | undefined): RequestActor {
  const v = (raw ?? '').trim() as GateActor | '';
  if (v.startsWith('device:')) {
    const deviceId = v.slice('device:'.length);
    if (deviceId) return { kind: 'device', deviceId };
  }
  switch (v) {
    case 'api-key':
    case 'session':
    case 'hub-token':
    case 'open':
      return { kind: v };
    default:
      return { kind: 'anonymous' };
  }
}

export function requestActor(req: Request): RequestActor {
  return parseActor(req.headers.get(ACTOR_HEADER));
}
