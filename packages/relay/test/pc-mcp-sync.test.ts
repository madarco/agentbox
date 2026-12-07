import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { executePcMcpSyncAction } from '../src/pc-mcp-sync.js';

const KEY = 'lin_api_abcdefghijklmnop1234';
const NONCE = 'n0nce-0123456789abcdef';

async function home(): Promise<string> {
  const h = await mkdtemp(join(tmpdir(), 'pc-mcp-sync-'));
  await writeFile(
    join(h, '.claude.json'),
    `${JSON.stringify(
      {
        mcpServers: {
          linear: { command: 'npx', args: ['-y', '@linear/mcp'], env: { LINEAR_API_KEY: KEY } },
        },
      },
      null,
      2,
    )}\n`,
  );
  return h;
}

const def = {
  name: 'notion',
  transport: 'http',
  url: 'https://mcp.notion.com/mcp',
  headers: { Authorization: { secret: 'NOTION_TOKEN' } },
  placement: 'hub',
  source: { kind: 'manual' },
};

describe('executePcMcpSyncAction', () => {
  it('refuses unknown fields and a bad nonce', async () => {
    const h = await home();
    const r = await executePcMcpSyncAction(
      'pcmcp.inventory',
      { nonce: NONCE, extra: 1 },
      { home: h },
    );
    expect(r.exitCode).toBe(64);
    expect(r.stderr).toContain('extra');
    expect(
      (await executePcMcpSyncAction('pcmcp.inventory', { nonce: 'x' }, { home: h })).exitCode,
    ).toBe(64);
    expect(
      (
        await executePcMcpSyncAction(
          'pcmcp.export',
          { name: 'linear', allowAll: true },
          { home: h },
        )
      ).exitCode,
    ).toBe(64);
  });

  it('inventories without values', async () => {
    const h = await home();
    const r = await executePcMcpSyncAction(
      'pcmcp.inventory',
      { nonce: NONCE },
      { home: h, env: {} },
    );
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toContain('LINEAR_API_KEY');
    expect(r.stdout).not.toContain(KEY);
  });

  it('exports after a yes whose text names keys, not values', async () => {
    const h = await home();
    const asked: string[] = [];
    const no = await executePcMcpSyncAction(
      'pcmcp.export',
      { name: 'linear' },
      {
        home: h,
        env: {},
        confirm: (p) => {
          asked.push(`${p.message} ${p.detail ?? ''}`);
          return Promise.resolve(false);
        },
      },
    );
    expect(no.exitCode).toBe(77);
    expect(asked[0]).toContain('LINEAR_API_KEY');
    expect(asked[0]).not.toContain(KEY);
    const yes = await executePcMcpSyncAction(
      'pcmcp.export',
      { name: 'linear' },
      { home: h, env: {}, hostId: 'mac-1', confirm: () => Promise.resolve(true) },
    );
    expect(yes.exitCode).toBe(0);
    const got = JSON.parse(yes.stdout) as {
      secrets: Record<string, string>;
      def: { source: unknown };
    };
    expect(got.secrets.LINEAR_API_KEY).toBe(KEY);
    expect(got.def.source).toMatchObject({ kind: 'pc-scan', hostId: 'mac-1' });
    expect(
      (await executePcMcpSyncAction('pcmcp.export', { name: 'nope' }, { home: h, env: {} }))
        .exitCode,
    ).toBe(66);
  });

  it('installs only with exactly the referenced secrets and valid targets', async () => {
    const h = await home();
    const bad = [
      { name: 'notion', def, secrets: {}, targets: ['claude'] },
      { name: 'notion', def, secrets: { NOTION_TOKEN: 'v', OTHER: 'x' }, targets: ['claude'] },
      { name: 'notion', def, secrets: { NOTION_TOKEN: 'v' }, targets: ['vscode'] },
      { name: 'other', def, secrets: { NOTION_TOKEN: 'v' }, targets: ['claude'] },
      {
        name: 'notion',
        def: { ...def, url: `https://x.test/?token=${KEY}` },
        secrets: { NOTION_TOKEN: 'v' },
        targets: ['claude'],
      },
    ];
    for (const p of bad) {
      expect((await executePcMcpSyncAction('pcmcp.install', p, { home: h })).exitCode).toBe(64);
    }
    const asked: string[] = [];
    const r = await executePcMcpSyncAction(
      'pcmcp.install',
      {
        name: 'notion',
        def,
        secrets: { NOTION_TOKEN: 'Bearer secret-value' },
        targets: ['claude', 'codex'],
      },
      {
        home: h,
        confirm: (p) => {
          asked.push(`${p.message} ${p.detail ?? ''}`);
          return Promise.resolve(true);
        },
      },
    );
    expect(r.exitCode).toBe(0);
    expect(asked[0]).toContain('.claude.json');
    expect(asked[0]).toContain('connects to https://mcp.notion.com/mcp');
    expect(asked[0]).not.toContain('secret-value');
    const out = JSON.parse(r.stdout) as { targets: { target: string; status: string }[] };
    expect(out.targets).toEqual([
      expect.objectContaining({ target: 'claude', status: 'installed' }),
      expect.objectContaining({ target: 'codex', status: 'refused' }),
    ]);
    const claude = JSON.parse(await readFile(join(h, '.claude.json'), 'utf8'));
    expect(claude.mcpServers.notion).toEqual({
      type: 'http',
      url: 'https://mcp.notion.com/mcp',
      headers: { Authorization: 'Bearer secret-value' },
    });
  });

  it('shows the command line and plain values, and refuses an unknown def field', async () => {
    const h = await home();
    const stdio = {
      name: 'tool',
      transport: 'stdio',
      command: 'npx',
      args: ['-y', 'some pkg'],
      env: { MODE: { literal: 'fast' }, API_KEY: { secret: 'API_KEY' } },
      placement: 'box',
      source: { kind: 'manual' },
    };
    const asked: string[] = [];
    const r = await executePcMcpSyncAction(
      'pcmcp.install',
      { name: 'tool', def: stdio, secrets: { API_KEY: 'k-value' }, targets: ['claude'] },
      {
        home: h,
        confirm: (p) => {
          asked.push(p.detail ?? '');
          return Promise.resolve(false);
        },
      },
    );
    expect(r.exitCode).toBe(77);
    expect(asked[0]).toContain("runs npx -y 'some pkg'");
    expect(asked[0]).toContain('MODE=fast');
    expect(asked[0]).toContain('API_KEY');
    expect(asked[0]).not.toContain('k-value');
    const extra = await executePcMcpSyncAction(
      'pcmcp.install',
      { name: 'tool', def: { ...stdio, cwd: '/' }, secrets: { API_KEY: 'k' }, targets: ['claude'] },
      { home: h },
    );
    expect(extra.exitCode).toBe(64);
    expect(extra.stderr).toContain('cwd');
  });
});
