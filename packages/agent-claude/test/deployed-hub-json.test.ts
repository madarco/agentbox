import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execa } from 'execa';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { stageClaudeJsonOnlyForUpload } from '../src/host-stage.js';

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('_claude.json overlay', () => {
  it.each([
    ['', true],
    ['on', false],
  ])('AGENTBOX_HUB_WORKER=%j reads the host file: %s', async (worker, fromHost) => {
    vi.stubEnv('AGENTBOX_HUB_WORKER', worker);
    vi.stubEnv('AGENTBOX_HUB_EXPOSED', '');
    const home = await mkdtemp(join(tmpdir(), 'claude-json-hub-'));
    await writeFile(join(home, '.claude.json'), JSON.stringify({ marker: 'server' }));
    const staged = await stageClaudeJsonOnlyForUpload({ hostHome: home });
    try {
      const { stdout } = await execa('tar', ['-xzOf', staged.tarballPath!, './_claude.json']);
      expect(stdout.includes('"marker"')).toBe(fromHost);
      expect(JSON.parse(stdout)).toMatchObject({ hasCompletedOnboarding: true });
    } finally {
      await staged.cleanup();
      await rm(home, { recursive: true, force: true });
    }
  });
});
