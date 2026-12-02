import { describe, expect, it } from 'vitest';
import { listRepoWorkspace, pathsInRepo } from '../src/sync/concerns/workspace-files.js';

/** A fake in-box run: answers the list script by the dir it `cd`s into. */
function fakeRun(lists: Record<string, { mode: 'git' | 'exclude'; paths: string[] }>) {
  const seen: string[] = [];
  const run = (script: string) => {
    const dir = /cd '([^']+)'/.exec(script)?.[1] ?? '?';
    seen.push(dir);
    const l = lists[dir];
    if (!l) return Promise.resolve({ exitCode: 3, stdout: '', stderr: `no ${dir}` });
    const stdout = `MODE=${l.mode}\n${l.paths.map((p) => `${p}\0`).join('')}`;
    return Promise.resolve({ exitCode: 0, stdout, stderr: '' });
  };
  return { run, seen };
}

const base = { excludes: ['.git', 'node_modules'] };
const root = { name: '.', containerPath: '/workspace' };
const web = { name: 'web', containerPath: '/workspace/web' };
const api = { name: 'api', containerPath: '/workspace/api' };

describe('listRepoWorkspace', () => {
  it('is one list of /workspace for a box with fewer than two repos', async () => {
    const { run, seen } = fakeRun({ '/workspace': { mode: 'git', paths: ['a.ts'] } });
    const r = await listRepoWorkspace(run, { ...base, repos: [root] });
    expect(seen).toEqual(['/workspace']);
    expect(r).toEqual({ mode: 'git', paths: ['a.ts'], fileList: 'a.ts' });
  });

  it('root layout: the root list without the extra, plus the extra by its own git', async () => {
    const { run, seen } = fakeRun({
      '/workspace': { mode: 'git', paths: ['a.ts', 'web/leaked.log'] },
      '/workspace/web': { mode: 'git', paths: ['index.html'] },
    });
    const r = await listRepoWorkspace(run, { ...base, repos: [root, web] });
    expect(seen).toEqual(['/workspace', '/workspace/web']);
    expect(r.paths).toEqual(['a.ts', 'web/index.html']);
    expect(r.mode).toBe('git');
  });

  it('folder layout: loose top files plus each repo, still git mode', async () => {
    const { run } = fakeRun({
      '/workspace': {
        mode: 'exclude',
        paths: ['agentbox.yaml', 'api/dist/x.js', 'web/.env', 'webapp.md'],
      },
      '/workspace/api': { mode: 'git', paths: ['main.go'] },
      '/workspace/web': { mode: 'git', paths: ['index.html'] },
    });
    const r = await listRepoWorkspace(run, { ...base, repos: [api, web] });
    expect(r.paths).toEqual(['agentbox.yaml', 'webapp.md', 'api/main.go', 'web/index.html']);
    expect(r.mode).toBe('git');
  });

  it('--repo: only that repo, prefixed; `.` drops the extras from the root list', async () => {
    const lists = {
      '/workspace': { mode: 'git' as const, paths: ['a.ts', 'web/x'] },
      '/workspace/web': { mode: 'git' as const, paths: ['index.html'] },
    };
    const one = fakeRun(lists);
    expect(
      (await listRepoWorkspace(one.run, { ...base, repos: [root, web], only: web })).paths,
    ).toEqual(['web/index.html']);
    expect(one.seen).toEqual(['/workspace/web']);
    const top = fakeRun(lists);
    expect(
      (await listRepoWorkspace(top.run, { ...base, repos: [root, web], only: root })).paths,
    ).toEqual(['a.ts']);
  });

  it('a failing list throws with the dir', async () => {
    const { run } = fakeRun({ '/workspace': { mode: 'git', paths: [] } });
    await expect(listRepoWorkspace(run, { ...base, repos: [root, web] })).rejects.toThrow(
      /listing \/workspace\/web in the box failed/,
    );
  });
});

describe('pathsInRepo', () => {
  it('keeps the repo folder only; the root repo or no repo keeps all', () => {
    expect(pathsInRepo(['a', 'web/b', 'webx/c'], web)).toEqual(['web/b']);
    expect(pathsInRepo(['a', 'web/b'], root)).toEqual(['a', 'web/b']);
    expect(pathsInRepo(['a'], undefined)).toEqual(['a']);
  });
});

describe('pathsInRepo with the root repo', () => {
  it('drops the other repos folders', () => {
    expect(pathsInRepo(['.env', 'web/.env', 'webx/.env'], root, '/workspace', [root, web])).toEqual(
      ['.env', 'webx/.env'],
    );
  });
});
