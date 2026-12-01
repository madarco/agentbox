// The share routes answered a site's rate limit with `Retry-After` as well as
// `details.retryAfter`; a procedure sets no headers, so the route file adds it.
type Handler = (req: Request, ctx?: never) => Promise<Response>;

export function withRetryAfter<H extends Handler>(handler: H): H {
  return (async (req: Request, ctx?: never) => {
    const res = await handler(req, ctx);
    if (res.status !== 429) return res;
    const body = (await res
      .clone()
      .json()
      .catch(() => null)) as { error?: { details?: { retryAfter?: unknown } } } | null;
    const retryAfter = body?.error?.details?.retryAfter;
    if (typeof retryAfter !== 'number') return res;
    const headers = new Headers(res.headers);
    headers.set('Retry-After', String(retryAfter));
    return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
  }) as H;
}
