// The hub's git ops on a box with several repos (multi-repo-plan §5): the
// defaults without `repo`, and the single-repo path left exactly as it was.
import type { BoxRecord, ExecResult, Provider } from '@agentbox/core';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const calls: { argv: string[]; cwd?: string }[] = [];
let answer: (argv: string[], cwd?: string) => ExecResult = () => ok('');
let current: BoxRecord;

function ok(stdout: string, stderr = ''): ExecResult {
  return { exitCode: 0, stdout, stderr };
}

vi.mock('@agentbox/sandbox-docker', async (orig) => ({
  ...(await orig<typeof import('@agentbox/sandbox-docker')>()),
  mintHostInitiatedToken: async () => null,
  registerBoxWithRelay: async () => undefined,
}));

vi.mock('../app/(boxes)/lib/box-access', async (orig) => ({
  ...(await orig<typeof import('../app/(boxes)/lib/box-access')>()),
  resolveBoxProvider: async () => ({
    box: current,
    provider: {
      exec: (_b: BoxRecord, argv: string[], o?: { cwd?: string }) => {
        calls.push({ argv, cwd: o?.cwd });
        return Promise.resolve(answer(argv, o?.cwd));
      },
    } as unknown as Provider,
  }),
}));

const { createBoxGitBackend } = await import('../app/(boxes)/lib/box-git');
const git = createBoxGitBackend({ hydrate: async () => null } as never);

type Wt = NonNullable<BoxRecord['gitWorktrees']>[number];
const wt = (rel: string): Wt => ({
  kind: rel ? 'nested' : 'root',
  hostMainRepo: `/host/${rel || 'api'}`,
  containerPath: rel ? `/workspace/${rel}` : '/workspace',
  gitWorktreePath: `/wt/${rel || 'root'}`,
  branch: 'agentbox/b1',
  relPathFromWorkspace: rel,
});

const multi = { id: 'b1', name: 'b1', gitWorktrees: [wt(''), wt('web')] } as BoxRecord;
const single = { id: 'b1', name: 'b1', gitWorktrees: [wt('')] } as BoxRecord;

beforeEach(() => {
  calls.length = 0;
  answer = () => ok('');
});

describe('push', () => {
  it('single-repo: the one old call, untouched', async () => {
    current = single;
    answer = () => ok('', 'To origin\n');
    expect(await git.gitPush('b1', {})).toEqual({ ok: true, stdout: '', stderr: 'To origin\n' });
    expect(calls).toEqual([{ argv: ['agentbox-ctl', 'git', 'push'], cwd: '/workspace' }]);
  });

  it('several repos: only the repos with commits, one block each', async () => {
    current = multi;
    answer = (argv, cwd) =>
      argv[1] === 'rev-list'
        ? ok(cwd === '/workspace/web' ? '2\n' : '0\n')
        : ok('', `pushed ${String(cwd)}\n`);
    const r = await git.gitPush('b1', {});
    expect(r).toEqual({
      ok: true,
      stdout:
        '==> . (/workspace) <==\nnothing to push\n\n' +
        '==> web (/workspace/web) <==\npushed /workspace/web\n',
      stderr: '',
    });
    expect(calls.filter((c) => c.argv[0] === 'agentbox-ctl')).toEqual([
      { argv: ['agentbox-ctl', 'git', 'push'], cwd: '/workspace/web' },
    ]);
  });

  it('--repo pushes that repo whatever it has', async () => {
    current = multi;
    await git.gitPush('b1', { repo: 'web' });
    expect(calls).toEqual([{ argv: ['agentbox-ctl', 'git', 'push'], cwd: '/workspace/web' }]);
  });

  it('a failing repo fails the op, with every block in the error', async () => {
    current = multi;
    answer = (argv, cwd) =>
      argv[1] === 'rev-list'
        ? ok('1\n')
        : cwd === '/workspace'
          ? { exitCode: 1, stdout: '', stderr: 'rejected\n' }
          : ok('done\n');
    const r = await git.gitPush('b1', {});
    expect(r).toMatchObject({ ok: false, exitCode: 1 });
    expect(r.ok ? '' : r.error).toContain('==> web (/workspace/web) <==\ndone');
  });
});

