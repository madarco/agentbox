import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';

// The create persists through ~/.agentbox (frozen at module load): a temp HOME.
const home = await vi.hoisted(async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const h = fs.mkdtempSync(path.join(os.tmpdir(), 'abx-create-bi-home-'));
  process.env['HOME'] = h;
  return h;
});

const calls = vi.hoisted(() => [] as Array<{ ownerUserId: unknown }>);
const dockerArgv = vi.hoisted(() => [] as string[][]);
class Sentinel extends Error {}

// Every docker call succeeds with no output: this test is about the wiring, not docker.
vi.mock('execa', async (orig) => {
  const real = await orig<typeof import('execa')>();
  const fake = (file: string, args: readonly string[] = [], opts?: object) => {
    if (file === 'docker') {
      dockerArgv.push([...args]);
      // No container of that name yet; everything else succeeds.
      const missing = args[0] === 'container' && args[1] === 'inspect';
      return Promise.resolve({
        exitCode: missing ? 1 : 0,
        stdout: '',
        stderr: '',
        failed: missing,
      });
    }
    return real.execa(file, args as string[], opts);
  };
  return { ...real, execa: fake };
});

vi.mock('@agentbox/sandbox-core', async (orig) => ({
  ...(await orig<typeof import('@agentbox/sandbox-core')>()),
  applyOwnerBoxInstructions: async (o: {
    exec: (argv: string[]) => Promise<unknown>;
    ownerUserId?: string | null;
  }) => {
    await o.exec(['echo', 'probe']);
    calls.push({ ownerUserId: o.ownerUserId });
    throw new Sentinel('stop here');
  },
}));

const { createBox } = await import('../src/create.js');

afterAll(() => rmSync(home, { recursive: true, force: true }));

describe('docker createBox', () => {
  it("applies the owner's box instructions through docker exec, before the bootstrap", async () => {
    const repo = mkdtempSync(join(tmpdir(), 'abx-docker-bi-repo-'));
    execFileSync('git', ['init', '-q', '-b', 'main', repo]);
    writeFileSync(join(repo, 'a.txt'), 'a');
    execFileSync('git', ['-C', repo, 'add', '.']);
    execFileSync('git', [
      '-C',
      repo,
      '-c',
      'user.name=t',
      '-c',
      'user.email=t@example.com',
      'commit',
      '-qm',
      'a',
    ]);
    const steps: string[] = [];
    try {
      await expect(
        createBox({
          workspacePath: repo,
          useSnapshot: false,
          name: 'bi',
          ownerUserId: 'alice',
          // An agentless box: no agent module to register.
          agents: [],
          onStep: (s) => {
            steps.push(s);
          },
        }),
      ).rejects.toBeInstanceOf(Sentinel);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
    expect(calls).toEqual([{ ownerUserId: 'alice' }]);
    expect(dockerArgv.some((a) => a[0] === 'exec' && a.includes('probe'))).toBe(true);
    expect(steps).not.toContain('bootstrap');
  });
});
