import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { pickFreshBranchAcross } from '../src/git-detect.js';

const made: string[] = [];
afterEach(() => {
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true });
});

function repo(branches: string[] = []): string {
  const dir = mkdtempSync(join(tmpdir(), 'agentbox-pfba-'));
  made.push(dir);
  const env = {
    ...process.env,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_AUTHOR_NAME: 't',
    GIT_AUTHOR_EMAIL: 't@example.invalid',
    GIT_COMMITTER_NAME: 't',
    GIT_COMMITTER_EMAIL: 't@example.invalid',
  };
  spawnSync('git', ['init', '-q', '-b', 'main', dir], { env });
  spawnSync('git', ['-C', dir, 'commit', '--allow-empty', '-qm', 'i'], { env });
  for (const b of branches) spawnSync('git', ['-C', dir, 'branch', b], { env });
  return dir;
}

describe('pickFreshBranchAcross', () => {
  it('returns the base when it is free everywhere', async () => {
    expect(await pickFreshBranchAcross([repo(), repo()], 'agentbox/foo')).toBe('agentbox/foo');
  });

  it('bumps for every repo when the name is taken in only one', async () => {
    const taken = repo(['agentbox/foo', 'agentbox/foo-2']);
    expect(await pickFreshBranchAcross([repo(), taken], 'agentbox/foo')).toBe('agentbox/foo-3');
  });
});
