// The box side of the MCP library (Phase 5): drift between the set a box was
// served and the set its bindings give it now, the box detail rows, the
// organization filter on `mcp-status.boxes`, and the sync outcome.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  applyBindingChanges,
  bindingsPath,
  emptyBindings,
  putMcpServer,
  type McpServerDef,
} from '@agentbox/core';
import { FsCustodyStore, type BoxRegistration } from '@agentbox/relay';
import { behindNames, parseServedRecord, type ServedRecord } from '../app/(mcp)/lib/box-mcp';
import { createBoxMcpBackend, type BoxMcpBackendDeps } from '../app/(mcp)/lib/box-mcp-backend';

const def = (name: string, placement: McpServerDef['placement'], version: string): McpServerDef =>
  ({ name, placement, version, transport: 'stdio', command: 'npx' }) as McpServerDef;

const rec = (servers: Record<string, [string, McpServerDef['placement']]>): ServedRecord => ({
  at: 'x',
  servers: new Map(
    Object.entries(servers).map(([n, [version, placement]]) => [n, { version, placement }]),
  ),
});

describe('behindNames', () => {
  const library = new Map(
    [def('a', 'box', 'v2'), def('h', 'hub', 'v9'), def('p', 'pc', 'v1')].map((d) => [d.name, d]),
  );

  it('a box server at another version, a lost or gained server, a moved placement', () => {
    const held = rec({ a: ['v1', 'box'], h: ['v1', 'hub'], gone: ['v1', 'box'], p: ['v1', 'box'] });
    const wanted = [
      def('a', 'box', 'v2'),
      def('h', 'hub', 'v9'),
      def('p', 'pc', 'v1'),
      def('n', 'hub', 'v1'),
    ];
    // h is reached by name, so a new version (a rotated key) changes nothing in the box.
    expect(behindNames(held, wanted, library)).toEqual(['a', 'gone', 'n', 'p']);
  });

  it('a server turned off for the box is behind until it syncs', () => {
    expect(behindNames(rec({ a: ['v2', 'box'] }), [], library)).toEqual(['a']);
    expect(behindNames(rec({}), [], library)).toEqual([]);
  });

  it('falls back to the library when the set cannot be resolved', () => {
    expect(
      behindNames(rec({ a: ['v1', 'box'], h: ['v1', 'hub'], x: ['v1', 'box'] }), null, library),
    ).toEqual(['a', 'x']);
  });

  it('without the set, a server off in the library is behind (the next sync removes it)', () => {
    const off = new Map(library);
    off.set('a', { ...def('a', 'box', 'v2'), enabled: false });
    expect(behindNames(rec({ a: ['v2', 'box'] }), null, off)).toEqual(['a']);
  });

  it('parses the relay record and drops junk', () => {
    expect(parseServedRecord('nope')).toBeNull();
    const r = parseServedRecord(
      JSON.stringify({ at: 't', servers: { a: { version: 'v', placement: 'hub' }, b: 3 } }),
    );
    expect([...r!.servers]).toEqual([['a', { version: 'v', placement: 'hub' }]]);
  });
});

