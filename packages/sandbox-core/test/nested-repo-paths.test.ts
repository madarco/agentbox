import { describe, expect, it } from 'vitest';
import type { ResyncWorktree, WorkspaceResyncPorts } from '@agentbox/core';
import {
  dropNestedRepoPaths,
  dropNestedRepoPathsNul,
  nestedRepoRelPaths,
} from '../src/sync/concerns/workspace-files.js';
import { resyncWorkspace } from '../src/sync/concerns/git.js';

describe('nested repo paths in a repo untracked list', () => {
  it('finds the repos inside another, relative to it', () => {
    const all = [
      { containerPath: '/workspace' },
      { containerPath: '/workspace/web' },
      { containerPath: '/workspace/api' },
    ];
    expect(nestedRepoRelPaths('/workspace', all)).toEqual(['web', 'api']);
    expect(nestedRepoRelPaths('/workspace/web', all)).toEqual([]);
    expect(nestedRepoRelPaths('/workspace', [{ containerPath: '/workspaceX' }])).toEqual([]);
  });

  it('drops the nested repo entry and anything under it, nothing else', () => {
    expect(
      dropNestedRepoPaths(['web/', 'web/a.txt', 'webby.txt', 'a/b/', 'loose'], ['web']),
    ).toEqual(['webby.txt', 'a/b/', 'loose']);
    expect(dropNestedRepoPaths(['web/'], [])).toEqual(['web/']);
  });

  it('keeps the NUL-terminated shape, and returns the input when nothing is nested', () => {
    expect(dropNestedRepoPathsNul('web/\0loose\0a/b/\0', ['web'])).toBe('loose\0a/b/\0');
    expect(dropNestedRepoPathsNul('web/\0', ['web'])).toBe('');
    expect(dropNestedRepoPathsNul('web/\0', [])).toBe('web/\0');
  });
});

describe('resyncWorkspace with a nested repo', () => {
  it('does not offer the nested repo dir to the root overlay', async () => {
    const probed: string[][] = [];
    const ports: WorkspaceResyncPorts = {
      resolveHostRef: async () => 'agentbox/b',
      createHostStash: async () => null,
      listHostUntracked: async (main) => (main === '/host/root' ? ['web/', 'loose'] : []),
      hashHostFile: async () => 'h',
      packHostFiles: async () => Buffer.from('tar'),
      boxGit: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
      probeUntrackedTokens: async (_ct, rels) => {
        probed.push([...rels]);
        return new Map();
      },
      applyTarToBox: async () => {},
    };
    const trees: ResyncWorktree[] = [
      { containerPath: '/workspace', hostMainRepo: '/host/root', branch: 'agentbox/b' },
      { containerPath: '/workspace/web', hostMainRepo: '/host/root/web', branch: 'agentbox/b' },
    ];
    const res = await resyncWorkspace(trees, ports);
    expect(probed).toEqual([['loose']]);
    expect(res[0]?.overlaySkipped).toEqual([]);
  });
});
