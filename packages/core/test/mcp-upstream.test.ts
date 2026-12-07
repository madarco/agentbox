import { describe, expect, it } from 'vitest';
import {
  McpUpstreamError,
  McpUpstreamSession,
  buildAuthorizeUrl,
  createPkce,
  discoverOAuth,
  exchangeOAuthCode,
  guardedFetch,
  isNonPublicAddress,
  McpFetchRefused,
  readSse,
  SSE_MAX_LINE_BYTES,
  refreshOAuthTokens,
  registerOAuthClient,
  resolveToolPolicy,
  resourceMetadataFromChallenge,
  summarizeToolArguments,
  type FetchLike,
} from '../src/index.js';

function stream(chunks: string[]): ReadableStream<Uint8Array> {
  const enc = new TextEncoder();
  return new ReadableStream({
    start(c) {
      for (const ch of chunks) c.enqueue(enc.encode(ch));
      c.close();
    },
  });
}

function json(body: unknown, init: ResponseInit = {}): Response {
  return new Response(JSON.stringify(body), {
    ...init,
    headers: { 'content-type': 'application/json', ...(init.headers ?? {}) },
  });
}

describe('readSse', () => {
  it('splits events across chunk boundaries and CRLF', async () => {
    const out = [];
    for await (const ev of readSse(
      stream([
        'event: endpoint\r',
        '\ndata: /m?s=1\r\n\r\n: comment\n',
        'data: {"a":\ndata: 1}\n\n',
      ]),
    )) {
      out.push(ev);
    }
    expect(out).toEqual([
      { event: 'endpoint', data: '/m?s=1' },
      { event: 'message', data: '{"a":\n1}' },
    ]);
  });
});

describe('resolveToolPolicy', () => {
  const ro = { readOnlyHint: true };
  it('decides from the annotations when no list names the tool', () => {
    expect(resolveToolPolicy(undefined, { name: 'get', annotations: ro })).toEqual({
      decision: 'allow',
      why: 'read-only',
      readOnly: true,
      safe: false,
    });
    expect(
      resolveToolPolicy(undefined, { name: 'rm', annotations: { destructiveHint: true } }),
    ).toMatchObject({ decision: 'ask', why: 'destructive' });
    expect(resolveToolPolicy(undefined, { name: 'x' })).toMatchObject({
      decision: 'ask',
      why: 'no-hints',
    });
    // Read-only and destructive at once is not read-only.
    expect(
      resolveToolPolicy(undefined, {
        name: 'x',
        annotations: { readOnlyHint: true, destructiveHint: true },
      }),
    ).toMatchObject({ decision: 'ask', readOnly: false });
  });

  it('applies deny, then allow (with confirm reachable), then confirm, by glob', () => {
    const policy = { deny: ['delete_*'], allow: ['list_*', 'create_issue'], confirm: ['update_?'] };
    expect(resolveToolPolicy(policy, { name: 'delete_all', annotations: ro }).decision).toBe(
      'deny',
    );
    expect(resolveToolPolicy(policy, { name: 'list_teams' }).decision).toBe('allow');
    expect(
      resolveToolPolicy(policy, { name: 'create_issue', annotations: { destructiveHint: true } }),
    ).toMatchObject({ decision: 'allow', why: 'allow' });
    expect(resolveToolPolicy(policy, { name: 'update_x', annotations: ro })).toMatchObject({
      decision: 'ask',
      why: 'confirm',
      readOnly: true,
      // The admin asked for a person: autoApproveSafeHostActions may not answer it.
      safe: false,
    });
    expect(resolveToolPolicy(policy, { name: 'search', annotations: ro })).toMatchObject({
      decision: 'deny',
      why: 'not-allowed',
    });
    // Regex characters in a glob are literal.
    expect(resolveToolPolicy({ deny: ['a.b'] }, { name: 'axb' }).decision).toBe('ask');
  });
});

describe('summarizeToolArguments', () => {
  it('truncates each value and the whole, and redacts given secrets before cutting', () => {
    const secret = 'sk-live-0123456789abcdef';
    const s = summarizeToolArguments(
      { title: 'x'.repeat(200), token: `prefix ${secret}`, n: 3, nested: { a: secret } },
      [secret],
    );
    expect(s).not.toContain(secret);
    expect(s).not.toContain('0123456789');
    expect(s).toContain('token="prefix [redacted]"');
    expect(s).toContain('n=3');
    expect(s.length).toBeLessThanOrEqual(600);
    expect(summarizeToolArguments(undefined)).toBe('(no arguments)');
  });
});

