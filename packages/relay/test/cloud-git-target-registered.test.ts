import { describe, expect, it } from 'vitest';
import { listsEveryRepo, resolveCloudGitTarget } from '../src/host-actions.js';
import type { BoxWorktree } from '../src/types.js';

const ws = '/Users/me/shop';
const at = (
  top: string | null,
  registered: BoxWorktree[],
): ReturnType<typeof resolveCloudGitTarget> =>
  resolveCloudGitTarget({
    probe: top === null ? { exitCode: 128, top: '' } : { exitCode: 0, top },
    workspacePath: ws,
    hostNested: ['not-used'],
    boxName: 'b1',
    registered,
  });

const entry = (containerPath: string, originUrl?: string): BoxWorktree => ({
  containerPath,
  hostMainRepo:
    containerPath === '/workspace' ? ws : `${ws}/${containerPath.slice('/workspace/'.length)}`,
  branch: 'agentbox/b1',
  ...(originUrl ? { originUrl } : {}),
});

describe('resolveCloudGitTarget with the registered repos (multi-repo Phase 3)', () => {
  const folder = [entry('/workspace/api', 'git@x:o/api.git'), entry('/workspace/web')];
  const rooted = [entry('/workspace', 'git@x:o/root.git'), entry('/workspace/web')];

  it('a folder of clones: a path in no repo is the first clone', () => {
    expect(at(null, folder)).toMatchObject({
      ok: true,
      containerPath: '/workspace/api',
      hostRepoDir: `${ws}/api`,
    });
  });

  it('each registered repo is its own target, with its own host folder', () => {
    expect(at('/workspace/web', folder)).toMatchObject({
      ok: true,
      containerPath: '/workspace/web',
      hostRepoDir: `${ws}/web`,
      worktree: folder[1],
    });
    expect(at('/workspace', rooted)).toMatchObject({ ok: true, hostRepoDir: ws });
  });

  it('the registration, not a host re-scan, decides what is the box', () => {
    // `not-used` is in hostNested, but it is not registered.
    const r = at('/workspace/not-used', rooted);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error).toContain(
        '/workspace/not-used is a git repo that is not part of box b1 (its repos: /workspace, /workspace/web)',
      );
    }
    expect(at('/workspace/web/deep', rooted).ok).toBe(false);
    expect(at('/home/vscode/x', rooted).ok).toBe(false);
  });
});

describe('listsEveryRepo', () => {
  const marked = (w: BoxWorktree): BoxWorktree => ({ ...w, listed: true });
  it('an unmarked registration keeps the host re-scan, whatever its shape', () => {
    expect(listsEveryRepo(undefined)).toBe(false);
    expect(listsEveryRepo([entry('/workspace')])).toBe(false);
    expect(listsEveryRepo([entry('/workspace', 'git@x:o/r.git')])).toBe(false);
  });
  it('a marked list decides, including a root repo with no origin', () => {
    expect(listsEveryRepo([marked(entry('/workspace'))])).toBe(true);
    expect(listsEveryRepo([marked(entry('/workspace')), marked(entry('/workspace/web'))])).toBe(
      true,
    );
    expect(listsEveryRepo([marked(entry('/workspace/api'))])).toBe(true);
  });
});

describe('a marked registration refuses an unregistered repo cloned on the host later', () => {
  it('a root repo with no origin does not fall back to the host re-scan', () => {
    const reg = [{ ...entry('/workspace'), listed: true }];
    // `later` is in hostNested (it exists on the host now) but was never registered.
    const r = resolveCloudGitTarget({
      probe: { exitCode: 0, top: '/workspace/later' },
      workspacePath: ws,
      hostNested: ['later'],
      boxName: 'b1',
      ...(listsEveryRepo(reg) ? { registered: reg } : {}),
    });
    expect(r.ok).toBe(false);
  });
});
