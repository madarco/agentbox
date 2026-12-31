// The two ways the contract is served: REST at /api/v1 (OpenAPIHandler, the
// URLs, statuses and error envelope old CLIs, the tray and the IDE call) and
// RPC at /api/rpc (RPCHandler, for the hub's own pages and their typed client).
import { ORPCError } from '@orpc/server';
import { OpenAPIHandler } from '@orpc/openapi/fetch';
import { RPCHandler } from '@orpc/server/fetch';
import { ResponseHeadersPlugin } from '@orpc/server/plugins';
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
  plugins: [new ResponseHeadersPlugin()],
  // Also reached by errors raised before a procedure runs (an unparseable body).
  customErrorResponseBodyEncoder: (error) => toApiError(error).body,
});

const rpcHandler = new RPCHandler(hubRouter, {
  clientInterceptors: [errorInterceptor],
  plugins: [new ResponseHeadersPlugin()],
});

function notFound(message: string): Response {
  return Response.json({ error: { code: 'not_found', message } }, { status: 404 });
}

/**
 * The hand-written routes read the body as JSON whatever its content type, and
 * treated an unparseable one as absent. The contract's input schemas then
 * answer their own "body must be ..." message instead of oRPC's generic
 * "Malformed request".
 */
async function withLenientJsonBody(
  req: Request,
): Promise<{ req: Request; invalid: boolean; nonObject: boolean }> {
  if (req.method === 'GET' || req.method === 'HEAD') {
    return { req, invalid: false, nonObject: false };
  }
  const text = await req.text();
  let json: string | undefined;
  let invalid = false;
  let nonObject = false;
  if (text.trim() !== '') {
    try {
      const value: unknown = JSON.parse(text);
      nonObject = typeof value !== 'object' || value === null || Array.isArray(value);
      json = text;
    } catch {
      json = undefined;
      invalid = true;
    }
  }
  const headers = new Headers(req.headers);
  headers.delete('content-length');
  if (json === undefined) headers.delete('content-type');
  else headers.set('content-type', 'application/json');
  return {
    req: new Request(req.url, { method: req.method, headers, body: json, signal: req.signal }),
    invalid,
    nonObject,
  };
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
    // oRPC reads `a[]` and `a[b]` as structure and merges them into `a`; to the
    // routes (`URLSearchParams.get`) they are other, unknown keys.
    for (const key of [...url.searchParams.keys()]) {
      if (key.includes('[')) url.searchParams.delete(key);
    }
    url.pathname = `/api/v1${path.replace(/\{(\w+)\}/g, (_m, k: string) =>
      encodeURIComponent(String(params[k] ?? '')),
    )}`;
    // Next answers a HEAD by running the GET handler; the contract only knows GET.
    const asGet = req.method === 'HEAD' ? { method: 'GET' } : undefined;
    const routed = await withLenientJsonBody(new Request(new Request(url, req), asGet));
    const { matched, response } = await restHandler.handle(routed.req, {
      prefix: '/api/v1',
      context: {
        ...contextFromRequest(req),
        invalidJsonBody: routed.invalid,
        nonObjectJsonBody: routed.nonObject,
      },
    });
    afterRest(req);
    return matched && response ? response : notFound(`no ${req.method} route at this path`);
  };
}

/**
 * A REST write may have changed what the box list shows: the caller's next read
 * must not get the shared state computed before it.
 */
function afterRest(req: Request): void {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    globalThis.__AGENTBOX_HUB_STATE_CHANGED?.();
  }
}

/** Serves any `/api/v1` request the contract has a route for, matched by its URL. */
export async function handleRest(req: Request): Promise<Response> {
  const routed = await withLenientJsonBody(req);
  const { matched, response } = await restHandler.handle(routed.req, {
    prefix: '/api/v1',
    context: {
      ...contextFromRequest(req),
      invalidJsonBody: routed.invalid,
      nonObjectJsonBody: routed.nonObject,
    },
  });
  afterRest(req);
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
