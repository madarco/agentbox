import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { McpServerDef } from '@agentbox/core';
import { executeHostReachAction } from '../src/daemon.js';
import { PendingPrompts, PromptSubscribers } from '../src/prompts.js';
import type { PcMcpCall, PcMcpHost } from '../src/pc-mcp.js';
import { PcMcpError } from '../src/pc-mcp.js';
import type { HostAction } from '../src/types.js';

/** The PC side of `mcp.pc`: which folder it hands the server host, and how answers travel. */

const def: McpServerDef = {
  name: 'figma',
  transport: 'stdio',
  command: 'figma-mcp',
  placement: 'pc',
  source: { kind: 'manual' },
  version: 'v1',
};

function fakeHost(answer: (call: PcMcpCall) => unknown) {
  const calls: PcMcpCall[] = [];
  const closed: string[] = [];
  const host = {
    handle: async (call: PcMcpCall) => {
      calls.push(call);
      return answer(call);
    },
    closeBox: async (boxId: string) => {
      closed.push(boxId);
      return 1;
    },
  } as unknown as PcMcpHost;
  return { host, calls, closed };
}

const deps = (pcMcp: PcMcpHost, over: Record<string, unknown> = {}) => ({
  prompts: new PendingPrompts(),
  subscribers: new PromptSubscribers(),
  log: () => {},
  cache: { controlPlaneUrl: 'http://hub.invalid', adminToken: 't' },
  pcMcp,
  ...over,
});

function action(over: Partial<HostAction> = {}): HostAction {
  return {
    id: 'a1',
    boxId: 'box-1',
    method: 'mcp.pc',
    params: { server: 'figma', def, message: { jsonrpc: '2.0', id: 1, method: 'tools/list' } },
    createdAt: new Date().toISOString(),
    route: { repoKey: 'github.com/o/r' },
    ...over,
  };
}

describe('mcp.pc on the PC', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'mcp-pc-reach-'));
    await mkdir(join(homedir(), '.agentbox'), { recursive: true });
    await writeFile(
      join(homedir(), '.agentbox', 'state.json'),
      JSON.stringify({ version: 1, boxes: [] }),
    );
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('declines an action not routed to a machine', async () => {
    const { host } = fakeHost(() => null);
    const r = await executeHostReachAction(action({ route: undefined }), deps(host));
    expect(r).toEqual({ decline: expect.stringContaining('must name the machine') });
  });

  it('uses the routed folder only when it is a checkout of the box repo', async () => {
    const { host, calls } = fakeHost(() => ({ id: 1, result: {} }));
    const good = await executeHostReachAction(
      action({ route: { repoKey: 'github.com/o/r', folder: dir } }),
      deps(host, { repoKeyOf: async () => 'github.com/o/r' }),
    );
    expect(good).toEqual({
      exitCode: 0,
      stdout: JSON.stringify({ message: { id: 1, result: {} } }),
      stderr: '',
    });
    expect(calls[0]?.folder).toBe(dir);
    await executeHostReachAction(
      action({ route: { repoKey: 'github.com/o/r', folder: dir } }),
      deps(host, { repoKeyOf: async () => 'github.com/evil/other' }),
    );
    expect(calls[1]?.folder).toBeUndefined();
  });

  it('carries a refusal back as a JSON-RPC error', async () => {
    const { host } = fakeHost(() => {
      throw new PcMcpError(-32601, "MCP server 'figma' is not granted");
    });
    const r = await executeHostReachAction(action(), deps(host));
    expect(r).toMatchObject({ exitCode: 0 });
    expect(JSON.parse((r as { stdout: string }).stdout)).toEqual({
      error: { code: -32601, message: "MCP server 'figma' is not granted" },
    });
  });

  it('closes the box servers on mcp.pc.close', async () => {
    const { host, closed } = fakeHost(() => null);
    await executeHostReachAction(action({ method: 'mcp.pc.close', params: {} }), deps(host));
    expect(closed).toEqual(['box-1']);
  });
});

describe('mcp.pc.cancel on the PC', () => {
  it('stops a running mcp.pc action of the same box, even one asking for approval', async () => {
    let sawSignal: AbortSignal | undefined;
    const host = {
      handle: (_call: PcMcpCall, signal: AbortSignal) =>
        new Promise((_, reject) => {
          sawSignal = signal;
          signal.addEventListener('abort', () => reject(new PcMcpError(-32001, 'cancelled')));
        }),
      closeBox: async () => 0,
    } as unknown as PcMcpHost;
    const running = executeHostReachAction(action({ id: 'run-1' }), deps(host));
    // Wait for the action to reach the handler: a fixed sleep raced it on slow CI runners.
    await vi.waitFor(() => expect(sawSignal).toBeDefined());
    // Another box cannot cancel it.
    await executeHostReachAction(
      action({ id: 'c0', boxId: 'other', method: 'mcp.pc.cancel', params: { actionId: 'run-1' } }),
      deps(host),
    );
    expect(sawSignal?.aborted).toBe(false);
    await executeHostReachAction(
      action({ id: 'c1', method: 'mcp.pc.cancel', params: { actionId: 'run-1' } }),
      deps(host),
    );
    const r = (await running) as { stdout: string };
    expect(JSON.parse(r.stdout)).toEqual({ error: { code: -32001, message: 'cancelled' } });
  });

  it('a cancel that arrives first stops the action as soon as it starts', async () => {
    const { host } = fakeHost(() => ({ id: 1, result: {} }));
    let aborted = false;
    (host as unknown as { handle: unknown }).handle = async (
      _c: PcMcpCall,
      signal: AbortSignal,
    ) => {
      aborted = signal.aborted;
      return null;
    };
    await executeHostReachAction(
      action({ id: 'c2', method: 'mcp.pc.cancel', params: { actionId: 'run-2' } }),
      deps(host),
    );
    await executeHostReachAction(action({ id: 'run-2' }), deps(host));
    expect(aborted).toBe(true);
  });
});

describe('mcp.pc on the PC (review of #695, round 3)', () => {
  it('keeps an early cancel only for the same box, and drops one for an action that already ended', async () => {
    let aborted: boolean | undefined;
    const host = {
      handle: async (_c: PcMcpCall, signal: AbortSignal) => {
        aborted = signal.aborted;
        return null;
      },
      closeBox: async () => 0,
    } as unknown as PcMcpHost;
    // Another box's cancel for this id is not applied to it.
    await executeHostReachAction(
      action({ id: 'k1', boxId: 'other', method: 'mcp.pc.cancel', params: { actionId: 'r3' } }),
      deps(host),
    );
    await executeHostReachAction(action({ id: 'r3' }), deps(host));
    expect(aborted).toBe(false);
    // A cancel for an action that already ended is not kept for a later one.
    await executeHostReachAction(
      action({ id: 'k2', method: 'mcp.pc.cancel', params: { actionId: 'r3' } }),
      deps(host),
    );
    await executeHostReachAction(action({ id: 'r3' }), deps(host));
    expect(aborted).toBe(false);
    // An id longer than any the hub mints is ignored.
    await executeHostReachAction(
      action({ id: 'k3', method: 'mcp.pc.cancel', params: { actionId: 'x'.repeat(500) } }),
      deps(host),
    );
  });

  it('uses no folder when the route names no repo, whatever this PC records for the box', async () => {
    const { host, calls } = fakeHost(() => ({ id: 1, result: {} }));
    await executeHostReachAction(action({ route: { folder: tmpdir() } }), deps(host));
    expect(calls[0]?.folder).toBeUndefined();
  });
});
