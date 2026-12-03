import { describe, expect, it } from 'vitest';
import { parseLocalRepos } from '../app/(boxes)/lib/input';

describe('opts.localRepos', () => {
  it('accepts the list the CLI resolved', () => {
    const list = [
      { path: '', folder: '/home/u/shop', from: 'folder' },
      { path: 'web', folder: '/home/u/code/web', url: 'git@h:o/web.git', from: 'checkout' },
      { path: 'lib', url: 'git@h:o/lib.git', base: 'feature/x', from: 'clone', untrusted: true },
    ];
    expect(parseLocalRepos(list)).toEqual({ ok: true, value: list });
  });

  it.each([
    ['not a list', 'web', /must be an array/],
    ['a path with a slash', [{ path: 'a/b', folder: '/x', from: 'folder' }], /one folder name/],
    ['a dot path', [{ path: '..', folder: '/x', from: 'folder' }], /one folder name/],
    [
      'the root after another repo',
      [
        { path: 'a', folder: '/a', from: 'folder' },
        { path: '', folder: '/r', from: 'folder' },
      ],
      /root repo can only be the first/,
    ],
    [
      'a repeated path',
      [
        { path: 'a', folder: '/a', from: 'folder' },
        { path: 'a', folder: '/b', from: 'checkout' },
      ],
      /is repeated/,
    ],
    ['a relative folder', [{ path: 'a', folder: 'a', from: 'folder' }], /absolute path/],
    ['an unknown source', [{ path: 'a', folder: '/a', from: 'mirror' }], /from must be one of/],
    ['a clone with no url', [{ path: 'a', from: 'clone' }], /must be a clone with a url/],
    ['a checkout with no folder', [{ path: 'a', url: 'u', from: 'checkout' }], /must be a clone/],
    [
      'a non-boolean untrusted',
      [{ path: 'a', url: 'u', from: 'clone', untrusted: 'yes' }],
      /untrusted must be a boolean/,
    ],
    ['an option as base', [{ path: 'a', folder: '/a', base: '-x', from: 'folder' }], /branch name/],
  ])('refuses %s', (_label, value, message) => {
    const r = parseLocalRepos(value);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.message).toMatch(message);
  });
});
