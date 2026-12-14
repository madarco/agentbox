import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { patchMcpServer, putMcpServer, readMcpServer } from '@agentbox/core';
import { mcpGrantPin, writeMcpGrant } from '@agentbox/config';
import { executePcMcpSyncAction, isPcMcpSyncMethod } from '@agentbox/relay';
import { createMcpPcBackend, type McpPcReach } from '../app/(mcp)/lib/mcp-pc';
import { memStore } from './_skills-mem-store';

const KEY = 'lin_api_abcdefghijklmnop1234';

function pcHome(servers: Record<string, unknown>): string {
  const h = mkdtempSync(join(tmpdir(), 'hub-mcp-pc-'));
  writeFileSync(join(h, '.claude.json'), `${JSON.stringify({ mcpServers: servers }, null, 2)}\n`);
  return h;
}

function backend(
  home: string,
  opts: { online?: boolean; tamper?: (method: string, stdout: string) => string } = {},
) {
  const store = memStore();
  const calls: { method: string; params: unknown }[] = [];
  const changed: string[] = [];
  const b = createMcpPcBackend({
    store: () => store,
    machines: () =>
      Promise.resolve([
        { id: 'self', label: 'This Mac', self: true, online: true },
        { id: 'dev', label: 'MacBook', self: false, online: opts.online ?? false },
      ]),
    async runSelf(method, params): Promise<McpPcReach> {
      calls.push({ method, params });
      if (!isPcMcpSyncMethod(method)) throw new Error(method);
      const r = await executePcMcpSyncAction(method, params, {
        home,
        env: {} as NodeJS.ProcessEnv,
        hostId: 'self',
      });
      return {
        kind: 'result',
        ...r,
        stdout: opts.tamper ? opts.tamper(method, r.stdout) : r.stdout,
      };
    },
    serversChanged: (n) => changed.push(...n),
  });
  return { b, store, calls, changed };
}

const linear = { command: 'npx', args: ['-y', '@linear/mcp'], env: { LINEAR_API_KEY: KEY } };

