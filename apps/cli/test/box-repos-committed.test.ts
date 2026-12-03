import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execa } from 'execa';
import { describe, expect, it } from 'vitest';
import { BoxReposError, isNetworkRepoUrl, resolveCreateRepos } from '../src/lib/box-repos.js';
import { approveCommittedOnTerminal } from '../src/lib/box-repos-cli.js';

describe('isNetworkRepoUrl', () => {
  it.each([
    'https://github.com/acme/web.git',
    'ssh://git@github.com:22/acme/web.git',
    'git@github.com:acme/web.git',
    'github.com:acme/web.git',
    'git@host.example:/srv/web.git',
  ])('accepts %s', (url) => {
    expect(isNetworkRepoUrl(url)).toBe(true);
  });

  it.each([
    '/home/u/.password-store',
    '../../secrets',
    './web',
    '~/code/web',
    'file:///srv/web.git',
    'ext::sh -c touch% /tmp/x',
    'fd::17',
    'http://h/o/r.git',
    'git://h/o/r.git',
    'C:/repo',
    'https://h/o/r.git x',
  ])('refuses %s', (url) => {
    expect(isNetworkRepoUrl(url)).toBe(false);
  });
});

describe('approveCommittedOnTerminal', () => {
  const urls = ['git@h:o/web.git'];
  it('--carry-yes answers it', async () => {
    expect(await approveCommittedOnTerminal(urls, true, false)).toBe(true);
  });
  it('no terminal and no --carry-yes refuses', async () => {
    await expect(approveCommittedOnTerminal(urls, false, false)).rejects.toThrow(/--carry-yes/);
  });
  it('asks on a terminal, listing each URL', async () => {
    let asked = '';
    const answer = await approveCommittedOnTerminal(urls, false, true, (m) => {
      asked = m;
      return Promise.resolve(false);
    });
    expect(answer).toBe(false);
    expect(asked).toContain('git@h:o/web.git');
  });
});

async function repoWith(yaml: string): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), 'committed-repos-'));
  await execa('git', ['init', '-q', '-b', 'main', dir]);
  writeFileSync(join(dir, 'agentbox.yaml'), yaml);
  return dir;
}

const base = {
  flags: undefined,
  cwd: '/',
  isDocker: false,
  registry: () => Promise.resolve([] as string[]),
  onWarn: () => {},
};

describe('a committed repos: (root layout)', () => {
  it('refuses a local path, file: or a transport', async () => {
    for (const url of ['../../.password-store', '/srv/secret.git', 'file:///srv/x', 'ext::sh']) {
      const ws = await repoWith(`repos:\n  - url: "${url}"\n    path: x\n`);
      await expect(
        resolveCreateRepos({
          ...base,
          workspace: ws,
          approveCommitted: () => Promise.resolve(true),
        }),
      ).rejects.toThrow(/not network URLs/);
    }
  });

  it('is refused with nothing to ask, and when not approved', async () => {
    const ws = await repoWith('repos:\n  - url: git@h.example:o/web.git\n');
    await expect(resolveCreateRepos({ ...base, workspace: ws })).rejects.toThrow(
      /needs your approval: create the box from the CLI/,
    );
    await expect(
      resolveCreateRepos({
        ...base,
        workspace: ws,
        approveCommitted: () => Promise.resolve(false),
      }),
    ).rejects.toThrow(BoxReposError);
  });

  it('once approved, marks its entries untrusted', async () => {
    const ws = await repoWith('repos:\n  - url: git@h.example:o/web.git\n');
    const seen: string[][] = [];
    const repos = await resolveCreateRepos({
      ...base,
      workspace: ws,
      approveCommitted: (urls) => {
        seen.push(urls);
        return Promise.resolve(true);
      },
    });
    expect(seen).toEqual([['git@h.example:o/web.git']]);
    expect(repos).toEqual([
      { path: '', folder: ws, from: 'folder' },
      { path: 'web', url: 'git@h.example:o/web.git', from: 'clone', untrusted: true },
    ]);
  });
});

describe("a folder of clones' own file", () => {
  it('is used without a question, local paths included', async () => {
    const ws = mkdtempSync(join(tmpdir(), 'folder-of-clones-'));
    mkdirSync(join(ws, 'notes'));
    writeFileSync(join(ws, 'agentbox.yaml'), 'repos:\n  - url: /srv/git/lib.git\n');
    const repos = await resolveCreateRepos({
      ...base,
      workspace: ws,
      approveCommitted: () => Promise.reject(new Error('must not ask')),
    });
    expect(repos).toEqual([{ path: 'lib', url: '/srv/git/lib.git', from: 'clone' }]);
  });
});
