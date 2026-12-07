import { describe, expect, it } from 'vitest';
import type { McpBoxScope, McpServerDef } from '@agentbox/core';
import { HostReachQueue } from '../src/host-reach.js';
import { mcpPcHandler, decodeMcpPcResult, type McpPcRouteDeps } from '../src/mcp-pc-route.js';
import { McpRouteError } from '../src/mcp-route.js';
import type { PcMcpHost } from '../src/pc-mcp.js';

const scope = { kind: 'box', boxId: 'b1' } as unknown as McpBoxScope;
const def: McpServerDef = {
  name: 'figma',
  transport: 'stdio',
  command: 'figma-mcp',
  placement: 'pc',
  source: { kind: 'manual' },
  version: 'v1',
};
const msg = { jsonrpc: '2.0', id: 1, method: 'tools/list' };
const MAC = 'mac-0000-0000-0001';
const OTHER = 'pc-0000-0000-0002';

function reg(over: Partial<McpPcRouteDeps['reg']> = {}): McpPcRouteDeps['reg'] {
  return {
    boxId: 'b1',
    name: 'smoke',
    backend: 'hetzner',
    repoKey: 'github.com/o/r',
    originMachineId: MAC,
    originMachineLabel: 'MacBook',
    originFolder: '/Users/me/r',
    ownerUserId: 'alice',
    ...over,
  };
}

const opts = () => ({ signal: new AbortController().signal });

describe('mcpPcHandler on a control box', () => {
  it('fails at once naming the PC when its relay is not connected', async () => {
    const queue = new HostReachQueue({ graceMs: 60_000 });
    const h = mcpPcHandler({
      reg: reg(),
      machineId: () => 'hub-machine',
      machineLabel: () => 'hub',
      local: null,
      hostReach: queue,
    });
    const t0 = Date.now();
    const err = await h(scope, def, msg, opts()).catch((e: unknown) => e as McpRouteError);
    expect(Date.now() - t0).toBeLessThan(1000);
    expect(err).toBeInstanceOf(McpRouteError);
    expect((err as McpRouteError).message).toContain("PC 'MacBook'");
    expect((err as McpRouteError).message).toContain('offline');
    expect(queue.size()).toBe(0);
    queue.stop();
  });

  it('routes to the origin PC only, with its checkout, and decodes the answer', async () => {
    const queue = new HostReachQueue();
    queue.identify('poller-mac', MAC);
    queue.identify('poller-other', OTHER);
    // Present, both.
    await queue.poll(1, 'poller-mac');
    await queue.poll(1, 'poller-other');
    const h = mcpPcHandler({
      reg: reg(),
      machineId: () => 'hub-machine',
      machineLabel: () => 'hub',
      local: null,
      hostReach: queue,
    });
    const pending = h(scope, def, msg, opts());
    // The other PC is never offered it.
    expect(await queue.poll(5, 'poller-other')).toEqual([]);
    const [action] = await queue.poll(1000, 'poller-mac');
    expect(action).toMatchObject({
      method: 'mcp.pc',
      boxId: 'b1',
      params: { server: 'figma', message: msg },
      route: { folder: '/Users/me/r', role: 'origin', repoKey: 'github.com/o/r' },
    });
    queue.resolve(
      action!.id,
      { exitCode: 0, stdout: JSON.stringify({ message: { id: 1, result: {} } }), stderr: '' },
      'poller-mac',
    );
    expect(await pending).toEqual({ id: 1, result: {} });
    queue.stop();
  });

  it("uses the server's pcHostId, not anything from the box", async () => {
    const queue = new HostReachQueue();
    queue.identify('poller-other', OTHER);
    await queue.poll(1, 'poller-other');
    const h = mcpPcHandler({
      reg: reg(),
      machineId: () => 'hub-machine',
      machineLabel: () => 'hub',
      local: null,
      hostReach: queue,
      deviceLabel: (id) => (id === OTHER ? 'Linux desktop' : undefined),
    });
    const pending = h(scope, { ...def, pcHostId: OTHER }, { ...msg, pcHostId: MAC }, opts());
    const [action] = await queue.poll(1000, 'poller-other');
    expect(action?.route?.role).toBe('owner');
    queue.resolve(
      action!.id,
      {
        exitCode: 0,
        stdout: JSON.stringify({ error: { code: -32601, message: 'not granted' } }),
        stderr: '',
      },
      'poller-other',
    );
    await expect(pending).rejects.toMatchObject({ code: -32601, message: 'not granted' });
    queue.stop();
  });

  it("refuses a PC that belongs to someone other than the box's owner", async () => {
    const queue = new HostReachQueue();
    const h = mcpPcHandler({
      reg: reg({ ownerUserId: 'alice' }),
      machineId: () => 'hub-machine',
      machineLabel: () => 'hub',
      local: null,
      hostReach: queue,
      deviceOwner: (id) => (id === OTHER ? 'bob' : 'alice'),
    });
    await expect(h(scope, { ...def, pcHostId: OTHER }, msg, opts())).rejects.toThrow(
      /not a computer of this box.s owner/,
    );
    queue.stop();
  });
});

