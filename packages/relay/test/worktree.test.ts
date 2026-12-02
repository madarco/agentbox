import { describe, expect, it } from 'vitest';
import { tmpdir } from 'node:os';
import type { BoxWorktree } from '../src/types.js';
import {
  hostRepoUnavailableReason,
  foreignRepoRefusal,
  resolveGitTarget,
  resolveProjectWorktree,
  resolveWorktree,
} from '../src/worktree.js';
import { hashRpcParams } from '../src/host-initiated.js';

const tree = (over: Partial<BoxWorktree> = {}): BoxWorktree => ({
  containerPath: '/workspace',
  hostMainRepo: tmpdir(), // a dir that exists
  branch: 'agentbox/b1',
  ...over,
});

describe('resolveWorktree', () => {
  it('prefers an exact container path, then the longest prefix', () => {
    const reg = {
      boxId: 'b1',
      token: 't',
      name: 'b1',
      registeredAt: '',
      worktrees: [tree(), tree({ containerPath: '/workspace/app', hostMainRepo: '/repo/app' })],
    };
    expect(resolveWorktree(reg, '/workspace/app')?.hostMainRepo).toBe('/repo/app');
    expect(resolveWorktree(reg, '/workspace/app/src')?.hostMainRepo).toBe('/repo/app');
    expect(resolveWorktree(reg, '/workspace')?.containerPath).toBe('/workspace');
  });

  it('no longer falls back to /workspace for a path outside every worktree', () => {
    const reg = { boxId: 'b1', token: 't', name: 'b1', registeredAt: '', worktrees: [tree()] };
    expect(resolveWorktree(reg, '/home/vscode')).toBeNull();
    expect(resolveWorktree(reg, '/workspaceX')).toBeNull();
    expect(resolveProjectWorktree(reg, '/tmp')?.containerPath).toBe('/workspace');
  });
});

describe('resolveGitTarget', () => {
  const reg = {
    boxId: 'b1',
    token: 't',
    name: 'b1',
    registeredAt: '',
    worktrees: [tree(), tree({ containerPath: '/workspace/web', hostMainRepo: '/repo/web' })],
  };
  const single = { boxId: 'b1', token: 't', name: 'b1', registeredAt: '', worktrees: [tree()] };

  it('single repo: /workspace and a subdir resolve to the root, as before', () => {
    for (const path of ['/workspace', '/workspace/src']) {
      const r = resolveGitTarget(single, { path, toplevel: '/workspace' });
      expect(r.ok && r.worktree.containerPath).toBe('/workspace');
    }
    const r = resolveGitTarget(single, undefined);
    expect(r.ok && r.worktree.containerPath).toBe('/workspace');
  });

  it('a path that is not in a repo ($HOME) means the primary', () => {
    const r = resolveGitTarget(single, { path: '/home/vscode', toplevel: '' });
    expect(r.ok && r.worktree.containerPath).toBe('/workspace');
  });

  it('a registered nested repo resolves to itself', () => {
    const r = resolveGitTarget(reg, { path: '/workspace/web/src', toplevel: '/workspace/web' });
    expect(r.ok && r.worktree.hostMainRepo).toBe('/repo/web');
  });

  it('refuses a depth-2 clone instead of pushing the root branch', () => {
    const r = resolveGitTarget(reg, { path: '/workspace/a/b', toplevel: '/workspace/a/b' });
    expect(r).toEqual({
      ok: false,
      error:
        '/workspace/a/b is a git repo that is not part of box b1 (its repos: /workspace, /workspace/web), ' +
        'so the host will not push, fetch or pull it.',
    });
  });

  it('refuses an unregistered first-level repo', () => {
    expect(
      resolveGitTarget(single, { path: '/workspace/web', toplevel: '/workspace/web' }).ok,
    ).toBe(false);
  });

  it('a toplevel cannot pick a different registered repo than its path', () => {
    expect(resolveGitTarget(reg, { path: '/workspace', toplevel: '/workspace/web' }).ok).toBe(
      false,
    );
    expect(resolveGitTarget(reg, { path: '/workspace/web', toplevel: '/workspace' }).ok).toBe(
      false,
    );
  });

  it('an old ctl (no toplevel) outside every worktree gets the old error, not the root', () => {
    expect(resolveGitTarget(single, { path: '/home/vscode' })).toEqual({
      ok: false,
      error: 'no worktree registered for box b1 matching /home/vscode',
    });
  });

  it('lease refuses only a named foreign repo', () => {
    const none = { boxId: 'b1', token: 't', name: 'b1', registeredAt: '' };
    expect(foreignRepoRefusal(none, { path: '/workspace' })).toBeNull();
    expect(foreignRepoRefusal(none, { path: '/workspace', toplevel: '' })).toBeNull();
    expect(
      foreignRepoRefusal(reg, { path: '/workspace/a/b', toplevel: '/workspace/a/b' }),
    ).toContain('not part of box b1');
  });

  it('a cloud registration (only /workspace listed) never refuses a nested toplevel up front', () => {
    const cloud = { ...single, kind: 'cloud' as const };
    expect(
      foreignRepoRefusal(cloud, { path: '/workspace/web', toplevel: '/workspace/web' }),
    ).toBeNull();
  });

  it('toplevel is left out of the host-initiated params hash', () => {
    expect(hashRpcParams({ path: '/workspace', toplevel: '/workspace' })).toBe(
      hashRpcParams({ path: '/workspace' }),
    );
  });
});

describe('hostRepoUnavailableReason', () => {
  it('returns null when the host repo dir exists', () => {
    expect(hostRepoUnavailableReason(tree(), 'b1', 'git.push')).toBeNull();
  });

  it('rejects an empty hostMainRepo (unreconstructable host path)', () => {
    const reason = hostRepoUnavailableReason(tree({ hostMainRepo: '' }), 'b1', 'git.push');
    expect(reason).toContain('unavailable');
    expect(reason).toContain('<unset>');
  });

  it('rejects a hostMainRepo whose directory is gone (worker temp clone)', () => {
    const reason = hostRepoUnavailableReason(
      tree({ hostMainRepo: '/tmp/agentbox-hub-worker-deleted-123' }),
      'wispy-fox',
      'git.fetch',
    );
    expect(reason).toContain('host-side git.fetch is unavailable for box wispy-fox');
    expect(reason).toContain('/tmp/agentbox-hub-worker-deleted-123');
  });
});
