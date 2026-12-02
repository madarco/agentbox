import { describe, expect, it } from 'vitest';
import {
  BoxReposError,
  describeBoxRepos,
  parseRepoFlag,
  requestsFromFlags,
  resolveBoxRepos,
  type RepoRequest,
  type ResolveProbes,
} from '../src/lib/box-repos.js';

describe('parseRepoFlag', () => {
  it.each([
    ['git@github.com:acme/web.git', { source: 'git@github.com:acme/web.git' }],
    ['git@github.com:acme/web.git:site', { source: 'git@github.com:acme/web.git', path: 'site' }],
    [
      'git@github.com:acme/web.git@develop',
      { source: 'git@github.com:acme/web.git', base: 'develop' },
    ],
    [
      'git@github.com:acme/web.git:site@feature/x',
      { source: 'git@github.com:acme/web.git', path: 'site', base: 'feature/x' },
    ],
    ['https://github.com/acme/web', { source: 'https://github.com/acme/web' }],
    ['https://user@host.example/o/r.git', { source: 'https://user@host.example/o/r.git' }],
    [
      'https://user@host.example/o/r.git:r2@main',
      { source: 'https://user@host.example/o/r.git', path: 'r2', base: 'main' },
    ],
    ['ssh://git@host.example:2222/o/r', { source: 'ssh://git@host.example:2222/o/r' }],
    [
      'ssh://git@host.example:2222/o/r:lib',
      { source: 'ssh://git@host.example:2222/o/r', path: 'lib' },
    ],
    // An scp URL with no `/` in its path cannot take a `:<path>`.
    ['host:repo', { source: 'host:repo' }],
    ['../web', { source: '../web' }],
    ['../web:site@main', { source: '../web', path: 'site', base: 'main' }],
    ['/srv/git/lib.git@v2', { source: '/srv/git/lib.git', base: 'v2' }],
    ['web@dev', { source: 'web', base: 'dev' }],
    ['https://h.example/@scope/app.git', { source: 'https://h.example/@scope/app.git' }],
    [
      'https://h.example/@scope/app.git@main',
      { source: 'https://h.example/@scope/app.git', base: 'main' },
    ],
  ])('%s', (raw, want) => {
    expect(parseRepoFlag(raw)).toEqual(want);
  });

  it('refuses an empty value and a bad base', () => {
    expect(() => parseRepoFlag('  ')).toThrow(BoxReposError);
    expect(() => parseRepoFlag('git@h:o/r.git@a..b')).toThrow(/not a branch name/);
  });
});

describe('requestsFromFlags', () => {
  it('resolves folders against the cwd and names them after the folder', () => {
    expect(
      requestsFromFlags(
        [{ source: '../web' }, { source: 'git@h:o/api.git', path: 'svc', base: 'dev' }],
        '/home/u/code/shop',
      ),
    ).toEqual([
      { folder: '/home/u/code/web', path: 'web' },
      { url: 'git@h:o/api.git', path: 'svc', base: 'dev' },
    ]);
  });

  it('refuses two repos on one path', () => {
    expect(() =>
      requestsFromFlags([{ source: 'git@h:o/web.git' }, { source: 'git@h:p/web.git' }], '/x'),
    ).toThrow(/two repos would land in \/workspace\/web/);
  });
});

/** A fake machine: repos by folder with their key, registry rows, tracked paths. */
function probes(opts: {
  repos: Record<string, string | undefined>;
  registry?: Record<string, string[]>;
  tracked?: string[];
  plain?: string[];
  branches?: Record<string, string[]>;
}): ResolveProbes {
  return {
    isRepo: (dir) => Promise.resolve(dir.replace(/\/+$/, '') in opts.repos),
    folderKey: (dir) => Promise.resolve(opts.repos[dir]),
    urlKey: (url) => Promise.resolve(`key:${url}`),
    tracked: (_root, path) => Promise.resolve((opts.tracked ?? []).includes(path)),
    registryFolders: (key) => Promise.resolve(opts.registry?.[key] ?? []),
    hasLocalBranch: (dir, name) =>
      Promise.resolve((opts.branches?.[dir] ?? ['main']).includes(name)),
    exists: (p) => p in opts.repos || (opts.plain ?? []).includes(p),
    same: (a, b) => a.replace(/\/+$/, '') === b.replace(/\/+$/, ''),
  };
}

