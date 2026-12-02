import { mkdirSync, mkdtempSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execa } from 'execa';
import { describe, expect, it } from 'vitest';
import {
  batchSshCommand,
  hostCloneArgs,
  sweepOrphanRepoClones,
  unpushedCloneBranches,
} from '../src/repo-clones.js';

const git = (cwd: string, ...args: string[]) =>
  execa('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { cwd });

describe('hostCloneArgs', () => {
  it('limits an entry from a committed file to https and ssh', () => {
    expect(
      hostCloneArgs(
        { path: 'web', url: 'git@h:o/web.git', base: 'dev', from: 'clone', untrusted: true },
        '/c/web',
      ),
    ).toEqual([
      '-c',
      'protocol.allow=never',
      '-c',
      'protocol.https.allow=always',
      '-c',
      'protocol.ssh.allow=always',
      'clone',
      '--branch',
      'dev',
      '--',
      'git@h:o/web.git',
      '/c/web',
    ]);
  });

  it('leaves a URL the user typed alone', () => {
    expect(hostCloneArgs({ path: 'lib', url: '/srv/lib.git', from: 'clone' }, '/c/lib')).toEqual([
      'clone',
      '--',
      '/srv/lib.git',
      '/c/lib',
    ]);
  });
});

describe('batchSshCommand', () => {
  it('appends BatchMode to the user ssh command, else to ssh', () => {
    expect(batchSshCommand(undefined)).toBe('ssh -o BatchMode=yes');
    expect(batchSshCommand('  ')).toBe('ssh -o BatchMode=yes');
    expect(batchSshCommand('ssh -i ~/.ssh/work')).toBe('ssh -i ~/.ssh/work -o BatchMode=yes');
  });
});

describe('unpushedCloneBranches', () => {
  it('names a box branch with commits its origin lacks, not a pushed one', async () => {
    const root = mkdtempSync(join(tmpdir(), 'repo-clones-'));
    const remote = join(root, 'remote.git');
    await execa('git', ['init', '-q', '--bare', '-b', 'main', remote]);
    const seed = join(root, 'seed');
    mkdirSync(seed);
    await git(seed, 'init', '-q', '-b', 'main');
    await git(seed, 'commit', '-q', '--allow-empty', '-m', 'init');
    await git(seed, 'push', '-q', remote, 'main');
    const clones = join(root, 'box');
    mkdirSync(clones);
    await execa('git', ['clone', '-q', remote, join(clones, 'web')]);
    const web = join(clones, 'web');
    expect(await unpushedCloneBranches(clones)).toEqual([]);
    await git(web, 'branch', 'agentbox/b');
    expect(await unpushedCloneBranches(clones)).toEqual([]);
    await git(web, 'checkout', '-q', 'agentbox/b');
    await git(web, 'commit', '-q', '--allow-empty', '-m', 'host-only');
    expect(await unpushedCloneBranches(clones)).toEqual([`${web} (agentbox/b)`]);
    await git(web, 'push', '-q', 'origin', 'agentbox/b');
    expect(await unpushedCloneBranches(clones)).toEqual([]);
  });

  it('is empty for a box with no clones', async () => {
    expect(await unpushedCloneBranches('/nonexistent/clones')).toEqual([]);
  });
});

describe('sweepOrphanRepoClones', () => {
  it('drops only old folders no box record names', async () => {
    const root = mkdtempSync(join(tmpdir(), 'repo-clones-root-'));
    for (const id of ['known', 'orphan', 'fresh']) mkdirSync(join(root, id));
    const old = (Date.now() - 2 * 60 * 60_000) / 1000;
    utimesSync(join(root, 'known'), old, old);
    utimesSync(join(root, 'orphan'), old, old);
    const removed = await sweepOrphanRepoClones(new Set(['known']), 60 * 60_000, Date.now(), root);
    expect(removed).toEqual([join(root, 'orphan')]);
  });
});