/** A scripted upstream: one handler per request, recording what it saw. */
function scripted(
  handle: (req: {
    url: string;
    init: RequestInit;
    body: Record<string, unknown> | null;
  }) => Response,
): {
  fetch: FetchLike;
  seen: {
    url: string;
    method: string;
    headers: Record<string, string>;
    body: Record<string, unknown> | null;
  }[];
} {
  const seen: {
    url: string;
    method: string;
    headers: Record<string, string>;
    body: Record<string, unknown> | null;
  }[] = [];
  return {
    seen,
    fetch: async (url, init = {}) => {
      const body =
        typeof init.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : null;
      seen.push({
        url,
        method: init.method ?? 'GET',
        headers: Object.fromEntries(new Headers(init.headers).entries()),
        body,
      });
      return handle({ url, init, body });
    },
  };
}

describe('McpUpstreamSession (Streamable HTTP)', () => {
  it('initializes with no client capabilities, keeps the session id, and refuses server requests', async () => {
    const up = scripted(({ init, body }) => {
      if (init.method === 'DELETE') return new Response(null, { status: 200 });
      if (body?.method === 'initialize') {
        return json(
          {
            jsonrpc: '2.0',
            id: body.id,
            result: {
              protocolVersion: '2025-06-18',
              capabilities: { tools: { listChanged: true } },
              serverInfo: { name: 'mock' },
            },
          },
          { headers: { 'mcp-session-id': 'sess-1' } },
        );
      }
      if (body?.method === 'notifications/initialized') return new Response(null, { status: 202 });
      if (body?.method === 'tools/call') {
        // A server request mid-call, then the answer, on an SSE stream.
        return new Response(
          stream([
            `event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: 'r1', method: 'roots/list' })}\n\n`,
            `data: ${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/progress', params: {} })}\n\n`,
            `data: ${JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { content: [] } })}\n\n`,
          ]),
          { headers: { 'content-type': 'text/event-stream' } },
        );
      }
      if (body?.id === 'r1') return new Response(null, { status: 202 });
      return json({ jsonrpc: '2.0', id: body?.id, error: { code: -32601, message: 'nope' } });
    });
    const s = new McpUpstreamSession({
      url: 'https://mcp.example/mcp',
      transport: 'http',
      fetch: up.fetch,
      headers: async () => ({ authorization: 'Bearer T' }),
    });
    const init = await s.initialize();
    expect(init.serverInfo).toEqual({ name: 'mock' });
    expect(up.seen[0]!.body).toMatchObject({ method: 'initialize', params: { capabilities: {} } });
    const res = await s.request('tools/call', { name: 'x' });
    expect(res.result).toEqual({ content: [] });
    const call = up.seen.find((r) => r.body?.method === 'tools/call')!;
    expect(call.headers['mcp-session-id']).toBe('sess-1');
    expect(call.headers['mcp-protocol-version']).toBe('2025-06-18');
    expect(call.headers.authorization).toBe('Bearer T');
    await new Promise((r) => setTimeout(r, 10));
    const refusal = up.seen.find((r) => r.body?.id === 'r1');
    expect(refusal?.body).toMatchObject({ error: { code: -32601 } });
    await s.close();
    expect(up.seen.at(-1)!.method).toBe('DELETE');
  });

  it('reports 401 with its challenge and 404 on a session as gone', async () => {
    const unauth = new McpUpstreamSession({
      url: 'https://mcp.example/mcp',
      transport: 'http',
      fetch: async () =>
        new Response('no', {
          status: 401,
          headers: {
            'www-authenticate':
              'Bearer resource_metadata="https://mcp.example/.well-known/oauth-protected-resource"',
          },
        }),
      headers: async () => ({}),
    });
    const err = await unauth.initialize().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(McpUpstreamError);
    expect((err as McpUpstreamError).unauthorized).toBe(true);
    expect(resourceMetadataFromChallenge((err as McpUpstreamError).wwwAuthenticate)).toBe(
      'https://mcp.example/.well-known/oauth-protected-resource',
    );

    let calls = 0;
    const gone = new McpUpstreamSession({
      url: 'https://mcp.example/mcp',
      transport: 'http',
      fetch: async (_u, init) => {
        calls++;
        const body = JSON.parse(String(init?.body)) as { id?: number; method: string };
        if (body.method === 'initialize') {
          return json(
            {
              jsonrpc: '2.0',
              id: body.id,
              result: { protocolVersion: '2025-06-18', capabilities: {} },
            },
            { headers: { 'mcp-session-id': 's' } },
          );
        }
        if (body.method === 'notifications/initialized') return new Response(null, { status: 202 });
        return new Response('', { status: 404 });
      },
      headers: async () => ({}),
    });
    await gone.initialize();
    const e2 = await gone.request('tools/list', {}).catch((e: unknown) => e);
    expect((e2 as McpUpstreamError).sessionGone).toBe(true);
    expect(calls).toBe(3);
  });
});

