// The project list's git facts are reused between polls, but a branch switch or
// a new origin in the checkout must show on the next read.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { hostRepoFacts } from './host-git';
import { createStampedCache } from './stamped-cache';

const dirs: string[] = [];
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

function repo(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'hub-facts-'));
  dirs.push(dir);
  const git = (...args: string[]) => execFileSync('git', ['-C', dir, ...args], { stdio: 'ignore' });
  git('init', '-q', '-b', 'main');
  git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'x');
  return dir;
}

describe('hostRepoFacts', () => {
  it('sees a branch switch and a new origin on the next read', async () => {
    const dir = repo();
    expect(await hostRepoFacts(dir)).toEqual({ branch: 'main', origin: null });
    execFileSync('git', ['-C', dir, 'checkout', '-q', '-b', 'feature']);
    execFileSync('git', ['-C', dir, 'remote', 'add', 'origin', 'https://example.com/o/r.git']);
    expect(await hostRepoFacts(dir)).toEqual({
      branch: 'feature',
      origin: 'https://example.com/o/r.git',
    });
  });

  it('reads a subfolder of a checkout and a folder outside any repo', async () => {
    const dir = repo();
    const sub = path.join(dir, 'sub');
    execFileSync('mkdir', [sub]);
    expect((await hostRepoFacts(sub)).branch).toBe('main');
    const plain = mkdtempSync(path.join(tmpdir(), 'hub-facts-plain-'));
    dirs.push(plain);
    expect(await hostRepoFacts(plain)).toEqual({ branch: null, origin: null });
  });
});

describe('createStampedCache', () => {
  it('reuses a value while the stamp holds, and recomputes when it changes or ages out', async () => {
    let calls = 0;
    const cache = createStampedCache<number>(60_000);
    const compute = async () => ++calls;
    expect(await cache('k', 's1', compute)).toBe(1);
    expect(await cache('k', 's1', compute)).toBe(1);
    expect(await cache('k', 's2', compute)).toBe(2);
    const aged = createStampedCache<number>(0);
    await aged('k', 's', compute);
    await new Promise((r) => setTimeout(r, 2));
    expect(await aged('k', 's', compute)).toBe(4);
  });

  it('does not keep a failed computation', async () => {
    const cache = createStampedCache<number>(60_000);
    await expect(cache('k', 's', async () => Promise.reject(new Error('x')))).rejects.toThrow('x');
    expect(await cache('k', 's', async () => 7)).toBe(7);
  });
});

describe('createStampedCache keep', () => {
  it('reads again a value keep declines', async () => {
    let calls = 0;
    const cache = createStampedCache<number | null>(60_000, (v) => v !== null);
    expect(await cache('k', 's', async () => (++calls, null))).toBe(null);
    expect(await cache('k', 's', async () => (++calls, 5))).toBe(5);
    expect(await cache('k', 's', async () => (++calls, 9))).toBe(5);
    expect(calls).toBe(2);
  });
});