const WS = '/pc/shop';
const resolve = (
  requests: RepoRequest[],
  p: ResolveProbes,
  isDocker = true,
  scanned: { relPathFromWorkspace: string; kind: 'root' | 'nested' }[] = [],
) => resolveBoxRepos({ workspace: WS, requests, isDocker, probes: p, origin: 'repos:', scanned });

describe('resolveBoxRepos', () => {
  it('root layout: the root first, then each extra from the folder at its path', async () => {
    const p = probes({ repos: { [WS]: 'key:root', [`${WS}/web`]: 'key:git@h:o/web.git' } });
    const { repos } = await resolve([{ url: 'git@h:o/web.git', path: 'web' }], p);
    expect(repos).toEqual([
      { path: '', folder: WS, from: 'folder' },
      { path: 'web', folder: `${WS}/web`, url: 'git@h:o/web.git', from: 'folder' },
    ]);
  });

  it("falls back to this machine's checkout from the registry", async () => {
    const p = probes({
      repos: { [WS]: 'key:root', '/pc/elsewhere/web': 'key:git@h:o/web.git' },
      registry: { 'key:git@h:o/web.git': ['/pc/gone', '/pc/elsewhere/web'] },
      branches: { '/pc/elsewhere/web': ['main', 'dev'] },
    });
    const { repos } = await resolve([{ url: 'git@h:o/web.git', path: 'web', base: 'dev' }], p);
    expect(repos[1]).toEqual({
      path: 'web',
      folder: '/pc/elsewhere/web',
      url: 'git@h:o/web.git',
      base: 'dev',
      from: 'checkout',
    });
  });

  it('skips a registry row whose folder now holds another repo', async () => {
    const p = probes({
      repos: { [WS]: 'key:root', '/pc/old': 'key:other' },
      registry: { 'key:git@h:o/web.git': ['/pc/old'] },
    });
    await expect(resolve([{ url: 'git@h:o/web.git', path: 'web' }], p)).rejects.toThrow(
      'docker boxes need a local checkout of key:git@h:o/web.git; clone it or use a cloud provider',
    );
  });

  it('no checkout: docker refuses, cloud clones', async () => {
    const p = probes({ repos: { [WS]: 'key:root' } });
    await expect(resolve([{ url: 'git@h:o/web.git', path: 'web' }], p)).rejects.toThrow(
      /docker boxes need a local checkout/,
    );
    const { repos } = await resolve([{ url: 'git@h:o/web.git', path: 'web' }], p, false);
    expect(repos[1]).toEqual({ path: 'web', url: 'git@h:o/web.git', from: 'clone' });
  });

  it('refuses a folder at the path that is not that repo', async () => {
    const other = probes({ repos: { [WS]: 'key:root', [`${WS}/web`]: 'key:other' } });
    await expect(resolve([{ url: 'git@h:o/web.git', path: 'web' }], other, false)).rejects.toThrow(
      /is not a checkout of git@h:o\/web.git/,
    );
    const plain = probes({ repos: { [WS]: 'key:root' }, plain: [`${WS}/web`] });
    await expect(resolve([{ url: 'git@h:o/web.git', path: 'web' }], plain, false)).rejects.toThrow(
      /would replace it/,
    );
  });

  it('root layout: a tracked path or a primary mark is refused', async () => {
    const p = probes({ repos: { [WS]: 'key:root' }, tracked: ['docs'] });
    await expect(resolve([{ url: 'git@h:o/web.git', path: 'docs' }], p, false)).rejects.toThrow(
      /docs is a tracked path/,
    );
    await expect(
      resolve([{ url: 'git@h:o/web.git', path: 'web', primary: true }], p, false),
    ).rejects.toThrow(/always the primary/);
  });

  it('folder of clones: the primary first, the rest by path', async () => {
    const p = probes({
      repos: {
        [`${WS}/api`]: 'key:git@h:o/api.git',
        [`${WS}/web`]: 'key:git@h:o/web.git',
        [`${WS}/lib`]: 'key:git@h:o/lib.git',
      },
    });
    const reqs: RepoRequest[] = [
      { url: 'git@h:o/web.git', path: 'web' },
      { url: 'git@h:o/lib.git', path: 'lib' },
      { url: 'git@h:o/api.git', path: 'api', primary: true },
    ];
    expect((await resolve(reqs, p)).repos.map((r) => r.path)).toEqual(['api', 'lib', 'web']);
    const unmarked = reqs.map((r) => ({ url: r.url, path: r.path }));
    expect((await resolve(unmarked, p)).repos.map((r) => r.path)).toEqual(['api', 'lib', 'web']);
  });

  it('warns about a scanned repo the list leaves out', async () => {
    const p = probes({
      repos: { [`${WS}/api`]: 'key:git@h:o/api.git', [`${WS}/old`]: 'key:old' },
    });
    const { warnings } = await resolve([{ url: 'git@h:o/api.git', path: 'api' }], p, true, [
      { relPathFromWorkspace: 'api', kind: 'nested' },
      { relPathFromWorkspace: 'old', kind: 'nested' },
    ]);
    expect(warnings).toEqual([
      'old: a repo in this folder that repos: does not list; left out of the box',
    ]);
  });

  it('a folder named directly: a checkout elsewhere, or the folder here', async () => {
    const p = probes({ repos: { [WS]: 'key:root', '/pc/web': 'key:w', [`${WS}/api`]: 'key:a' } });
    const { repos } = await resolve(
      [
        { folder: '/pc/web', path: 'web' },
        { folder: `${WS}/api`, path: 'api' },
      ],
      p,
    );
    expect(repos.slice(1)).toEqual([
      { path: 'web', folder: '/pc/web', from: 'checkout' },
      { path: 'api', folder: `${WS}/api`, from: 'folder' },
    ]);
    await expect(resolve([{ folder: '/pc/none', path: 'none' }], p)).rejects.toThrow(
      /not a git checkout/,
    );
  });
});

