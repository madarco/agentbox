import { describe, expect, it } from 'vitest';
import { createSharedRead } from './shared-read';

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('createSharedRead', () => {
  it('runs one computation for callers that arrive while it runs', async () => {
    const shared = createSharedRead<number>(1000);
    const d = deferred<number>();
    let calls = 0;
    const compute = () => (calls++, d.promise);
    const a = shared.read('k', compute);
    const b = shared.read('k', compute);
    d.resolve(1);
    expect(await Promise.all([a, b])).toEqual([1, 1]);
    expect(calls).toBe(1);
  });

  it('reuses a result until it is maxAgeMs old, counted from when it landed', async () => {
    let t = 0;
    const shared = createSharedRead<number>(1000, () => t);
    let calls = 0;
    const d = deferred<number>();
    const first = shared.read('k', () => (calls++, d.promise));
    t = 5000; // a slow computation lands late
    d.resolve(1);
    await first;
    t = 5900;
    expect(await shared.read('k', async () => (calls++, 2))).toBe(1);
    t = 6000;
    expect(await shared.read('k', async () => (calls++, 3))).toBe(3);
    expect(calls).toBe(2);
  });

  it('keeps keys apart', async () => {
    const shared = createSharedRead<string>(1000);
    expect(await shared.read('a', async () => 'A')).toBe('A');
    expect(await shared.read('b', async () => 'B')).toBe('B');
  });

  it('computes again after invalidate, even when the old one is still running', async () => {
    const shared = createSharedRead<number>(1000);
    const d = deferred<number>();
    const old = shared.read('k', () => d.promise);
    shared.invalidate();
    const fresh = shared.read('k', async () => 2);
    d.resolve(1);
    expect(await old).toBe(1);
    expect(await fresh).toBe(2);
    expect(await shared.read('k', async () => 3)).toBe(2);
  });

  it('computes again under a new stamp, even when the old one is still running', async () => {
    const shared = createSharedRead<number>(1000);
    const d = deferred<number>();
    const old = shared.read('k', () => d.promise, 'before');
    const fresh = shared.read('k', async () => 2, 'after');
    d.resolve(1);
    expect(await old).toBe(1);
    expect(await fresh).toBe(2);
    expect(await shared.read('k', async () => 3, 'after')).toBe(2);
  });

  it('does not keep a failed computation', async () => {
    const shared = createSharedRead<number>(1000);
    await expect(shared.read('k', () => Promise.reject(new Error('x')))).rejects.toThrow('x');
    expect(await shared.read('k', async () => 7)).toBe(7);
  });
});
