import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { projectRepoRef } from '../src/control-plane/project-subdir.js';

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function repoWithOrigin(origin: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'repo-ref-'));
  dirs.push(dir);
  execFileSync('git', ['init', '-q', dir]);
  execFileSync('git', ['-C', dir, 'remote', 'add', 'origin', origin]);
  return dir;
}

describe('projectRepoRef (hub-checkpoints-plan)', () => {
  it("never sends an https origin's credentials, and keeps the folder", async () => {
    const dir = repoWithOrigin('https://user:ghp_s3cret@github.com/acme/widgets.git');
    mkdirSync(join(dir, 'packages', 'api'), { recursive: true });
    expect(await projectRepoRef(join(dir, 'packages', 'api'))).toEqual({
      repo: 'https://github.com/acme/widgets.git',
      subdir: 'packages/api',
    });
  });

  it('keeps the ssh form as it is', async () => {
    const dir = repoWithOrigin('git@github.com:acme/widgets.git');
    expect(await projectRepoRef(dir)).toEqual({ repo: 'git@github.com:acme/widgets.git' });
  });

  it('has nothing to send without an origin', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'repo-ref-'));
    dirs.push(dir);
    execFileSync('git', ['init', '-q', dir]);
    expect(await projectRepoRef(dir)).toBeUndefined();
  });
});
