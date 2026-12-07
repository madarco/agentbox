import { mkdir, mkdtemp, readFile, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse as parseToml } from 'smol-toml';
import { describe, expect, it } from 'vitest';
import {
  compareMcpServers,
  mcpSecretDigest,
  pcMcpInventory,
  sha256Hex,
} from '../src/mcp/compare.js';
import { prepareMcpInstall, readPcMcpServer, type McpResolvedServer } from '../src/mcp/pc-sync.js';

const KEY = 'lin_api_abcdefghijklmnop1234';
const NONCE = 'n0nce-0123456789abcdef';

async function home(claude: unknown): Promise<string> {
  const h = await mkdtemp(join(tmpdir(), 'mcp-pc-sync-'));
  await writeFile(join(h, '.claude.json'), `${JSON.stringify(claude, null, 2)}\n`);
  return h;
}

const linear = {
  command: 'npx',
  args: ['-y', '@linear/mcp'],
  env: { LINEAR_API_KEY: KEY, LOG_LEVEL: 'info' },
};

describe('pcMcpInventory', () => {
  it('lists user-scope servers with key names and digests, never values', async () => {
    const h = await home({ mcpServers: { linear } });
    const inv = await pcMcpInventory({ hostHome: h, nonce: NONCE, env: {} });
    expect(inv.servers.map((s) => s.name)).toEqual(['linear']);
    const s = inv.servers[0]!;
    expect(s.secretKeys).toEqual(['LINEAR_API_KEY']);
    expect(s.digests?.['env.LINEAR_API_KEY']).toBe(mcpSecretDigest(NONCE, sha256Hex(KEY)));
    expect(JSON.stringify(inv)).not.toContain(KEY);
  });
});

describe('compareMcpServers', () => {
  const def = {
    transport: 'stdio',
    command: 'npx',
    args: ['-y', '@linear/mcp'],
    env: { LINEAR_API_KEY: { secret: 'LINEAR_API_KEY' } },
  };
  const d = { 'env.LINEAR_API_KEY': mcpSecretDigest(NONCE, sha256Hex(KEY)) };
  it('ignores the hub-only choices and the secret key names, compares values by digest', () => {
    const rows = compareMcpServers(
      [
        { name: 'linear', def, digests: d },
        { name: 'pc-only', def },
      ],
      [
        {
          name: 'linear',
          def: {
            ...def,
            env: { LINEAR_API_KEY: { secret: 'TOKEN' } },
            placement: 'hub',
          } as typeof def,
          digests: d,
        },
        { name: 'hub-only', def },
      ],
    );
    expect(rows.map((r) => [r.name, r.status])).toEqual([
      ['hub-only', 'hub-only'],
      ['linear', 'same'],
      ['pc-only', 'local-only'],
    ]);
    const changed = compareMcpServers(
      [{ name: 'linear', def: { ...def, args: ['x'] }, digests: d }],
      [{ name: 'linear', def, digests: { 'env.LINEAR_API_KEY': 'other' } }],
    );
    expect(changed[0]).toMatchObject({ status: 'differs', differs: ['args', 'env'] });
    // Without digests (the TUI) only literals are compared.
    const lit = compareMcpServers(
      [{ name: 'a', def: { transport: 'stdio', env: { L: { literal: '1' } } } }],
      [{ name: 'a', def: { transport: 'stdio', env: { L: { literal: '2' } } } }],
    );
    expect(lit[0]!.differs).toEqual(['env']);
  });
});

describe('readPcMcpServer', () => {
  it('reads a server with its values and refuses what the seed refuses', async () => {
    const h = await home({
      mcpServers: { linear, leaky: { command: 'npx', args: ['srv', `--token=${KEY}`] } },
    });
    const got = await readPcMcpServer('linear', { hostHome: h, env: {} });
    expect(got.kind).toBe('found');
    if (got.kind === 'found') expect(got.server.secrets.LINEAR_API_KEY).toBe(KEY);
    const leaky = await readPcMcpServer('leaky', { hostHome: h, env: {} });
    expect(leaky.kind).toBe('refused');
    expect((await readPcMcpServer('nope', { hostHome: h, env: {} })).kind).toBe('missing');
  });
});

const server: McpResolvedServer = {
  def: {
    name: 'linear',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', '@linear/mcp'],
    env: { LINEAR_API_KEY: { secret: 'LINEAR_API_KEY' } },
    placement: 'box',
    source: { kind: 'manual' },
  },
  env: { LINEAR_API_KEY: KEY },
  headers: {},
};

