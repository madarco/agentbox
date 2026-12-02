import type { BoxRecord, ExecResult, GitRpcParams, Provider } from '@agentbox/core';
import { describe, expect, it } from 'vitest';
import { boxGitCheckout, boxGitHasBranch, boxGitPush, boxGitPushHost } from '../src/box-git.js';
import {
  aheadOfBaseScript,
  aheadOfRemoteArgv,
  BoxRepoError,
  boxRepos,
  boxRepoTargets,
  combineRepoRuns,
  isMultiRepoBox,
  joinOutput,
  needsRepoError,
  originRepoNames,
  probeSaysAhead,
  repoHeader,
  resolveBoxRepo,
} from '../src/box-repos.js';

type Wt = NonNullable<BoxRecord['gitWorktrees']>[number];

function wt(rel: string, extra: Partial<Wt> = {}): Wt {
  return {
    kind: rel ? 'nested' : 'root',
    hostMainRepo: `/host/${rel || 'api'}`,
    containerPath: rel ? `/workspace/${rel}` : '/workspace',
    gitWorktreePath: `/wt/${rel || 'root'}`,
    branch: 'agentbox/b',
    relPathFromWorkspace: rel,
    ...extra,
  };
}

const rootLayout = {
  gitWorktrees: [
    wt('', { repoKey: 'github.com/acme/api' }),
    wt('web', { repoKey: 'github.com/acme/web' }),
  ],
} as BoxRecord;

const folderLayout = {
  gitWorktrees: [
    wt('api', { kind: 'nested', originUrl: 'git@github.com:acme/api.git' }),
    wt('site', { kind: 'nested', repoKey: 'github.com/acme/web' }),
  ],
} as BoxRecord;

const single = { gitWorktrees: [wt('')] } as BoxRecord;
const cloud = {} as BoxRecord;

describe('boxRepos', () => {
  it('names a root repo `.` and the others by folder; a box with none has /workspace', () => {
    expect(boxRepos(rootLayout).map((r) => [r.name, r.containerPath, r.primary])).toEqual([
      ['.', '/workspace', true],
      ['web', '/workspace/web', false],
    ]);
    expect(boxRepos(folderLayout).map((r) => [r.name, r.primary])).toEqual([
      ['api', true],
      ['site', false],
    ]);
    expect(boxRepos(cloud)).toEqual([{ name: '.', containerPath: '/workspace', primary: true }]);
  });

  it('is multi-repo only with two or more recorded repos', () => {
    expect(isMultiRepoBox(rootLayout)).toBe(true);
    expect(isMultiRepoBox(single)).toBe(false);
    expect(isMultiRepoBox(cloud)).toBe(false);
  });
});

describe('originRepoNames', () => {
  it('reads owner/name from a repo key or any remote spelling', () => {
    expect(originRepoNames({ repoKey: 'github.com/acme/web' })).toEqual({
      full: 'acme/web',
      name: 'web',
    });
    expect(originRepoNames({ originUrl: 'git@github.com:Acme/Api.git' })).toEqual({
      full: 'acme/api',
      name: 'api',
    });
    expect(originRepoNames({ originUrl: 'https://github.com/acme/web/' })).toEqual({
      full: 'acme/web',
      name: 'web',
    });
    expect(originRepoNames(undefined)).toEqual({});
  });
});

