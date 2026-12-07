import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { MINIMAL_TRUSTED_CODEX_CONFIG } from '../src/box-config.js';
import { stageCodexStaticForUpload } from '../src/host-stage.js';

async function staged(configToml: string): Promise<string> {
  const home = await mkdtemp(join(tmpdir(), 'codex-stage-'));
  await mkdir(join(home, '.codex'), { recursive: true });
  await writeFile(join(home, '.codex', 'config.toml'), configToml);
  const r = await stageCodexStaticForUpload({ hostHome: home });
  const out = await mkdtemp(join(tmpdir(), 'codex-stage-out-'));
  execFileSync('tar', ['-xzf', r.tarballPath!, '-C', out]);
  const text = await readFile(join(out, 'config.toml'), 'utf8');
  await r.cleanup?.();
  return text;
}

describe('codex cloud staging and MCP servers', () => {
  it('drops the host mcp_servers', async () => {
    const text = await staged(
      'model = "x"\n[mcp_servers.gh]\ncommand = "npx"\n[mcp_servers.gh.env]\nGITHUB_TOKEN = "ghp_secret"\n',
    );
    expect(text).not.toContain('ghp_secret');
    expect(text).toContain('model');
  });

  it('fails closed on a file it cannot parse', async () => {
    const text = await staged(
      'this = = not toml\n[mcp_servers.gh.env]\nGITHUB_TOKEN = "ghp_secret"\n',
    );
    expect(text).toBe(MINIMAL_TRUSTED_CODEX_CONFIG);
  });
});
