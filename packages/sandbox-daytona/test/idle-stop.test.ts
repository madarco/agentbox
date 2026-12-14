import { describe, expect, it } from 'vitest';
import {
  DAYTONA_IDLE_STOP_MS,
  DAYTONA_LIFETIME_SECONDS,
  daytonaBackend,
  daytonaIdleStopMs,
  daytonaLifecyclePolicy,
} from '../src/backend.js';

describe('daytonaIdleStopMs', () => {
  it('defaults to 25 min (a pause keeps memory)', () => {
    expect(daytonaIdleStopMs(undefined)).toBe(DAYTONA_IDLE_STOP_MS);
  });

  it('honours an explicit value, 0 included', () => {
    expect(daytonaIdleStopMs(90 * 60_000)).toBe(90 * 60_000);
    expect(daytonaIdleStopMs(0)).toBe(0);
  });
});

describe('daytonaLifecyclePolicy', () => {
  // Unset, Daytona gives a persistent sandbox a 300 s lifetime (measured), so
  // the policy must always carry one.
  it('always sets the plan-maximum lifetime, pausing at the end', () => {
    const p = daytonaLifecyclePolicy(DAYTONA_IDLE_STOP_MS);
    expect(p.timeoutSeconds).toBe(DAYTONA_LIFETIME_SECONDS);
    expect(p.timeoutSeconds).toBeLessThanOrEqual(86_400);
    expect(p.onTimeout).toBe('pause');
  });

  it('backs the host idle pause with a Daytona one of the same window', () => {
    const p = daytonaLifecyclePolicy(30 * 60_000);
    expect(p.idleExpirySeconds).toBe(1800);
    expect(p.onIdleTimeout).toBe('pause');
  });

  it("never goes below Daytona's 60 s minimum", () => {
    expect(daytonaLifecyclePolicy(10_000).idleExpirySeconds).toBe(60);
  });

  it('disables the idle timeout for 0', () => {
    const p = daytonaLifecyclePolicy(0);
    expect(p.idleExpirySeconds).toBe(-1);
    expect(p.onIdleTimeout).toBeUndefined();
  });

  // The idle backstop can pause a box under a working agent while the hub is
  // away; the hub's next poll (or an attach) must bring it back.
  it('wakes a paused box on the next authenticated request', () => {
    expect(daytonaLifecyclePolicy(DAYTONA_IDLE_STOP_MS).wakeOnRequest).toBe(true);
  });
});

describe('daytonaBackend.pauseKeepsProcesses', () => {
  it('is false for a v0 record, so the keepalive never idle-pauses one', () => {
    expect(
      daytonaBackend.pauseKeepsProcesses?.({ sandboxId: 's', sandboxClass: 'container' }),
    ).toBe(false);
  });

  it('is true on v2', () => {
    expect(daytonaBackend.pauseKeepsProcesses?.({ sandboxId: 's', sandboxClass: 'linux-v2' })).toBe(
      true,
    );
  });
});
