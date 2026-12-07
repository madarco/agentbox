import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  MCP_BINDINGS_PATH,
  applyBindingChanges,
  emptyBindings,
  mcpForwardTimeoutMs,
  putMcpServer,
  type McpBoxScope,
  type McpLibraryStore,
  type McpProxyHandler,
} from '@agentbox/core';
import { runMcpRpc } from '../src/mcp-rpc.js';
import { resolveBoxMcpServer, type McpRouteDeps } from '../src/mcp-route.js';

class MemStore implements McpLibraryStore {
  files = new Map<string, Buffer>();
  async get(path: string) {
    const f = this.files.get(path);
    return f ? { data: f } : null;
  }
  async put(path: string, data: Buffer) {
    this.files.set(path, data);
  }
  async list(prefix = '') {
    return [...this.files.entries()]
      .filter(([p]) => !prefix || p === prefix || p.startsWith(`${prefix}/`))
      .map(([path, data]) => ({
        path,
        sha256: createHash('sha256').update(data).digest('hex'),
        updatedAt: '2026-12-07T00:00:00.000Z',
      }));
  }
  async delete(path: string) {
    return this.files.delete(path);
  }
}

const scope: McpBoxScope = {
  kind: 'box',
  boxId: 'b1',
  boxName: 'smoke',
  repoKey: 'github.com/o/r',
  origin: { boxId: 'b1' },
  approve: async () => false,
  redact: async (b) => b,
};
const parse = (stdout: string) => JSON.parse(stdout) as { message: unknown };
const call = { jsonrpc: '2.0', id: 9, method: 'tools/list' };

async function library(): Promise<MemStore> {
  const store = new MemStore();
  await putMcpServer(store, {
    name: 'linear',
    url: 'https://mcp.linear.app/mcp',
    placement: 'hub',
  });
  await putMcpServer(store, { name: 'figma', command: 'figma-mcp', placement: 'pc' });
  await putMcpServer(store, {
    name: 'fetch',
    command: 'npx',
    args: ['fetch-mcp'],
    placement: 'box',
  });
  await putMcpServer(store, {
    name: 'off',
    url: 'https://off.example/mcp',
    placement: 'hub',
    enabled: false,
  });
  return store;
}

function deps(store: MemStore | null, hub?: McpProxyHandler): McpRouteDeps {
  return {
    library: store,
    context: { boxId: 'b1', projectKey: 'github.com/o/r' },
    handlers: hub ? { hub } : {},
  };
}

async function send(d: McpRouteDeps, server: string, message: unknown = call) {
  const r = await runMcpRpc(null, async () => scope, 'mcp.message', { server, message }, d);
  expect(r.exitCode).toBe(0);
  return parse(r.stdout).message as {
    id?: unknown;
    result?: unknown;
    error?: { code: number; message: string };
  } | null;
}