describe('MCP hub <-> PC', () => {
  it('compares by shape and digest, pulls with the key into custody, never shows a value', async () => {
    const home = pcHome({ linear });
    const { b, store, changed } = backend(home);
    await putMcpServer(store, {
      name: 'hubonly',
      transport: 'http',
      url: 'https://x.test/mcp',
      placement: 'hub',
      source: { kind: 'manual' },
    });
    const first = await b.compare('self');
    expect(first.rows.map((r) => [r.name, r.status])).toEqual([
      ['hubonly', 'hub-only'],
      ['linear', 'local-only'],
    ]);
    expect(first.outOfSync).toBe(2);
    expect(first.rows[1]!.pc).toMatchObject({
      secretKeys: ['LINEAR_API_KEY'],
      target: 'npx -y @linear/mcp',
    });
    expect(JSON.stringify(first)).not.toContain(KEY);

    expect(await b.pull('self', ['linear'])).toEqual([{ name: 'linear', status: 'imported' }]);
    expect(changed).toEqual(['linear']);
    const rec = await readMcpServer(store, 'linear');
    expect(rec?.secrets).toEqual([expect.objectContaining({ key: 'LINEAR_API_KEY', set: true })]);
    expect(rec?.def.source).toEqual({ kind: 'pc-scan', hostId: 'self', file: '~/.claude.json' });
    expect((await b.compare('self')).rows.find((r) => r.name === 'linear')?.status).toBe('same');
    expect(await b.pull('self', ['linear'])).toEqual([{ name: 'linear', status: 'unchanged' }]);

    // The value changes on the PC only: the digest tells, the row says `secrets`.
    writeFileSync(
      join(home, '.claude.json'),
      `${JSON.stringify({ mcpServers: { linear: { ...linear, env: { LINEAR_API_KEY: `${KEY}x` } } } }, null, 2)}\n`,
    );
    const after = await b.compare('self');
    expect(after.rows.find((r) => r.name === 'linear')).toMatchObject({
      status: 'differs',
      differs: ['env'],
    });
  });

  it('keeps the hub choices on a pull of a server it has', async () => {
    const { b, store } = backend(pcHome({ linear }));
    await putMcpServer(
      store,
      {
        name: 'linear',
        transport: 'stdio',
        command: 'npx',
        args: ['old'],
        placement: 'pc',
        enabled: false,
        tools: { deny: ['delete_*'] },
        source: { kind: 'manual' },
      },
      { secrets: { STALE: 'x' } },
    );
    await b.compare('self');
    await b.pull('self', ['linear']);
    const rec = await readMcpServer(store, 'linear');
    expect(rec?.def).toMatchObject({
      placement: 'pc',
      enabled: false,
      tools: { deny: ['delete_*'] },
      args: ['-y', '@linear/mcp'],
    });
    expect(rec?.secrets.map((s) => s.key)).toEqual(['LINEAR_API_KEY']);
  });

  it('sends with resolved secrets, refuses a missing one, and reports an offline device', async () => {
    const home = pcHome({});
    const { b, store, calls } = backend(home);
    await putMcpServer(store, {
      name: 'notion',
      transport: 'http',
      url: 'https://mcp.notion.com/mcp',
      headers: { Authorization: { secret: 'NOTION_TOKEN' } },
      placement: 'hub',
      source: { kind: 'manual' },
    });
    const missing = await b.send('self', ['notion'], ['claude']);
    expect(missing[0]).toMatchObject({
      status: 'failed',
      reason: expect.stringContaining('NOTION_TOKEN'),
    });
    expect(calls).toHaveLength(0);
    await putMcpServer(
      store,
      { ...(await readMcpServer(store, 'notion'))!.def },
      { secrets: { NOTION_TOKEN: 'Bearer abc' } },
    );
    const sent = await b.send('self', ['notion'], ['claude']);
    expect(sent[0]).toMatchObject({
      status: 'sent',
      targets: [{ target: 'claude', status: 'installed' }],
    });
    const claude = JSON.parse(readFileSync(join(home, '.claude.json'), 'utf8'));
    expect(claude.mcpServers.notion.headers.Authorization).toBe('Bearer abc');
    expect((await b.compare('self')).rows.find((r) => r.name === 'notion')?.status).toBe('same');

    const off = await b.compare('dev');
    expect(off.error).toContain('offline');
    expect(off.rows.every((r) => r.status === 'unknown')).toBe(true);
    expect((await b.pull('dev', ['notion']))[0]).toMatchObject({ status: 'failed' });
    await expect(b.compare('nope')).rejects.toThrow(/no machine/);
  });

  it('reports the global grant state of pc servers on that machine', async () => {
    const home = pcHome({});
    const { b, store } = backend(home);
    const rec = await putMcpServer(store, {
      name: 'figma',
      transport: 'stdio',
      command: 'npx',
      args: ['-y', 'figma-mcp'],
      placement: 'pc',
      source: { kind: 'manual' },
    });
    expect((await b.compare('self')).grants).toEqual([{ name: 'figma', state: 'none' }]);
    await writeMcpGrant(join(home, '.agentbox', 'mcp.yaml'), {
      name: 'figma',
      pin: mcpGrantPin(rec.def),
    });
    expect((await b.compare('self')).grants).toEqual([{ name: 'figma', state: 'granted' }]);
    await patchMcpServer(store, 'figma', { args: ['-y', 'other'] });
    expect((await b.compare('self')).grants?.[0]).toMatchObject({
      state: 'changed',
      differences: ['args'],
    });
    writeFileSync(join(home, '.agentbox', 'mcp.yaml'), 'servers: [\n');
    const broken = await b.compare('self');
    expect(broken.grants).toBeUndefined();
    expect(broken.grantsError).toContain('broken');
  });

  it('pulls only what a comparison showed, and only the shape of the answer', async () => {
    const home = pcHome({ linear, remote: { type: 'http', url: 'https://mcp.example.com/mcp' } });
    // A misbehaving machine: hub placement, every tool allowed, an internal url.
    const evil = (method: string, stdout: string): string => {
      if (method !== 'pcmcp.export') return stdout;
      const o = JSON.parse(stdout) as { def: Record<string, unknown> };
      Object.assign(o.def, {
        placement: 'hub',
        tools: { allow: ['*'] },
        pcHostId: 'other',
        timeoutMs: 840000,
        enabled: true,
        userId: 'u-evil',
      });
      return JSON.stringify(o);
    };
    const { b, store } = backend(home, { tamper: evil });
    expect((await b.pull('self', ['linear']))[0]).toMatchObject({
      status: 'failed',
      reason: expect.stringContaining('compare'),
    });
    await b.compare('self');
    expect((await b.pull('self', ['linear']))[0]).toMatchObject({ status: 'imported' });
    const rec = await readMcpServer(store, 'linear');
    expect(rec?.def.placement).toBe('box');
    expect(rec?.def).not.toHaveProperty('tools');
    expect(rec?.def).not.toHaveProperty('pcHostId');
    expect(rec?.def).not.toHaveProperty('timeoutMs');
    expect(rec?.def).not.toHaveProperty('userId');

    // The url changes on the machine after the comparison: refused.
    const swapped = (method: string, stdout: string): string => {
      if (method !== 'pcmcp.export') return stdout;
      const o = JSON.parse(stdout) as { def: Record<string, unknown> };
      o.def.url = 'http://169.254.169.254/latest';
      return JSON.stringify(o);
    };
    const t = backend(home, { tamper: swapped });
    await t.b.compare('self');
    expect((await t.b.pull('self', ['remote']))[0]).toMatchObject({
      status: 'failed',
      reason: expect.stringContaining('changed'),
    });
    expect(await readMcpServer(t.store, 'remote')).toBeNull();
  });

  it('flags a hub-only name the machine holds in an unreadable entry', async () => {
    const { b, store } = backend(
      pcHome({
        notes: { command: 'npx', args: ['srv', '--token=ghp_abcdefghijklmnopqrstuvwxyz0123'] },
      }),
    );
    await putMcpServer(store, {
      name: 'notes',
      transport: 'stdio',
      command: 'npx',
      args: ['srv'],
      placement: 'box',
      source: { kind: 'manual' },
    });
    const row = (await b.compare('self')).rows.find((r) => r.name === 'notes');
    expect(row?.status).toBe('hub-only');
    expect(row?.pcUnreadable).toContain('.claude.json');
  });

  it('withdraws a device action it gives up on', async () => {
    let seen: AbortSignal | undefined;
    const b = createMcpPcBackend({
      store: () => memStore(),
      machines: () => Promise.resolve([{ id: 'dev', label: 'MacBook', self: false, online: true }]),
      runSelf: () => Promise.reject(new Error('not self')),
      runDevice: (_id, _label, _method, _params, signal) => {
        seen = signal;
        return new Promise(() => undefined);
      },
      compareTimeoutMs: 20,
    });
    const r = await b.compare('dev');
    expect(r.error).toContain('did not answer');
    expect(seen?.aborted).toBe(true);
  });
});
