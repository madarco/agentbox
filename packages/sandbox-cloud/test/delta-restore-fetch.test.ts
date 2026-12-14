import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { BOX_REAL_GIT } from '@agentbox/core';
import { seedCloudWorkspace } from '../src/sync/workspace-seed.js';

describe('checkpoint restore delta', () => {
  let ws: string;
  afterEach(() => rmSync(ws, { recursive: true, force: true }));

  it('fetches the delta bundle in the box with the real git, not the git shim on PATH', async () => {
    // The box's git shim (first on PATH) refuses a positional bundle path, so
    // a bare `git ... fetch <bundle>` made every delta restore fall back to a
    // full clone.
    ws = mkdtempSync(join(tmpdir(), 'delta-fetch-'));
    const git = (...a: string[]) =>
      execFileSync('git', ['-C', ws, ...a], { encoding: 'utf8' }).trim();
    git('init', '-q', '-b', 'main');
    const commit = (n: string) => {
      writeFileSync(join(ws, 'f'), n);
      git('add', '-A');
      git('-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', n);
    };
    commit('one');
    const checkpointTip = git('rev-parse', 'HEAD');
    commit('two');

    const scripts: string[] = [];
    const backend = {
      exec: (_h: unknown, cmd: string) => {
        scripts.push(cmd);
        const stdout = cmd.includes('rev-parse HEAD') ? `${checkpointTip}\n` : '';
        return Promise.resolve({ exitCode: 0, stdout, stderr: '' });
      },
      uploadFile: () => Promise.resolve(),
    };
    await seedCloudWorkspace({
      backend: backend as never,
      handle: {} as never,
      workspacePath: ws,
      branch: 'agentbox/b',
      overlay: true,
      skipCarryOver: true,
    });
    const delta = scripts.find((s) => s.includes('/tmp/agentbox-delta.bundle'));
    expect(delta).toBeDefined();
    expect(delta).toContain(
      `${BOX_REAL_GIT} -C /workspace fetch --no-tags /tmp/agentbox-delta.bundle`,
    );
  });
});
