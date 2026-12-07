import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  MCP_BINDINGS_PATH,
  applyBindingChanges,
  emptyBindings,
  markMcpSeeded,
  putMcpServer,
} from '@agentbox/core';
import { FsCustodyStore } from '../src/custody/fs-store.js';
import {
  boxMcpRecordPath,
  parseMcpSelection,
  runMcpLibraryRpc,
  type McpEnvResult,
  type McpServersResult,
} from '../src/mcp-servers-rpc.js';

let root: string;
let custody: FsCustodyStore;
const KEY = 'sk_live_TOPSECRET_9';

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'relay-mcp-'));
  custody = new FsCustodyStore({ root });
  await markMcpSeeded(custody);
  await putMcpServer(
    custody,
    {
      name: 'fake',
      command: 'node',
      args: ['/opt/fake.js'],
      env: { API_KEY: { secret: 'API_KEY' }, MODE: { literal: 'test' } },
    },
    { secrets: { API_KEY: KEY } },
  );
  await putMcpServer(custody, {
    name: 'notion',
    url: 'https://mcp.notion.com/mcp',
    headers: { Authorization: { secret: 'Authorization' } },
    placement: 'hub',
  });
  await putMcpServer(custody, { name: 'off', command: 'npx', enabled: false });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const servers = async (sel?: Parameters<typeof runMcpLibraryRpc>[1], boxId = 'b1') => {
  const r = await runMcpLibraryRpc(custody, sel, 'mcp.servers', {}, { boxId });
  expect(r.exitCode).toBe(0);
  return JSON.parse(r.stdout) as McpServersResult;
};

describe('mcp.servers', () => {
  it('serves the enabled set with secret keys only, and records it', async () => {
    const set = await servers();
    expect(set.library).toBe(true);
    expect(set.servers.map((s) => s.name)).toEqual(['fake', 'notion']);
    expect(set.servers[0]).toMatchObject({
      placement: 'box',
      command: 'node',
      env: { API_KEY: { secret: 'API_KEY' }, MODE: { literal: 'test' } },
    });
    expect(JSON.stringify(set)).not.toContain(KEY);
    const rec = await custody.get(boxMcpRecordPath('b1'));
    expect(JSON.parse(rec!.data.toString('utf8'))).toMatchObject({
      servers: { fake: { placement: 'box' }, notion: { placement: 'hub' } },
    });
  });

  it('applies create flags and box bindings', async () => {
    expect((await servers({ none: true })).servers).toEqual([]);
    expect((await servers({ include: ['notion'] })).servers.map((s) => s.name)).toEqual(['notion']);
    const doc = applyBindingChanges(emptyBindings(), 'box', 'b2', { fake: 'exclude' });
    await custody.put(MCP_BINDINGS_PATH, Buffer.from(JSON.stringify(doc)));
    expect((await servers(undefined, 'b2')).servers.map((s) => s.name)).toEqual(['notion']);
    expect((await servers(undefined, 'b1')).servers.map((s) => s.name)).toEqual(['fake', 'notion']);
  });

  it("carries a hub server's timeoutMs to the box", async () => {
    await putMcpServer(custody, {
      name: 'slow',
      url: 'https://slow.example/mcp',
      placement: 'hub',
      timeoutMs: 600_000,
    });
    const set = await servers();
    expect(set.servers.find((s) => s.name === 'slow')).toEqual({
      name: 'slow',
      placement: 'hub',
      transport: 'http',
      version: expect.any(String) as string,
      timeoutMs: 600_000,
    });
    // Nothing about a hub server but what forwarding it by name needs.
    expect(set.servers.find((s) => s.name === 'notion')).not.toHaveProperty('headers');
    expect(set.servers.find((s) => s.name === 'notion')).not.toHaveProperty('url');
    expect(set.servers.find((s) => s.name === 'fake')!.timeoutMs).toBeUndefined();
  });

  it('gives a project request server only to boxes of the project it is bound to', async () => {
    const repo = 'github.com/acme/app';
    await putMcpServer(custody, {
      name: 'docs',
      command: 'npx',
      source: { kind: 'project', repoKey: repo },
    });
    const of = async (projectKey?: string) => {
      const r = await runMcpLibraryRpc(
        custody,
        undefined,
        'mcp.servers',
        {},
        {
          boxId: 'b3',
          ...(projectKey ? { projectKey } : {}),
        },
      );
      return (JSON.parse(r.stdout) as McpServersResult).servers.map((s) => s.name);
    };
    expect(await of(repo)).toEqual(['fake', 'notion']);
    const doc = applyBindingChanges(emptyBindings(), 'project', repo, { docs: 'include' });
    await custody.put(MCP_BINDINGS_PATH, Buffer.from(JSON.stringify(doc)));
    expect(await of(repo)).toEqual(['docs', 'fake', 'notion']);
    expect(await of('github.com/other/repo')).toEqual(['fake', 'notion']);
  });

  it('answers an empty set without a library', async () => {
    const r = await runMcpLibraryRpc(null, undefined, 'mcp.servers', {});
    expect(JSON.parse(r.stdout)).toEqual({ library: false, servers: [] });
  });
});

describe('mcp.env', () => {
  const env = (name: unknown, sel?: Parameters<typeof runMcpLibraryRpc>[1]) =>
    runMcpLibraryRpc(custody, sel, 'mcp.env', { name }, { boxId: 'b1' });

  it('resolves one bound box-placement server', async () => {
    const r = await env('fake');
    expect(r.exitCode).toBe(0);
    expect(JSON.parse(r.stdout) as McpEnvResult).toMatchObject({
      name: 'fake',
      env: { API_KEY: KEY, MODE: 'test' },
      missing: [],
    });
  });

  it('refuses servers the box is not bound to, hub placement and bad names', async () => {
    expect((await env('fake', { exclude: ['fake'] })).stderr).toMatch(/not one of this box/);
    expect((await env('notion')).stderr).toMatch(/never enter a box/);
    expect((await env('off')).exitCode).toBe(1);
    expect((await env('../x')).stderr).toMatch(/bad name/);
  });
});

describe('parseMcpSelection', () => {
  it('keeps valid names only', () => {
    expect(parseMcpSelection({ include: ['linear_prod', 'Linear', '../x'], none: true })).toEqual({
      include: ['linear_prod'],
      none: true,
    });
    expect(parseMcpSelection({})).toBeUndefined();
  });
});
