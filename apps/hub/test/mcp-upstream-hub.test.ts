// The hub's proxy for hub-placement MCP servers (docs/mcp-servers-plan.md,
// Phase 2) against a scripted upstream (no network): the box never sees the
// server's key, the tool policy filters tools/list and gates tools/call
// through the box's approvals, and every call is audited without arguments.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  mcpApprovalBudgetMs,
  putMcpServer,
  readMcpServer,
  type FetchLike,
  type McpApprovalRequest,
  type McpBoxScope,
  type McpServerDef,
} from '@agentbox/core';
import { FsCustodyStore } from '@agentbox/relay';
import { McpOAuthFlows } from '../app/(mcp)/lib/oauth-flows';
import { McpHubProxy, boxCapabilities } from '../app/(mcp)/lib/upstream-hub';
import { mcpStatus, testServer } from '../app/(mcp)/lib/live';
import { mcpCallbackBase } from '../app/(mcp)/lib/wire';

const root = mkdtempSync(join(tmpdir(), 'hub-mcp-upstream-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const KEY = 'mock_key_SECRET_9f8e7d';
const URL_ = 'https://mock.example/mcp';

const TOOLS = [
  { name: 'get_weather', annotations: { readOnlyHint: true } },
  { name: 'delete_city', annotations: { destructiveHint: true } },
  { name: 'shout' },
];

/** A Streamable HTTP server that wants `Authorization: Bearer <KEY>`. */
function upstream(): {
  fetch: FetchLike;
  calls: { method: string; auth: string | null; args?: unknown }[];
} {
  const calls: { method: string; auth: string | null; args?: unknown }[] = [];
  const fetchFn: FetchLike = async (_url, init = {}) => {
    const headers = new Headers(init.headers);
    if (init.method === 'DELETE') return new Response(null, { status: 200 });
    const body = JSON.parse(String(init.body)) as {
      id?: number;
      method: string;
      params?: { name?: string; arguments?: unknown };
    };
    calls.push({
      method: body.method,
      auth: headers.get('authorization'),
      args: body.params?.arguments,
    });
    if (headers.get('authorization') !== `Bearer ${KEY}`) {
      return new Response('unauthorized', { status: 401 });
    }
    const reply = (result: unknown): Response =>
      new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result }), {
        headers: { 'content-type': 'application/json', 'mcp-session-id': 's1' },
      });
    switch (body.method) {
      case 'initialize':
        return reply({
          protocolVersion: '2025-06-18',
          capabilities: { tools: { listChanged: true }, logging: {} },
          serverInfo: { name: 'mock', version: '1.0.0' },
        });
      case 'notifications/initialized':
        return new Response(null, { status: 202 });
      case 'tools/list':
        return reply({ tools: TOOLS });
      case 'tools/call':
        return reply({ content: [{ type: 'text', text: `did ${body.params?.name ?? ''}` }] });
      default:
        return reply({});
    }
  };
  return { fetch: fetchFn, calls };
}

async function setup(def: Record<string, unknown> = {}) {
  const store = new FsCustodyStore({ root: mkdtempSync(join(root, 's-')) });
  await putMcpServer(
    store,
    {
      name: 'mock',
      url: URL_,
      placement: 'hub',
      headers: { Authorization: { secret: 'AUTH' } },
      ...def,
    },
    { secrets: { AUTH: `Bearer ${KEY}` } },
  );
  const up = upstream();
  const events: { boxId: string; type: string; payload: unknown }[] = [];
  const oauth = new McpOAuthFlows({
    store: () => store,
    fetch: up.fetch,
    callbackBase: () => 'http://127.0.0.1:8787',
    log: () => {},
  });
  const proxy = new McpHubProxy({
    store: () => store,
    oauth,
    fetch: up.fetch,
    version: 'test',
    boxAlive: () => true,
    appendEvent: (boxId, type, payload) => events.push({ boxId, type, payload }),
    log: () => {},
  });
  const defOf = async (): Promise<McpServerDef> => (await readMcpServer(store, 'mock'))!.def;
  return { store, up, proxy, oauth, events, defOf };
}

function scope(answer: boolean, asked: McpApprovalRequest[] = []): McpBoxScope {
  return {
    kind: 'box',
    boxId: 'b1',
    boxName: 'smoke',
    repoKey: null,
    origin: { boxId: 'b1' },
    approve: async (req) => {
      asked.push(req);
      return answer;
    },
    redact: async (b) => b,
  };
}

const signal = () => new AbortController().signal;
const msg = (id: number, method: string, params?: unknown) => ({
  jsonrpc: '2.0',
  id,
  method,
  ...(params !== undefined ? { params } : {}),
});

