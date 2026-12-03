import { describe, expect, it } from 'vitest';
import { primaryRepoFirst } from '../src/repo-records.js';

const nested = (rel: string) => ({ kind: 'nested' as const, relPathFromWorkspace: rel });

describe('primaryRepoFirst', () => {
  it("moves a folder of clones' primary first, so it is the box's primary", () => {
    const list = [nested('api'), nested('web'), nested('worker')];
    expect(primaryRepoFirst(list, 'web').map((w) => w.relPathFromWorkspace)).toEqual([
      'web',
      'api',
      'worker',
    ]);
  });

  it('keeps the order with a root repo, no primary or an unknown one', () => {
    const withRoot = [{ kind: 'root' as const, relPathFromWorkspace: '' }, nested('web')];
    expect(primaryRepoFirst(withRoot, 'web')).toBe(withRoot);
    const list = [nested('api'), nested('web')];
    expect(primaryRepoFirst(list, undefined)).toBe(list);
    expect(primaryRepoFirst(list, 'nope')).toBe(list);
  });
});
