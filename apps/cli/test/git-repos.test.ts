import type { BoxRepo } from '@agentbox/sandbox-core';
import { describe, expect, it } from 'vitest';
import {
  aheadOfBaseCall,
  fetchCall,
  pickPrCreateRepos,
  prBaseOf,
  prCall,
  prHeadFor,
  withToken,
} from '../src/commands/_git-repos.js';

const TOK = ['--host-initiated-token', 'T'];

// The single-repo shapes are what `agentbox git fetch` / `pr` ran before boxes
// could hold several repos. They are pinned byte for byte: the token is bound
// to a hash of `predicted`, so any drift turns a host-initiated call into a
// prompt.
describe('single-repo calls (unchanged)', () => {
  it('fetch', () => {
    const plain = fetchCall(undefined, []);
    expect({ ...plain, argv: withToken(plain, TOK) }).toMatchInlineSnapshot(`
      {
        "argv": [
          "agentbox-ctl",
          "git",
          "fetch",
          "--host-initiated-token",
          "T",
        ],
        "cwd": "/workspace",
        "method": "git.fetch",
        "predicted": {
          "path": "/workspace",
        },
        "tokenAt": 3,
      }
    `);
    const full = fetchCall('upstream', ['--prune']);
    expect(withToken(full, TOK)).toEqual([
      'agentbox-ctl',
      'git',
      'fetch',
      '--host-initiated-token',
      'T',
      '--remote',
      'upstream',
      '--prune',
    ]);
    expect(full.predicted).toEqual({ path: '/workspace', remote: 'upstream', args: ['--prune'] });
    expect(withToken(full, [])).toEqual([
      'agentbox-ctl',
      'git',
      'fetch',
      '--remote',
      'upstream',
      '--prune',
    ]);
  });

  it('pr create injects --head from the root worktree; other ops do not', () => {
    const box = {
      gitWorktrees: [
        { kind: 'nested', branch: 'agentbox/x--web' },
        { kind: 'root', branch: 'agentbox/x' },
      ],
    };
    const create = prCall('create', prHeadFor(box), ['--title', 't']);
    expect({ ...create, argv: withToken(create, TOK) }).toMatchInlineSnapshot(`
      {
        "argv": [
          "agentbox-ctl",
          "gh",
          "pr",
          "create",
          "--host-initiated-token",
          "T",
          "--head",
          "agentbox/x",
          "--title",
          "t",
        ],
        "cwd": "/workspace",
        "method": "gh.exec",
        "predicted": {
          "args": [
            "pr",
            "create",
            "--head",
            "agentbox/x",
            "--title",
            "t",
          ],
          "path": "/workspace",
        },
        "tokenAt": 4,
      }
    `);
    const view = prCall('view', prHeadFor(box), ['12']);
    expect(withToken(view, [])).toEqual(['agentbox-ctl', 'gh', 'pr', 'view', '12']);
    expect(view.predicted).toEqual({ path: '/workspace', args: ['pr', 'view', '12'] });
    // A user-given --head is kept.
    expect(prCall('create', 'agentbox/x', ['--head', 'mine']).predicted.args).toEqual([
      'pr',
      'create',
      '--head',
      'mine',
    ]);
    expect(prHeadFor({})).toBeUndefined();
  });
});

describe('per-repo calls', () => {
  it('run in the repo and bind the token to its path', () => {
    const f = fetchCall(undefined, [], '/workspace/web');
    expect(f.cwd).toBe('/workspace/web');
    expect(f.predicted).toEqual({ path: '/workspace/web' });
    const p = prCall('create', 'agentbox/x', [], '/workspace/web');
    expect(p.predicted).toEqual({
      path: '/workspace/web',
      args: ['pr', 'create', '--head', 'agentbox/x'],
    });
  });
});

describe('pr create on several repos', () => {
  const repo = (name: string, primary = false): BoxRepo => ({
    name,
    containerPath: name === '.' ? '/workspace' : `/workspace/${name}`,
    primary,
  });
  const repos = [repo('.', true), repo('web'), repo('docs')];

  it('picks the one repo ahead, refuses several, falls back to the primary', () => {
    expect(pickPrCreateRepos(repos, new Set(['/workspace/web']), false)).toEqual({
      repos: [repos[1]],
    });
    expect(pickPrCreateRepos(repos, new Set(), false)).toEqual({ repos: [repos[0]] });
    expect(pickPrCreateRepos(repos, new Set(['/workspace', '/workspace/docs']), false)).toEqual({
      error:
        'several repos of this box have commits ahead of their base (., docs): pass --repo <name>, or --all for one PR each',
    });
  });

  it('--all opens one per repo ahead', () => {
    expect(pickPrCreateRepos(repos, new Set(['/workspace', '/workspace/docs']), true)).toEqual({
      repos: [repos[0], repos[2]],
    });
    expect(pickPrCreateRepos(repos, new Set(), true)).toEqual({
      error: 'no repo of this box has commits ahead of its base',
    });
  });

  it('reads --base from the gh args for the probe', () => {
    expect(prBaseOf(['--base', 'dev'])).toBe('dev');
    expect(prBaseOf(['--base=rel'])).toBe('rel');
    expect(prBaseOf(['-B', 'x', '--title', 't'])).toBe('x');
    expect(prBaseOf(['--title', 't'])).toBeUndefined();
    expect(aheadOfBaseCall(['--base', 'dev'])[2]).toContain(`'refs/remotes/origin/dev'`);
  });
});

describe('pr create --head', () => {
  const web = {
    kind: 'nested',
    branch: 'agentbox/b1',
    sanctionedBranch: 'feat-x',
  };
  const box = { gitWorktrees: [{ kind: 'root', branch: 'agentbox/b1' }, web] };

  it('checkout --repo web feat-x, then pr create --repo web: head is feat-x', () => {
    const call = prCall('create', prHeadFor(box, web), ['--fill'], '/workspace/web');
    expect(call.argv).toEqual(['agentbox-ctl', 'gh', 'pr', 'create', '--head', 'feat-x', '--fill']);
    expect(call.predicted).toEqual({
      path: '/workspace/web',
      args: ['pr', 'create', '--head', 'feat-x', '--fill'],
    });
  });

  it('the primary of a folder of clones when there is no root repo', () => {
    expect(prHeadFor({ gitWorktrees: [{ kind: 'nested', branch: 'agentbox/a' }, web] })).toBe(
      'agentbox/a',
    );
  });

  it('none on a cloud box, per repo too: the relay injects the sanctioned branch', () => {
    const cloud = { ...box, cloud: { sandboxId: 's' } };
    expect(prHeadFor(cloud)).toBeUndefined();
    expect(prHeadFor(cloud, web)).toBeUndefined();
    expect(prCall('create', prHeadFor(cloud, web), ['--fill']).predicted.args).toEqual([
      'pr',
      'create',
      '--fill',
    ]);
  });
});
