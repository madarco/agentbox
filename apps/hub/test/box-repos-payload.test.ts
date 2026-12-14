import { describe, expect, it } from 'vitest';
import type { ListedBox } from '@agentbox/sandbox-docker';
import { mapBox, reposOfRecord } from '../app/(boxes)/lib/box-view';

type Wt = NonNullable<ListedBox['gitWorktrees']>[number];

function wt(rel: string, extra: Partial<Wt> = {}): Wt {
  return {
    kind: rel ? 'nested' : 'root',
    hostMainRepo: `/host/${rel || 'api'}`,
    containerPath: rel ? `/workspace/${rel}` : '/workspace',
    gitWorktreePath: `/wt/${rel || 'root'}`,
    branch: 'agentbox/b1',
    relPathFromWorkspace: rel,
    ...extra,
  };
}

function listed(gitWorktrees: Wt[]): ListedBox {
  return {
    id: 'b1',
    name: 'b1',
    container: 'agentbox-b1',
    createdAt: '2026-12-01T10:00:00.000Z',
    state: 'running',
    agentStatus: {},
    shellSessions: [],
    workspacePath: '/nonexistent/proj',
    projectRoot: '/nonexistent/proj',
    gitWorktrees,
  } as unknown as ListedBox;
}

describe('Box payload repos', () => {
  it('a single-repo box: no `repos`, the same payload as before', () => {
    const box = mapBox(listed([wt('')]), undefined, 'git@github.com:acme/api.git', true);
    expect('repos' in box).toBe(false);
    expect(box).toMatchInlineSnapshot(`
      {
        "agent": "claude",
        "agentStatus": {},
        "borrowedCredentials": undefined,
        "branch": "agentbox/b1",
        "claudeActivity": undefined,
        "claudeSessionTitle": undefined,
        "codexActivity": undefined,
        "codexSessionTitle": undefined,
        "commits": null,
        "createdAt": 1796119200000,
        "displayName": null,
        "error": null,
        "filesTouched": null,
        "gitWorktrees": [
          {
            "branch": "agentbox/b1",
            "kind": "root",
          },
        ],
        "hasGit": true,
        "host": "local · docker",
        "hostedHere": true,
        "id": "b1",
        "image": undefined,
        "lastActivity": 1796119200000,
        "lastAgent": undefined,
        "name": "b1",
        "opencodeActivity": undefined,
        "opencodeSessionTitle": undefined,
        "originUrl": "git@github.com:acme/api.git",
        "persistent": false,
        "previewUrls": undefined,
        "projectId": "6e4c2f851a40bf35",
        "projectIndex": undefined,
        "projectRoot": "/nonexistent/proj",
        "provider": "docker",
        "publicHost": undefined,
        "repo": "proj",
        "sandboxId": undefined,
        "shellCount": 0,
        "state": "running",
        "status": "running",
        "supportsBackup": undefined,
        "task": "b1",
        "topology": undefined,
        "vncEnabled": false,
        "vncUrl": null,
        "webPort": undefined,
        "webUrl": null,
      }
    `);
  });

  it('a box with several repos lists each, primary marked, keys from origin', () => {
    const box = mapBox(
      listed([wt(''), wt('web', { repoKey: 'github.com/acme/web', branch: 'agentbox/b1-2' })]),
      undefined,
      'git@github.com:acme/api.git',
      true,
    );
    expect(box.branch).toBe('agentbox/b1');
    expect(box.repos).toEqual([
      { path: '.', repoKey: 'github.com/acme/api', branch: 'agentbox/b1', primary: true },
      { path: 'web', repoKey: 'github.com/acme/web', branch: 'agentbox/b1-2' },
    ]);
  });

  it('folder layout: the first repo is the primary; an unknown origin has no key', () => {
    expect(
      reposOfRecord({
        gitWorktrees: [wt('api', { kind: 'nested' }), wt('web', { kind: 'nested' })],
      }),
    ).toEqual([
      { path: 'api', branch: 'agentbox/b1', primary: true },
      { path: 'web', branch: 'agentbox/b1' },
    ]);
    expect(reposOfRecord({ gitWorktrees: [wt('')] })).toBeUndefined();
    expect(reposOfRecord({})).toBeUndefined();
  });

  it("a repo's branch is where the host last put it (checkout --repo), else its create-time one", () => {
    expect(
      reposOfRecord({
        gitWorktrees: [wt(''), wt('web', { branch: 'agentbox/b1', sanctionedBranch: 'feat-x' })],
      })?.map((r) => r.branch),
    ).toEqual(['agentbox/b1', 'feat-x']);
  });
});