describe('resolveBoxRepos: base', () => {
  it('a checkout must have the base as a local branch', async () => {
    const p = probes({
      repos: { [WS]: 'key:root', [`${WS}/web`]: 'key:git@h:o/web.git' },
      branches: { [`${WS}/web`]: ['main'] },
    });
    await expect(
      resolve([{ url: 'git@h:o/web.git', path: 'web', base: 'develop' }], p),
    ).rejects.toThrow(`${WS}/web has no local branch develop`);
  });

  it('a clone takes the base from the remote, unchecked here', async () => {
    const p = probes({ repos: { [WS]: 'key:root' } });
    const { repos } = await resolve(
      [{ url: 'git@h:o/web.git', path: 'web', base: 'develop' }],
      p,
      false,
    );
    expect(repos[1]).toMatchObject({ from: 'clone', base: 'develop' });
  });

  it('a folder named with a trailing slash is the folder here', async () => {
    const p = probes({ repos: { [WS]: 'key:root', [`${WS}/api`]: 'key:a' } });
    const { repos } = await resolve([{ folder: `${WS}/api/`, path: 'api' }], p);
    expect(repos[1]).toEqual({ path: 'api', folder: `${WS}/api`, from: 'folder' });
  });
});

describe('describeBoxRepos', () => {
  it('names where each repo comes from', () => {
    expect(
      describeBoxRepos(
        [
          { path: '', folder: '/h/shop', from: 'folder' },
          { path: 'web', folder: '/h/code/web', from: 'checkout' },
          { path: 'lib', url: 'git@h:o/lib.git', base: 'v2', from: 'clone' },
        ],
        '/h',
      ),
    ).toEqual([
      '/workspace      this folder',
      '/workspace/web  ~/code/web (checkout)',
      '/workspace/lib  cloned from git@h:o/lib.git at v2',
    ]);
  });
});
