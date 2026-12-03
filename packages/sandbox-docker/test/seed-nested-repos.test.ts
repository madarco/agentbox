import { beforeEach, describe, expect, it, vi } from 'vitest';

// execa is mocked: no docker, no host git, no tar.
const { execaMock } = vi.hoisted(() => ({ execaMock: vi.fn() }));
vi.mock('execa', () => ({ execa: execaMock }));

const { seedWorkspace, bindWorktrees, nestedReposExcludeFile } =
  await import('../src/sync/in-box-git.js');

beforeEach(() => {
  execaMock.mockReset();
  execaMock.mockResolvedValue({ exitCode: 0, stdout: '', stderr: '' });
});

type Call = [string, string[], { input?: unknown } | undefined];
const calls = (): Call[] => execaMock.mock.calls as Call[];

const repo = (kind: 'root' | 'nested', rel: string) => ({
  kind,
  hostMainRepo: rel ? `/host/app/${rel}` : '/host/app',
  relPathFromWorkspace: rel,
});

describe('seedWorkspace with a nested repo the root does not ignore', () => {
  it("leaves the nested repo out of the root's untracked tar", async () => {
    await seedWorkspace({
      container: 'agentbox-x',
      repos: [
        {
          repo: repo('root', ''),
          containerPath: '/workspace',
          gitWorktreePath: '/home/vscode/.agentbox-worktrees/agentbox_x',
          branch: 'agentbox/x',
          stashSha: null,
          untrackedNul: 'web/\0loose.txt\0a/b/\0',
          hostSource: '/host/app',
        },
        {
          repo: repo('nested', 'web'),
          containerPath: '/workspace/web',
          gitWorktreePath: '/home/vscode/.agentbox-worktrees/agentbox_x--web',
          branch: 'agentbox/x--web',
          stashSha: null,
          untrackedNul: '',
          hostSource: '/host/app/web',
        },
      ],
    });
    const tars = calls().filter((c) => c[0] === 'tar');
    expect(tars).toHaveLength(1);
    // The depth-2 clone `a/b/` is not a repo of the box: it is copied, as before.
    expect(tars[0]?.[2]?.input).toBe('loose.txt\0a/b/');
  });
});

describe('bindWorktrees hides nested repos from the root', () => {
  const binds = [
    {
      kind: 'root' as const,
      containerPath: '/workspace',
      gitWorktreePath: '/home/vscode/.agentbox-worktrees/agentbox_x',
    },
    {
      kind: 'nested' as const,
      containerPath: '/workspace/web',
      gitWorktreePath: '/home/vscode/.agentbox-worktrees/agentbox_x--web',
    },
  ];

  it('writes the exclude file and points the root worktree at it', async () => {
    await bindWorktrees('agentbox-x', binds);
    const file = '/home/vscode/.agentbox-worktrees/agentbox_x.exclude';
    const write = calls().find((c) => c[1].includes('cat > "$1"'));
    expect(write?.[1]).toContain(file);
    expect(String(write?.[2]?.input)).toContain('/web/\n');
    const set = calls().find((c) => c[0] === 'docker' && c[1].includes('core.excludesFile'));
    expect(set?.[1]).toEqual([
      'exec',
      '--user',
      'vscode',
      'agentbox-x',
      'git',
      '-C',
      '/home/vscode/.agentbox-worktrees/agentbox_x',
      'config',
      '--worktree',
      'core.excludesFile',
      file,
    ]);
  });

  it('does nothing for a single-repo box', async () => {
    await bindWorktrees('agentbox-x', [binds[0]!]);
    expect(calls().some((c) => c[1].includes('core.excludesFile'))).toBe(false);
    expect(calls().some((c) => c[1].includes('cat > "$1"'))).toBe(false);
  });

  it('keeps the global excludes ahead of the nested repos', () => {
    expect(nestedReposExcludeFile('.DS_Store\n*.swp', ['web', 'api'])).toBe(
      ".DS_Store\n*.swp\n# agentbox: the box's other repos, each its own worktree\n/web/\n/api/\n",
    );
    expect(nestedReposExcludeFile('', ['web'])).toBe(
      "# agentbox: the box's other repos, each its own worktree\n/web/\n",
    );
  });
});

describe('Phase 2 docker layout', () => {
  it('keeps two repos on one branch name apart by their folder', async () => {
    const { gitWorktreePathFor } = await import('../src/sync/in-box-git.js');
    expect(gitWorktreePathFor('agentbox/x')).toBe('/home/vscode/.agentbox-worktrees/agentbox_x');
    expect(gitWorktreePathFor('agentbox/x', 'web')).toBe(
      '/home/vscode/.agentbox-worktrees/agentbox_x--web',
    );
  });

  it('a folder of clones copies its loose files and leaves each clone out', async () => {
    const { seedWorkspaceFromDir } = await import('../src/sync/in-box-git.js');
    await seedWorkspaceFromDir({
      container: 'agentbox-x',
      hostSource: '/host/folder',
      skipTopLevel: ['api', 'web'],
    });
    const tar = calls().find((c) => c[0] === 'tar');
    expect(tar?.[1]).toEqual(expect.arrayContaining(['--exclude=./api', '--exclude=./web']));
  });
});