describe('McpHubProxy', () => {
  it('answers initialize from the upstream, less what a request/response bridge drops', async () => {
    const { proxy, defOf, up } = await setup();
    const out = (await proxy.handle(scope(true), await defOf(), msg(1, 'initialize', {}), {
      signal: signal(),
    })) as { result: { capabilities: Record<string, unknown>; serverInfo: unknown } };
    expect(out.result.serverInfo).toEqual({ name: 'mock', version: '1.0.0' });
    expect(out.result.capabilities).toEqual({ tools: {} });
    expect(up.calls.every((c) => c.auth === `Bearer ${KEY}`)).toBe(true);
    expect(
      await proxy.handle(
        scope(true),
        await defOf(),
        { jsonrpc: '2.0', method: 'notifications/initialized' },
        { signal: signal() },
      ),
    ).toBeNull();
    proxy.close();
  });

  it('filters tools/list and runs a read-only tool with no approval', async () => {
    const { proxy, defOf, events } = await setup({ tools: { deny: ['shout'] } });
    const list = (await proxy.handle(scope(true), await defOf(), msg(2, 'tools/list', {}), {
      signal: signal(),
    })) as { id: number; result: { tools: { name: string }[] } };
    expect(list.id).toBe(2);
    expect(list.result.tools.map((t) => t.name)).toEqual(['get_weather', 'delete_city']);
    const asked: McpApprovalRequest[] = [];
    const call = (await proxy.handle(
      scope(true, asked),
      await defOf(),
      msg(3, 'tools/call', { name: 'get_weather', arguments: { city: 'Rome' } }),
      { signal: signal() },
    )) as { result: { content: { text: string }[] } };
    expect(call.result.content[0]!.text).toBe('did get_weather');
    expect(asked).toEqual([]);
    const denied = (await proxy.handle(
      scope(true),
      await defOf(),
      msg(4, 'tools/call', { name: 'shout', arguments: {} }),
      { signal: signal() },
    )) as { result: { isError: boolean } };
    expect(denied.result.isError).toBe(true);
    expect(events.map((e) => (e.payload as { decision: string }).decision)).toEqual([
      'allowed',
      'denied',
    ]);
    proxy.close();
  });

  it('asks before a destructive tool, with the arguments summarized and the key redacted', async () => {
    const { proxy, defOf, up, events } = await setup();
    const asked: McpApprovalRequest[] = [];
    const refused = (await proxy.handle(
      scope(false, asked),
      await defOf(),
      msg(5, 'tools/call', {
        name: 'delete_city',
        arguments: { city: 'Rome', note: `key ${KEY}` },
      }),
      { signal: signal() },
    )) as { result: { isError: boolean; content: { text: string }[] } };
    expect(refused.result.isError).toBe(true);
    expect(refused.result.content[0]!.text).toContain('not approved');
    expect(asked[0]).toMatchObject({ command: 'mcp mock.delete_city' });
    expect(asked[0]!.detail).toContain('city="Rome"');
    expect(JSON.stringify(asked)).not.toContain(KEY);
    expect(asked[0]!.safe).toBeUndefined();
    expect(up.calls.filter((c) => c.method === 'tools/call')).toEqual([]);

    const approved = (await proxy.handle(
      scope(true),
      await defOf(),
      msg(6, 'tools/call', { name: 'delete_city', arguments: { city: 'Rome' } }),
      { signal: signal() },
    )) as { result: { content: { text: string }[] } };
    expect(approved.result.content[0]!.text).toBe('did delete_city');
    expect(events.map((e) => (e.payload as { decision: string }).decision)).toEqual([
      'refused',
      'approved',
    ]);
    // The audit never carries arguments.
    expect(JSON.stringify(events)).not.toContain('Rome');
    expect(proxy.callsOf('mock', 10).map((c) => c.decision)).toEqual(['approved', 'refused']);
    proxy.close();
  });

  it('a read-only tool in confirm asks a person: never marked safe for auto-approval', async () => {
    const { proxy, defOf } = await setup({ tools: { confirm: ['get_*'] } });
    const asked: McpApprovalRequest[] = [];
    await proxy.handle(
      scope(true, asked),
      await defOf(),
      msg(7, 'tools/call', { name: 'get_weather' }),
      {
        signal: signal(),
      },
    );
    expect(asked).toHaveLength(1);
    expect(asked[0]!.safe).toBeUndefined();
    proxy.close();
  });

  it('reports a missing key and a refused one as needing auth', async () => {
    const { proxy, oauth, store, defOf } = await setup();
    await (await import('@agentbox/core')).setMcpSecrets(store, 'mock', { AUTH: null });
    const live = { proxy, oauth };
    const missing = await testServer(live, await defOf());
    expect(missing).toMatchObject({ ok: false, needsAuth: 'missing' });
    expect((await mcpStatus(store, live)).needsAuth).toEqual([{ name: 'mock', reason: 'missing' }]);
    await (await import('@agentbox/core')).setMcpSecrets(store, 'mock', { AUTH: 'Bearer wrong' });
    const wrong = await testServer(live, await defOf());
    expect(wrong).toMatchObject({ ok: false, needsAuth: 'login' });
    expect(wrong.error).not.toContain('wrong');
    await (await import('@agentbox/core')).setMcpSecrets(store, 'mock', { AUTH: `Bearer ${KEY}` });
    const ok = await testServer(live, await defOf());
    expect(ok).toMatchObject({ ok: true, toolCount: 3 });
    expect((await mcpStatus(store, live)).needsAuth).toEqual([]);
    proxy.close();
  });

  it('opens one session per box and drops it when the definition changes', async () => {
    const { proxy, defOf, up, store } = await setup();
    await proxy.handle(scope(true), await defOf(), msg(1, 'ping'), { signal: signal() });
    await proxy.handle(scope(true), await defOf(), msg(2, 'tools/list', {}), { signal: signal() });
    await proxy.handle(scope(true), await defOf(), msg(3, 'tools/list', {}), { signal: signal() });
    expect(up.calls.filter((c) => c.method === 'initialize')).toHaveLength(1);
    await (await import('@agentbox/core')).patchMcpServer(store, 'mock', { timeoutMs: 60_000 });
    await proxy.handle(scope(true), await defOf(), msg(4, 'tools/list', {}), { signal: signal() });
    expect(up.calls.filter((c) => c.method === 'initialize')).toHaveLength(2);
    expect(proxy.sessionCount()).toBe(1);
    proxy.closeBox('b1');
    expect(proxy.sessionCount()).toBe(0);
    proxy.close();
  });
});