describe('createBoxMcpBackend', () => {
  let root: string;
  let store: FsCustodyStore;
  let regs: Record<string, Partial<BoxRegistration>>;
  let deps: BoxMcpBackendDeps;
  let execs: string[][];

  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), 'hub-box-mcp-'));
    store = new FsCustodyStore({ root });
    await putMcpServer(store, { name: 'linear', command: 'npx', args: ['-y', 'linear-mcp'] });
    await putMcpServer(store, {
      name: 'notion',
      transport: 'http',
      url: 'https://mcp.notion.example/mcp',
      placement: 'hub',
    });
    await putMcpServer(store, { name: 'mine', command: 'npx', args: ['x'], userId: 'u-other' });
    regs = {
      b1: { boxId: 'b1', name: 'one', ownerUserId: 'u1' },
      b2: { boxId: 'b2', name: 'two', ownerUserId: 'u1' },
    };
    execs = [];
    deps = {
      store: () => store,
      registration: async (id) => regs[id] as BoxRegistration | undefined,
      boxIds: async () => ['b1', 'b2'],
      probeState: async (id) => (id === 'b1' ? 'running' : 'paused'),
      exec: async (_id, argv) => {
        execs.push(argv);
        return {
          exitCode: 0,
          stdout: `${JSON.stringify({ library: true, servers: [{ name: 'notion', placement: 'hub' }], registered: 1, signalled: 2 })}\n`,
          stderr: '',
        };
      },
      lastCalls: (id) =>
        id === 'b1'
          ? new Map([
              [
                'notion',
                {
                  at: '2026-12-07T10:00:00Z',
                  tool: 'search',
                  decision: 'allowed' as const,
                  durationMs: 40,
                },
              ],
            ])
          : new Map(),
      log: () => undefined,
    };
    const { listMcpServers } = await import('@agentbox/core');
    const versions = Object.fromEntries(
      (await listMcpServers(store)).servers.map((r) => [r.def.name, r.def.version]),
    );
    for (const id of ['b1', 'b2']) {
      await store.put(
        `boxes/${id}/mcp.json`,
        Buffer.from(
          JSON.stringify({
            at: '2026-12-07T09:00:00Z',
            servers: {
              linear: { version: versions.linear, placement: 'box' },
              notion: { version: versions.notion, placement: 'hub' },
            },
          }),
        ),
      );
    }
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  const offForBox = async (boxId: string, name: string) => {
    const doc = applyBindingChanges(emptyBindings(), 'box', boxId, { [name]: 'exclude' });
    await store.put(bindingsPath('mcp'), Buffer.from(JSON.stringify(doc)));
  };

  it('a box level with the library is behind on nothing', async () => {
    const b = createBoxMcpBackend(deps);
    const status = await b.boxMcpStatus('b1');
    expect(status.servers.map((s) => [s.name, s.held, s.wanted, s.behind])).toEqual([
      ['linear', true, true, false],
      ['notion', true, true, false],
    ]);
    expect(await b.mcpBoxesBehind(['b1', 'b2'])).toEqual([]);
  });

  it('a server turned off for one box shows that box behind, and only it', async () => {
    await offForBox('b1', 'linear');
    const b = createBoxMcpBackend(deps);
    const status = await b.boxMcpStatus('b1');
    const linear = status.servers.find((s) => s.name === 'linear')!;
    expect(linear).toMatchObject({ held: true, wanted: false, behind: true, binding: 'exclude' });
    expect((await b.boxMcpServers()).get('b1')).toEqual([
      { name: 'linear', placement: 'box', behind: true },
      { name: 'notion', placement: 'hub' },
    ]);
    expect((await b.boxMcpServers()).get('b2')).toEqual([
      { name: 'linear', placement: 'box' },
      { name: 'notion', placement: 'hub' },
    ]);
  });

  it('carries the last call and no definition field; hides another person’s own server', async () => {
    const status = await createBoxMcpBackend(deps).boxMcpStatus('b1');
    expect(status.servers.map((s) => s.name)).toEqual(['linear', 'notion']);
    const notion = status.servers.find((s) => s.name === 'notion')!;
    expect(notion.lastCall).toEqual({
      at: '2026-12-07T10:00:00Z',
      tool: 'search',
      decision: 'allowed',
      durationMs: 40,
    });
    expect(JSON.stringify(status)).not.toMatch(/notion\.example|npx|linear-mcp/);
  });

  it('mcp-status covers only the boxes it is given (the running ones of the caller)', async () => {
    await offForBox('b1', 'linear');
    await offForBox('b2', 'linear');
    const doc = applyBindingChanges(
      applyBindingChanges(emptyBindings(), 'box', 'b1', { linear: 'exclude' }),
      'box',
      'b2',
      { linear: 'exclude' },
    );
    await store.put(bindingsPath('mcp'), Buffer.from(JSON.stringify(doc)));
    const b = createBoxMcpBackend(deps);
    expect(await b.mcpBoxesBehind(['b1'])).toEqual([{ boxId: 'b1', behind: ['linear'] }]);
  });

  it('a box that never pulled is behind on what it would get, not level', async () => {
    regs.b3 = { boxId: 'b3', name: 'three', ownerUserId: 'u1' };
    const b = createBoxMcpBackend(deps);
    expect(await b.mcpBoxesBehind(['b3'])).toEqual([{ boxId: 'b3', behind: ['linear', 'notion'] }]);
    const status = await b.boxMcpStatus('b3');
    expect(status.servers.map((s) => [s.name, s.held, s.wanted, s.behind])).toEqual([
      ['linear', false, true, true],
      ['notion', false, true, true],
    ]);
    // Unresolvable here and never pulled: nothing to say.
    expect(await b.mcpBoxesBehind(['nobody'])).toEqual([]);
  });

  it('refuses a second sync of a box while its exec still runs', async () => {
    let finish: (r: { exitCode: number; stdout: string; stderr: string }) => void = () => {};
    const b = createBoxMcpBackend({
      ...deps,
      timeoutMs: 20,
      exec: () => new Promise((resolve) => (finish = resolve)),
    });
    expect(await b.syncMcpBox('b1')).toMatchObject({ status: 'failed', detail: 'timed out' });
    expect(await b.syncMcpBox('b1')).toMatchObject({
      status: 'failed',
      detail: 'a sync of this box is still running',
    });
    finish({ exitCode: 0, stdout: '', stderr: '' });
    await new Promise((r) => setTimeout(r, 0));
    expect(await b.syncMcpBox('b1')).toMatchObject({ status: 'failed', detail: 'timed out' });
  });

  it('strips control characters from what the box printed', async () => {
    const b = createBoxMcpBackend({
      ...deps,
      exec: async () => ({ exitCode: 1, stdout: '', stderr: 'bad\u001b[2Jthing\u0007\n' }),
    });
    expect((await b.syncMcpBox('b1')).detail).toBe('bad [2Jthing ');
  });

  it('syncs a running box over exec and never wakes a stopped one', async () => {
    const b = createBoxMcpBackend(deps);
    expect(await b.syncMcpBox('b1')).toEqual({
      boxId: 'b1',
      status: 'synced',
      detail: '1 server(s): notion; 2 running agent session(s) refreshed',
    });
    expect(execs).toEqual([['agentbox-ctl', 'mcp', 'sync', '--json']]);
    expect(await b.syncMcpBox('b2')).toMatchObject({ status: 'not-running' });
    expect(execs).toHaveLength(1);
  });

  it('reports an old ctl without `mcp sync` as a failed sync', async () => {
    const b = createBoxMcpBackend({
      ...deps,
      exec: async () => ({ exitCode: 1, stdout: '', stderr: "error: unknown command 'sync'\n" }),
    });
    expect(await b.syncMcpBox('b1')).toEqual({
      boxId: 'b1',
      status: 'failed',
      detail: "error: unknown command 'sync'",
    });
  });
});
