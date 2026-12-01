// The route handler of a body-taking workspaces/managers/tasks REST path. The
// hand-written routes read the body with `readJson`: an absent or blank body is
// `{}`, and an unparseable one answers "body is not valid JSON" — after the
// 503 or 404 of a missing backend. `restRoute` alone drops an unparseable body,
// so this marks the request instead and `jsonBody` (procedures.ts) answers it
// at the same point in the chain the old route did.
import { restRoute } from '@/lib/orpc-handlers';

export const INVALID_JSON_HEADER = 'x-agentbox-invalid-json-body';

export function bodyRoute(path: `/${string}`) {
  const inner = restRoute(path);
  return async (
    req: Request,
    ctx?: { params?: Promise<Record<string, string | string[] | undefined>> },
  ): Promise<Response> => {
    const text = await req.text();
    const headers = new Headers(req.headers);
    headers.delete(INVALID_JSON_HEADER);
    headers.delete('content-length');
    let body = '{}';
    if (text.trim() !== '') {
      try {
        JSON.parse(text);
        body = text;
      } catch {
        headers.set(INVALID_JSON_HEADER, '1');
      }
    }
    headers.set('content-type', 'application/json');
    return inner(
      new Request(req.url, { method: req.method, headers, body, signal: req.signal }),
      ctx,
    );
  };
}
