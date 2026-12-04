// A hub box's state from a PC that may hold no credential for its provider.
import { describe, expect, it, vi } from 'vitest';
import type { BoxRecord, BoxRuntimeState, Provider } from '@agentbox/core';
import {
  hubBoxOps,
  probeBoxState,
  runtimeStateOf,
  startBoxVia,
  type HubBoxOps,
  type RunOnHub,
} from '../src/lib/box-live-state.js';
import { HubApiError, type HubApiClient } from '../src/control-plane/hub-api-client.js';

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

describe('hubBoxOps', () => {
  type Box = { id: string; name: string; state: string };
  // Hubs by url ('' = the configured one): their boxes, and a status code to refuse with.
  function hubs(def: Record<string, { boxes: Box[]; refuse?: number }>) {
    const started: string[] = [];
    const run: RunOnHub = async (url, fn) => {
      const h = def[url ?? ''];
      if (!h) return { ok: false, error: 'unreachable' };
      const client = {
        getBox: async (ref: string) => {
          if (h.refuse)
            throw new HubApiError('no', h.refuse === 404 ? 'not_found' : 'forbidden', h.refuse);
          const b = h.boxes.find((x) => x.id === ref || x.name === ref);
          if (!b) throw new HubApiError(`no box ${ref}`, 'not_found', 404);
          return b;
        },
        lifecycle: async (id: string) => void started.push(`${url ?? ''}:${id}`),
      } as unknown as HubApiClient;
      try {
        return { ok: true, value: await fn(client) };
      } catch (err) {
        return { ok: false, error: String(err) };
      }
    };
    return { ops: hubBoxOps(run), started };
  }

  it('looks the box up by name only when its id is unknown (404)', async () => {
    const { ops } = hubs({
      'https://hub.example.com': { boxes: [{ id: 'other', name: 'mu4-a', state: 'paused' }] },
    });
    expect(await ops.state(hubBox)).toBe('paused');
  });

  it('a refusal (403) is never retried by name, nor answered by another hub for an action', async () => {
    const { ops, started } = hubs({
      'https://hub.example.com': { boxes: [], refuse: 403 },
      '': { boxes: [{ id: 'x', name: 'mu4-a', state: 'stopped' }] },
    });
    await expect(ops.start(hubBox)).rejects.toThrow(/could not start mu4-a/);
    expect(started).toEqual([]);
  });

  it('a read may fall back to the configured hub; a start acts on the box own hub only', async () => {
    const { ops, started } = hubs({
      'https://hub.example.com': { boxes: [{ id: 'b1', name: 'mu4-a', state: 'stopped' }] },
      '': { boxes: [] },
    });
    await ops.start(hubBox);
    expect(started).toEqual(['https://hub.example.com:b1']);
    const read = hubs({ '': { boxes: [{ id: 'b1', name: 'mu4-a', state: 'running' }] } });
    expect(await read.ops.state(hubBox)).toBe('running');
  });
});