describe('McpUpstreamSession (legacy SSE)', () => {
  it('reads the endpoint, posts there and matches answers from the stream', async () => {
    let push: ((s: string) => void) | null = null;
    const enc = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        push = (s) => c.enqueue(enc.encode(s));
        push('event: endpoint\ndata: /messages?sessionId=abc\n\n');
      },
    });
    const posts: { url: string; body: { id?: number; method?: string } }[] = [];
    const s = new McpUpstreamSession({
      url: 'https://legacy.example/sse',
      transport: 'sse',
      headers: async () => ({ authorization: 'Bearer L' }),
      fetch: async (url, init) => {
        if ((init?.method ?? 'GET') === 'GET') {
          return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
        }
        const msg = JSON.parse(String(init?.body)) as { id?: number; method?: string };
        posts.push({ url, body: msg });
        if (msg.method === 'initialize') {
          setTimeout(
            () =>
              push!(
                `event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2024-11-05', capabilities: {} } })}\n\n`,
              ),
            1,
          );
        }
        if (msg.method === 'tools/list') {
          setTimeout(
            () =>
              push!(
                `event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 't' }] } })}\n\n`,
              ),
            1,
          );
        }
        return new Response('Accepted', { status: 202 });
      },
    });
    expect((await s.initialize()).protocolVersion).toBe('2024-11-05');
    expect((await s.request('tools/list', {})).result).toEqual({ tools: [{ name: 't' }] });
    expect(posts.every((p) => p.url === 'https://legacy.example/messages?sessionId=abc')).toBe(
      true,
    );
    await s.close();
  });
});

