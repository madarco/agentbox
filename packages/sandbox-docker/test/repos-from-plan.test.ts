import { describe, expect, it } from 'vitest';
import { reposFromPlan } from '../src/create.js';

describe('reposFromPlan (docker)', () => {
  it('maps the root to the workspace and an extra to its checkout anywhere on the host', () => {
    expect(
      reposFromPlan(
        [
          { path: '', folder: '/h/shop', from: 'folder' },
          { path: 'web', folder: '/h/elsewhere/web', from: 'checkout' },
        ],
        '/h/shop',
      ),
    ).toEqual([
      { kind: 'root', hostMainRepo: '/h/shop', relPathFromWorkspace: '' },
      { kind: 'nested', hostMainRepo: '/h/elsewhere/web', relPathFromWorkspace: 'web' },
    ]);
  });

  it('refuses a repo with no local checkout', () => {
    expect(() =>
      reposFromPlan([{ path: 'web', url: 'git@h:o/web.git', from: 'clone' }], '/h/shop'),
    ).toThrow('docker boxes need a local checkout of git@h:o/web.git');
  });
});
