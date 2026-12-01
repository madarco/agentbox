/**
 * A typed client for the hub's `/api/v1`, built from the contract in
 * `@agentbox/hub-api`: the same URLs, bodies and error envelope a hand-written
 * `fetch` would use, so it works against a hub of any version that serves them.
 * Nothing is validated here: an input is sent as given and an answer is returned
 * as received, so a field an older hub omits or a newer one adds never fails a
 * call.
 *
 * Loading the contract builds every schema in it, so callers import this module
 * where they use it (`await import(...)`), not at the top of a file the CLI
 * loads for every command.
 */
import { createORPCClient, ORPCError } from '@orpc/client';
import type { ContractRouterClient } from '@orpc/contract';
import { OpenAPILink } from '@orpc/openapi-client/fetch';
import { fromApiErrorBody, hubApiContract, type HubApiContract } from '@agentbox/hub-api';

export type HubContractClient = ContractRouterClient<HubApiContract>;

export interface ContractClientOptions {
  fetchImpl?: typeof fetch;
  /** Sent on every call (the content type is added to a call with a body). */
  headers: () => Record<string, string> | Promise<Record<string, string>>;
  timeoutMs?: number;
  /**
   * Reads the response before the contract does: throws what a refusal should
   * surface as, or returns the response to decode. Default: the envelope as an
   * `ORPCError`.
   */
  settle?: (res: Response) => Promise<Response>;
}

/** A good answer is JSON whatever its content type says, as `res.json()` reads it. */
function asJson(res: Response): Response {
  const type = res.headers.get('content-type') ?? 'application/json';
  if (!res.ok || res.status === 204 || type.startsWith('application/json')) return res;
  return new Response(res.body, {
    status: res.status,
    headers: { 'content-type': 'application/json' },
  });
}

/**
 * The contract's REST client. Not awaitable: it is a proxy that answers every
 * property, `then` included, so never return it from an async function.
 */
export function contractClient(hubUrl: string, opts: ContractClientOptions): HubContractClient {
  const link = new OpenAPILink(hubApiContract, {
    url: `${hubUrl.replace(/\/+$/, '')}/api/v1`,
    // oRPC hands over a `Request` with `redirect: 'manual'`. Sent as a plain
    // call instead: redirects are followed (an http:// hub URL behind a proxy
    // that upgrades to https), and the caller's own signal is the one used.
    fetch: async (request, _init, { signal }) => {
      const body = request.body === null ? undefined : await request.text();
      const signals = [
        ...(signal ? [signal] : []),
        ...(opts.timeoutMs !== undefined ? [AbortSignal.timeout(opts.timeoutMs)] : []),
      ];
      const res = await (opts.fetchImpl ?? fetch)(request.url, {
        method: request.method,
        headers: {
          ...(await opts.headers()),
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        },
        ...(body !== undefined ? { body } : {}),
        ...(signals.length > 0 ? { signal: AbortSignal.any(signals) } : {}),
      });
      return asJson(opts.settle ? await opts.settle(res) : res);
    },
    customErrorResponseBodyDecoder: (body, response) => fromApiErrorBody(body, response.status),
  });
  return createORPCClient(link);
}

export interface HubApiClientOptions {
  /** Sent as `Authorization: Bearer`. */
  token?: string;
  /** Sent as `X-Agentbox-Admin-Token` (owner actions with the API key). */
  adminToken?: string;
  timeoutMs?: number;
}

/** The device commands' client: a fixed credential and a timeout, refusals as `ORPCError`. */
export function hubApiClient(hubUrl: string, opts: HubApiClientOptions = {}): HubContractClient {
  return contractClient(hubUrl, {
    headers: () => ({
      accept: 'application/json',
      ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}),
      ...(opts.adminToken ? { 'x-agentbox-admin-token': opts.adminToken } : {}),
    }),
    timeoutMs: opts.timeoutMs ?? 15_000,
  });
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
