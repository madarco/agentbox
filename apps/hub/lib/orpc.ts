// The base of every contract procedure: its context, and the implementer the
// domain modules (`app/(<domain>)/lib/procedures.ts`) build their handlers on.
import { implement } from '@orpc/server';
import { apiError, hubApiContract } from '@agentbox/hub-api';
import type { TenantScope } from '@agentbox/core';
import { adminTokenPresented } from './admin-token';
import { getRoleDisplayName, isRoleHigherOrEqual, type MemberRole } from './permissions';
import type { RequestActor } from './request-actor';
import { requireOrg } from './request-scope';

/** What every procedure knows about its caller. Built from the request by {@link contextFromRequest}. */
export interface HubRpcContext {
  /** Who the gate (proxy.ts) let through. */
  actor: RequestActor;
  /** The organization the call acts in, as the gate resolved it for the actor. */
  organizationId: string;
  /** The caller's active team in that organization, or null. */
  teamId: string | null;
  /** The caller's role in that organization (`lib/request-scope.ts` for non-users). */
  role: MemberRole;
  /**
   * The signed-in person, or the person the calling device belongs to. Null for
   * the API key, the hub token, a hub without users and a device with no user.
   * Stamped by the gate; never read from a client header.
   */
  userId: string | null;
  /** `{ organizationId, teamId }`, for the stores that take a `TenantScope`. */
  tenant: TenantScope;
  /** The request also presented this hub's admin token (`X-Agentbox-Admin-Token`). */
  adminToken: boolean;
  headers: Headers;
  /**
   * The REST request carried a body that is not JSON. It reaches the procedure
   * as absent (so a schema's own message answers); a domain whose old routes
   * answered `body is not valid JSON` refuses on this instead.
   */
  invalidJsonBody?: boolean;
  /**
   * The REST request's body is JSON but not an object (`[]`, `null`, `5`).
   * Compact input merges a body into the path params only when it is an
   * object, so on a route with path params such a body reaches the schema as
   * absent; a domain whose old route answered `body must be a JSON object`
   * refuses on this instead.
   */
  nonObjectJsonBody?: boolean;
  /** Headers added to the response, error or not (oRPC's ResponseHeadersPlugin fills it). */
  resHeaders?: Headers;
}

export function contextFromRequest(req: Request): HubRpcContext {
  const { actor, organizationId, teamId, role, userId } = requireOrg(req);
  return {
    actor,
    organizationId,
    teamId,
    role,
    userId,
    tenant: { organizationId, teamId },
    adminToken: adminTokenPresented(req),
    headers: req.headers,
  };
}

/**
 * The contract's implementer. Input validation runs after every middleware, so
 * a procedure's gates (the 503 of a missing backend, the 403 of a wrong caller)
 * answer before a malformed body does, as the hand-written routes always have.
 * A middleware therefore sees the raw input; only the handler sees it parsed.
 */
export const hub = implement(hubApiContract, {
  initialInputValidationIndex: Number.POSITIVE_INFINITY,
}).$context<HubRpcContext>();

/**
 * Refuse a caller below `min` with `403 forbidden`. proxy.ts already enforces
 * the same table (`lib/access-policy.ts`) for every request; this states the
 * rule where the procedure is written, and holds for a call that never passed
 * through the gate. Place it after a middleware whose answer must come first.
 */
export function requireRole(min: MemberRole) {
  return hub.middleware(async ({ context, next }) => {
    if (!isRoleHigherOrEqual(context.role, min)) {
      throw apiError(
        'forbidden',
        `this needs the ${getRoleDisplayName(min)} role in the organization; you are ${getRoleDisplayName(context.role)}`,
      );
    }
    return next();
  });
}

/** Reads: any member of the organization. */
export const memberProcedure = hub.use(requireRole('member'));
/** Writes: admins and owners. */
export const adminProcedure = hub.use(requireRole('admin'));
/** Members, roles and devices: owners only. */
export const ownerProcedure = hub.use(requireRole('owner'));
