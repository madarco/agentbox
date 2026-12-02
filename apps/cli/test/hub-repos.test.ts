import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { execa } from 'execa';
import { describe, expect, it } from 'vitest';
import {
  hubRepoBody,
  hubRepoRefusal,
  hubRepoSetOf,
  watchJobApprovals,
  withPrimaryBase,
  type HubRepoSet,
} from '../src/control-plane/hub-repos.js';
import type { HubApiApproval, HubApiClient } from '../src/control-plane/hub-api-client.js';

async function clone(dir: string, origin: string, branch = 'main'): Promise<void> {
  mkdirSync(dir, { recursive: true });
  await execa('git', ['init', '-q', '-b', branch, dir]);
  await execa('git', ['-C', dir, 'remote', 'add', 'origin', origin]);
}

/** A folder of two clones, `api` on `dev`, `web` on `main`. */
async function folderOfClones(): Promise<string> {
  const root = mkdtempSync(join(tmpdir(), 'hub-repos-'));
  await clone(join(root, 'api'), 'https://github.com/acme/api.git', 'dev');
  await clone(join(root, 'web'), 'https://github.com/acme/web.git');
  return root;
}

describe('hubRepoSetOf (multi-repo plan row 10)', () => {
  it('is null for a repo (today’s single-repo body)', async () => {
    const root = mkdtempSync(join(tmpdir(), 'hub-repos-'));
    await clone(root, 'https://github.com/acme/api.git');
    expect(await hubRepoSetOf(root, undefined)).toBeNull();
  });

  it('is null for a folder with no repos', async () => {
    expect(await hubRepoSetOf(mkdtempSync(join(tmpdir(), 'hub-repos-')), undefined)).toBeNull();
  });

  it('sends the clones, each based on its current branch, the first by path primary', async () => {
    const root = await folderOfClones();
    writeFileSync(join(root, 'agentbox.yaml'), 'services:\n  web:\n    command: npm start\n');
    const set = await hubRepoSetOf(root, undefined);
    expect(set?.repos).toEqual([
      { url: 'https://github.com/acme/api.git', path: 'api', base: 'dev', primary: true },
      { url: 'https://github.com/acme/web.git', path: 'web', base: 'main' },
    ]);
    expect(set?.config).toContain('npm start');
    expect(set?.hasCarry).toBe(false);
    expect(set?.local.map((l) => l.folder)).toEqual([
      join(set!.folder, 'api'),
      join(set!.folder, 'web'),
    ]);
  });

  it("follows the top file's repos:, its primary and bases", async () => {
    const root = await folderOfClones();
    writeFileSync(
      join(root, 'agentbox.yaml'),
      [
        'repos:',
        '  - url: https://github.com/acme/web.git',
        '    path: web',
        '    primary: true',
        '  - url: https://github.com/acme/docs.git',
        '    base: v2',
        'carry:',
        '  - .npmrc',
        '',
      ].join('\n'),
    );
    const set = await hubRepoSetOf(root, undefined);
    expect(set?.repos).toEqual([
      { url: 'https://github.com/acme/web.git', path: 'web', base: 'main', primary: true },
      // No checkout here: the hub clones it at its base.
      { url: 'https://github.com/acme/docs.git', path: 'docs', base: 'v2' },
    ]);
    expect(set?.local).toHaveLength(1);
    expect(set?.hasCarry).toBe(true);
  });

  it('--repo replaces the list: a folder by its origin, a URL as is', async () => {
    const root = await folderOfClones();
    // A folder is resolved against the cwd, as on a local create.
    const set = await hubRepoSetOf(root, [
      join(root, 'web'),
      'https://github.com/acme/docs.git:d@v2',
    ]);
    expect(set?.repos).toEqual([
      { url: 'https://github.com/acme/docs.git', path: 'd', base: 'v2', primary: true },
      { url: 'https://github.com/acme/web.git', path: 'web', base: 'main' },
    ]);
    // `../…` is always a folder source, existing or not.
    const missing = relative(process.cwd(), join(root, 'missing'));
    await expect(hubRepoSetOf(root, [missing])).rejects.toThrow(/not a clone with an origin/);
  });

  it('--from-branch is the primary’s base', () => {
    const set = {
      repos: [
        { url: 'a', path: 'a', base: 'x', primary: true },
        { url: 'b', path: 'b' },
      ],
    } as HubRepoSet;
    expect(withPrimaryBase(set, 'rel').repos).toEqual([
      { url: 'a', path: 'a', base: 'rel', primary: true },
      { url: 'b', path: 'b' },
    ]);
  });
});

