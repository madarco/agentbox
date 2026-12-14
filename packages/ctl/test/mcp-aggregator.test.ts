import { describe, expect, it, vi } from 'vitest';
import { McpAggregator } from '../src/mcp-servers/aggregator.js';
import type { McpConnection } from '../src/mcp-servers/connection.js';
import { fsTypeOf } from '../src/mcp-servers/launch.js';
import { relayConnection } from '../src/mcp-servers/connection.js';
import { parseSseMessages } from '../src/mcp-servers/connection.js';
import type { BoxMcpServer, McpServersSet } from '../src/mcp-servers/launch.js';

type Json = Record<string, unknown>;

/** An in-memory MCP server with a fixed tool list. */
function fakeServer(tools: string[], opts: { failInit?: boolean } = {}) {
  const onMessage: ((m: unknown) => void)[] = [];
  const onClose: ((w: string) => void)[] = [];
  const calls: Json[] = [];
  let closed = false;
  const reply = (m: unknown) => queueMicrotask(() => onMessage.forEach((cb) => cb(m)));
  const conn: McpConnection = {
    send(raw) {
      const m = raw as Json;
      if (typeof m.method !== 'string' || m.id === undefined) return;
      calls.push(m);
      if (m.method === 'initialize') {
        if (opts.failInit) reply({ jsonrpc: '2.0', id: m.id, error: { code: -1, message: 'no' } });
        else reply({ jsonrpc: '2.0', id: m.id, result: { capabilities: { tools: {} } } });
      } else if (m.method === 'tools/list') {
        reply({
          jsonrpc: '2.0',
          id: m.id,
          result: {
            tools: tools.map((name) => ({ name, description: `does ${name}`, inputSchema: {} })),
          },
        });
      } else if (m.method === 'tools/call') {
        const p = m.params as Json;
        reply({
          jsonrpc: '2.0',
          id: m.id,
          result: { content: [{ type: 'text', text: `ran ${String(p.name)}` }] },
        });
      }
    },
    onMessage: (cb) => void onMessage.push(cb),
    onClose: (cb) => void onClose.push(cb),
    close: () => {
      if (closed) return;
      closed = true;
      onClose.forEach((cb) => cb('closed'));
    },
  };
  return { conn, calls, isClosed: () => closed };
}

const server = (
  name: string,
  version = 'v1',
  placement: BoxMcpServer['placement'] = 'box',
): BoxMcpServer => ({
  name,
  placement,
  transport: 'stdio',
  version,
  command: 'node',
});

function harness(initial: McpServersSet, fakes: Record<string, ReturnType<typeof fakeServer>>) {
  let set = initial;
  const out: Json[] = [];
  const logs: string[] = [];
  const agg = new McpAggregator(
    {
      fetchSet: () => Promise.resolve(set),
      connect: (s) => Promise.resolve(fakes[s.name]!.conn),
      log: (l) => logs.push(l),
    },
    (m) => out.push(m as Json),
  );
  let id = 0;
  const ask = async (method: string, params: Json = {}) => {
    const myId = ++id;
    await agg.receive({ jsonrpc: '2.0', id: myId, method, params });
    return out.find((m) => m.id === myId)!;
  };
  return { agg, out, logs, ask, setSet: (s: McpServersSet) => (set = s) };
}

