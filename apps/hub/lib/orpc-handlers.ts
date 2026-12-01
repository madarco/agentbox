// The two ways the contract is served: REST at /api/v1 (OpenAPIHandler, the
// URLs, statuses and error envelope old CLIs, the tray and the IDE call) and
// RPC at /api/rpc (RPCHandler, for the hub's own pages and their typed client).
import { ORPCError } from '@orpc/server';
import { OpenAPIHandler } from '@orpc/openapi/fetch';
import { RPCHandler } from '@orpc/server/fetch';
import { apiError, toApiError } from '@agentbox/hub-api';
import { contextFromRequest } from './orpc';
import { hubRouter } from './orpc-router';

/**
 * Any error a procedure throws, as an ORPCError in the envelope's vocabulary:
 * an `ApiErrorCode` and the status that code always has. An uncaught throw is
 * logged and answers `internal`.
 */
function toEnvelopeError(e: unknown): ORPCError<string, unknown> {
  if (!(e instanceof ORPCError)) {
    console.error('[hub api]', e);
    return apiError('internal', 'Internal server error');
  }
  const { status, body } = toApiError(e);
  if (status >= 500 && body.error.code === 'internal') console.error('[hub api]', e);
  return new ORPCError(body.error.code, {
    status,
    message: body.error.message,
    defined: e.defined,
    cause: e,
    ...(body.error.details === undefined ? {} : { data: body.error.details }),
  });
}

const errorInterceptor = async <T>({ next }: { next: () => Promise<T> }): Promise<T> => {
  try {
    return await next();
  } catch (e) {
    throw toEnvelopeError(e);
  }
};

const restHandler = new OpenAPIHandler(hubRouter, {
  clientInterceptors: [errorInterceptor],
  // Also reached by errors raised before a procedure runs (an unparseable body).
  customErrorResponseBodyEncoder: (error) => toApiError(error).body,
});

const rpcHandler = new RPCHandler(hubRouter, {
  clientInterceptors: [errorInterceptor],
});

function notFound(message: string): Response {
  return Response.json({ error: { code: 'not_found', message } }, { status: 404 });
}

/**
 * Set on the request a procedure sees (`context.headers`) when the body was
 * there but not JSON. The body itself reaches the procedure as absent, which is
 * what most routes answered; the ones that told the two apart
 * (`body is not valid JSON`) read this.
 */
export const UNPARSEABLE_BODY_HEADER = 'x-agentbox-unparseable-body';

/**
 * The hand-written routes read the body as JSON whatever its content type, and
 * treated an unparseable one as absent. The contract's input schemas then
 * answer their own "body must be ..." message instead of oRPC's generic
 * "Malformed request".
 */
async function withLenientJsonBody(req: Request): Promise<Request> {
  if (req.method === 'GET' || req.method === 'HEAD') return req;
  const text = await req.text();
  let json: string | undefined;
  let unparseable = false;
  if (text.trim() !== '') {
    try {
      JSON.parse(text);
      json = text;
    } catch {
      json = undefined;
      unparseable = true;
    }
  }
  const headers = new Headers(req.headers);
  headers.delete('content-length');
  headers.delete(UNPARSEABLE_BODY_HEADER);
  if (unparseable) headers.set(UNPARSEABLE_BODY_HEADER, '1');
  if (json === undefined) headers.delete('content-type');
  else headers.set('content-type', 'application/json');
  return new Request(req.url, { method: req.method, headers, body: json, signal: req.signal });
}

interface RouteContext {
  params?: Promise<Record<string, string | string[] | undefined>>;
}

/**
 * The handler of a converted `/api/v1` route.ts, bound to its contract path
 * (`/devices/{id}/revoke`): Next already matched the request to that file, so
 * the request is served at the path Next's own params spell, whatever URL it
 * arrived under. `export const POST = restRoute('/devices/{id}/revoke');`
 */
export function restRoute(path: `/${string}`) {
  return async (req: Request, ctx?: RouteContext): Promise<Response> => {
    const params = (await ctx?.params) ?? {};
    const url = new URL(req.url);
    url.pathname = `/api/v1${path.replace(/\{(\w+)\}/g, (_m, k: string) =>
      encodeURIComponent(String(params[k] ?? '')),
    )}`;
    const routed = await withLenientJsonBody(new Request(url, req));
    const { matched, response } = await restHandler.handle(routed, {
      prefix: '/api/v1',
      context: contextFromRequest(routed),
    });
    return matched && response ? response : notFound(`no ${req.method} route at this path`);
  };
}

/** Serves any `/api/v1` request the contract has a route for, matched by its URL. */
export async function handleRest(req: Request): Promise<Response> {
  const routed = await withLenientJsonBody(req);
  const { matched, response } = await restHandler.handle(routed, {
    prefix: '/api/v1',
    context: contextFromRequest(routed),
  });
  return matched && response ? response : notFound(`no ${req.method} route at this path`);
}

/** `/api/rpc/<domain>/<procedure>`. */
export async function handleRpc(req: Request): Promise<Response> {
  const { matched, response } = await rpcHandler.handle(req, {
    prefix: '/api/rpc',
    context: contextFromRequest(req),
  });
  return matched && response ? response : notFound('unknown procedure');
}