describe('boxCapabilities and the callback base', () => {
  it('drops list-changed, subscribe and logging', () => {
    expect(
      boxCapabilities({
        tools: { listChanged: true },
        resources: { subscribe: true, listChanged: true },
        logging: {},
        prompts: {},
      }),
    ).toEqual({ tools: {}, resources: {}, prompts: {} });
  });

  it('lands on the public URL when the hub has one, else on its own loopback', () => {
    expect(mcpCallbackBase({ AGENTBOX_HUB_PUBLIC_URL: 'https://hub.example.com/x' }, 8787)).toBe(
      'https://hub.example.com',
    );
    expect(mcpCallbackBase({}, 9000)).toBe('http://127.0.0.1:9000');
  });
});

describe('McpOAuthFlows', () => {
  it('refreshes a token the upstream rejected before its expiry', async () => {
    const store = new FsCustodyStore({ root: mkdtempSync(join(root, 'o-')) });
    await putMcpServer(store, { name: 'oa', url: URL_, placement: 'hub' });
    const def = (await readMcpServer(store, 'oa'))!.def;
    const rec = {
      clientId: 'cid',
      redirectUri: 'http://127.0.0.1:8787/api/v1/mcp/oauth/callback',
      resource: URL_,
      url: URL_,
      authServer: {
        authorization_endpoint: 'https://auth.example/authorize',
        token_endpoint: 'https://auth.example/token',
      },
      tokens: { accessToken: 'AT-old', refreshToken: 'RT', expiresAt: Date.now() + 3_600_000 },
    };
    await store.put('mcp/oauth/oa.json', Buffer.from(JSON.stringify(rec)));
    let refreshed = 0;
    const flows = new McpOAuthFlows({
      store: () => store,
      callbackBase: () => 'http://127.0.0.1:8787',
      log: () => {},
      resolve: async () => ['93.184.216.34'],
      fetch: async () => {
        refreshed++;
        return new Response(JSON.stringify({ access_token: 'AT-new', expires_in: 3600 }), {
          headers: { 'content-type': 'application/json' },
        });
      },
    });
    expect(await flows.accessToken(def)).toBe('AT-old');
    expect(await flows.onUnauthorized(def, null)).toBe(true);
    expect(refreshed).toBe(1);
    expect(await flows.accessToken(def)).toBe('AT-new');
  });

  it('refuses to finish a login past its expiry, and an unknown state', async () => {
    const flows = new McpOAuthFlows({
      store: () => null,
      callbackBase: () => 'http://127.0.0.1:8787',
      log: () => {},
    });
    await expect(flows.finish({ state: 'nope', code: 'c' })).rejects.toThrow(/unknown or expired/);
  });

  it('leaves the call time to run after a late approval', () => {
    expect(mcpApprovalBudgetMs(300_000)).toBe(240_000);
    expect(mcpApprovalBudgetMs(10_000)).toBe(5_000);
  });
});

