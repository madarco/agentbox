// A hub box's state from a PC that may hold no credential for its provider.
import { describe, expect, it, vi } from 'vitest';
import type { BoxRecord, BoxRuntimeState, Provider } from '@agentbox/core';
import {
  probeBoxState,
  runtimeStateOf,
  startBoxVia,
  type HubBoxOps,
} from '../src/lib/box-live-state.js';

const hubBox = {
  id: 'b1',
  name: 'mu4-a',
  provider: 'hetzner',
  cloud: { sandboxId: 's1', controlPlaneUrl: 'https://hub.example.com' },
} as unknown as BoxRecord;
const localBox = { ...hubBox, cloud: { sandboxId: 's1' } } as unknown as BoxRecord;

function provider(state: BoxRuntimeState): Provider {
  return {
    name: 'hetzner',
    probeState: vi.fn(async () => state),
    start: vi.fn(async (b: BoxRecord) => b),
  } as unknown as Provider;
}

function hub(states: (BoxRuntimeState | null)[]): HubBoxOps & { started: number } {
  const ops = {
    started: 0,
    state: vi.fn(async () => (states.length > 1 ? states.shift()! : states[0]!)),
    start: vi.fn(async () => {
      ops.started += 1;
    }),
  };
  return ops;
}

const noCred = async () => false;
const hasCred = async () => true;

describe('probeBoxState', () => {
  it('with no credential here, the hub answers and the provider is never asked', async () => {
    const p = provider('missing');
    const h = hub(['running']);
    expect(await probeBoxState(p, hubBox, { hub: h, hasCredential: noCred })).toBe('running');
    expect(p.probeState).not.toHaveBeenCalled();
  });

  it('never says missing on a hub silence: it says what to check', async () => {
    await expect(
      probeBoxState(provider('missing'), hubBox, { hub: hub([null]), hasCredential: noCred }),
    ).rejects.toThrow(/no hetzner credential, and the hub did not answer/);
  });

  it("with a credential, a local 'missing' is confirmed by the hub first", async () => {
    const h = hub(['paused']);
    expect(
      await probeBoxState(provider('missing'), hubBox, { hub: h, hasCredential: hasCred }),
    ).toBe('paused');
  });

  it('a box of this PC only is the provider’s answer, as before', async () => {
    const h = hub(['running']);
    expect(
      await probeBoxState(provider('missing'), localBox, { hub: h, hasCredential: noCred }),
    ).toBe('missing');
    expect(h.state).not.toHaveBeenCalled();
  });
});

describe('startBoxVia', () => {
  it('starts it on the hub and waits for it to run', async () => {
    const p = provider('stopped');
    const h = hub(['stopped', 'running']);
    await startBoxVia(p, hubBox, { hub: h, hasCredential: noCred, pollMs: 1 });
    expect(h.started).toBe(1);
    expect(p.start).not.toHaveBeenCalled();
  });

  it('with a credential, the provider starts it', async () => {
    const p = provider('stopped');
    const h = hub(['running']);
    await startBoxVia(p, hubBox, { hub: h, hasCredential: hasCred });
    expect(p.start).toHaveBeenCalled();
    expect(h.started).toBe(0);
  });
});

describe('runtimeStateOf', () => {
  it('maps the payload state', () => {
    expect(runtimeStateOf('destroyed')).toBe('missing');
    expect(runtimeStateOf('paused')).toBe('paused');
    expect(runtimeStateOf('error')).toBeNull();
  });
});
