// The base of every contract procedure: its context, and the implementer the
// domain modules (`app/(<domain>)/lib/procedures.ts`) build their handlers on.
import { implement } from '@orpc/server';
import { hubApiContract } from '@agentbox/hub-api';
import { DEFAULT_TENANT_SCOPE, type TenantScope } from '@agentbox/core';
import { adminTokenPresented } from './admin-token';
import { requestActor, type RequestActor } from './request-actor';

/** What every procedure knows about its caller. Built from the request by {@link contextFromRequest}. */
export interface HubRpcContext {
  /** Who the gate (proxy.ts) let through. */
  actor: RequestActor;
  /** The request also presented this hub's admin token (`X-Agentbox-Admin-Token`). */
  adminToken: boolean;
  headers: Headers;
  /**
   * The organization and team the call acts in. Phase 3 of the multi-user plan
   * has proxy.ts resolve and stamp them per actor; until then every caller is
   * the hub's one default tenant.
   */
  tenant: TenantScope;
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
  return {
    actor: requestActor(req),
    adminToken: adminTokenPresented(req),
    headers: req.headers,
    tenant: DEFAULT_TENANT_SCOPE,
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
