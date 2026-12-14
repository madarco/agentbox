/**
 * An in-memory OCI registry behind a `fetch`: manifests by tag, blobs by digest with Range,
 * monolithic uploads, and optionally the bearer-token dance, so the pull and push paths run with
 * no network.
 */
import { createHash, randomUUID } from 'node:crypto';

export interface FakeRegistry {
  fetch: typeof fetch;
  manifests: Map<string, string>;
  blobs: Map<string, Buffer>;
  /** `METHOD path` of every request, token requests included. */
  requests: string[];
  /** Bytes of blob bodies served. */
  blobBytesServed: number;
  /** Corrupt the next GET of this digest (flip a byte). */
  corruptOnce: Set<string>;
  /** Cut the next GET of this digest after this many bytes (a dropped connection). */
  dropAfter: Map<string, number>;
}

export function fakeRegistry(opts: { requireToken?: boolean; deny?: number } = {}): FakeRegistry {
  const reg: FakeRegistry = {
    manifests: new Map(),
    blobs: new Map(),
    requests: [],
    blobBytesServed: 0,
    corruptOnce: new Set(),
    dropAfter: new Map(),
    fetch: undefined as unknown as typeof fetch,
  };
  const uploads = new Set<string>();
  const TOKEN = 'tok-123';

  reg.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const method = (init?.method ?? 'GET').toUpperCase();
    const headers = new Headers(init?.headers);
    reg.requests.push(`${method} ${url.pathname}`);
    if (url.pathname === '/token') {
      return Response.json({ token: TOKEN });
    }
    if (opts.deny) return new Response('denied', { status: opts.deny });
    if (opts.requireToken && headers.get('authorization') !== `Bearer ${TOKEN}`) {
      return new Response('unauthorized', {
        status: 401,
        headers: {
          'www-authenticate': `Bearer realm="${url.origin}/token",service="fake",scope="repository:x:pull"`,
        },
      });
    }
    const m = /^\/v2\/(.+)\/(manifests|blobs)\/(.+)$/.exec(url.pathname);
    if (!m) return new Response('not found', { status: 404 });
    const [, , kind, ref] = m as unknown as [string, string, string, string];
    if (kind === 'manifests') {
      if (method === 'PUT') {
        reg.manifests.set(ref, String(init?.body));
        return new Response(null, { status: 201 });
      }
      const body = reg.manifests.get(ref);
      if (!body) return new Response('{"errors":[{"code":"MANIFEST_UNKNOWN"}]}', { status: 404 });
      return new Response(method === 'HEAD' ? null : body, {
        status: 200,
        headers: { 'content-type': 'application/vnd.oci.image.manifest.v1+json' },
      });
    }
    if (ref === 'uploads/' && method === 'POST') {
      const id = randomUUID();
      uploads.add(id);
      return new Response(null, {
        status: 202,
        headers: { location: `/v2/x/blobs/uploads/${id}` },
      });
    }
    if (ref.startsWith('uploads/') && method === 'PUT') {
      const id = ref.slice('uploads/'.length);
      if (!uploads.delete(id)) return new Response('no upload', { status: 404 });
      const digest = url.searchParams.get('digest') ?? '';
      const data = Buffer.from(init?.body as Uint8Array);
      if (`sha256:${createHash('sha256').update(data).digest('hex')}` !== digest) {
        return new Response('digest mismatch', { status: 400 });
      }
      reg.blobs.set(digest, data);
      return new Response(null, { status: 201 });
    }
    const blob = reg.blobs.get(ref);
    if (!blob) return new Response('blob unknown', { status: 404 });
    if (method === 'HEAD') return new Response(null, { status: 200 });
    const range = /^bytes=(\d+)-$/.exec(headers.get('range') ?? '');
    const from = range ? Number(range[1]) : 0;
    let body = Buffer.from(blob.subarray(from));
    if (reg.corruptOnce.delete(ref) && body.length > 0) {
      body = Buffer.from(body);
      body[0] = (body[0] ?? 0) ^ 0xff;
    }
    const cut = reg.dropAfter.get(ref);
    if (cut !== undefined) {
      reg.dropAfter.delete(ref);
      const head = body.subarray(0, cut);
      reg.blobBytesServed += head.length;
      // Error on a later pull: erroring in start() would discard the queued head.
      let sent = false;
      const stream = new ReadableStream<Uint8Array>(
        {
          pull(c) {
            if (!sent) {
              sent = true;
              c.enqueue(new Uint8Array(head));
            } else {
              c.error(new Error('connection reset'));
            }
          },
        },
        { highWaterMark: 0 },
      );
      return new Response(stream, { status: range ? 206 : 200 });
    }
    reg.blobBytesServed += body.length;
    return new Response(body, { status: range ? 206 : 200 });
  }) as typeof fetch;
  return reg;
}