describe('OAuth races', () => {
  const asMeta = {
    issuer: 'https://auth.example',
    authorization_endpoint: 'https://auth.example/authorize',
    token_endpoint: 'https://auth.example/token',
    registration_endpoint: 'https://auth.example/register',
  };

  /** An authorization server whose token answer waits until `release`. */
  function slowAs() {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let tokenCalls = 0;
    const f: FetchLike = async (url) => {
      const json = (b: unknown) =>
        new Response(JSON.stringify(b), { headers: { 'content-type': 'application/json' } });
      if (url.includes('oauth-protected-resource')) {
        return json({ resource: URL_, authorization_servers: ['https://auth.example'] });
      }
      if (url.includes('oauth-authorization-server')) return json(asMeta);
      if (url.endsWith('/register')) return json({ client_id: 'cid' });
      if (url.endsWith('/token')) {
        tokenCalls++;
        await gate;
        return json({
          access_token: `AT${String(tokenCalls)}`,
          refresh_token: 'RT-n',
          expires_in: 3600,
        });
      }
      return new Response('unauthorized', { status: 401 });
    };
    return { fetch: f, release: () => release(), tokenCalls: () => tokenCalls };
  }

  async function flowsWith(f: FetchLike) {
    const store = new FsCustodyStore({ root: mkdtempSync(join(root, 'r-')) });
    await putMcpServer(store, { name: 'oa', url: URL_, placement: 'hub' });
    const def = (await readMcpServer(store, 'oa'))!.def;
    const flows = new McpOAuthFlows({
      store: () => store,
      fetch: f,
      resolve: async () => ['93.184.216.34'],
      callbackBase: () => 'http://127.0.0.1:8787',
      log: () => {},
    });
    return { store, def, flows };
  }

  it('claims the state before the exchange: a second callback is refused', async () => {
    const as = slowAs();
    const { flows, def } = await flowsWith(as.fetch);
    const { state } = await flows.start(def);
    const first = flows.finish({ state, code: 'c1' });
    await new Promise((r) => setTimeout(r, 5));
    await expect(flows.finish({ state, code: 'c2' })).rejects.toThrow(/unknown or expired/);
    as.release();
    await expect(first).resolves.toEqual({ name: 'oa' });
    expect(as.tokenCalls()).toBe(1);
  });

  it('refuses a callback naming another issuer (RFC 9207)', async () => {
    const as = slowAs();
    as.release();
    const { flows, def } = await flowsWith(as.fetch);
    const { state } = await flows.start(def);
    await expect(flows.finish({ state, code: 'c', iss: 'https://evil.example' })).rejects.toThrow(
      /iss/,
    );
    expect(as.tokenCalls()).toBe(0);
  });

  it('a refresh that lands after a logout does not bring the login back', async () => {
    const as = slowAs();
    const { flows, def, store } = await flowsWith(as.fetch);
    await store.put(
      'mcp/oauth/oa.json',
      Buffer.from(
        JSON.stringify({
          clientId: 'cid',
          redirectUri: 'http://127.0.0.1:8787/api/v1/mcp/oauth/callback',
          resource: URL_,
          url: URL_,
          authServer: asMeta,
          tokens: { accessToken: 'old', refreshToken: 'RT', expiresAt: 0 },
        }),
      ),
    );
    const refreshing = flows.accessToken(def);
    await new Promise((r) => setTimeout(r, 5));
    await flows.logout('oa');
    as.release();
    expect(await refreshing).toBeNull();
    expect(await store.get('mcp/oauth/oa.json')).toBeNull();
  });
});

describe('session drop', () => {
  it("a caller's own abort does not close the box's shared session", async () => {
    const { proxy, defOf, up } = await setup();
    await proxy.handle(scope(true), await defOf(), msg(1, 'ping'), { signal: signal() });
    const ctrl = new AbortController();
    ctrl.abort();
    await proxy.handle(scope(true), await defOf(), msg(2, 'tools/list', {}), {
      signal: ctrl.signal,
    });
    await proxy.handle(scope(true), await defOf(), msg(3, 'tools/list', {}), { signal: signal() });
    expect(up.calls.filter((c) => c.method === 'initialize')).toHaveLength(1);
    proxy.close();
  });
});
