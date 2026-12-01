/**
 * A typed client for the hub's `/api/v1`, built from the contract in
 * `@agentbox/hub-api`: the same URLs, bodies and error envelope a hand-written
 * `fetch` would use, so it works against a hub of any version that serves them.
 * It covers the domains already on the contract (devices); the rest still go
 * through the hand-written `hub-api-client.ts`, which shrinks as they move.
 */
import { createORPCClient, ORPCError } from '@orpc/client';
import type { ContractRouterClient } from '@orpc/contract';
import { OpenAPILink } from '@orpc/openapi-client/fetch';
import { fromApiErrorBody, hubApiContract, type HubApiContract } from '@agentbox/hub-api';

export type HubApiClient = ContractRouterClient<HubApiContract>;

export interface HubApiClientOptions {
  /** Sent as `Authorization: Bearer`. */
  token?: string;
  /** Sent as `X-Agentbox-Admin-Token` (owner actions with the API key). */
  adminToken?: string;
  timeoutMs?: number;
}

export function hubApiClient(hubUrl: string, opts: HubApiClientOptions = {}): HubApiClient {
  const timeoutMs = opts.timeoutMs ?? 15_000;
  const link = new OpenAPILink(hubApiContract, {
    url: `${hubUrl.replace(/\/+$/, '')}/api/v1`,
    headers: () => ({
      accept: 'application/json',
      ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}),
      ...(opts.adminToken ? { 'x-agentbox-admin-token': opts.adminToken } : {}),
    }),
    fetch: (request, init) =>
      fetch(request, {
        ...init,
        signal: AbortSignal.any([request.signal, AbortSignal.timeout(timeoutMs)]),
      }),
    customErrorResponseBodyDecoder: (body, response) => fromApiErrorBody(body, response.status),
  });
  return createORPCClient(link);
}

/** A call's answer the way the commands branch on it: the data, or the envelope's status, code and message. */
export type HubCallResult<T> =
  | { ok: true; data: T }
  | { ok: false; status: number; code: string; message: string };

/**
 * Settles a client call. A network failure or a timeout (no answer at all)
 * still throws; an answer the link could not decode (a proxy's truncated JSON
 * error page) is a refusal with status 0, as a hand-written fetch reported it.
 */
export async function hubCall<T>(call: Promise<T>): Promise<HubCallResult<T>> {
  try {
    return { ok: true, data: await call };
  } catch (err) {
    if (err instanceof ORPCError) {
      return { ok: false, status: err.status, code: err.code, message: err.message };
    }
    const noAnswer =
      err instanceof TypeError ||
      (err instanceof Error && (err.name === 'AbortError' || err.name === 'TimeoutError'));
    if (noAnswer || !(err instanceof Error)) throw err;
    return { ok: false, status: 0, code: '', message: err.message };
  }
}