describe('hubRepoRefusal', () => {
  it('refuses --repo from inside a repo only', async () => {
    const repo = mkdtempSync(join(tmpdir(), 'hub-repos-'));
    await clone(repo, 'https://github.com/acme/api.git');
    expect(await hubRepoRefusal(repo, ['https://github.com/acme/web.git'])).toMatch(/--local/);
    expect(await hubRepoRefusal(repo, undefined)).toBeNull();
    expect(await hubRepoRefusal(await folderOfClones(), ['./web'])).toBeNull();
  });

  it('a monorepo subfolder (no .git of its own) is inside the repo', async () => {
    const repo = mkdtempSync(join(tmpdir(), 'hub-repos-'));
    await clone(repo, 'https://github.com/acme/api.git');
    const sub = join(repo, 'packages', 'app');
    mkdirSync(sub, { recursive: true });
    writeFileSync(join(sub, 'agentbox.yaml'), 'services: {}\n');
    expect(await hubRepoRefusal(sub, ['https://github.com/acme/web.git'])).toMatch(/--local/);
    expect(await hubRepoSetOf(sub, ['https://github.com/acme/web.git'])).toBeNull();
  });

  it('refuses a repo whose local repos: is not the committed one the hub clones', async () => {
    const repo = mkdtempSync(join(tmpdir(), 'hub-repos-'));
    await clone(repo, 'https://github.com/acme/api.git');
    const git = (...a: string[]) =>
      execa('git', ['-C', repo, '-c', 'user.email=t@t', '-c', 'user.name=t', ...a]);
    writeFileSync(join(repo, 'agentbox.yaml'), 'services: {}\n');
    await git('add', '.');
    await git('commit', '-qm', 'init');
    // Same list (none) on both sides; another edit does not matter.
    writeFileSync(join(repo, 'agentbox.yaml'), 'services: {}\ntasks: {}\n');
    expect(await hubRepoRefusal(repo, undefined)).toBeNull();
    writeFileSync(
      join(repo, 'agentbox.yaml'),
      'repos:\n  - url: https://github.com/acme/web.git\n',
    );
    expect(await hubRepoRefusal(repo, undefined)).toMatch(/commit and push it/);
    await git('commit', '-qam', 'extras');
    expect(await hubRepoRefusal(repo, undefined)).toBeNull();
  });
});

describe('hubRepoBody', () => {
  const set = (repos: string[]): HubRepoSet => ({
    folder: '/c/shop',
    name: 'shop',
    repos: repos.map((url, i) => ({ url, path: `r${String(i)}`, ...(i ? {} : { primary: true }) })),
    projectRepos: [{ url: 'git@github.com:acme/api.git', path: 'api' }],
    local: [],
    config: 'services: {}\n',
    hasCarry: false,
  });
  const client = (projectRepos: string[]) =>
    ({
      createMultiRepoProject: () =>
        Promise.resolve({
          created: false,
          project: { id: 'mr-1', name: 'shop', repos: projectRepos.map((url) => ({ url })) },
        }),
    }) as unknown as HubApiClient;

  it("names the folder's project when every repo is one of its own", async () => {
    const warnings: string[] = [];
    const body = await hubRepoBody(
      client(['git@github.com:acme/api.git']),
      set(['https://github.com/acme/api']),
      (w) => warnings.push(w),
    );
    expect(body).toMatchObject({
      projectId: 'mr-1',
      repos: [{ url: 'https://github.com/acme/api', path: 'r0', primary: true }],
      config: 'services: {}\n',
    });
    expect(warnings).toEqual([]);
  });

  it('sends a one-off set when a repo is not the project’s', async () => {
    const warnings: string[] = [];
    const body = await hubRepoBody(
      client(['git@github.com:acme/api.git']),
      set(['https://github.com/acme/api', 'https://github.com/acme/web']),
      (w) => warnings.push(w),
    );
    expect(body.projectId).toBeUndefined();
    expect(body.repos).toHaveLength(2);
    expect(warnings[0]).toMatch(/acme\/web is not in project shop/);
  });
});