describe('mcp.message routing by placement', () => {
  it('hands a bound hub server to the hub handler with its definition and the box scope', async () => {
    const store = await library();
    const seen: unknown[] = [];
    const out = await send(
      deps(store, async (s, def, m) => {
        seen.push([s.boxId, def.name, def.placement, m]);
        return { jsonrpc: '2.0', id: 9, result: { tools: [] } };
      }),
      'linear',
    );
    expect(out).toEqual({ jsonrpc: '2.0', id: 9, result: { tools: [] } });
    expect(seen).toEqual([['b1', 'linear', 'hub', call]]);
  });

  it('answers a clear error for pc (until Phase 3), box, unknown, disabled and unbound servers', async () => {
    const store = await library();
    let called = 0;
    const d = deps(store, async () => {
      called++;
      return null;
    });
    const pc = await send(d, 'figma');
    expect(pc?.error).toMatchObject({ code: -32601 });
    expect(pc?.error?.message).toContain("'figma'");
    expect(pc?.error?.message).toContain('pc placement');
    const box = await send(d, 'fetch');
    expect(box?.error?.message).toContain('agentbox-ctl mcp run fetch');
    expect((await send(d, 'nope'))?.error?.message).toContain("'nope' is not in the MCP library");
    expect((await send(d, 'off'))?.error?.message).toContain('turned off');

    const doc = applyBindingChanges(emptyBindings(), 'project', 'github.com/o/r', {
      linear: 'exclude',
    });
    await store.put(MCP_BINDINGS_PATH, Buffer.from(JSON.stringify(doc)));
    expect((await send(d, 'linear'))?.error?.message).toContain(
      "'linear' is not bound to this box",
    );
    expect(called).toBe(0);
  });

  it('a box binding outranks the project one', async () => {
    const store = await library();
    let doc = applyBindingChanges(emptyBindings(), 'project', 'github.com/o/r', {
      linear: 'exclude',
    });
    doc = applyBindingChanges(doc, 'box', 'b1', { linear: 'include' });
    await store.put(MCP_BINDINGS_PATH, Buffer.from(JSON.stringify(doc)));
    expect(
      await resolveBoxMcpServer(store, 'linear', { boxId: 'b1', projectKey: 'github.com/o/r' }),
    ).toMatchObject({ ok: true });
    expect(
      await resolveBoxMcpServer(store, 'linear', { boxId: 'b2', projectKey: 'github.com/o/r' }),
    ).toEqual({ ok: false, reason: 'unbound' });
  });

  it("applies the box's create flags (--no-mcp, --skip-mcp) like mcp.servers", async () => {
    const store = await library();
    const ctx = { boxId: 'b1', projectKey: 'github.com/o/r' };
    expect(await resolveBoxMcpServer(store, 'linear', ctx)).toMatchObject({ ok: true });
    expect(await resolveBoxMcpServer(store, 'linear', ctx, { none: true })).toEqual({
      ok: false,
      reason: 'unbound',
    });
    expect(await resolveBoxMcpServer(store, 'linear', ctx, { exclude: ['linear'] })).toEqual({
      ok: false,
      reason: 'unbound',
    });
    const refused = await send(
      { ...deps(store, async () => ({})), selection: { none: true } },
      'linear',
    );
    expect(refused).toMatchObject({ error: { code: -32601 } });
  });

  it("refuses another person's own server to their box, and serves it to the owner's", async () => {
    const store = await library();
    await putMcpServer(store, {
      name: 'mine',
      url: 'https://mine.example/mcp',
      placement: 'hub',
      userId: 'alice',
    });
    const ctx = { boxId: 'b1', projectKey: 'github.com/o/r' };
    expect(await resolveBoxMcpServer(store, 'mine', { ...ctx, ownerUserId: 'bob' })).toEqual({
      ok: false,
      reason: 'unbound',
    });
    expect(
      await resolveBoxMcpServer(store, 'mine', { ...ctx, ownerUserId: 'alice' }),
    ).toMatchObject({
      ok: true,
    });
  });

  it('refuses without a library or a hub handler, and nothing for a notification', async () => {
    expect((await send(deps(null), 'linear'))?.error?.message).toContain('no MCP library');
    const store = await library();
    expect((await send(deps(store), 'linear'))?.error?.message).toContain('this relay has none');
    expect(
      await send(deps(store), 'linear', { jsonrpc: '2.0', method: 'notifications/initialized' }),
    ).toBeNull();
    const none = await runMcpRpc(null, async () => scope, 'mcp.message', {
      server: 'linear',
      message: call,
    });
    expect(parse(none.stdout).message).toMatchObject({ error: { code: -32601 } });
  });

  it("times out at the server's timeoutMs and aborts the handler", async () => {
    const store = await library();
    await putMcpServer(store, {
      name: 'slow',
      url: 'https://slow.example/mcp',
      placement: 'hub',
      timeoutMs: 1000,
    });
    let aborted = false;
    const started = Date.now();
    const out = await send(
      deps(
        store,
        (_s, _d, _m, { signal }) =>
          new Promise((resolve) => {
            signal.addEventListener('abort', () => {
              aborted = true;
              resolve(null);
            });
          }),
      ),
      'slow',
    );
    expect(out?.error).toMatchObject({ code: -32001 });
    expect(out?.error?.message).toContain('within 1 s');
    expect(aborted).toBe(true);
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it('reports a handler failure as an internal error naming the server', async () => {
    const store = await library();
    const out = await send(
      deps(store, async () => {
        throw new Error('upstream refused');
      }),
      'linear',
    );
    expect(out?.error).toEqual({ code: -32603, message: "MCP server 'linear': upstream refused" });
  });
});

describe('mcpForwardTimeoutMs', () => {
  it('defaults to 5 min and clamps to the cloud path', () => {
    expect(mcpForwardTimeoutMs({})).toBe(300_000);
    expect(mcpForwardTimeoutMs({ timeoutMs: 10 })).toBe(1000);
    expect(mcpForwardTimeoutMs({ timeoutMs: 60 * 60_000 })).toBe(14 * 60_000);
  });
});
