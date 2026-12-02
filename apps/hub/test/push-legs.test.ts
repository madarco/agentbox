import { describe, expect, it } from 'vitest';
import { actsOnPrimaryOnly, factRepo, pushLegs } from '../app/(boxes)/lib/push-measure';
import type { TimelineBoxFact } from '../lib/backend-deps';

const single: TimelineBoxFact = {
  id: 'b1',
  name: 'b1',
  branches: ['agentbox/b1'],
  projectRoot: '/p',
  projectId: 'p1',
  originUrl: 'git@github.com:o/api.git',
};

// A folder of clones: the primary is `api`, not `.`.
const multi: TimelineBoxFact = {
  ...single,
  repos: [
    {
      name: 'api',
      containerPath: '/workspace/api',
      primary: true,
      branch: 'agentbox/b1',
      originUrl: 'git@github.com:o/api.git',
      hostRepo: '/p/api',
    },
    {
      name: 'web',
      containerPath: '/workspace/web',
      primary: false,
      branch: 'feat-x',
      originUrl: 'git@github.com:o/web.git',
      repoKey: 'github.com/o/web',
      hostRepo: '/p/web',
    },
  ],
};

describe('pushLegs', () => {
  it('a single-repo box: the push itself, unchanged', () => {
    const res = { stdout: 'x' };
    expect(pushLegs(single, undefined, res)).toEqual([{ fact: single, res }]);
  });

  it('--repo naming the primary keeps the box fact (api in a folder of clones)', () => {
    const res = { stdout: '' };
    expect(pushLegs(multi, 'api', res)).toEqual([{ fact: multi, res }]);
    expect(pushLegs(multi, '.', res)[0]?.fact).toBe(multi);
  });

  it('another repo: its branch, origin and checkout', () => {
    const [leg] = pushLegs(multi, 'web', { stdout: '' });
    expect(leg?.fact).toMatchObject({
      branches: ['feat-x'],
      originUrl: 'git@github.com:o/web.git',
      projectRoot: '/p/web',
      repo: 'web',
    });
  });

  it('a push of several: one leg per repo that pushed', () => {
    const stdout =
      '==> api (/workspace/api) <==\nnothing to push\n\n' +
      '==> web (/workspace/web) <==\nTo o/web\n   a..b  feat-x -> feat-x\n';
    const legs = pushLegs(multi, undefined, { stdout });
    expect(legs.map((l) => l.fact.repo)).toEqual(['web']);
    expect(legs[0]?.res.stdout).toContain('feat-x -> feat-x');
  });
});

describe('actsOnPrimaryOnly (box.branch rows)', () => {
  it('one repo: always; several: only a ref naming the primary', () => {
    expect(actsOnPrimaryOnly(single, undefined)).toBe(true);
    expect(actsOnPrimaryOnly(undefined, undefined)).toBe(true);
    expect(actsOnPrimaryOnly(multi, undefined)).toBe(false);
    expect(actsOnPrimaryOnly(multi, 'api')).toBe(true);
    expect(actsOnPrimaryOnly(multi, 'web')).toBe(false);
    expect(factRepo(multi, 'o/web')?.name).toBe('web');
  });
});
