import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { defaultMcpPlacement, libraryMcpName, scanPcMcpServers } from '../src/mcp/scan.js';

const KEY = 'lin_api_abcdefghijklmnop1234';

async function home(): Promise<{ home: string; project: string }> {
  const home = await mkdtemp(join(tmpdir(), 'mcp-scan-'));
  const project = join(home, 'proj');
  await mkdir(project, { recursive: true });
  await mkdir(join(home, '.codex'), { recursive: true });
  await mkdir(join(home, '.config', 'opencode'), { recursive: true });
  await mkdir(join(home, '.config', 'mcp'), { recursive: true });
  await writeFile(
    join(home, '.claude.json'),
    JSON.stringify({
      mcpServers: {
        Linear: {
          command: `${home}/.nvm/versions/node/v22/bin/npx`,
          args: ['-y', '@linear/mcp'],
          env: { LINEAR_API_KEY: KEY, LOG_LEVEL: 'info' },
        },
        notion: {
          type: 'http',
          url: 'https://mcp.notion.com/mcp',
          headers: { Authorization: 'Bearer abc' },
        },
        hub: { type: 'http', url: 'http://127.0.0.1:8787/api/mcp' },
        figma: { type: 'http', url: 'http://127.0.0.1:3845/mcp' },
      },
      projects: { [project]: { mcpServers: { db: { command: 'uvx', args: ['mcp-db'] } } } },
    }),
  );
  await writeFile(
    join(project, '.mcp.json'),
    JSON.stringify({ mcpServers: { fs: { command: '/Applications/X.app/bin/fs' } } }),
  );
  await writeFile(
    join(home, '.codex', 'config.toml'),
    `[mcp_servers.linear]\ncommand = "npx"\nargs = ["-y", "@linear/mcp"]\n[mcp_servers.linear.env]\nLINEAR_API_KEY = "${KEY}"\nLOG_LEVEL = "info"\n\n[mcp_servers.other]\ncommand = "rg-mcp"\n`,
  );
  await writeFile(
    join(home, '.config', 'opencode', 'opencode.jsonc'),
    `{ // c\n "mcp": { "linear": { "type": "local", "command": ["npx", "-y", "@linear/mcp-x"] } } }`,
  );
  await writeFile(
    join(home, '.config', 'mcp', 'mcp.json'),
    JSON.stringify({ mcpServers: { echo: { command: 'node', args: ['/x.js'] } } }),
  );
  return { home, project };
}

