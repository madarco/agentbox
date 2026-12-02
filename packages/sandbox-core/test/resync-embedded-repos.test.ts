import { execa } from 'execa';
import { mkdtemp, rm, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { dropEmbeddedRepos, makeHostGitPorts } from '../src/sync/concerns/git.js';

const git = (cwd: string, ...args: string[]) =>
  execa('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-C', cwd, ...args]);

describe('dropEmbeddedRepos', () => {
  it('drops a dir entry that is a repo of its own, keeps everything else', () => {
    const repos = new Set(['api', 'libs/x']);
    expect(
      dropEmbeddedRepos(['api/', 'notes.md', 'apix/a', 'libs/x/', 'docs/'], (d) => repos.has(d)),
    ).toEqual(['notes.md', 'apix/a', 'docs/']);
  });
});

describe('listHostUntracked', () => {
  let dir = '';
  afterEach(async () => {
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  it('never lists a clone made in the host folder after create, nor its .git', async () => {
    dir = await mkdtemp(join(tmpdir(), 'abx-embedded-'));
    await git(dir, 'init', '-q');
    await writeFile(join(dir, 'tracked.txt'), 'x');
    await git(dir, 'add', '-A');
    await git(dir, 'commit', '-qm', 'init');
    // A later clone the root does not ignore, plus an ordinary untracked file.
    await mkdir(join(dir, 'api'));
    await git(join(dir, 'api'), 'init', '-q');
    await writeFile(join(dir, 'api', 'a.txt'), 'a');
    await writeFile(join(dir, 'new.txt'), 'n');

    const listed = await makeHostGitPorts().listHostUntracked(dir);
    expect(listed).toContain('new.txt');
    expect(listed.some((p) => p === 'api/' || p.startsWith('api/'))).toBe(false);
  });
});
