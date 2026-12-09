// The authenticated caller of an `/api/v1` request, as the gate decided it.
//
// proxy.ts stamps `x-agentbox-actor` on every request it lets through and
// overwrites whatever the client sent, so a route can trust it. The person a
// request acts for rides beside the actor, as the scope's `userId`
// (lib/request-scope.ts).
import type { GateActor } from './session-gate';

export const ACTOR_HEADER = 'x-agentbox-actor';

export type RequestActor =
  | { kind: 'device'; deviceId: string }
  /** An MCP client a person approved over OAuth; `/api/mcp` only. */
  | { kind: 'mcp-client'; grantId: string }
  | { kind: 'api-key' | 'session' | 'hub-token' | 'open' | 'anonymous' };

export function parseActor(raw: string | null | undefined): RequestActor {
  const v = (raw ?? '').trim() as GateActor | '';
  if (v.startsWith('device:')) {
    const deviceId = v.slice('device:'.length);
    if (deviceId) return { kind: 'device', deviceId };
  }
  if (v.startsWith('mcp:')) {
    const grantId = v.slice('mcp:'.length);
    if (grantId) return { kind: 'mcp-client', grantId };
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
