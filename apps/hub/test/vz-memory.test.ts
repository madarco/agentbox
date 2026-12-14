import { describe, expect, it } from 'vitest';
import { createVzMemory, MEMORY_MISS_TTL_MS, MEMORY_TTL_MS } from '../app/(boxes)/lib/vz-memory';
import type { Box } from '../lib/boxes/types';

const box = (over: Partial<Box> = {}): Box =>
  ({
    id: 'b1',
    provider: 'vz-omarchy',
    sandboxId: 'vzo-1',
    status: 'running',
    state: 'running',
    ...over,
  }) as Box;

function setup(answers: Array<{ usedMiB: number; sizeMiB: number } | null | Error>) {
  let t = 0;
  let calls = 0;
  const m = createVzMemory({
    now: () => t,
    read: () => {
      const a = answers[Math.min(calls, answers.length - 1)];
      calls++;
      return a instanceof Error ? Promise.reject(a) : Promise.resolve(a ?? null);
    },
  });
  return {
    m,
    calls: () => calls,
    advance: (ms: number) => {
      t += ms;
    },
  };
}

describe('vz memory on the box list', () => {
  it("adds the guest's own use when the box sent a resource sample", async () => {
    const m = createVzMemory({
      read: () => Promise.resolve({ usedMiB: 8300, sizeMiB: 8192 }),
      guestUsed: (id) => (id === 'b1' ? 2150.4 : null),
    });
    expect((await m.apply(box())).memory).toEqual({
      usedMiB: 8300,
      sizeMiB: 8192,
      guestUsedMiB: 2150,
    });
    expect((await m.apply(box({ id: 'b2', sandboxId: 'vzo-2' }))).memory).toEqual({
      usedMiB: 8300,
      sizeMiB: 8192,
    });
  });

  it('adds memory to a running vz box and keeps it a few seconds', async () => {
    const s = setup([{ usedMiB: 3710, sizeMiB: 8192 }]);
    expect((await s.m.apply(box())).memory).toEqual({ usedMiB: 3710, sizeMiB: 8192 });
    await s.m.apply(box());
    expect(s.calls()).toBe(1);
    s.advance(MEMORY_TTL_MS);
    await s.m.apply(box());
    expect(s.calls()).toBe(2);
  });

  it('leaves other boxes alone and never reads them', async () => {
    const s = setup([{ usedMiB: 1, sizeMiB: 2 }]);
    expect((await s.m.apply(box({ provider: 'docker' }))).memory).toBeUndefined();
    expect((await s.m.apply(box({ state: 'paused', status: 'paused' }))).memory).toBeUndefined();
    expect((await s.m.apply(box({ sandboxId: undefined }))).memory).toBeUndefined();
    expect(s.calls()).toBe(0);
  });

  it('skips a helper that fails, and asks again only after the miss TTL', async () => {
    const s = setup([new Error('timeout'), { usedMiB: 8251, sizeMiB: 8192 }]);
    expect((await s.m.apply(box())).memory).toBeUndefined();
    s.advance(MEMORY_TTL_MS);
    expect((await s.m.apply(box())).memory).toBeUndefined();
    expect(s.calls()).toBe(1);
    s.advance(MEMORY_MISS_TTL_MS);
    expect((await s.m.apply(box())).memory).toEqual({ usedMiB: 8251, sizeMiB: 8192 });
  });

  it('shares one read between concurrent lists', async () => {
    const s = setup([{ usedMiB: 1, sizeMiB: 2 }]);
    await Promise.all([s.m.apply(box()), s.m.apply(box())]);
    expect(s.calls()).toBe(1);
  });
});
