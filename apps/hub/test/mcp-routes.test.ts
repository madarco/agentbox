// The MCP library routes (/api/v1/mcp/servers...) against a real custody store:
// a secret is written once and never answered by any route; bindings for MCP
// servers ride the skill-bindings routes with kind=mcp.
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FsCustodyStore } from '@agentbox/relay';
import * as servers from '../app/(mcp)/api/v1/mcp/servers/route';
import * as server from '../app/(mcp)/api/v1/mcp/servers/[name]/route';
import * as secrets from '../app/(mcp)/api/v1/mcp/servers/[name]/secrets/route';
import * as seed from '../app/(mcp)/api/v1/mcp/seed/route';
import { createBoxMcpBackend } from '../app/(mcp)/lib/box-mcp-backend';
import * as bindings from '../app/(skills)/api/v1/skill-bindings/route';

type Handler = (req: Request, ctx: { params: Promise<Record<string, string>> }) => unknown;

const root = mkdtempSync(join(tmpdir(), 'hub-mcp-routes-'));
const SECRET = 'lin_api_THIS_IS_SECRET_42';

beforeAll(() => {
  globalThis.__AGENTBOX_HUB_CUSTODY = new FsCustodyStore({ root });
});
afterAll(() => {
  globalThis.__AGENTBOX_HUB_CUSTODY = undefined;
  rmSync(root, { recursive: true, force: true });
});

async function call(
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; json: Record<string, unknown>; text: string }> {
  const url = new URL(`http://hub.test/api/v1${path}`);
  let mod: Record<string, unknown> | undefined;
  let params: Record<string, string> = {};
  let m: RegExpExecArray | null;
  if (url.pathname === '/api/v1/mcp/servers') mod = servers;
  else if (url.pathname === '/api/v1/mcp/seed') mod = seed;
  else if (url.pathname === '/api/v1/skill-bindings') mod = bindings;
  else if ((m = /^\/api\/v1\/mcp\/servers\/([^/]+)(\/secrets)?$/.exec(url.pathname))) {
    mod = m[2] ? secrets : server;
    params = { name: decodeURIComponent(m[1]!) };
  }
  const handler = mod?.[method] as Handler | undefined;
  if (!handler) throw new Error(`no route ${method} ${path}`);
  const headers = new Headers({
    'x-agentbox-actor': 'session',
    'x-agentbox-organization': 'org_default',
    'x-agentbox-role': 'owner',
  });
  if (body !== undefined) headers.set('content-type', 'application/json');
  const res = (await handler(
    new Request(url, {
      method,
      headers,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    }),
    { params: Promise.resolve(params) },
  )) as Response;
  const text = await res.text();
  return {
    status: res.status,
    json: text ? (JSON.parse(text) as Record<string, unknown>) : {},
    text,
  };
}

const linear = {
  name: 'linear',
  command: 'npx',
  args: ['-y', '@linear/mcp'],
  env: { LINEAR_API_KEY: { secret: 'LINEAR_API_KEY' } },
};

