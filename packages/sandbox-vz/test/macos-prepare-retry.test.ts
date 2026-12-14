import { describe, expect, it } from 'vitest';
import { retryAuxLock } from '../src/macos-prepare.js';

describe('retryAuxLock', () => {
  it('retries only the aux-storage lock error', async () => {
    let n = 0;
    const ok = await retryAuxLock(
      async () => {
        n++;
        if (n < 3) throw new Error('vz: Failed to lock auxiliary storage. (VZErrorDomain 2)');
        return 'up';
      },
      { delayMs: 1 },
    );
    expect(ok).toBe('up');
    expect(n).toBe(3);
    await expect(
      retryAuxLock(
        async () => {
          throw new Error('vz: something else');
        },
        { delayMs: 1 },
      ),
    ).rejects.toThrow('something else');
  });
});