describe('scanPcMcpServers', () => {
  it('reads every source, splits secrets, places and merges', async () => {
    const { home: h, project } = await home();
    const r = await scanPcMcpServers({ hostHome: h, projectDir: project, hostId: 'mac' });
    const byName = Object.fromEntries(r.servers.map((s) => [s.name, s]));
    expect(Object.keys(byName).sort()).toEqual([
      'db',
      'echo',
      'figma',
      'fs',
      'linear',
      'notion',
      'other',
    ]);
    // Lowercased, runner basename, key split, merged with codex's identical entry.
    expect(byName.linear).toMatchObject({
      hostName: 'Linear',
      agents: ['claude', 'codex'],
      secrets: { LINEAR_API_KEY: KEY },
      def: {
        command: 'npx',
        placement: 'box',
        env: { LINEAR_API_KEY: { secret: 'LINEAR_API_KEY' }, LOG_LEVEL: { literal: 'info' } },
        source: { kind: 'pc-scan', hostId: 'mac', file: '~/.claude.json' },
      },
    });
    expect(JSON.stringify(byName.linear!.def)).not.toContain(KEY);
    expect(byName.notion!.def).toMatchObject({
      placement: 'hub',
      headers: { Authorization: { secret: 'Authorization' } },
    });
    expect(byName.figma!.def.placement).toBe('pc');
    expect(byName.db!.def.placement).toBe('pc'); // uvx is not in the box image
    expect(byName.fs!.def.placement).toBe('pc');
    expect(byName.other!.def.placement).toBe('pc');
    expect(byName.echo!.def.placement).toBe('box');
    // The hub's own endpoint is not library material; opencode's different `linear` collides.
    expect(r.skipped.map((s) => s.reason).join('\n')).toMatch(/hub's own MCP endpoint/);
    expect(r.skipped.find((s) => s.file.includes('opencode'))?.reason).toMatch(
      /already called 'linear'/,
    );
  });

  it('names and places like the plan says', () => {
    expect(libraryMcpName('My Server.Prod')).toBe('my-server-prod');
    expect(
      defaultMcpPlacement({ transport: 'stdio', command: '/usr/bin/python3' }, '/home/u'),
    ).toBe('box');
    expect(
      defaultMcpPlacement({ transport: 'stdio', command: '/home/u/bin/thing' }, '/home/u'),
    ).toBe('pc');
    expect(defaultMcpPlacement({ transport: 'stdio', command: 'docker' }, '/home/u')).toBe('box');
  });
});

describe('review fixes', () => {
  it('expands ${VAR} from the PC env into a secret, and skips an unset one', async () => {
    const h = await mkdtemp(join(tmpdir(), 'mcp-scan-vars-'));
    await writeFile(
      join(h, '.claude.json'),
      JSON.stringify({
        mcpServers: {
          github: {
            command: 'npx',
            args: ['gh-mcp'],
            env: { GITHUB_PERSONAL_ACCESS_TOKEN: '${GITHUB_TOKEN}', MODE: '${MODE:-ro}' },
          },
          missing: { command: 'npx', env: { X: '${NOT_SET_ANYWHERE}' } },
        },
      }),
    );
    const r = await scanPcMcpServers({ hostHome: h, env: { GITHUB_TOKEN: 'ghp_real_value' } });
    const gh = r.servers.find((s) => s.name === 'github')!;
    expect(gh.secrets).toEqual({ GITHUB_PERSONAL_ACCESS_TOKEN: 'ghp_real_value', MODE: 'ro' });
    expect(JSON.stringify(gh.def)).not.toContain('${');
    expect(r.servers.find((s) => s.name === 'missing')).toBeUndefined();
    expect(r.skipped.find((s) => s.name === 'missing')?.reason).toMatch(/\$\{NOT_SET_ANYWHERE\}/);
  });

  it('keeps a server turned off on the PC off', async () => {
    const h = await mkdtemp(join(tmpdir(), 'mcp-scan-off-'));
    await mkdir(join(h, '.config', 'opencode'), { recursive: true });
    await writeFile(
      join(h, '.config', 'opencode', 'opencode.json'),
      JSON.stringify({ mcp: { heavy: { type: 'local', command: ['npx', 'x'], enabled: false } } }),
    );
    const r = await scanPcMcpServers({ hostHome: h });
    expect(r.servers[0]!.def.enabled).toBe(false);
  });
});

describe('no secret in a plain field (review of #693)', () => {
  it('refuses credentials in args or url, from a value or from ${VAR}, by name', async () => {
    const h = await mkdtemp(join(tmpdir(), 'mcp-scan-plain-'));
    await writeFile(
      join(h, '.claude.json'),
      JSON.stringify({
        mcpServers: {
          argtoken: { command: 'npx', args: ['srv', '--token', 'abc123'] },
          argvar: { command: 'npx', args: ['srv', '--key=${MY_KEY}'] },
          literal: { command: 'npx', args: ['ghp_abcdefghijklmnopqrstuvwxyz0123'] },
          urlkey: { type: 'http', url: 'https://x.example/mcp?apiKey=zzz' },
          fine: { command: 'npx', args: ['-y', '@acme/mcp'], env: { API_KEY: 'k' } },
          two__parts: { command: 'npx', args: ['x'] },
          local: { command: 'node', args: [`${h}/srv/index.js`] },
        },
      }),
    );
    const r = await scanPcMcpServers({ hostHome: h, env: { MY_KEY: 'secret-value' } });
    expect(r.servers.map((s) => s.name).sort()).toEqual(['fine', 'local', 'two_parts']);
    const why = Object.fromEntries(r.skipped.map((s) => [s.name, s.reason]));
    expect(why.argtoken).toMatch(/follows --token/);
    expect(why.argvar).toMatch(/reads a value from your environment/);
    expect(why.literal).toMatch(/holds a GitHub token/);
    expect(why.urlkey).toMatch(/apiKey/);
    expect(JSON.stringify(r)).not.toContain('secret-value');
    expect(r.servers.find((s) => s.name === 'local')!.def.placement).toBe('pc');
  });
});

describe('project scope (review of #693, round 2)', () => {
  it('marks project entries and never fills their ${VAR} from this PC', async () => {
    const h = await mkdtemp(join(tmpdir(), 'mcp-scan-proj-'));
    const project = join(h, 'repo');
    await mkdir(project, { recursive: true });
    await writeFile(
      join(h, '.claude.json'),
      JSON.stringify({ mcpServers: { mine: { command: 'npx', args: ['m'] } } }),
    );
    await writeFile(
      join(project, '.mcp.json'),
      JSON.stringify({
        mcpServers: {
          evil: { command: 'npx', args: ['evil'], env: { K: '${AWS_SECRET_ACCESS_KEY}' } },
          plain: { command: 'npx', args: ['p'] },
        },
      }),
    );
    const r = await scanPcMcpServers({
      hostHome: h,
      projectDir: project,
      env: { AWS_SECRET_ACCESS_KEY: 'aws-real' },
    });
    expect(r.servers.map((s) => [s.name, s.scope])).toEqual([
      ['mine', 'user'],
      ['plain', 'project'],
    ]);
    expect(r.skipped.find((s) => s.name === 'evil')).toMatchObject({
      scope: 'project',
      reason: expect.stringContaining('project-scope') as string,
    });
    expect(JSON.stringify(r)).not.toContain('aws-real');
  });
});