describe('checkout / branch / pull', () => {
  it('checkout on several repos needs a repo (invalid, exit 64)', async () => {
    current = multi;
    expect(await git.gitCheckout('b1', 'main')).toEqual({
      ok: false,
      error: 'this box has several repos (., web): checkout needs --repo <name>',
      exitCode: 64,
      invalid: true,
    });
    expect(calls).toEqual([]);
  });

  it('an unknown repo is refused the same way', async () => {
    current = multi;
    expect(await git.gitPush('b1', { repo: 'nope' })).toMatchObject({
      ok: false,
      exitCode: 64,
      invalid: true,
    });
  });

  it('checkout --repo runs in that repo', async () => {
    current = multi;
    await git.gitCheckout('b1', 'main', undefined, undefined, 'web');
    expect(calls[0]).toEqual({ argv: ['git', 'checkout', 'main'], cwd: '/workspace/web' });
  });

  it('branch: every repo', async () => {
    current = multi;
    await git.gitNewBranch('b1', { name: 'fix' });
    expect(calls.map((c) => [c.argv.join(' '), c.cwd])).toEqual([
      ['git checkout -b agentbox/fix', '/workspace'],
      ['git checkout -b agentbox/fix', '/workspace/web'],
    ]);
  });

  it('pull <branch>: switches the repos that have it, names the rest', async () => {
    current = multi;
    answer = (argv, cwd) => {
      if (argv[1] === 'rev-parse') {
        return cwd === '/workspace' ? ok('abc\n') : { exitCode: 1, stdout: '', stderr: '' };
      }
      if (argv[1] === 'symbolic-ref') return ok('main\n');
      return ok('ok\n');
    };
    const r = await git.gitPull('b1', { branch: 'main' });
    expect(r.ok && r.stdout).toBe(
      '==> . (/workspace) <==\nok\nok\n\n' +
        '==> web (/workspace/web) <==\nno branch main here: not switched, not pulled\n',
    );
    expect(calls.filter((c) => c.cwd === '/workspace/web').map((c) => c.argv[1])).toEqual([
      'rev-parse',
      'rev-parse',
    ]);
  });

  it('single-repo pull without branch: the one old call', async () => {
    current = single;
    await git.gitPull('b1', { ffOnly: true });
    expect(calls).toEqual([
      { argv: ['agentbox-ctl', 'git', 'pull', '--ff-only'], cwd: '/workspace' },
    ]);
  });
});

describe('review fixes', () => {
  it('a forced push goes to every repo, ahead or not', async () => {
    current = multi;
    await git.gitPush('b1', { force: true });
    expect(calls.map((c) => c.argv[1])).toEqual(['git', 'git']);
    expect(calls.map((c) => c.cwd)).toEqual(['/workspace', '/workspace/web']);
  });
});

describe('PR #607 review fixes', () => {
  const lone = {
    id: 'b1',
    name: 'b1',
    gitWorktrees: [{ ...wt('web'), kind: 'nested' as const }],
  } as BoxRecord;

  it('a single-clone folder box: push runs in the clone, the token bound to it', async () => {
    current = lone;
    await git.gitPush('b1', {});
    expect(calls).toEqual([{ argv: ['agentbox-ctl', 'git', 'push'], cwd: '/workspace/web' }]);
  });

  it('push --host-only lands every repo, already pushed or not', async () => {
    current = multi;
    answer = (argv) => (argv[1] === 'rev-list' ? ok('0\n') : ok('landed\n'));
    const r = await git.gitPushHost('b1', {});
    expect(calls.map((c) => [c.argv.join(' '), c.cwd])).toEqual([
      ['agentbox-ctl git push --host-only', '/workspace'],
      ['agentbox-ctl git push --host-only', '/workspace/web'],
    ]);
    expect(r.ok).toBe(true);
  });

  it('pull <branch> that no repo has fails, naming the branch', async () => {
    current = multi;
    answer = (argv) => (argv[1] === 'rev-parse' ? { exitCode: 1, stdout: '', stderr: '' } : ok(''));
    const r = await git.gitPull('b1', { branch: 'nope' });
    expect(r).toMatchObject({ ok: false, exitCode: 1 });
    expect(r.ok ? '' : r.error).toMatch(/^no repo of this box has branch nope/);
    expect(calls.some((c) => c.argv[0] === 'agentbox-ctl')).toBe(false);
  });
});
