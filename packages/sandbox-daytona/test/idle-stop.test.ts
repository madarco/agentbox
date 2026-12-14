import { describe, expect, it } from 'vitest';
import { daytonaBackend, daytonaIdleStopMs, DAYTONA_VM_IDLE_STOP_MS } from '../src/backend.js';

describe('daytonaIdleStopMs', () => {
  it('gives a linux-vm box the 25-min default (its pause keeps memory)', () => {
    expect(daytonaIdleStopMs(undefined, 'linux-vm')).toBe(DAYTONA_VM_IDLE_STOP_MS);
  });

  it('gives a container box no idle stop (its pause ends every process)', () => {
    expect(daytonaIdleStopMs(undefined, 'container')).toBe(0);
    expect(daytonaIdleStopMs(undefined, undefined)).toBe(0);
  });

  it('honours an explicit value for either class, 0 included', () => {
    expect(daytonaIdleStopMs(90 * 60_000, 'container')).toBe(90 * 60_000);
    expect(daytonaIdleStopMs(0, 'linux-vm')).toBe(0);
  });
});

describe('daytonaBackend.pauseKeepsProcesses', () => {
  it('is true only for a linux-vm', () => {
    expect(daytonaBackend.pauseKeepsProcesses?.({ sandboxId: 's', sandboxClass: 'linux-vm' })).toBe(
      true,
    );
    expect(
      daytonaBackend.pauseKeepsProcesses?.({ sandboxId: 's', sandboxClass: 'container' }),
    ).toBe(false);
    expect(daytonaBackend.pauseKeepsProcesses?.({ sandboxId: 's' })).toBe(false);
  });
});