describe('prepareMcpInstall', () => {
  it('writes claude, opencode and mcp.json, keeping everything else', async () => {
    const h = await home({ numStartups: 3, mcpServers: { other: { command: 'x' } } });
    const p = await prepareMcpInstall(server, ['claude', 'opencode', 'mcp.json'], { home: h });
    expect(p.plans.map((x) => x.action)).toEqual(['install', 'install', 'install']);
    const out = await p.apply();
    expect(out.map((x) => x.status)).toEqual(['installed', 'installed', 'installed']);
    const claude = JSON.parse(await readFile(join(h, '.claude.json'), 'utf8'));
    expect(claude.numStartups).toBe(3);
    expect(claude.mcpServers.other).toEqual({ command: 'x' });
    expect(claude.mcpServers.linear.env.LINEAR_API_KEY).toBe(KEY);
    const oc = JSON.parse(await readFile(join(h, '.config/opencode/opencode.json'), 'utf8'));
    expect(oc.mcp.linear.command).toEqual(['npx', '-y', '@linear/mcp']);
    expect((await stat(join(h, '.config/mcp/mcp.json'))).mode & 0o777).toBe(0o600);
    // The scan reads back what was written: the next comparison is `same`.
    const inv = await pcMcpInventory({ hostHome: h, env: {} });
    expect(inv.servers.find((s) => s.name === 'linear')?.agents).toEqual([
      'claude',
      'opencode',
      'mcp.json',
    ]);
    const again = await prepareMcpInstall(server, ['claude'], { home: h });
    expect(again.plans[0]!.action).toBe('unchanged');
  });

  it('refuses a JSON file it would reformat, with comments, or a different entry', async () => {
    const h = await home({});
    await writeFile(join(h, '.claude.json'), '{"a":1,\n  "b": 2}\n');
    await mkdir(join(h, '.config/opencode'), { recursive: true });
    await writeFile(join(h, '.config/opencode/opencode.jsonc'), '{\n  // hi\n  "mcp": {}\n}\n');
    const p = await prepareMcpInstall(server, ['claude', 'opencode'], { home: h });
    expect(p.plans.map((x) => x.action)).toEqual(['refused', 'refused']);
    const before = await readFile(join(h, '.claude.json'), 'utf8');
    await p.apply();
    expect(await readFile(join(h, '.claude.json'), 'utf8')).toBe(before);

    const h2 = await home({ mcpServers: { Linear: { command: 'other' } } });
    const r = await prepareMcpInstall(server, ['claude'], { home: h2 });
    expect(r.plans[0]).toMatchObject({ action: 'refused' });
    const o = await prepareMcpInstall(server, ['claude'], { home: h2, overwrite: true });
    expect(o.plans[0]!.action).toBe('replace');
    await o.apply();
    const doc = JSON.parse(await readFile(join(h2, '.claude.json'), 'utf8'));
    expect(Object.keys(doc.mcpServers)).toEqual(['Linear']);
    expect(doc.mcpServers.Linear.command).toBe('npx');
  });

  it('refuses a claude config that does not exist and a file changed after the plan', async () => {
    const h = await mkdtemp(join(tmpdir(), 'mcp-pc-sync-'));
    const p = await prepareMcpInstall(server, ['claude'], { home: h });
    expect(p.plans[0]!.action).toBe('refused');
    const h2 = await home({});
    const q = await prepareMcpInstall(server, ['claude'], { home: h2 });
    await writeFile(join(h2, '.claude.json'), '{\n  "changed": true\n}\n');
    expect((await q.apply())[0]!.status).toBe('refused');
  });

  it('appends a codex table and keeps comments, refusing a different existing one', async () => {
    const h = await home({});
    await mkdir(join(h, '.codex'));
    const original = '# my config\nmodel = "o3"\n\n[mcp_servers.other]\ncommand = "x"\n';
    await writeFile(join(h, '.codex/config.toml'), original);
    const p = await prepareMcpInstall(server, ['codex'], { home: h });
    expect(p.plans[0]!.action).toBe('install');
    await p.apply();
    const text = await readFile(join(h, '.codex/config.toml'), 'utf8');
    expect(text.startsWith(original)).toBe(true);
    const doc = parseToml(text) as {
      mcp_servers: Record<string, { env?: Record<string, string> }>;
    };
    expect(doc.mcp_servers.linear!.env!.LINEAR_API_KEY).toBe(KEY);
    expect((await prepareMcpInstall(server, ['codex'], { home: h })).plans[0]!.action).toBe(
      'unchanged',
    );
    const changed = { ...server, env: { LINEAR_API_KEY: 'other' } };
    const r = await prepareMcpInstall(changed, ['codex'], { home: h, overwrite: true });
    expect(r.plans[0]!.action).toBe('refused');

    await writeFile(join(h, '.codex/config.toml'), 'mcp_servers = { a = { command = "x" } }\n');
    const inline = await prepareMcpInstall(server, ['codex'], { home: h });
    expect(inline.plans[0]!.action).toBe('refused');
    const sse = { ...server, def: { ...server.def, transport: 'sse' as const, url: 'https://x' } };
    expect((await prepareMcpInstall(sse, ['codex'], { home: h })).plans[0]!.action).toBe('refused');
  });
});