describe('mcpPcHandler ownership on a hub with users', () => {
  const queue = () => new HostReachQueue();
  it('refuses an ownerless box any PC, its claimed origin included', async () => {
    const q = queue();
    const h = mcpPcHandler({
      reg: reg({ ownerUserId: undefined }),
      machineId: () => 'hub-machine',
      machineLabel: () => 'hub',
      local: null,
      hostReach: q,
      deviceOwner: () => 'bob',
    });
    await expect(h(scope, { ...def, pcHostId: OTHER }, msg, opts())).rejects.toThrow(
      /this box has no owner/,
    );
    await expect(h(scope, def, msg, opts())).rejects.toThrow(/this box has no owner/);
    q.stop();
  });

  it('refuses a computer of nobody unless it is the origin', async () => {
    const q = queue();
    const h = mcpPcHandler({
      reg: reg({ ownerUserId: 'alice' }),
      machineId: () => 'hub-machine',
      machineLabel: () => 'hub',
      local: null,
      hostReach: q,
      deviceOwner: () => null,
    });
    await expect(h(scope, { ...def, pcHostId: OTHER }, msg, opts())).rejects.toThrow(
      /not a computer of this box's owner/,
    );
    // The origin itself passes the ownership check (and then fails as offline).
    await expect(h(scope, def, msg, opts())).rejects.toThrow(/offline/);
    q.stop();
  });
});

describe('mcpPcHandler on a local hub', () => {
  const local = {
    handle: async (call: { folder?: string }) => ({ ran: true, folder: call.folder }),
  } as unknown as PcMcpHost;

  it('runs it here, in the box checkout', async () => {
    const h = mcpPcHandler({
      reg: reg(),
      machineId: () => MAC,
      machineLabel: () => 'MacBook',
      local,
      localFolder: async () => '/Users/me/r',
      hostReach: null,
    });
    expect(await h(scope, def, msg, opts())).toEqual({ ran: true, folder: '/Users/me/r' });
  });

  it('refuses a server pinned to another machine', async () => {
    const h = mcpPcHandler({
      reg: reg(),
      machineId: () => MAC,
      machineLabel: () => 'MacBook',
      local,
      hostReach: null,
    });
    await expect(h(scope, { ...def, pcHostId: OTHER }, msg, opts())).rejects.toThrow(
      /cannot reach: a local hub runs pc servers only on its own machine/,
    );
  });
});

describe('decodeMcpPcResult', () => {
  it('reports a failed action with the PC named', () => {
    expect(() =>
      decodeMcpPcResult('figma', "'MacBook'", { exitCode: 1, stdout: '', stderr: 'boom' }),
    ).toThrow(/failed on PC 'MacBook': boom/);
  });
});

describe('mcpPcHandler on a control box (review of #695)', () => {
  it("refuses the control box's own machine as the PC", async () => {
    const q = new HostReachQueue();
    const h = mcpPcHandler({
      reg: reg(),
      machineId: () => 'hub-machine',
      machineLabel: () => 'hub',
      local: null,
      hostReach: q,
    });
    await expect(h(scope, { ...def, pcHostId: 'hub-machine' }, msg, opts())).rejects.toThrow(
      /hub's own machine, which runs no pc servers/,
    );
    q.stop();
  });

  it('withdraws the parked call when the router gives up, and replays the audit the PC sends', async () => {
    const q = new HostReachQueue();
    q.identify('poller-mac', MAC);
    await q.poll(1, 'poller-mac');
    const audits: unknown[] = [];
    const h = mcpPcHandler({
      reg: reg(),
      machineId: () => 'hub-machine',
      machineLabel: () => 'hub',
      local: null,
      hostReach: q,
      audit: (_s, rec) => audits.push(rec),
    });
    const ctrl = new AbortController();
    const call = { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'x' } };
    const pending = h(scope, def, call, { signal: ctrl.signal });
    ctrl.abort();
    await expect(pending).resolves.toBeNull();
    expect(q.size()).toBe(0);

    const second = h(scope, def, call, opts());
    const [action] = await q.poll(1000, 'poller-mac');
    const audit = {
      server: 'figma',
      tool: 'x',
      decision: 'allowed',
      why: 'read-only',
      durationMs: 4,
    };
    q.resolve(
      action!.id,
      {
        exitCode: 0,
        stdout: JSON.stringify({ message: { id: 3, result: {} }, audit }),
        stderr: '',
      },
      'poller-mac',
    );
    expect(await second).toEqual({ id: 3, result: {} });
    expect(audits).toEqual([audit]);
    q.stop();
  });
});

describe('mcpPcHandler on a control box (review of #695, round 2)', () => {
  it('refuses when the hub has no machine id (it cannot tell itself from the PC)', async () => {
    const q = new HostReachQueue();
    const h = mcpPcHandler({
      reg: reg(),
      machineId: () => undefined,
      machineLabel: () => undefined,
      local: null,
      hostReach: q,
    });
    await expect(h(scope, def, msg, opts())).rejects.toThrow(/this hub has no machine id/);
    q.stop();
  });

  it('tells the PC to stop a call it took when the router gives up', async () => {
    const q = new HostReachQueue();
    q.identify('poller-mac', MAC);
    await q.poll(1, 'poller-mac');
    const h = mcpPcHandler({
      reg: reg(),
      machineId: () => 'hub-machine',
      machineLabel: () => 'hub',
      local: null,
      hostReach: q,
    });
    const ctrl = new AbortController();
    const pending = h(
      scope,
      def,
      { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'x' } },
      {
        signal: ctrl.signal,
      },
    );
    const [taken] = await q.poll(1000, 'poller-mac');
    ctrl.abort();
    await pending;
    const [cancel] = await q.poll(1000, 'poller-mac');
    expect(cancel).toMatchObject({ method: 'mcp.pc.cancel', params: { actionId: taken!.id } });
    q.stop();
  });
});