describe('McpAggregator', () => {
  it('merges tools with server prefixes and routes calls back', async () => {
    const fakes = { linear: fakeServer(['create_issue']), fake: fakeServer(['echo', 'add']) };
    const h = harness({ library: true, servers: [server('linear'), server('fake')] }, fakes);
    void h.agg.refresh();
    const init = await h.ask('initialize', { protocolVersion: '2025-06-18' });
    expect(init.result).toMatchObject({
      protocolVersion: '2025-06-18',
      capabilities: { tools: {} },
    });
    const list = (await h.ask('tools/list')).result as { tools: Json[] };
    expect(list.tools.map((t) => t.name).sort()).toEqual([
      'fake__add',
      'fake__echo',
      'linear__create_issue',
    ]);
    // The children were initialized with the agent's protocol version.
    expect(fakes.fake.calls[0]).toMatchObject({
      method: 'initialize',
      params: { protocolVersion: '2025-06-18' },
    });
    const call = await h.ask('tools/call', { name: 'fake__echo', arguments: { x: 1 } });
    expect(call.result).toEqual({ content: [{ type: 'text', text: 'ran echo' }] });
    expect(fakes.fake.calls.at(-1)).toMatchObject({
      params: { name: 'echo', arguments: { x: 1 } },
    });
    expect((await h.ask('tools/call', { name: 'nope__x' })).error).toMatchObject({ code: -32602 });
  });

  it('serves no tools for an empty set', async () => {
    const h = harness({ library: true, servers: [] }, {});
    void h.agg.refresh();
    await h.ask('initialize', {});
    expect((await h.ask('tools/list')).result).toEqual({ tools: [] });
  });

  it('leaves out a server that fails to initialize', async () => {
    const fakes = { bad: fakeServer(['x'], { failInit: true }), good: fakeServer(['y']) };
    const h = harness({ library: true, servers: [server('bad'), server('good')] }, fakes);
    void h.agg.refresh();
    await h.ask('initialize', {});
    const list = (await h.ask('tools/list')).result as { tools: Json[] };
    expect(list.tools.map((t) => t.name)).toEqual(['good__y']);
    expect(h.logs.join('\n')).toMatch(/bad failed to initialize/);
  });

  it('restarts a changed server on refresh and tells the agent', async () => {
    const fakes = { a: fakeServer(['one']), b: fakeServer(['two']) };
    const h = harness({ library: true, servers: [server('a')] }, fakes);
    void h.agg.refresh();
    await h.ask('initialize', {});
    await h.ask('tools/list');
    h.setSet({ library: true, servers: [server('b')] });
    await h.agg.refresh();
    expect(fakes.a.isClosed()).toBe(true);
    expect(h.out.some((m) => m.method === 'notifications/tools/list_changed')).toBe(true);
    const list = (await h.ask('tools/list')).result as { tools: Json[] };
    expect(list.tools.map((t) => t.name)).toEqual(['b__two']);
  });
});

describe('helpers', () => {
  it('finds the filesystem a path lives on', () => {
    const mounts = [
      'overlay / overlay rw 0 0',
      'tmpfs /dev/shm tmpfs rw 0 0',
      '/dev/sda1 /run/agentbox ext4 rw 0 0',
    ].join('\n');
    expect(fsTypeOf('/run/agentbox/mcp', mounts)).toBe('ext4');
    expect(fsTypeOf('/dev/shm/agentbox-mcp', mounts)).toBe('tmpfs');
    expect(fsTypeOf('/run/agentbox/mcp', 'tmpfs /run tmpfs rw 0 0\noverlay / overlay rw 0 0')).toBe(
      'tmpfs',
    );
  });

  it('parses SSE data events', () => {
    expect(
      parseSseMessages('event: message\ndata: {"id":1}\n\ndata: {"id":2}\n\n: ping\n\n'),
    ).toEqual([{ id: 1 }, { id: 2 }]);
  });
});

/**
 * A stand-in for the relay's `mcp.message`: `{message, server}` in, one reply
 * out. `answering` decides whether it serves library servers (Phases 2 and 3)
 * or refuses them as this release's relay does.
 */
function fakeRelay(answering: boolean) {
  const seen: { server: string; method: unknown }[] = [];
  const forwardFor = (server: string) => async (raw: unknown) => {
    const m = raw as Json;
    seen.push({ server, method: m.method });
    if (m.id === undefined) return null;
    if (!answering) {
      return {
        jsonrpc: '2.0',
        id: m.id,
        error: {
          code: -32601,
          message: `MCP server '${server}' is not reachable through the relay yet`,
        },
      };
    }
    if (m.method === 'initialize')
      return { jsonrpc: '2.0', id: m.id, result: { capabilities: { tools: {} } } };
    if (m.method === 'tools/list') {
      return { jsonrpc: '2.0', id: m.id, result: { tools: [{ name: 'search', inputSchema: {} }] } };
    }
    if (m.method === 'tools/call') {
      const p = m.params as Json;
      return {
        jsonrpc: '2.0',
        id: m.id,
        result: { content: [{ type: 'text', text: `${server}:${String(p.name)}` }] },
      };
    }
    return { jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'no' } };
  };
  return { seen, forwardFor };
}