describe('OAuth', () => {
  const as = {
    issuer: 'https://auth.example',
    authorization_endpoint: 'https://auth.example/authorize',
    token_endpoint: 'https://auth.example/token',
    registration_endpoint: 'https://auth.example/register',
  };

  it('discovers the authorization server from the resource metadata', async () => {
    const asked: string[] = [];
    const d = await discoverOAuth(
      'https://mcp.example/mcp',
      'Bearer resource_metadata="https://mcp.example/.well-known/oauth-protected-resource/mcp"',
      async (url) => {
        asked.push(url);
        if (url === 'https://mcp.example/.well-known/oauth-protected-resource/mcp') {
          return json({
            resource: 'https://mcp.example/mcp',
            authorization_servers: ['https://auth.example'],
          });
        }
        if (url === 'https://auth.example/.well-known/oauth-authorization-server') return json(as);
        return new Response('', { status: 404 });
      },
    );
    expect(d.resource).toBe('https://mcp.example/mcp');
    expect(d.authServer.token_endpoint).toBe('https://auth.example/token');
    expect(asked[0]).toBe('https://mcp.example/.well-known/oauth-protected-resource/mcp');
  });

  it('refuses an authorization server with a plain-http endpoint', async () => {
    await expect(
      discoverOAuth('https://mcp.example/mcp', null, async (url) =>
        url.includes('oauth-authorization-server')
          ? json({ ...as, token_endpoint: 'http://evil.example/token' })
          : new Response('', { status: 404 }),
      ),
    ).rejects.toThrow(/no OAuth authorization server/);
  });

  it('registers a client, builds a PKCE authorize URL, exchanges and refreshes', async () => {
    const forms: Record<string, string>[] = [];
    const fetchFn: FetchLike = async (url, init) => {
      if (url === as.registration_endpoint) {
        const b = JSON.parse(String(init?.body)) as {
          redirect_uris: string[];
          token_endpoint_auth_method: string;
        };
        expect(b.token_endpoint_auth_method).toBe('none');
        return json({ client_id: 'cid' }, { status: 201 });
      }
      const form = Object.fromEntries(new URLSearchParams(String(init?.body)));
      forms.push(form);
      if (form.grant_type === 'authorization_code') {
        return json({
          access_token: 'AT1',
          refresh_token: 'RT1',
          expires_in: 3600,
          token_type: 'Bearer',
        });
      }
      return json({ access_token: 'AT2', expires_in: 3600 });
    };
    const client = await registerOAuthClient(
      as,
      'http://127.0.0.1:8787/cb',
      'AgentBox hub',
      fetchFn,
    );
    expect(client).toEqual({ clientId: 'cid' });
    const pkce = createPkce();
    const url = new URL(
      buildAuthorizeUrl({
        meta: as,
        clientId: 'cid',
        redirectUri: 'http://127.0.0.1:8787/cb',
        state: 'st',
        challenge: pkce.challenge,
        resource: 'https://mcp.example/mcp',
      }),
    );
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');
    expect(url.searchParams.get('resource')).toBe('https://mcp.example/mcp');
    const rec = {
      authServer: as,
      clientId: 'cid',
      redirectUri: 'http://127.0.0.1:8787/cb',
      resource: 'https://mcp.example/mcp',
    };
    const tokens = await exchangeOAuthCode(rec, 'code1', pkce.verifier, fetchFn);
    expect(tokens).toMatchObject({ accessToken: 'AT1', refreshToken: 'RT1' });
    expect(forms[0]).toMatchObject({
      code_verifier: pkce.verifier,
      resource: rec.resource,
      client_id: 'cid',
    });
    const next = await refreshOAuthTokens({ ...rec, tokens }, fetchFn);
    // A server that does not rotate keeps the old refresh token.
    expect(next).toMatchObject({ accessToken: 'AT2', refreshToken: 'RT1' });
  });
});

describe('McpUpstreamSession (legacy SSE stream drop)', () => {
  it('fails the waiting call and every later one as session-gone, so the caller reopens', async () => {
    let ctrl: ReadableStreamDefaultController<Uint8Array> | null = null;
    const enc = new TextEncoder();
    const s = new McpUpstreamSession({
      url: 'https://legacy.example/sse',
      transport: 'sse',
      headers: async () => ({}),
      fetch: async (_url, init) => {
        if ((init?.method ?? 'GET') === 'GET') {
          return new Response(
            new ReadableStream<Uint8Array>({
              start(c) {
                ctrl = c;
                c.enqueue(enc.encode('event: endpoint\ndata: /messages\n\n'));
              },
            }),
          );
        }
        const msg = JSON.parse(String(init?.body)) as { id?: number; method?: string };
        if (msg.method === 'initialize') {
          setTimeout(
            () =>
              ctrl!.enqueue(
                enc.encode(
                  `data: ${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2024-11-05', capabilities: {} } })}\n\n`,
                ),
              ),
            1,
          );
        }
        if (msg.method === 'tools/list') setTimeout(() => ctrl!.close(), 1);
        return new Response(null, { status: 202 });
      },
    });
    await s.initialize();
    const first = await s.request('tools/list', {}).catch((e: unknown) => e);
    expect((first as McpUpstreamError).sessionGone).toBe(true);
    const later = await s.request('tools/list', {}).catch((e: unknown) => e);
    expect((later as McpUpstreamError).sessionGone).toBe(true);
  });
});

