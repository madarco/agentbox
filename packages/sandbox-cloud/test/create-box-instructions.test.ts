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
class Sentinel extends Error {}

vi.mock('@agentbox/sandbox-core', async (orig) => {
  const real = await orig<typeof import('@agentbox/sandbox-core')>();
  return {
    ...real,
    applyOwnerBoxInstructions: async (o: {
      exec: (argv: string[]) => Promise<unknown>;
      ownerUserId?: string | null;
    }) => {
      await o.exec(['echo', 'probe']);
      calls.push({ ownerUserId: o.ownerUserId });
      throw new Sentinel('stop here');
    },
  };
});

// No host relay in a unit test.
vi.mock('@agentbox/sandbox-docker', async (orig) => ({
  ...(await orig<typeof import('@agentbox/sandbox-docker')>()),
  ensureRelay: async () => undefined,
}));

const { createCloudProvider } = await import('../src/cloud-provider.js');

afterAll(() => rmSync(home, { recursive: true, force: true }));

describe('cloud create', () => {
  it("applies the owner's box instructions through the backend's exec", async () => {
    const repo = mkdtempSync(join(tmpdir(), 'abx-cloud-bi-repo-'));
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
    const execs: string[] = [];
    let destroyed = 0;
    const p = createCloudProvider({
      name: 'test-backend',
      provision: async () => ({ sandboxId: 'sb-bi' }),
      get: async () => null,
      start: async () => {},
      stop: async () => {},
      pause: async () => {},
      resume: async () => {},
      destroy: async () => {
        destroyed += 1;
      },
      state: async () => 'running',
      exec: async (_h, cmd) => {
        execs.push(String(cmd));
        return { exitCode: 0, stdout: '', stderr: '' };
      },
      uploadFile: async () => {},
      downloadFile: async () => {},
      listFiles: async () => [],
      previewUrl: async () => ({ url: 'https://x.example' }),
    });
    try {
      await expect(
        p.create({ workspacePath: repo, projectRoot: repo, name: 'bi', ownerUserId: 'alice' }),
      ).rejects.toBeInstanceOf(Sentinel);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
    expect(calls).toHaveLength(1);
    expect(calls[0]?.ownerUserId).toBe('alice');
    // The exec it was handed is the backend's own.
    expect(execs.some((c) => c.includes('probe'))).toBe(true);
    // A refused apply fails the create and tears the sandbox down.
    expect(destroyed).toBe(1);
  });
});
