import { describe, expect, it } from 'vitest';
import { deriveRepoLabel, projectBaseName, projectNames } from '../src/index.js';

const name = (s: { folder?: string; originUrl?: string }) =>
  projectBaseName({ ...s, fallback: 'box-1' });

describe('projectBaseName', () => {
  it('is the folder name, whatever the repo: a subfolder is its own project', () => {
    expect(name({ folder: '/home/u/app', originUrl: 'git@github.com:o/r.git' })).toBe('app');
    expect(name({ folder: '/home/u/r/examples/demo', originUrl: 'git@github.com:o/r.git' })).toBe(
      'demo',
    );
  });

  it('is the repo for a worker clone or no folder', () => {
    const originUrl = 'https://github.com/o/r.git';
    expect(name({ folder: '/tmp/agentbox-hub-worker-1', originUrl })).toBe('o/r');
    expect(name({ folder: '/tmp/agentbox-cp-worker-1', originUrl })).toBe('o/r');
    expect(name({ originUrl })).toBe('o/r');
  });

  it('falls back when nothing names it', () => {
    expect(name({ folder: '/tmp/agentbox-hub-worker-1' })).toBe('box-1');
    expect(name({ folder: '' })).toBe('box-1');
    expect(name({ folder: '/' })).toBe('box-1');
  });

  it('never shows a credential', () => {
    expect(name({ originUrl: 'https://tok@host.example/r.git' })).toBe('r');
    expect(name({ originUrl: 'https://u:tok@host.example/o/r.git' })).toBe('o/r');
    expect(name({ originUrl: 'https://tok@host.example/r.git?token=t' })).toBe('r');
    expect(name({ originUrl: 'https://tok@host.example' })).toBe('host.example');
    expect(name({ originUrl: '/srv/git/r.git' })).toBe('r');
  });
});

describe('deriveRepoLabel', () => {
  it('strips userinfo, query and fragment when there is no owner/repo', () => {
    expect(deriveRepoLabel('https://tok@host.example/r.git')).toBe('https://host.example/r.git');
    expect(deriveRepoLabel('https://u:p@host.example/r.git?token=t#x')).toBe(
      'https://host.example/r.git',
    );
    expect(deriveRepoLabel('ssh://u:p@host.example/r.git')).toBe('ssh://host.example/r.git');
    expect(deriveRepoLabel('tok@host.example:r.git')).toBe('host.example:r.git');
    expect(deriveRepoLabel('https://u:p@ss@host.example/r.git')).toBe('https://host.example/r.git');
    expect(deriveRepoLabel('not a url')).toBe('not a url');
  });

  it('reads owner/repo past them', () => {
    expect(deriveRepoLabel('https://tok@host.example/o/r.git?token=t')).toBe('o/r');
    expect(deriveRepoLabel('git@host.example:o/r.git?token=t')).toBe('o/r');
  });
});

describe('projectNames', () => {
  const named = (...s: { id: string; folder?: string; originUrl?: string }[]) =>
    Object.fromEntries(projectNames(s.map((x) => ({ ...x, fallback: x.id }))));

  it('adds parents to every project of a clash, as many as it takes', () => {
    expect(
      named(
        { id: 'a', folder: '/r/app/src' },
        { id: 'b', folder: '/r/lib/src' },
        { id: 'c', folder: '/r/other' },
      ),
    ).toEqual({ a: 'app/src', b: 'lib/src', c: 'other' });
    expect(named({ id: 'a', folder: '/x/app/src' }, { id: 'b', folder: '/y/app/src' })).toEqual({
      a: 'x/app/src',
      b: 'y/app/src',
    });
  });

  it('does not let a lengthened name land on another', () => {
    expect(
      named(
        { id: 'a', folder: '/r/o/src' },
        { id: 'b', folder: '/r/p/src' },
        { id: 'c', originUrl: 'https://github.com/o/src' },
      ),
    ).toEqual({ a: 'r/o/src', b: 'p/src', c: 'github.com/o/src' });
  });

  it('adds the host when two repos share owner/repo', () => {
    expect(
      named(
        { id: 'a', originUrl: 'https://github.com/o/r' },
        { id: 'b', originUrl: 'https://gitlab.com/o/r' },
      ),
    ).toEqual({ a: 'github.com/o/r', b: 'gitlab.com/o/r' });
  });

  it('keeps the short name when one repo has two ids', () => {
    expect(
      named(
        { id: 'a', originUrl: 'https://github.com/o/r' },
        { id: 'b', originUrl: 'git@github.com:o/r.git' },
      ),
    ).toEqual({ a: 'o/r', b: 'o/r' });
  });

  it('takes the source with a folder when an id has several, and stops on an unbreakable tie', () => {
    expect(
      named({ id: 'a', originUrl: 'https://github.com/o/r' }, { id: 'a', folder: '/x/app' }),
    ).toEqual({ a: 'app' });
    expect(
      projectNames([
        { id: 'a', fallback: 'same' },
        { id: 'b', fallback: 'same' },
      ]),
    ).toEqual(
      new Map([
        ['a', 'same'],
        ['b', 'same'],
      ]),
    );
  });
});
