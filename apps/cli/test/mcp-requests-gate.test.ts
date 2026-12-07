import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const HOME = mkdtempSync(join(tmpdir(), 'mcp-req-home-'));
process.env.HOME = HOME;

import { describe, expect, it } from 'vitest';
import { readMcpRequests } from '../src/lib/mcp/requests-gate.js';

const REPO = 'github.com/acme/app';

function project(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'mcp-req-proj-'));
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(join(dir, name, '..'), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
  return dir;
}

describe('readMcpRequests', () => {
  it('reads agentbox.yaml first, then .mcp.json, then claude project scope', async () => {
    const dir = project({
      'agentbox.yaml':
        'mcp:\n  - linear\n  - name: docs\n    command: npx\n    args: [-y, docs-mcp]\n',
      '.mcp.json': JSON.stringify({
        mcpServers: {
          docs: { command: 'npx', args: ['-y', 'other'] },
          pw: { command: 'npx', args: ['-y', '@playwright/mcp'], env: { PW_TOKEN: '${PW_TOKEN}' } },
        },
      }),
    });
    const home = mkdtempSync(join(tmpdir(), 'mcp-req-h-'));
    writeFileSync(
      join(home, '.claude.json'),
      JSON.stringify({
        projects: { [dir]: { mcpServers: { local: { url: 'http://localhost:4000/mcp' } } } },
      }),
    );
    const r = await readMcpRequests(dir, REPO, { hostHome: home });
    expect(r.requests.map((x) => [x.name, x.origin])).toEqual([
      ['linear', 'agentbox.yaml'],
      ['docs', 'agentbox.yaml'],
      ['pw', '.mcp.json'],
      ['local', 'claude-project'],
    ]);
    expect(r.requests.find((x) => x.name === 'linear')!.def).toBeUndefined();
    expect(r.requests.find((x) => x.name === 'pw')!.def).toMatchObject({
      env: { PW_TOKEN: { secret: 'PW_TOKEN' } },
    });
    expect(r.requests.find((x) => x.name === 'pw')!.def).not.toHaveProperty('source');
    expect(r.warnings.some((w) => w.includes('docs'))).toBe(true);
  });

  it('refuses a written credential and never carries its value', async () => {
    const secret = 'sk-live-0123456789abcdef0123';
    const dir = project({
      '.mcp.json': JSON.stringify({
        mcpServers: { leaky: { command: 'npx', env: { API_KEY: secret } } },
      }),
    });
    const r = await readMcpRequests(dir, REPO, { hostHome: HOME });
    expect(r.requests).toEqual([]);
    expect(r.refused.map((x) => x.name)).toEqual(['leaky']);
    expect(JSON.stringify(r)).not.toContain(secret);
  });

  it('never expands ${VAR} from this environment', async () => {
    process.env.MCP_REQ_TEST_TOKEN = 'from-the-pc-env';
    const dir = project({
      '.mcp.json': JSON.stringify({
        mcpServers: { a: { command: 'npx', env: { TOKEN: '${MCP_REQ_TEST_TOKEN}' } } },
      }),
    });
    const r = await readMcpRequests(dir, REPO, { hostHome: HOME });
    expect(JSON.stringify(r)).not.toContain('from-the-pc-env');
  });

  it('reports a broken agentbox.yaml mcp: block and keeps the other sources', async () => {
    const dir = project({
      'agentbox.yaml': 'mcp:\n  - name: x\n',
      '.mcp.json': JSON.stringify({ mcpServers: { y: { command: 'npx' } } }),
    });
    const r = await readMcpRequests(dir, REPO, { hostHome: HOME });
    expect(r.requests.map((x) => x.name)).toEqual(['y']);
    expect(r.warnings.join('\n')).toMatch(/agentbox.yaml mcp:/);
  });
});