describe('hub and pc placement through the relay', () => {
  function relayHarness(answering: boolean) {
    const relay = fakeRelay(answering);
    const local = fakeServer(['echo']);
    const out: Json[] = [];
    const logs: string[] = [];
    const agg = new McpAggregator(
      {
        fetchSet: () =>
          Promise.resolve({
            library: true,
            servers: [server('fake'), server('linear', 'v1', 'hub'), server('figma', 'v1', 'pc')],
          }),
        connect: (s) =>
          Promise.resolve(
            s.placement === 'box' ? local.conn : relayConnection(relay.forwardFor(s.name)),
          ),
        log: (l) => logs.push(l),
      },
      (m) => out.push(m as Json),
    );
    let id = 0;
    const ask = async (method: string, params: Json = {}) => {
      const myId = ++id;
      await agg.receive({ jsonrpc: '2.0', id: myId, method, params });
      return out.find((m) => m.id === myId)!;
    };
    return { agg, ask, logs, relay };
  }

  it('leaves out a server the relay refuses today, and reports it', async () => {
    const h = relayHarness(false);
    void h.agg.refresh();
    await h.ask('initialize', { protocolVersion: '2025-06-18' });
    const list = (await h.ask('tools/list')).result as { tools: Json[] };
    expect(list.tools.map((t) => t.name)).toEqual(['fake__echo']);
    expect(h.relay.seen).toEqual([
      { server: 'linear', method: 'initialize' },
      { server: 'figma', method: 'initialize' },
    ]);
    expect(h.logs.join('\n')).toMatch(
      /linear failed to initialize: .*not reachable through the relay yet/,
    );
    expect(h.logs.join('\n')).toMatch(/figma failed to initialize/);
  });

  it('merges and routes them once the relay answers, with no ctl change', async () => {
    const h = relayHarness(true);
    void h.agg.refresh();
    await h.ask('initialize', { protocolVersion: '2025-06-18' });
    const list = (await h.ask('tools/list')).result as { tools: Json[] };
    expect(list.tools.map((t) => t.name).sort()).toEqual([
      'fake__echo',
      'figma__search',
      'linear__search',
    ]);
    const call = await h.ask('tools/call', { name: 'linear__search', arguments: { q: 'x' } });
    expect(call.result).toEqual({ content: [{ type: 'text', text: 'linear:search' }] });
    // Each message names its server on the relay call.
    expect(h.relay.seen).toContainEqual({ server: 'linear', method: 'tools/call' });
    expect(h.relay.seen).toContainEqual({ server: 'linear', method: 'notifications/initialized' });
  });
});

