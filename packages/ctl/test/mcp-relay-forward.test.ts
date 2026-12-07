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
