import { describe, expect, it } from 'vitest';
import type { McpBoxScope } from '@agentbox/core';
import { executeCloudAction } from '../src/host-actions.js';
import { runMcpRpc } from '../src/mcp-rpc.js';
import { PendingPrompts, PromptSubscribers } from '../src/prompts.js';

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

describe('runMcpRpc', () => {
  it("hands the message and the box's scope to the hub", async () => {
    const seen: unknown[] = [];
    const r = await runMcpRpc(
      async (s, m) => {
        seen.push([s.boxId, s.repoKey, m]);
        return { jsonrpc: '2.0', id: 1, result: {} };
      },
      async () => scope,
      'mcp.message',
      { message: { jsonrpc: '2.0', id: 1, method: 'ping' } },
    );
    expect(r.exitCode).toBe(0);
    expect(parse(r.stdout).message).toEqual({ jsonrpc: '2.0', id: 1, result: {} });
    expect(seen).toEqual([['b1', 'github.com/o/r', { jsonrpc: '2.0', id: 1, method: 'ping' }]]);
  });

  it('answers a JSON-RPC error without a hub, and nothing for a notification', async () => {
    const req = await runMcpRpc(null, async () => scope, 'mcp.message', {
      message: { jsonrpc: '2.0', id: 7, method: 'initialize' },
    });
    expect(parse(req.stdout).message).toMatchObject({ id: 7, error: { code: -32601 } });
    const note = await runMcpRpc(null, async () => scope, 'mcp.message', {
      message: { jsonrpc: '2.0', method: 'notifications/initialized' },
    });
    expect(parse(note.stdout).message).toBeNull();
  });

  it('routes the agentbox server as before and refuses a library server it cannot reach', async () => {
    const handler = async () => ({ jsonrpc: '2.0', id: 3, result: {} });
    const own = await runMcpRpc(handler, async () => scope, 'mcp.message', {
      server: 'agentbox',
      message: { jsonrpc: '2.0', id: 3, method: 'ping' },
    });
    expect(parse(own.stdout).message).toEqual({ jsonrpc: '2.0', id: 3, result: {} });
    let called = false;
    const other = await runMcpRpc(
      async () => {
        called = true;
        return null;
      },
      async () => scope,
      'mcp.message',
      { server: 'linear', message: { jsonrpc: '2.0', id: 4, method: 'tools/list' } },
    );
    expect(called).toBe(false);
    expect(parse(other.stdout).message).toMatchObject({
      id: 4,
      error: { code: -32601, message: expect.stringContaining("'linear'") as string },
    });
  });

  it('turns a handler failure into an internal error and refuses other methods', async () => {
    const r = await runMcpRpc(
      async () => {
        throw new Error('db closed');
      },
      async () => scope,
      'mcp.message',
      { message: { jsonrpc: '2.0', id: 'x', method: 'tools/list' } },
    );
    expect(parse(r.stdout).message).toEqual({
      jsonrpc: '2.0',
      id: 'x',
      error: { code: -32603, message: 'db closed' },
    });
    expect((await runMcpRpc(null, async () => scope, 'mcp.other', {})).exitCode).toBe(64);
  });
});

describe('cloud executor', () => {
  it('routes a parked mcp.* action to the bound handler', async () => {
    const action = {
      id: 'a1',
      boxId: 'b1',
      method: 'mcp.message',
      params: { message: { jsonrpc: '2.0', id: 1, method: 'ping' } },
      createdAt: new Date().toISOString(),
    };
    const base = {
      backendName: 'fake',
      boxId: 'b1',
      boxName: 'smoke',
      prompts: new PendingPrompts(),
      subscribers: new PromptSubscribers(),
      log: () => {},
    };
    const r = await executeCloudAction(action, {
      ...base,
      mcp: (method, params) =>
        runMcpRpc(
          async (_s, m) => ({ echo: m }),
          async () => scope,
          method,
          params,
        ),
    });
    expect(parse(r.stdout).message).toEqual({ echo: action.params.message });
    expect((await executeCloudAction(action, base)).exitCode).toBe(64);
  });
});

describe('box MCP identity', () => {
  it('comes only from the registration, never from a live git read', async () => {
    const { MemoryRelay } = await import('../src/history/memory-relay.js');
    let gitReads = 0;
    const relay = new MemoryRelay({
      log: () => {},
      gitOrigin: async () => {
        gitReads++;
        return 'https://github.com/someone/else';
      },
      projectRoot: async () => '/proj',
    });
    const reg = { boxId: 'b1', name: 'smoke', token: 't' } as never;
    expect(
      relay.boxIdentity({ ...(reg as object), repoKey: 'github.com/o/r' } as never).repoKey,
    ).toBe('github.com/o/r');
    expect(
      relay.boxIdentity({ ...(reg as object), originUrl: 'git@github.com:O/R.git' } as never)
        .repoKey,
    ).toBe('github.com/o/r');
    expect(relay.boxIdentity(reg).repoKey).toBeNull();
    expect(gitReads).toBe(0);
  });
});

describe('askMcpApproval', () => {
  it('lets autoApproveSafeHostActions answer only a safe (read-only) ask, with a trail', async () => {
    const { askMcpApproval } = await import('../src/mcp-rpc.js');
    const prompts = new PendingPrompts();
    const audited: string[] = [];
    prompts.setAutoApprovePolicy({
      shouldAutoApprove: () => false,
      audit: (_b, p, reason) => audited.push(`${p.context?.command ?? ''} ${reason ?? ''}`),
    });
    const subs = new PromptSubscribers();
    const req = { message: 'call', command: 'mcp mock.get', safe: true };
    expect(await askMcpApproval(prompts, subs, 'b1', req, { autoApproveSafe: true })).toBe(true);
    expect(audited).toEqual(['mcp mock.get read-only MCP tool']);
    // Not safe: it waits for a person even with the flag.
    const pending = askMcpApproval(
      prompts,
      subs,
      'b1',
      { ...req, safe: false },
      { autoApproveSafe: true },
    );
    await new Promise((r) => setTimeout(r, 5));
    expect(prompts.size()).toBe(1);
    prompts.resolve(prompts.all()[0]!.id, 'n');
    expect(await pending).toBe(false);
  });

  it('withdraws the ask as a no when the caller aborts', async () => {
    const { askMcpApproval } = await import('../src/mcp-rpc.js');
    const prompts = new PendingPrompts();
    const subs = new PromptSubscribers();
    const ctrl = new AbortController();
    const asked = askMcpApproval(prompts, subs, 'b1', {
      message: 'call',
      command: 'mcp mock.rm',
      signal: ctrl.signal,
    });
    await new Promise((r) => setTimeout(r, 5));
    expect(prompts.size()).toBe(1);
    ctrl.abort();
    expect(await asked).toBe(false);
    expect(prompts.size()).toBe(0);
  });
});
