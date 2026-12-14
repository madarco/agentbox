import { describe, expect, it, vi } from 'vitest';

const calls: { method: string; params: unknown }[] = [];
vi.mock('../src/relay-rpc.js', () => ({
  postRpcAwait: (method: string, params: unknown) => {
    calls.push({ method, params });
    return Promise.resolve({
      exitCode: 0,
      stdout: JSON.stringify({ message: { id: 1, result: {} } }),
      stderr: '',
    });
  },
}));

const { relayMcpForward, relayMcpForwardFor } = await import('../src/mcp-bridge.js');

describe('relay MCP forwarding', () => {
  it('names the library server on mcp.message, and only for one', async () => {
    await relayMcpForwardFor('linear')({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
    await relayMcpForward({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
    expect(calls).toEqual([
      {
        method: 'mcp.message',
        params: { message: { jsonrpc: '2.0', id: 1, method: 'tools/list' }, server: 'linear' },
      },
      {
        method: 'mcp.message',
        params: { message: { jsonrpc: '2.0', id: 1, method: 'tools/list' } },
      },
    ]);
  });
});

describe('the wait for a hub / pc server (#691)', () => {
  it("is the server's own limit plus the margin", async () => {
    const { relayWaitMs } = await import('../src/commands/mcp.js');
    const { MCP_FORWARD_MARGIN_MS, mcpForwardTimeoutMs } = await import('@agentbox/core');
    expect(relayWaitMs({})).toBe(mcpForwardTimeoutMs({}) + MCP_FORWARD_MARGIN_MS);
    expect(relayWaitMs({ timeoutMs: 14 * 60_000 })).toBe(14 * 60_000 + MCP_FORWARD_MARGIN_MS);
  });
});

describe('client ids on a relay connection (review of #695)', () => {
  it('sends the client on mcp.message for a library server', async () => {
    calls.length = 0;
    await relayMcpForwardFor('figma', { client: 'c-1' })({ jsonrpc: '2.0', id: 1, method: 'ping' });
    expect(calls[0]?.params).toEqual({
      message: { jsonrpc: '2.0', id: 1, method: 'ping' },
      server: 'figma',
      client: 'c-1',
    });
  });

  it('gives each connection one id of its own, the same for all its messages', async () => {
    const { relayConnection } = await import('../src/mcp-servers/connection.js');
    const seen: string[] = [];
    const forward = (_m: unknown, client: string): Promise<unknown> => {
      seen.push(client);
      return Promise.resolve(null);
    };
    const a = relayConnection(forward);
    const b = relayConnection(forward);
    a.send({ jsonrpc: '2.0', id: 1, method: 'ping' });
    a.send({ jsonrpc: '2.0', id: 2, method: 'ping' });
    b.send({ jsonrpc: '2.0', id: 1, method: 'ping' });
    await new Promise((r) => setTimeout(r, 0));
    expect(seen[0]).toBe(seen[1]);
    expect(seen[2]).not.toBe(seen[0]);
    expect(seen[0]).toMatch(/^[A-Za-z0-9_-]{1,64}$/);
  });
});
