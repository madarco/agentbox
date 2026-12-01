// The base of every contract procedure: its context, and the implementer the
// domain modules (`app/(<domain>)/lib/procedures.ts`) build their handlers on.
import { implement } from '@orpc/server';
import { hubApiContract } from '@agentbox/hub-api';
import { DEFAULT_TENANT_SCOPE, type TenantScope } from '@agentbox/core';
import { adminTokenPresented } from './admin-token';
import { requestActor, type RequestActor } from './request-actor';

/**
 * Set on the request a procedure sees (`context.headers`) when the body was
 * there but not JSON. The body itself reaches the procedure as absent, which is
 * what most routes answered; the ones that told the two apart
 * (`body is not valid JSON`) read this.
 */
export const UNPARSEABLE_BODY_HEADER = 'x-agentbox-unparseable-body';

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