describe('review fixes', () => {
  it('retries a failed read of the set, then serves it', async () => {
    let calls = 0;
    const fake = fakeServer(['one']);
    const out: Json[] = [];
    const agg = new McpAggregator(
      {
        fetchSet: () => {
          calls += 1;
          return calls === 1
            ? Promise.reject(new Error('relay not up'))
            : Promise.resolve({ library: true, servers: [server('a')] });
        },
        connect: () => Promise.resolve(fake.conn),
      },
      (m) => out.push(m as Json),
    );
    vi.useFakeTimers();
    try {
      await agg.refresh();
      expect(calls).toBe(1);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(calls).toBe(2);
    } finally {
      vi.useRealTimers();
    }
    await agg.receive({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
    await agg.receive({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
    expect(out.find((m) => m.id === 2)!.result).toEqual({
      tools: [{ name: 'a__one', description: '[a] does one', inputSchema: {} }],
    });
    agg.close();
  });

  it('runs a sync that arrives mid-refresh once more', async () => {
    let calls = 0;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const agg = new McpAggregator(
      {
        fetchSet: async () => {
          calls += 1;
          if (calls === 1) await gate;
          return { library: true, servers: [] };
        },
        connect: () => Promise.reject(new Error('none')),
      },
      () => undefined,
    );
    const first = agg.refresh();
    void agg.refresh();
    release();
    await first;
    expect(calls).toBe(2);
  });

  it('answers a ping from a child', async () => {
    const sent: Json[] = [];
    let deliver!: (m: unknown) => void;
    const conn: McpConnection = {
      send: (m) => void sent.push(m as Json),
      onMessage: (cb) => void (deliver = cb),
      onClose: () => undefined,
      close: () => undefined,
    };
    const { McpChild } = await import('../src/mcp-servers/aggregator.js');
    new McpChild(server('a'), conn, () => undefined);
    deliver({ jsonrpc: '2.0', id: 'p1', method: 'ping' });
    deliver({ jsonrpc: '2.0', id: 's1', method: 'sampling/createMessage', params: {} });
    expect(sent).toEqual([
      { jsonrpc: '2.0', id: 'p1', result: {} },
      { jsonrpc: '2.0', id: 's1', error: { code: -32601, message: expect.any(String) as string } },
    ]);
  });

  it('drops a child that dies, tells the agent, and starts it again', async () => {
    let started = 0;
    const fakes: ReturnType<typeof fakeServer>[] = [];
    const out: Json[] = [];
    const agg = new McpAggregator(
      {
        fetchSet: () => Promise.resolve({ library: true, servers: [server('a')] }),
        connect: () => {
          started += 1;
          const f = fakeServer(['one']);
          fakes.push(f);
          return Promise.resolve(f.conn);
        },
      },
      (m) => out.push(m as Json),
    );
    void agg.refresh();
    await agg.receive({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
    await agg.receive({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
    // The server exits on its own.
    fakes[0]!.conn.close();
    await new Promise((r) => setTimeout(r, 10));
    expect(out.some((m) => m.method === 'notifications/tools/list_changed')).toBe(true);
    await agg.receive({ jsonrpc: '2.0', id: 3, method: 'tools/list', params: {} });
    expect(started).toBe(2);
    expect((out.find((m) => m.id === 3)!.result as { tools: Json[] }).tools).toHaveLength(1);
    agg.close();
  });
});

describe('a server that fails its first start', () => {
  it('comes back on the next refresh (a sync)', async () => {
    let attempt = 0;
    const out: Json[] = [];
    const agg = new McpAggregator(
      {
        fetchSet: () => Promise.resolve({ library: true, servers: [server('flaky')] }),
        connect: () => {
          attempt += 1;
          return Promise.resolve(fakeServer(['t'], { failInit: attempt === 1 }).conn);
        },
      },
      (m) => out.push(m as Json),
    );
    void agg.refresh();
    await agg.receive({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
    await agg.receive({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
    expect(out.find((m) => m.id === 2)!.result).toEqual({ tools: [] });
    await agg.refresh();
    await agg.receive({ jsonrpc: '2.0', id: 3, method: 'tools/list', params: {} });
    expect(
      (out.find((m) => m.id === 3)!.result as { tools: Json[] }).tools.map((t) => t.name),
    ).toEqual(['flaky__t']);
    expect(out.some((m) => m.method === 'notifications/tools/list_changed')).toBe(true);
    agg.close();
  });
});

describe('resources from several servers', () => {
  function resourceServer(uris: string[]): McpConnection {
    let deliver: (m: unknown) => void = () => undefined;
    return {
      send(raw) {
        const m = raw as Json;
        if (m.id === undefined) return;
        const result =
          m.method === 'initialize'
            ? { capabilities: { resources: {} } }
            : { resources: uris.map((uri) => ({ uri, name: uri })) };
        queueMicrotask(() => deliver({ jsonrpc: '2.0', id: m.id, result }));
      },
      onMessage: (cb) => void (deliver = cb),
      onClose: () => undefined,
      close: () => undefined,
    };
  }

  it('keeps the first server to list a URI, in a stable order, and warns once', async () => {
    const conns: Record<string, McpConnection> = {
      zeta: resourceServer(['file:///shared', 'file:///z']),
      alpha: resourceServer(['file:///shared', 'file:///a']),
    };
    const out: Json[] = [];
    const logs: string[] = [];
    const agg = new McpAggregator(
      {
        fetchSet: () =>
          Promise.resolve({ library: true, servers: [server('zeta'), server('alpha')] }),
        connect: (s) => Promise.resolve(conns[s.name]!),
        log: (l) => logs.push(l),
      },
      (m) => out.push(m as Json),
    );
    void agg.refresh();
    await agg.receive({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
    for (const id of [2, 3]) {
      await agg.receive({ jsonrpc: '2.0', id, method: 'resources/list', params: {} });
    }
    const listed = (out.find((m) => m.id === 2)!.result as { resources: Json[] }).resources;
    expect(listed.map((r) => r.uri)).toEqual(['file:///shared', 'file:///a', 'file:///z']);
    expect(logs.filter((l) => l.includes('both list'))).toEqual([
      "mcp servers: zeta and alpha both list file:///shared; alpha's is used",
    ]);
    agg.close();
  });
});

describe('a server that never answers initialize (review of #693, round 2)', () => {
  /** A connection that swallows everything: the server is hung. */
  const hung = (): McpConnection => ({
    send: () => undefined,
    onMessage: () => undefined,
    onClose: () => undefined,
    close: () => undefined,
  });

  it('holds up no other server, on the first start, a retry or a sync', async () => {
    const good = fakeServer(['echo']);
    const out: Json[] = [];
    const agg = new McpAggregator(
      {
        fetchSet: () =>
          Promise.resolve({ library: true, servers: [server('good'), server('stuck')] }),
        connect: (s) => Promise.resolve(s.name === 'good' ? good.conn : hung()),
      },
      (m) => out.push(m as Json),
      50, // the first-start wait, shortened
    );
    void agg.refresh();
    await agg.receive({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
    const t0 = Date.now();
    await agg.receive({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
    expect(
      (out.find((m) => m.id === 2)!.result as { tools: Json[] }).tools.map((t) => t.name),
    ).toEqual(['good__echo']);
    // A sync while `stuck` still hangs: the healthy server answers at once.
    await agg.refresh();
    const t1 = Date.now();
    await agg.receive({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'good__echo', arguments: {} },
    });
    expect(out.find((m) => m.id === 3)!.result).toEqual({
      content: [{ type: 'text', text: 'ran echo' }],
    });
    expect(Date.now() - t1).toBeLessThan(40);
    expect(t1 - t0).toBeLessThan(1_000);
    // A call to the hung server answers an error after the first-start wait, never hangs.
    await agg.receive({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'stuck__x' },
    });
    expect(out.find((m) => m.id === 4)!.error).toMatchObject({
      message: expect.stringContaining('stuck') as string,
    });
    agg.close();
  });
});

describe('review of #693, round 3', () => {
  /** A server whose `initialize` answer waits for `release()`. */
  function gatedServer(tools: string[]) {
    const f = fakeServer(tools);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const conn: McpConnection = {
      ...f.conn,
      send(raw) {
        const m = raw as Json;
        if (m.method === 'initialize') void gate.then(() => f.conn.send(raw));
        else f.conn.send(raw);
      },
    };
    return { conn, release, isClosed: f.isClosed };
  }

  it("a late init of an old version never lands in the new version's slot", async () => {
    const v1 = gatedServer(['old']);
    const v2 = fakeServer(['new']);
    let version = 'v1';
    const out: Json[] = [];
    const agg = new McpAggregator(
      {
        fetchSet: () => Promise.resolve({ library: true, servers: [server('s', version)] }),
        connect: (s) => Promise.resolve(s.version === 'v1' ? v1.conn : v2.conn),
      },
      (m) => out.push(m as Json),
      20,
    );
    void agg.refresh();
    await agg.receive({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
    version = 'v2';
    await agg.refresh();
    await agg.receive({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
    expect(
      (out.find((m) => m.id === 2)!.result as { tools: Json[] }).tools.map((t) => t.name),
    ).toEqual(['s__new']);
    v1.release();
    await new Promise((r) => setTimeout(r, 10));
    expect(v1.isClosed()).toBe(true);
    await agg.receive({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 's__new' } });
    expect(out.find((m) => m.id === 3)!.result).toEqual({
      content: [{ type: 'text', text: 'ran new' }],
    });
    expect(v2.isClosed()).toBe(false);
    agg.close();
  });

  it('waits on an unsettled first start once, then answers without it', async () => {
    const slow = gatedServer(['x']);
    const good = fakeServer(['y']);
    const out: Json[] = [];
    const agg = new McpAggregator(
      {
        fetchSet: () =>
          Promise.resolve({ library: true, servers: [server('slow'), server('good')] }),
        connect: (s) => Promise.resolve(s.name === 'slow' ? slow.conn : good.conn),
      },
      (m) => out.push(m as Json),
      200,
    );
    void agg.refresh();
    await agg.receive({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
    const t0 = Date.now();
    await agg.receive({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
    expect(Date.now() - t0).toBeGreaterThanOrEqual(150);
    const t1 = Date.now();
    await agg.receive({ jsonrpc: '2.0', id: 3, method: 'tools/list', params: {} });
    expect(Date.now() - t1).toBeLessThan(100);
    expect(
      (out.find((m) => m.id === 3)!.result as { tools: Json[] }).tools.map((t) => t.name),
    ).toEqual(['good__y']);
    slow.release();
    agg.close();
  });

  it('closing fails in-flight requests at once', async () => {
    const hung: McpConnection = {
      send: () => undefined,
      onMessage: () => undefined,
      onClose: () => undefined,
      close: () => undefined,
    };
    const { McpChild } = await import('../src/mcp-servers/aggregator.js');
    const child = new McpChild(server('h'), hung, () => undefined);
    const call = child.request('tools/call', {});
    child.close();
    await expect(call).rejects.toThrow(/closed/);
  });
});
