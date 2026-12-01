// The route.ts handler of this domain's REST paths. The hand-written routes
// answered an unparseable JSON body with `body is not valid JSON`, before the
// body's own checks; `restRoute` reads such a body as absent, so the request is
// marked here and `rejectInvalidJson` (procedures.ts) answers it in that order.
import { restRoute } from '@/lib/orpc-handlers';

// The headers object of each marked request, as the procedure context carries
// it. Held in-process, so no client (REST or /api/rpc) can set the mark.
const invalidJson = new WeakSet<Headers>();

/** The request's body was not JSON (set by {@link projectsRestRoute} only). */
export function hadInvalidJson(headers: Headers): boolean {
  return invalidJson.has(headers);
}

interface RouteContext {
  params?: Promise<Record<string, string | string[] | undefined>>;
}

export function projectsRestRoute(path: `/${string}`) {
  const handler = restRoute(path);
  return async (req: Request, ctx?: RouteContext): Promise<Response> => {
    if (req.method === 'GET' || req.method === 'HEAD') return handler(req, ctx);
    const text = await req.text();
    const copy = new Request(req.url, {
      method: req.method,
      headers: req.headers,
      body: text,
      signal: req.signal,
    });
    if (text.trim() !== '') {
      try {
        JSON.parse(text);
      } catch {
        invalidJson.add(copy.headers);
      }
    }
    return handler(copy, ctx);
  };
}