describe('watchJobApprovals', () => {
  function fake(approvals: Partial<HubApiApproval>[]) {
    const answered: Array<[string, string]> = [];
    const c = {
      listApprovals: () => Promise.resolve(approvals as HubApiApproval[]),
      answerApproval: (id: string, a: 'y' | 'n') => {
        answered.push([id, a]);
        return Promise.resolve();
      },
    };
    return { c, answered };
  }
  const wait = () => new Promise((r) => setTimeout(r, 40));

  it("answers only its own job's approval, once", async () => {
    const { c, answered } = fake([
      { id: 'a1', boxId: 'job-1', message: 'Clone?', detail: 'repos: x' },
      { id: 'a2', boxId: 'other-box', message: 'push?' },
    ]);
    const asked: string[] = [];
    const stop = watchJobApprovals(c, 'job-1', {
      carryYes: false,
      ask: (m) => {
        asked.push(m);
        return Promise.resolve(false);
      },
      onStatus: () => {},
      intervalMs: 5,
    });
    await wait();
    stop();
    expect(asked).toEqual(['Clone?\nrepos: x']);
    expect(answered).toEqual([['a1', 'n']]);
  });

  it('--carry-yes approves; with no way to ask it only says where to answer', async () => {
    const one = fake([{ id: 'a1', boxId: 'job-1', message: 'Clone?' }]);
    const stop1 = watchJobApprovals(one.c, 'job-1', {
      carryYes: true,
      onStatus: () => {},
      intervalMs: 5,
    });
    await wait();
    stop1();
    expect(one.answered).toEqual([['a1', 'y']]);

    const two = fake([{ id: 'a1', boxId: 'job-1', message: 'Clone?' }]);
    const lines: string[] = [];
    const stop2 = watchJobApprovals(two.c, 'job-1', {
      carryYes: false,
      ask: () => Promise.resolve(null),
      onStatus: (l) => lines.push(l),
      intervalMs: 5,
    });
    await wait();
    stop2();
    expect(two.answered).toEqual([]);
    expect(lines[0]).toMatch(/agentbox agent approve a1/);
  });

  it('withdraws the question once another surface answers it', async () => {
    const approvals: Partial<HubApiApproval>[] = [{ id: 'a1', boxId: 'job-1', message: 'Clone?' }];
    const { c, answered } = fake(approvals);
    const lines: string[] = [];
    let withdrawn = false;
    const stop = watchJobApprovals(c, 'job-1', {
      carryYes: false,
      ask: (_m, signal) =>
        new Promise((r) =>
          signal.addEventListener('abort', () => {
            withdrawn = true;
            r(null);
          }),
        ),
      onStatus: (l) => lines.push(l),
      intervalMs: 5,
    });
    await wait();
    expect(withdrawn).toBe(false);
    approvals.length = 0; // answered in the web UI
    await wait();
    stop();
    expect(withdrawn).toBe(true);
    expect(answered).toEqual([]);
    expect(lines).toEqual(['approval a1 was answered elsewhere']);
  });
});

describe('projectIdOfFolder', () => {
  it('finds the multi-repo project this machine linked the folder to, and nothing else', async () => {
    const { projectIdOfFolder } = await import('../src/control-plane/hub-repos.js');
    const projects: {
      id: string;
      kind?: string;
      hosts: Record<string, { folder: string }>;
    }[] = [
      { id: 'github.com/acme/api', hosts: { m1: { folder: '/w/shop' } } },
      { id: 'mr-00000000000000aa', kind: 'multi-repo', hosts: { m2: { folder: '/w/shop' } } },
      { id: 'mr-00000000000000bb', kind: 'multi-repo', hosts: { m1: { folder: '/w/shop' } } },
    ];
    expect(projectIdOfFolder(projects, 'm1', '/w/shop')).toBe('mr-00000000000000bb');
    expect(projectIdOfFolder(projects, 'm1', '/w/other')).toBeUndefined();
    expect(projectIdOfFolder(projects, 'm3', '/w/shop')).toBeUndefined();
  });
});