describe('/api/v1/mcp/servers', () => {
  it('stores a server with its secret and never answers the value', async () => {
    const put = await call('PUT', '/mcp/servers/linear', {
      ...linear,
      secrets: { LINEAR_API_KEY: SECRET },
    });
    expect(put.status).toBe(200);
    expect(put.json).toMatchObject({
      def: { name: 'linear', transport: 'stdio', placement: 'box', source: { kind: 'manual' } },
      secrets: [{ key: 'LINEAR_API_KEY', set: true }],
    });
    expect(put.text).not.toContain(SECRET);

    const list = await call('GET', '/mcp/servers');
    expect(list.status).toBe(200);
    expect(list.json).toMatchObject({ seeded: true, servers: [{ def: { name: 'linear' } }] });
    expect(list.text).not.toContain(SECRET);
    expect((await call('GET', '/mcp/servers/linear')).text).not.toContain(SECRET);

    // The value is in custody, the definition is not.
    expect(readFileSync(join(root, 'mcp/secrets/linear/LINEAR_API_KEY'), 'utf8')).toBe(SECRET);
    expect(readFileSync(join(root, 'mcp/servers/linear.json'), 'utf8')).not.toContain(SECRET);
  });

  it('writes secrets write-only and bumps the version', async () => {
    const before = (await call('GET', '/mcp/servers/linear')).json as { def: { version: string } };
    const r = await call('PUT', '/mcp/servers/linear/secrets', { LINEAR_API_KEY: 'other-value' });
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({
      name: 'linear',
      secrets: [{ key: 'LINEAR_API_KEY', set: true }],
    });
    expect(r.json.version).not.toBe(before.def.version);
    expect(r.text).not.toContain('other-value');
  });

  it('patches, validates and refuses a mismatched name', async () => {
    const p = await call('PATCH', '/mcp/servers/linear', { enabled: false });
    expect(p.json).toMatchObject({ def: { enabled: false } });
    const bad = await call('PATCH', '/mcp/servers/linear', { url: 'https://x' });
    expect(bad.status).toBe(400);
    expect(bad.json).toMatchObject({ error: { code: 'invalid_request' } });
    const mismatch = await call('PUT', '/mcp/servers/other', linear);
    expect(mismatch.status).toBe(400);
    expect((await call('GET', '/mcp/servers/nope')).status).toBe(404);
    expect(
      (await call('PUT', '/mcp/servers/agentbox', { ...linear, name: 'agentbox' })).status,
    ).toBe(400);
  });

  it('answers 400, not 500, to a JSON null or array body', async () => {
    for (const [method, path] of [
      ['PUT', '/mcp/servers/linear'],
      ['PATCH', '/mcp/servers/linear'],
      ['PUT', '/mcp/servers/linear/secrets'],
    ] as const) {
      for (const body of [null, []]) {
        const r = await call(method, path, body);
        expect(r.status, `${method} ${path} ${JSON.stringify(body)}`).toBe(400);
      }
    }
  });

  it('refuses a mixed-case name', async () => {
    const r = await call('PUT', '/mcp/servers/Linear', { ...linear, name: 'Linear' });
    expect(r.status).toBe(400);
  });

  it('binds MCP servers through the skill-bindings routes with kind=mcp', async () => {
    const put = await call('PUT', '/skill-bindings?kind=mcp&scope=global', {
      bindings: { linear: 'exclude' },
    });
    expect(put.status).toBe(200);
    expect(put.json).toEqual({ scope: 'global', bindings: { linear: 'exclude' } });
    expect((await call('GET', '/skill-bindings?kind=mcp&scope=global')).json).toEqual({
      scope: 'global',
      bindings: { linear: 'exclude' },
    });
    // The skill document is untouched.
    expect((await call('GET', '/skill-bindings?scope=global')).json).toEqual({
      scope: 'global',
      bindings: {},
    });
    expect((await call('GET', '/skill-bindings?kind=bogus')).status).toBe(400);
  });

  it('deletes the server, its secrets and its bindings', async () => {
    expect((await call('DELETE', '/mcp/servers/linear')).json).toEqual({
      ok: true,
      name: 'linear',
    });
    expect((await call('GET', '/mcp/servers/linear')).status).toBe(404);
    expect((await call('DELETE', '/mcp/servers/linear')).status).toBe(404);
    expect((await call('GET', '/skill-bindings?kind=mcp&scope=global')).json).toEqual({
      scope: 'global',
      bindings: {},
    });
  });
});

describe('POST /api/v1/mcp/seed and Box.mcpServers', () => {
  it('seeds once, then stores nothing more', async () => {
    const store = globalThis.__AGENTBOX_HUB_CUSTODY!;
    for (const e of await store.list('mcp')) await store.delete(e.path);
    const first = await call('POST', '/mcp/seed', {
      servers: [
        { ...linear, secrets: { LINEAR_API_KEY: SECRET } },
        { name: 'Bad Name', command: 'x' },
      ],
    });
    expect(first.status).toBe(200);
    expect(first.json).toMatchObject({ seeded: true, stored: ['linear'] });
    expect((first.json.skipped as unknown[]).length).toBe(1);
    expect(first.text).not.toContain(SECRET);
    await call('DELETE', '/mcp/servers/linear');
    const again = await call('POST', '/mcp/seed', { servers: [linear] });
    expect(again.json).toEqual({ seeded: false, stored: [], skipped: [] });
    expect((await call('GET', '/mcp/servers')).json).toEqual({ seeded: true, servers: [] });
  });

  it('reads each box served set, behind when the library moved on', async () => {
    const store = globalThis.__AGENTBOX_HUB_CUSTODY!;
    await call('PUT', '/mcp/servers/linear', linear);
    await store.put(
      'boxes/b1/mcp.json',
      Buffer.from(
        JSON.stringify({ at: 'x', servers: { linear: { version: 'old', placement: 'box' } } }),
      ),
    );
    const map = await createBoxMcpBackend({
      store: () => store,
      registration: async () => undefined,
      boxIds: async () => ['b1'],
      inOrganization: async () => true,
      probeState: async () => 'running',
      exec: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
      lastCalls: () => new Map(),
      log: () => undefined,
    }).boxMcpServers();
    expect(map.get('b1')).toEqual([{ name: 'linear', placement: 'box', behind: true }]);
  });
});
