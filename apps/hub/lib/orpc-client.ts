// The hub pages' typed client for the contract, over /api/rpc. Same-origin, so
// the session cookie authenticates it and proxy.ts gates it like /api/v1.
import { createORPCClient, ORPCError } from '@orpc/client';
import { RPCLink } from '@orpc/client/fetch';
import type { ContractRouterClient } from '@orpc/contract';
import type { HubApiContract } from '@agentbox/hub-api';

/**
 * The gate (proxy.ts) refuses before any procedure runs, in the REST envelope
 * (`{ error: { code, message } }`), which RPCLink cannot decode. Raise those as
 * the error they name, so a page shows the gate's own message (sign in again,
 * a refused cross-site write) rather than a decoding failure.
 */
async function fetchThroughGate(request: Request, init: RequestInit): Promise<Response> {
  const res = await fetch(request, init);
  if (res.ok) return res;
  const body: unknown = await res
    .clone()
    .json()
    .catch(() => null);
  const error = (body as { error?: { code?: unknown; message?: unknown } } | null)?.error;
  if (typeof error?.code === 'string' && typeof error.message === 'string') {
    throw new ORPCError(error.code, { status: res.status, message: error.message });
  }
  return res;
}

const link = new RPCLink({
  url: () => `${typeof window === 'undefined' ? '' : window.location.origin}/api/rpc`,
  fetch: fetchThroughGate,
});

export const hubRpc: ContractRouterClient<HubApiContract> = createORPCClient(link);
