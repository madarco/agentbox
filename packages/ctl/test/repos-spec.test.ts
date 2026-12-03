import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  defaultRepoPath,
  isValidRepoBase,
  loadReposSpec,
  parseReposRaw,
  parseReposSection,
  ReposConfigError,
} from '../src/repos-spec.js';

describe('parseReposRaw', () => {
  it('takes url, path, base and primary', () => {
    expect(
      parseReposRaw([
        { url: 'git@github.com:acme/api.git', path: 'api', primary: true },
        { url: 'git@github.com:acme/web.git', path: 'web', base: 'develop' },
      ]),
    ).toEqual([
      { url: 'git@github.com:acme/api.git', path: 'api', primary: true },
      { url: 'git@github.com:acme/web.git', path: 'web', base: 'develop' },
    ]);
  });

  it('names the folder after the repo when path is left out', () => {
    expect(parseReposRaw([{ url: 'https://github.com/acme/web.git' }])).toEqual([
      { url: 'https://github.com/acme/web.git', path: 'web' },
    ]);
    expect(parseReposRaw([{ url: '/srv/git/lib.git' }])[0]?.path).toBe('lib');
  });

  it.each([
    [[{ url: 'x', path: '../up' }], /path must be one folder/],
    [[{ url: 'x', path: 'a/b' }], /path must be one folder/],
    [[{ url: 'x', path: '.hidden' }], /path must be one folder/],
    [[{ url: 'x', path: '..' }], /path must be one folder/],
    [[{ url: '' }], /url must be a non-empty string/],
    [[{ path: 'web' }], /url must be a non-empty string/],
    [
      [
        { url: 'a', path: 'web' },
        { url: 'b', path: 'web' },
      ],
      /used by another repo/,
    ],
    [
      [
        { url: 'a', path: 'x', primary: true },
        { url: 'b', path: 'y', primary: true },
      ],
      /at most one entry may be primary/,
    ],
    [[{ url: 'a', path: 'x', branch: 'main' }], /unknown key "branch"/],
    [[{ url: 'a', path: 'x', base: 'two words' }], /base must be a branch name/],
    [[{ url: 'a', path: 'x', primary: 'yes' }], /primary must be true or false/],
    ['web', /repos must be a list/],
  ])('refuses %j', (raw, message) => {
    expect(() => parseReposRaw(raw)).toThrow(ReposConfigError);
    expect(() => parseReposRaw(raw)).toThrow(message);
  });

  it('an absent or empty key is not a list', () => {
    expect(parseReposSection('services: {}\n')).toBeUndefined();
    expect(parseReposSection('repos: []\n')).toEqual([]);
  });
});

describe('defaultRepoPath / isValidRepoBase', () => {
  it.each([
    ['git@github.com:acme/web.git', 'web'],
    ['https://github.com/acme/web/', 'web'],
    ['ssh://git@host:22/acme/api', 'api'],
    ['host:repo.git', 'repo'],
  ])('%s -> %s', (url, path) => {
    expect(defaultRepoPath(url)).toBe(path);
  });

  it('accepts branch names, refuses what git refuses', () => {
    expect(isValidRepoBase('feature/x')).toBe(true);
    expect(isValidRepoBase('develop')).toBe(true);
    for (const bad of ['-x', 'a..b', 'a b', 'x:y', 'x.lock', 'x/', 'a@{1}']) {
      expect(isValidRepoBase(bad)).toBe(false);
    }
  });
});

describe('loadReposSpec', () => {
  it('reads only the top file, warning about an included one', async () => {
    const root = mkdtempSync(join(tmpdir(), 'repos-spec-'));
    mkdirSync(join(root, 'web'));
    writeFileSync(
      join(root, 'agentbox.yaml'),
      'include: [web/agentbox.yaml]\nrepos:\n  - url: git@github.com:acme/web.git\n',
    );
    writeFileSync(join(root, 'web', 'agentbox.yaml'), 'repos:\n  - url: git@x:o/other.git\n');
    const warnings: string[] = [];
    const decls = await loadReposSpec(root, (w) => warnings.push(w));
    expect(decls).toEqual([{ url: 'git@github.com:acme/web.git', path: 'web' }]);
    expect(warnings).toEqual([
      'web/agentbox.yaml: repos: is only read from the top agentbox.yaml; ignored',
    ]);
  });

  it('is undefined with no agentbox.yaml', async () => {
    expect(await loadReposSpec(mkdtempSync(join(tmpdir(), 'repos-spec-')))).toBeUndefined();
  });
});