describe('resolveBoxRepo', () => {
  it('takes `.`, a folder, the origin name and owner/name', () => {
    expect(resolveBoxRepo(rootLayout, '.').containerPath).toBe('/workspace');
    expect(resolveBoxRepo(rootLayout, 'web').containerPath).toBe('/workspace/web');
    expect(resolveBoxRepo(rootLayout, './web/').containerPath).toBe('/workspace/web');
    expect(resolveBoxRepo(rootLayout, 'api').containerPath).toBe('/workspace');
    expect(resolveBoxRepo(rootLayout, 'ACME/web').containerPath).toBe('/workspace/web');
    // The folder `site` holds the repo whose origin is `web`.
    expect(resolveBoxRepo(folderLayout, 'web').name).toBe('site');
    expect(resolveBoxRepo(folderLayout, '.').name).toBe('api');
  });

  it('a folder name wins over another repo whose origin has that name', () => {
    const box = {
      gitWorktrees: [
        wt('web', { kind: 'nested', repoKey: 'github.com/acme/site' }),
        wt('site', { kind: 'nested', repoKey: 'github.com/acme/web' }),
      ],
    } as BoxRecord;
    expect(resolveBoxRepo(box, 'web').containerPath).toBe('/workspace/web');
  });

  it('refuses an unknown or ambiguous name with exit 64, naming the repos', () => {
    expect(() => resolveBoxRepo(rootLayout, 'nope')).toThrow(
      'this box has no repo "nope" (repos: ., web)',
    );
    const twins = {
      gitWorktrees: [
        wt('a', { kind: 'nested', repoKey: 'github.com/one/x' }),
        wt('b', { kind: 'nested', repoKey: 'github.com/two/x' }),
      ],
    } as BoxRecord;
    expect(() => resolveBoxRepo(twins, 'x')).toThrow(/matches several repos/);
    expect(resolveBoxRepo(twins, 'two/x').name).toBe('b');
    try {
      resolveBoxRepo(rootLayout, 'nope');
    } catch (err) {
      expect(err).toBeInstanceOf(BoxRepoError);
      expect((err as BoxRepoError).exitCode).toBe(64);
    }
  });
});

describe('boxRepoTargets', () => {
  it('keeps a single-repo box on its legacy path, with or without `.`', () => {
    expect(boxRepoTargets(single, undefined)).toEqual({ legacy: true });
    expect(boxRepoTargets(single, '.')).toEqual({ legacy: true });
    expect(boxRepoTargets(cloud, undefined)).toEqual({ legacy: true });
    expect(() => boxRepoTargets(single, 'web')).toThrow(BoxRepoError);
  });

  it('gives a multi-repo box every repo, or the named one', () => {
    const all = boxRepoTargets(rootLayout, undefined);
    expect('all' in all && all.all.map((r) => r.name)).toEqual(['.', 'web']);
    const one = boxRepoTargets(rootLayout, '.');
    expect('one' in one && one.one.containerPath).toBe('/workspace');
  });

  it('needsRepoError names the repos', () => {
    expect(needsRepoError(rootLayout, 'checkout').message).toBe(
      'this box has several repos (., web): checkout needs --repo <name>',
    );
  });
});

describe('combineRepoRuns', () => {
  const ok = (stdout: string, stderr = ''): ExecResult => ({ exitCode: 0, stdout, stderr });
  it('prints one block per repo on stdout, skipped ones named, first failure wins', () => {
    const r = combineRepoRuns([
      { repo: { name: '.', containerPath: '/workspace' }, result: ok('', 'To origin\n') },
      { repo: { name: 'web', containerPath: '/workspace/web' }, skipped: 'nothing to push' },
      {
        repo: { name: 'docs', containerPath: '/workspace/docs' },
        result: { exitCode: 3, stdout: '', stderr: '' },
      },
      {
        repo: { name: 'z', containerPath: '/workspace/z' },
        result: { exitCode: 1, stdout: 'x', stderr: '' },
      },
    ]);
    expect(r).toEqual({
      exitCode: 3,
      stderr: '',
      stdout:
        '==> . (/workspace) <==\nTo origin\n\n' +
        '==> web (/workspace/web) <==\nnothing to push\n\n' +
        '==> docs (/workspace/docs) <==\nexited 3\n\n' +
        '==> z (/workspace/z) <==\nx\n',
    });
    expect(repoHeader({ name: 'web', containerPath: '/workspace/web' })).toBe(
      '==> web (/workspace/web) <==',
    );
  });
});

describe('ahead probes', () => {
  it('counts commits no remote-tracking ref of the remote has', () => {
    expect(aheadOfRemoteArgv()).toEqual([
      'git',
      'rev-list',
      '--count',
      'HEAD',
      '--not',
      '--remotes=origin',
    ]);
    expect(aheadOfRemoteArgv('up').at(-1)).toBe('--remotes=up');
  });

  it('reads a failed or unparseable probe as ahead, 0 as not', () => {
    expect(probeSaysAhead({ exitCode: 0, stdout: '0\n', stderr: '' })).toBe(false);
    expect(probeSaysAhead({ exitCode: 0, stdout: '2\n', stderr: '' })).toBe(true);
    expect(probeSaysAhead({ exitCode: 0, stdout: 'unknown\n', stderr: '' })).toBe(true);
    expect(probeSaysAhead({ exitCode: 128, stdout: '', stderr: 'fatal' })).toBe(true);
    expect(probeSaysAhead(undefined)).toBe(true);
  });

  it('the base script tries the --base, else the remote default branch', () => {
    expect(aheadOfBaseScript('dev')).toContain(`'refs/remotes/origin/dev' 'dev'`);
    expect(aheadOfBaseScript()).toContain(
      `'refs/remotes/origin/HEAD' 'refs/remotes/origin/main' 'refs/remotes/origin/master'`,
    );
  });
});

