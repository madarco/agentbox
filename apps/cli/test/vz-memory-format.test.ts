import { describe, expect, it } from 'vitest';
import { memoryLines } from '../src/commands/inspect.js';
import { fmtMemory, fmtMemoryShort } from '../src/fmt.js';

describe('vz memory formatting', () => {
  it('shows used / size in GB, whole numbers bare', () => {
    expect(fmtMemory({ usedMiB: 3710, sizeMiB: 8192 })).toBe('3.6 / 8 GB');
    expect(fmtMemory({ usedMiB: 8792, sizeMiB: 8192 })).toBe('8.6 / 8 GB');
    expect(fmtMemory({ usedMiB: 8191, sizeMiB: 16384 })).toBe('8 / 16 GB');
    expect(fmtMemoryShort({ usedMiB: 3710, sizeMiB: 8192 })).toBe('3.6/8G');
  });

  it('adds a status line only when the hub row has memory', () => {
    expect(memoryLines({ memory: { usedMiB: 3710, sizeMiB: 8192 } })).toEqual([
      'memory        3.6 / 8 GB',
    ]);
    expect(memoryLines({})).toEqual([]);
    expect(memoryLines(null)).toEqual([]);
  });
});
