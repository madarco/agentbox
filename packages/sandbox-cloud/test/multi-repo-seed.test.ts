import { describe, expect, it } from 'vitest';
import { hideNestedReposScript, seedTarMembers } from '../src/sync/workspace-seed.js';
import { cloudGitWorktrees, cloudRegistrationWorktrees } from '../src/repo-records.js';

describe('seedTarMembers', () => {
  it('tars the whole folder when nothing is skipped', () => {
    expect(seedTarMembers(['a', 'b'], [])).toEqual(['.']);
  });
  it('leaves the clones out of a folder of clones, by name', () => {
    expect(
      seedTarMembers(['web', 'agentbox.yaml', '-odd', 'api', 'notes'], ['api', 'web']),
    ).toEqual(['./-odd', './agentbox.yaml', './notes']);
  });
});

describe('hideNestedReposScript', () => {
  it('appends one line per nested repo to the root info/exclude, idempotently', () => {
    const s = hideNestedReposScript('/workspace', ['web', 'docs']);
    expect(s).toContain('grep -qxF /web/ /workspace/.git/info/exclude');
    expect(s).toContain("printf '%s\\n' /docs/ >> /workspace/.git/info/exclude");
    expect(s).toContain('mkdir -p /workspace/.git/info');
  });
});

describe('cloud repo records', () => {
  it('records every seeded repo on the box branch with its own origin', async () => {
    const list = await cloudGitWorktrees(
      [
        {
          kind: 'nested',
          hostMainRepo: '/h/api',
          containerPath: '/workspace/api',
          relPathFromWorkspace: 'api',
        },
        {
          kind: 'nested',
          hostMainRepo: '/h/web',
          containerPath: '/workspace/web',
          relPathFromWorkspace: 'web',
        },
      ],
      'agentbox/b1',
      (repo) =>
        Promise.resolve(
          repo === '/h/api' ? { originUrl: 'https://x/o/api', repoKey: 'x/o/api' } : {},
        ),
    );
    expect(list).toEqual([
      {
        kind: 'nested',
        hostMainRepo: '/h/api',
        containerPath: '/workspace/api',
        gitWorktreePath: '/workspace/api',
        branch: 'agentbox/b1',
        sanctionedBranch: 'agentbox/b1',
        relPathFromWorkspace: 'api',
        listed: true,
        originUrl: 'https://x/o/api',
        repoKey: 'x/o/api',
      },
      {
        kind: 'nested',
        hostMainRepo: '/h/web',
        containerPath: '/workspace/web',
        gitWorktreePath: '/workspace/web',
        branch: 'agentbox/b1',
        sanctionedBranch: 'agentbox/b1',
        relPathFromWorkspace: 'web',
        listed: true,
      },
    ]);
  });

  it('registers the primary with the host-sanctioned branch; no list means none', () => {
    const w = (kind: 'root' | 'nested', p: string) => ({
      kind,
      hostMainRepo: '/h',
      containerPath: p,
      gitWorktreePath: p,
      branch: 'agentbox/b1',
      sanctionedBranch: 'agentbox/b1',
      relPathFromWorkspace: '',
    });
    const reg = cloudRegistrationWorktrees({
      gitWorktrees: [w('root', '/workspace'), w('nested', '/workspace/web')],
      cloud: { backend: 'e2b', sandboxId: 's', sanctionedBranch: 'main' },
    });
    expect(reg?.map((e) => e.sanctionedBranch)).toEqual(['main', 'agentbox/b1']);
    expect(
      cloudRegistrationWorktrees({ cloud: { backend: 'e2b', sandboxId: 's' } }),
    ).toBeUndefined();
  });
});
