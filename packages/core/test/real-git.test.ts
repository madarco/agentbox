import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { BOX_REAL_GIT, resolveRealGit } from '../src/real-git.js';

const SHIM = resolve(__dirname, '../../sandbox-docker/scripts/git-shim');

describe('resolveRealGit', () => {
  let root: string;
  let shimDir: string;
  let realDir: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'real-git-'));
    shimDir = join(root, 'local-bin');
    realDir = join(root, 'bin');
    mkdirSync(shimDir);
    mkdirSync(realDir);
    // The actual shim, so the test breaks if its header ever stops carrying
    // the marker the resolver looks for.
    copyFileSync(SHIM, join(shimDir, 'git'));
    chmodSync(join(shimDir, 'git'), 0o755);
    writeFileSync(join(realDir, 'git'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it.skipIf(process.platform === 'win32')('skips the box git shim that is first on PATH', () => {
    expect(resolveRealGit({ PATH: `${shimDir}:${realDir}` })).toBe(join(realDir, 'git'));
  });

  it.skipIf(process.platform === 'win32')('takes the first git when it is not the shim', () => {
    expect(resolveRealGit({ PATH: `${realDir}:${shimDir}` })).toBe(join(realDir, 'git'));
  });

  it.skipIf(process.platform === 'win32')('skips a non-executable git', () => {
    chmodSync(join(realDir, 'git'), 0o644);
    expect(resolveRealGit({ PATH: realDir })).not.toBe(join(realDir, 'git'));
  });

  it('honours AGENTBOX_REAL_GIT_PATH, as the shim and ctl do', () => {
    expect(
      resolveRealGit({ PATH: `${shimDir}:${realDir}`, AGENTBOX_REAL_GIT_PATH: '/opt/git/bin/git' }),
    ).toBe('/opt/git/bin/git');
  });

  it('takes a relative override as given, as the shim does', () => {
    expect(resolveRealGit({ PATH: shimDir, AGENTBOX_REAL_GIT_PATH: 'git-real' })).toBe('git-real');
  });

  it.skipIf(process.platform === 'win32')('skips relative PATH entries', () => {
    expect(resolveRealGit({ PATH: `bin:${realDir}` })).toBe(join(realDir, 'git'));
  });

  it.skipIf(process.platform === 'win32')(
    'falls back to the box real git, never the shim, when only the shim is on PATH',
    () => {
      // Bare `git` here would be the shim: a direct-mode push would loop on it.
      const boxGit =
        existsSync(BOX_REAL_GIT) &&
        !readFileSync(BOX_REAL_GIT).subarray(0, 512).includes('agentbox `git` shim');
      expect(resolveRealGit({ PATH: shimDir })).toBe(boxGit ? BOX_REAL_GIT : 'git');
    },
  );
});
