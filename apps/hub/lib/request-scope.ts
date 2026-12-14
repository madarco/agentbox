// The organization, team, role and person an `/api/v1` request acts with, as
// the gate (proxy.ts) resolved them.
//
// proxy.ts stamps the headers below next to `x-agentbox-actor` on every
// request it lets through, after deleting any copy the client sent, so a route
// can trust them. Routes read them through `requireOrg(req)`, procedures through
// the oRPC context (`lib/orpc.ts`).
import {
  DEFAULT_ORGANIZATION_ID,
  DEFAULT_TEAM_ID,
  DEFAULT_TENANT_SCOPE,
  type TenantScope,
} from '@agentbox/core';
import { isValidRole, LEAST_PRIVILEGED_ROLE, type MemberRole } from './permissions';
import { ACTOR_HEADER, parseActor, type RequestActor } from './request-actor';
import type { GateActor } from './session-gate';

export const ORGANIZATION_HEADER = 'x-agentbox-organization';
export const TEAM_HEADER = 'x-agentbox-team';
export const ROLE_HEADER = 'x-agentbox-role';
/** The signed-in person's user id. Absent for a caller that is no person (see {@link RequestScope.userId}). */
export const USER_HEADER = 'x-agentbox-user';

/** Where proxy.ts asks for a session's membership (`lib/auth-scope.ts`). */
export const HUB_SCOPE_PATH = '/api/auth/hub-scope';

/** Every header the gate stamps. proxy.ts and server.ts delete client copies of each. */
export const SCOPE_HEADERS = [ORGANIZATION_HEADER, TEAM_HEADER, ROLE_HEADER, USER_HEADER] as const;

/**
 * Delete every header only the gate may set (the actor and the scope) from an
 * incoming request. server.ts runs it on every request before Next; proxy.ts
 * stamps them afterwards on what it gates, so a path outside its matcher never
 * sees a client's copy.
 */
export function stripGateHeaders(headers: Record<string, unknown>): void {
  delete headers[ACTOR_HEADER];
  for (const h of SCOPE_HEADERS) delete headers[h];
}

export interface RequestScope extends TenantScope {
  role: MemberRole;
  /**
   * The person the request acts for: a signed-in user, or the user a device
   * belongs to. Null for the API key, the hub token, a hub without users and a
   * device whose row names no user.
   */
  userId: string | null;
}

/** A session's place in the hub, as `/api/auth/hub-scope` answers it. */
export interface SessionMembership {
  /** Absent from a hub-scope answer older than this field: the request then has no person. */
  userId?: string;
  organizationId: string;
  teamId: string | null;
  role: MemberRole;
  /**
   * The organization requires a second factor this user does not have: the
   * gate refuses their writes except setting one up (lib/access-policy.ts).
   */
  twoFactorOwed?: boolean;
}

/** A device's organization and team, stored when it was enrolled. */
export interface DeviceTenant {
  organizationId: string;
  teamId: string | null;
  /** The person the device belongs to, from its row; null for a device with no owner. */
  userId?: string | null;
  /** Its owner's current role. Absent: a device with no owner, which acts as an admin. */
  role?: MemberRole | null;
}

/**
 * The role of a caller that is not a signed-in user. The API key and the hub
 * token are the operator's own credentials, and `open` is a hub with auth off:
 * owners, as they always were. A device acts with its owner's role (the gate
 * reads it from the device); one with no owner acts as an admin, as every device
 * did before devices had owners.
 */
export function actorRole(actor: RequestActor): MemberRole | null {
  switch (actor.kind) {
    case 'api-key':
    case 'hub-token':
    case 'open':
      return 'owner';
    case 'device':
      return 'admin';
    case 'mcp-client':
    case 'session':
    case 'anonymous':
      return null;
  }
}

/**
 * The scope the gate stamps for an allowed request. Null only for a session
 * whose user belongs to no organization (removed, or never added): that request
 * is refused, never let through as the default organization.
 */
export function gateScope(a: {
  actor: GateActor;
  device?: DeviceTenant | null;
  /** An MCP client grant's organization, person and role, as server.ts stamped them. */
  mcpGrant?: DeviceTenant | null;
  membership?: SessionMembership | null;
}): RequestScope | null {
  const actor = parseActor(a.actor);
  if (actor.kind === 'session') {
    const m = a.membership;
    return m
      ? {
          organizationId: m.organizationId,
          teamId: m.teamId,
          role: m.role,
          userId: m.userId || null,
        }
      : null;
  }
  if (actor.kind === 'device' && a.device) {
    return {
      organizationId: a.device.organizationId,
      teamId: a.device.teamId,
      role: a.device.role ?? 'admin',
      userId: a.device.userId || null,
    };
  }
  if (actor.kind === 'mcp-client' && a.mcpGrant) {
    return {
      organizationId: a.mcpGrant.organizationId,
      teamId: a.mcpGrant.teamId,
      role: a.mcpGrant.role ?? LEAST_PRIVILEGED_ROLE,
      userId: a.mcpGrant.userId || null,
    };
  }
  return { ...DEFAULT_TENANT_SCOPE, role: actorRole(actor) ?? LEAST_PRIVILEGED_ROLE, userId: null };
}

/** The headers carrying `scope`, for proxy.ts to set on the forwarded request. */
export function stampScope(headers: Headers, scope: RequestScope): void {
  headers.set(ORGANIZATION_HEADER, scope.organizationId);
  if (scope.teamId) headers.set(TEAM_HEADER, scope.teamId);
  else headers.delete(TEAM_HEADER);
  headers.set(ROLE_HEADER, scope.role);
  if (scope.userId) headers.set(USER_HEADER, scope.userId);
  else headers.delete(USER_HEADER);
}

/**
 * The organization, team, role and person of `req`. Every request the gate lets
 * through carries them. One that does not (a route called directly, as tests do)
 * falls back to the default organization with its actor's role, a session's to
 * the least privileged role, and no person.
 */
export function requireOrg(req: Request): RequestScope & { actor: RequestActor } {
  return scopeFromHeaders(req.headers);
}

/** {@link requireOrg} for code that has the headers and no `Request` (a server component). */
export function scopeFromHeaders(h: Headers): RequestScope & { actor: RequestActor } {
  const actor = parseActor(h.get(ACTOR_HEADER));
  const org = h.get(ORGANIZATION_HEADER)?.trim();
  const rawRole = h.get(ROLE_HEADER)?.trim();
  if (org && isValidRole(rawRole)) {
    return {
      actor,
      organizationId: org,
      teamId: h.get(TEAM_HEADER)?.trim() || null,
      role: rawRole,
      userId: h.get(USER_HEADER)?.trim() || null,
    };
  }
  return {
    actor,
    organizationId: DEFAULT_ORGANIZATION_ID,
    teamId: DEFAULT_TEAM_ID,
    role: actorRole(actor) ?? LEAST_PRIVILEGED_ROLE,
    userId: null,
  };
}
