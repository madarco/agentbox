import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { seedCloudWorkspace } from '../src/sync/workspace-seed.js';

function repo(dir: string): void {
  mkdirSync(dir, { recursive: true });
  const git = (...a: string[]) => execFileSync('git', ['-C', dir, ...a], { stdio: 'ignore' });
  git('init', '-q', '-b', 'main');
  writeFileSync(join(dir, 'f'), 'x');
  git('add', '-A');
  git('-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'i');
}

describe('checkpoint restore of a folder of clones', () => {
  it('refreshes the top agentbox.yaml, and only that loose file', async () => {
    const ws = mkdtempSync(join(tmpdir(), 'overlay-top-'));
    repo(join(ws, 'api'));
    repo(join(ws, 'web'));
    writeFileSync(join(ws, 'agentbox.yaml'), 'services: {}\n');
    writeFileSync(join(ws, 'notes.txt'), 'loose');
    const uploads: string[] = [];
    const backend = {
      exec: () => Promise.resolve({ exitCode: 0, stdout: '', stderr: '' }),
      uploadFile: (_h: unknown, _local: string, remote: string) => {
        uploads.push(remote);
        return Promise.resolve();
      },
    };
    await seedCloudWorkspace({
      backend: backend as never,
      handle: {} as never,
      workspacePath: ws,
      branch: 'agentbox/b',
      overlay: true,
      skipCarryOver: true,
    });
    expect(uploads).toContain('/workspace/agentbox.yaml');
    expect(uploads.some((u) => u.endsWith('notes.txt'))).toBe(false);
  });

  it("removes the snapshot's top agentbox.yaml when the folder has none", async () => {
    const ws = mkdtempSync(join(tmpdir(), 'overlay-top-'));
    repo(join(ws, 'api'));
    repo(join(ws, 'web'));
    const uploads: string[] = [];
    const scripts: string[] = [];
    const backend = {
      exec: (_h: unknown, cmd: string) => {
        scripts.push(cmd);
        return Promise.resolve({ exitCode: 0, stdout: '', stderr: '' });
      },
      uploadFile: (_h: unknown, _local: string, remote: string) => {
        uploads.push(remote);
        return Promise.resolve();
      },
    };
    await seedCloudWorkspace({
      backend: backend as never,
      handle: {} as never,
      workspacePath: ws,
      branch: 'agentbox/b',
      overlay: true,
      skipCarryOver: true,
    });
    expect(uploads).not.toContain('/workspace/agentbox.yaml');
    expect(scripts.some((c) => c.includes('rm -f /workspace/agentbox.yaml'))).toBe(true);
  });
});
