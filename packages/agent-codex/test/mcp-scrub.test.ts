import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse } from 'smol-toml';
import { describe, expect, it } from 'vitest';
import { dropHostCodexMcp, hostCodexMcpNames } from '../src/mcp-scrub.js';

const BOX = [
  '[mcp_servers.agentbox]',
  'command = "agentbox-ctl"',
  '[mcp_servers.github]',
  'command = "npx"',
  '[mcp_servers.github.env]',
  'GITHUB_TOKEN = "ghp_secret"',
  '[mcp_servers.mine]',
  'command = "added-in-box"',
  '',
].join('\n');

describe('the codex create-time scrub', () => {
  it("drops only this PC's servers, keeping ctl's and the box's own", () => {
    const out = dropHostCodexMcp(BOX, new Set(['github']))!;
    expect(Object.keys((parse(out) as { mcp_servers: object }).mcp_servers).sort()).toEqual([
      'agentbox',
      'mine',
    ]);
    expect(out).not.toContain('ghp_secret');
    expect(dropHostCodexMcp(BOX, new Set(['other']))).toBeNull();
  });

  it('fails closed on a PC config that does not parse, and leaves a box file that does not', async () => {
    const home = await mkdtemp(join(tmpdir(), 'codex-names-'));
    await mkdir(join(home, '.codex'));
    await writeFile(join(home, '.codex', 'config.toml'), '= broken');
    expect(await hostCodexMcpNames(home)).toBeNull();
    const all = dropHostCodexMcp(BOX, null)!;
    expect(Object.keys((parse(all) as { mcp_servers: object }).mcp_servers)).toEqual(['agentbox']);
    expect(dropHostCodexMcp('= broken', null)).toBeNull();
    expect(await hostCodexMcpNames(join(home, 'none'))).toEqual(new Set());
  });
});