describe('per-repo helpers', () => {
  function recorder(exit = 0): {
    provider: Provider;
    calls: { argv: string[]; cwd?: string }[];
  } {
    const calls: { argv: string[]; cwd?: string }[] = [];
    const provider = {
      exec(_box: BoxRecord, argv: string[], opts?: { cwd?: string }): Promise<ExecResult> {
        calls.push({ argv, cwd: opts?.cwd });
        return Promise.resolve({ exitCode: exit, stdout: '', stderr: '' });
      },
    } as unknown as Provider;
    return { provider, calls };
  }

  it('runs in the repo and binds the token to the repo path', async () => {
    const { provider, calls } = recorder();
    const seen: GitRpcParams[] = [];
    const deps = {
      hostInitiatedArgs: (_m: string, p: GitRpcParams) => {
        seen.push(p);
        return Promise.resolve([]);
      },
    };
    await boxGitPush(provider, rootLayout, { repoPath: '/workspace/web' }, deps);
    await boxGitPushHost(provider, rootLayout, { repoPath: '/workspace/web' }, deps);
    await boxGitCheckout(provider, rootLayout, 'main', [], '/workspace/web');
    expect(calls.map((c) => c.cwd)).toEqual(['/workspace/web', '/workspace/web', '/workspace/web']);
    expect(seen).toEqual([{ path: '/workspace/web' }, { path: '/workspace/web', hostOnly: true }]);
  });

  it('without a repo, runs in the primary and binds the token to that same path', async () => {
    const { provider, calls } = recorder();
    const seen: GitRpcParams[] = [];
    await boxGitPush(
      provider,
      folderLayout,
      {},
      {
        hostInitiatedArgs: (_m, p) => {
          seen.push(p);
          return Promise.resolve([]);
        },
      },
    );
    // ctl hashes its real cwd: a token bound to /workspace was refused (exit 10).
    expect(calls[0]?.cwd).toBe('/workspace/api');
    expect(seen).toEqual([{ path: '/workspace/api' }]);
  });

  it('boxGitHasBranch looks for the local branch, then the remote one', async () => {
    const { provider, calls } = recorder(1);
    expect(await boxGitHasBranch(provider, rootLayout, 'main', '/workspace/web')).toBe(false);
    expect(calls.map((c) => c.argv.at(-1))).toEqual([
      'refs/heads/main',
      'refs/remotes/origin/main',
    ]);
    const yes = recorder(0);
    expect(await boxGitHasBranch(yes.provider, rootLayout, 'main')).toBe(true);
    expect(yes.calls).toHaveLength(1);
  });
});

describe('a lone clone named explicitly', () => {
  it('runs in the clone, not on the /workspace legacy path', () => {
    const lone = { gitWorktrees: [wt('web', { kind: 'nested' })] } as BoxRecord;
    expect(boxRepoTargets(lone, undefined)).toEqual({ legacy: true });
    const t = boxRepoTargets(lone, 'web');
    expect('one' in t && t.one.containerPath).toBe('/workspace/web');
  });
});

describe('joinOutput', () => {
  it('puts each captured output on its own lines (exec strips the final newline)', () => {
    expect(joinOutput("Switched to 'x'", 'fatal: no')).toBe("Switched to 'x'\nfatal: no\n");
    expect(joinOutput('a\n', '', 'b')).toBe('a\nb\n');
    const r = combineRepoRuns([
      {
        repo: { name: 'web', containerPath: '/workspace/web' },
        result: { exitCode: 1, stdout: 'out', stderr: 'err' },
      },
    ]);
    expect(r.stdout).toBe('==> web (/workspace/web) <==\nout\nerr\n');
  });
});
