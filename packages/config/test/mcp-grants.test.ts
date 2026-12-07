import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  expandMcpGrantValue,
  findMcpGrant,
  isDangerousMcpEnvKey,
  mcpDangerousEnvKeys,
  mcpGrantPin,
  McpGrantFileError,
  mcpPinDifferences,
  readMcpGrantsFile,
  removeMcpGrant,
  writeMcpGrant,
} from '../src/mcp-grants.js';

const root = mkdtempSync(join(tmpdir(), 'agentbox-mcp-grants-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));
let n = 0;
const files = () => {
  n += 1;
  return { global: join(root, `g${String(n)}.yaml`), project: join(root, `p${String(n)}.yaml`) };
};

const def = {
  transport: 'stdio' as const,
  command: 'npx',
  args: ['-y', 'figma-mcp'],
  env: { MODE: { literal: 'dev' }, FIGMA_TOKEN: { secret: 'FIGMA_TOKEN' } },
};

describe('mcp grants', () => {
  it('pins the program, literal env, the secret key names, headers and tools', () => {
    expect(mcpGrantPin(def)).toEqual({
      transport: 'stdio',
      command: 'npx',
      args: ['-y', 'figma-mcp'],
      env: { MODE: 'dev' },
      secretEnv: ['FIGMA_TOKEN'],
    });
    const pin = mcpGrantPin(def);
    const more = mcpGrantPin({
      ...def,
      env: { ...def.env, GH_TOKEN: { secret: 'GH_TOKEN' } },
      headers: { 'X-Mode': { literal: 'a' }, Authorization: { secret: 'AUTH' } },
      tools: { deny: ['rm_*'] },
    });
    expect(mcpPinDifferences(pin, more)).toEqual([
      'secret env GH_TOKEN',
      'header X-Mode',
      'secret header Authorization',
      'tool policy',
    ]);
  });

  it('pins an empty allow list apart from none (it allows no tool)', () => {
    const none = mcpGrantPin(def);
    const empty = mcpGrantPin({ ...def, tools: { allow: [] } });
    expect(empty.tools).toEqual({ allow: [] });
    expect(mcpPinDifferences(none, empty)).toEqual(['tool policy']);
    expect(mcpGrantPin({ ...def, tools: { deny: [] } }).tools).toBeUndefined();
  });

  it('counts PATH, NODE_PATH, PYTHONPATH, npm_config_*, GIT_SSH_COMMAND and JAVA_TOOL_OPTIONS as sensitive', () => {
    for (const k of [
      'PATH',
      'NODE_PATH',
      'PYTHONPATH',
      'npm_config_registry',
      'NPM_CONFIG_USERCONFIG',
      'GIT_SSH_COMMAND',
      'JAVA_TOOL_OPTIONS',
    ]) {
      expect(isDangerousMcpEnvKey(k)).toBe(true);
    }
  });

  it('names the sensitive env keys a grant has not allowed', () => {
    expect(isDangerousMcpEnvKey('SSH_AUTH_SOCK')).toBe(true);
    expect(isDangerousMcpEnvKey('GIT_CONFIG_COUNT')).toBe(true);
    expect(isDangerousMcpEnvKey('LD_PRELOAD')).toBe(true);
    expect(isDangerousMcpEnvKey('FIGMA_TOKEN')).toBe(false);
    const d = {
      ...def,
      env: { NODE_OPTIONS: { literal: '--require x' }, LD_PRELOAD: { secret: 'L' } },
    };
    expect(mcpDangerousEnvKeys(d)).toEqual(['LD_PRELOAD', 'NODE_OPTIONS']);
    expect(mcpDangerousEnvKeys(d, { allowEnv: ['NODE_OPTIONS'] })).toEqual(['LD_PRELOAD']);
  });

  it('names what changed', () => {
    const pin = mcpGrantPin(def);
    expect(mcpPinDifferences(pin, pin)).toEqual([]);
    expect(mcpPinDifferences(pin, mcpGrantPin({ ...def, command: 'sh' }))).toEqual([
      'command npx -> sh',
    ]);
    expect(
      mcpPinDifferences(pin, mcpGrantPin({ ...def, env: { MODE: { literal: 'x' } } })),
    ).toEqual(['env MODE', 'secret env FIGMA_TOKEN']);
  });

  it('writes 0600, reads back, project over global, and removes', async () => {
    const f = files();
    await writeMcpGrant(f.global, { name: 'figma', pin: mcpGrantPin(def), env: { A: '$B' } });
    expect(statSync(f.global).mode & 0o777).toBe(0o600);
    expect((await findMcpGrant('figma', undefined, f))?.scope).toBe('global');
    await writeMcpGrant(f.project, { name: 'figma', pin: mcpGrantPin(def) });
    const hit = await findMcpGrant('figma', '/x', f);
    expect(hit?.scope).toBe('project');
    expect(await findMcpGrant('other', '/x', f)).toBeNull();
    expect(await removeMcpGrant(f.project, 'figma')).toBe(true);
    expect(await removeMcpGrant(f.project, 'figma')).toBe(false);
    expect((await readMcpGrantsFile(f.global))[0]).toMatchObject({
      name: 'figma',
      env: { A: '$B' },
    });
  });

  it('fails closed on a broken file, even when the other layer would answer', async () => {
    const f = files();
    await writeMcpGrant(f.project, { name: 'figma', pin: mcpGrantPin(def) });
    writeFileSync(f.global, 'servers:\n  figma: [', 'utf8');
    await expect(findMcpGrant('figma', '/x', f)).rejects.toBeInstanceOf(McpGrantFileError);
    writeFileSync(f.global, 'servers:\n  figma:\n    pin: { transport: ftp }\n', 'utf8');
    await expect(readMcpGrantsFile(f.global)).rejects.toThrow(/transport/);
    writeFileSync(f.global, 'servers:\n  Bad/Name: {}\n', 'utf8');
    await expect(readMcpGrantsFile(f.global)).rejects.toThrow(/bad server name/);
    writeFileSync(
      f.global,
      'servers:\n  figma:\n    pin: { transport: stdio }\n    allowEverything: true\n',
      'utf8',
    );
    await expect(readMcpGrantsFile(f.global)).rejects.toThrow(/unknown key 'allowEverything'/);
    writeFileSync(f.global, 'servers: {}\nextra: 1\n', 'utf8');
    await expect(readMcpGrantsFile(f.global)).rejects.toThrow(/unknown key 'extra'/);
    writeFileSync(
      f.global,
      'servers:\n  figma:\n    pin: { transport: stdio }\n    cwd: /tmp\n',
      'utf8',
    );
    await expect(readMcpGrantsFile(f.global)).rejects.toThrow(/cwd must be 'checkout'/);
  });

  it('expands PC-side values', () => {
    expect(expandMcpGrantValue('Bearer ${T}', { T: 'x' })).toBe('Bearer x');
    expect(expandMcpGrantValue('$T-$U', { T: 'a' })).toBe('a-');
    expect(expandMcpGrantValue('$$T', { T: 'a' })).toBe('$T');
  });
});
