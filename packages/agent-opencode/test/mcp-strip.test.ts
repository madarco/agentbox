import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  stageOpencodeMcpOverlay,
  stripOpencodeMcp,
  stripOpencodeMcpInDir,
} from '../src/mcp-strip.js';

const withMcp = `{
  // my config
  "model": "anthropic/claude",
  "mcp": { "linear": { "type": "local", "command": ["npx", "x"], "environment": { "KEY": "secret-1" } } }
}`;

describe('opencode mcp strip', () => {
  it('removes the mcp table, keeps the rest, leaves other files alone', () => {
    const r = stripOpencodeMcp(withMcp);
    expect(r.removed).toEqual(['linear']);
    expect(JSON.parse(r.text)).toEqual({ model: 'anthropic/claude' });
    expect(stripOpencodeMcp('{"model":"x"}').text).toBe('{"model":"x"}');
    expect(stripOpencodeMcp('{ not json')).toMatchObject({ unparseable: true });
  });

  it('rewrites a stage dir in place', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'oc-stage-'));
    await writeFile(join(dir, 'opencode.jsonc'), withMcp);
    expect(await stripOpencodeMcpInDir(dir)).toEqual({ removed: ['linear'], warnings: [] });
    expect(await readFile(join(dir, 'opencode.jsonc'), 'utf8')).not.toContain('secret-1');
  });

  it('fails closed on a file that does not parse: removed from a stage, emptied by the overlay', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'oc-stage-bad-'));
    await writeFile(
      join(dir, 'opencode.json'),
      '{ "mcp": { "x": { "environment": { "K": "secret-1" } } ',
    );
    const r = await stripOpencodeMcpInDir(dir);
    expect(r.warnings[0]).toMatch(/does not parse/);
    await expect(readFile(join(dir, 'opencode.json'), 'utf8')).rejects.toThrow();
    const host = await mkdtemp(join(tmpdir(), 'oc-host-bad-'));
    await writeFile(join(host, 'opencode.json'), '{ broken "secret-1"');
    const o = await stageOpencodeMcpOverlay(
      [{ src: join(host, 'opencode.json'), rel: 'config/opencode.json' }],
      () => Promise.resolve(null),
    );
    expect(await readFile(join(o.dir!, 'config/opencode.json'), 'utf8')).toBe('{}\n');
    expect(o.warnings).toHaveLength(1);
    await o.cleanup();
  });

  it('builds a docker overlay on top of an earlier rewrite', async () => {
    const host = await mkdtemp(join(tmpdir(), 'oc-host-'));
    await writeFile(join(host, 'opencode.json'), withMcp);
    const files = [{ src: join(host, 'opencode.json'), rel: 'config/opencode.json' }];
    const o = await stageOpencodeMcpOverlay(files, () =>
      Promise.resolve('{"model":"rewritten","mcp":{"a":{}}}'),
    );
    expect(JSON.parse(await readFile(join(o.dir!, 'config/opencode.json'), 'utf8'))).toEqual({
      model: 'rewritten',
    });
    await o.cleanup();
    const none = await stageOpencodeMcpOverlay(
      [{ src: join(host, 'missing.json'), rel: 'config/missing.json' }],
      () => Promise.resolve(null),
    );
    expect(none.dir).toBeNull();
  });
});