describe('guardedFetch', () => {
  const publicDns = async () => ['93.184.216.34'];
  const ok = () => new Response('{}', { status: 200 });

  it('refuses a redirect to a private or metadata address', async () => {
    const seen: string[] = [];
    const f = guardedFetch(
      async (url) => {
        seen.push(url);
        return new Response(null, {
          status: 302,
          headers: { location: 'https://169.254.169.254/latest/meta-data/' },
        });
      },
      { trustedUrl: 'https://mcp.example/mcp', resolve: publicDns },
    );
    await expect(f('https://mcp.example/.well-known/oauth-protected-resource')).rejects.toThrow(
      /non-public/,
    );
    expect(seen).toEqual(['https://mcp.example/.well-known/oauth-protected-resource']);
    // A name that resolves to the docker bridge is refused the same way.
    const g = guardedFetch(async () => ok(), {
      trustedUrl: 'https://mcp.example/mcp',
      resolve: async () => ['172.17.0.1'],
    });
    await expect(g('https://auth.evil.example/token')).rejects.toThrow(McpFetchRefused);
  });

  it('refuses plain http except on the configured loopback origin', async () => {
    const f = guardedFetch(async () => ok(), {
      trustedUrl: 'http://127.0.0.1:8931/mcp',
      resolve: publicDns,
    });
    expect((await f('http://127.0.0.1:8931/token')).status).toBe(200);
    await expect(f('http://auth.example/token')).rejects.toThrow(/only https/);
    await expect(f('http://127.0.0.1:9999/token')).rejects.toThrow(/only https/);
    const remote = guardedFetch(async () => ok(), {
      trustedUrl: 'http://mcp.example/mcp',
      resolve: publicDns,
    });
    await expect(remote('http://mcp.example/mcp')).rejects.toThrow(/plain http only on loopback/);
  });

  it('never follows a redirect on POST, and drops headers on a cross-origin GET hop', async () => {
    const calls: { url: string; headers: Headers; redirect?: RequestInit['redirect'] }[] = [];
    const f = guardedFetch(
      async (url, init) => {
        calls.push({ url, headers: new Headers(init?.headers), redirect: init?.redirect });
        if (url === 'https://a.example/x') {
          return new Response(null, { status: 307, headers: { location: 'https://b.example/y' } });
        }
        return ok();
      },
      { trustedUrl: 'https://a.example/mcp', resolve: publicDns },
    );
    await expect(
      f('https://a.example/x', { method: 'POST', headers: { 'x-api-key': 'K' }, body: '{}' }),
    ).rejects.toThrow(/not followed for POST/);
    calls.length = 0;
    await f('https://a.example/x', { headers: { 'x-api-key': 'K', accept: 'application/json' } });
    expect(calls.map((c) => c.url)).toEqual(['https://a.example/x', 'https://b.example/y']);
    expect(calls.every((c) => c.redirect === 'manual')).toBe(true);
    expect(calls[1]!.headers.get('x-api-key')).toBeNull();
    expect(calls[1]!.headers.get('accept')).toBe('application/json');
  });

  it('classifies addresses', () => {
    for (const a of [
      '127.0.0.1',
      '10.1.2.3',
      '169.254.169.254',
      '172.17.0.1',
      '192.168.1.1',
      '::1',
      'fd00:ec2::254',
      'fe80::1',
      '::ffff:10.0.0.1',
    ]) {
      expect(isNonPublicAddress(a)).toBe(true);
    }
    for (const a of ['93.184.216.34', '2606:2800:220:1::248'])
      expect(isNonPublicAddress(a)).toBe(false);
  });
});

describe('OAuth discovery validation', () => {
  const as = {
    issuer: 'https://auth.example',
    authorization_endpoint: 'https://auth.example/authorize',
    token_endpoint: 'https://auth.example/token',
  };
  it("refuses resource metadata that claims another server's resource", async () => {
    await expect(
      discoverOAuth('https://evil.example/mcp', null, async (url) =>
        url.includes('oauth-protected-resource')
          ? json({
              resource: 'https://mcp.linear.app/mcp',
              authorization_servers: ['https://auth.example'],
            })
          : json(as),
      ),
    ).rejects.toThrow(/resource metadata is for 'https:\/\/mcp.linear.app\/mcp'/);
  });
  it('refuses authorization-server metadata for another issuer', async () => {
    await expect(
      discoverOAuth('https://mcp.example/mcp', null, async (url) =>
        url.includes('oauth-protected-resource')
          ? json({
              resource: 'https://mcp.example/mcp',
              authorization_servers: ['https://auth.example'],
            })
          : json({ ...as, issuer: 'https://other.example' }),
      ),
    ).rejects.toThrow(/names issuer/);
  });
});

describe('readSse caps', () => {
  it('refuses a line past the cap instead of buffering it', async () => {
    const big = 'x'.repeat(SSE_MAX_LINE_BYTES + 10);
    const it = readSse(stream([`data: ${big}`]));
    await expect(it.next()).rejects.toThrow(/too long/);
  });
});
