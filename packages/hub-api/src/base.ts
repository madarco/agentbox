// The builder every domain contract starts from, and the metadata a procedure
// may carry.
import { oc } from '@orpc/contract';

export interface HubApiMeta {
  /**
   * `public`: callable without credentials (proxy.ts lists the same paths in
   * its public set, and a test keeps the two equal). Omitted: the gate's usual
   * credentials. `private`: reachable over `/api/rpc` only, kept out of the
   * REST document (the exception to "every procedure is REST too").
   */
  access?: 'public' | 'private';
  /**
   * Served over REST and RPC like any procedure, but left out of the published
   * OpenAPI document: an owner-only surface (the bench lab).
   */
  unlisted?: boolean;
}

export const hubContract = oc.$meta<HubApiMeta>({});

/** Marks an operation as needing no credentials in the generated OpenAPI. */
export const NO_SECURITY = (op: Record<string, unknown>): Record<string, unknown> => ({
  ...op,
  security: [],
});
