import { describe, expect, it, vi } from 'vitest';
import type { BoxRecord, BoxRuntimeState } from '@agentbox/core';
import type { ListedBox } from '@agentbox/sandbox-docker';
import type { BoxRegistration } from '@agentbox/relay';
import {
  controlBoxLinks,
  prepareAdoptedLinks,
  type OwningHubLinks,
} from '../app/(boxes)/lib/adopted-links';
import { mapBox, mapRegistrationToBox } from '../app/(boxes)/lib/box-view';

/**
 * A hetzner box the control box built, adopted on this machine: this hub opens
 * its links over its own forward, and asks the control box only for the state
 * and the VNC password.
 */
function adopted(over: Partial<BoxRecord> = {}): BoxRecord {
  return {
    id: 'hz-design',
    name: 'design-system',
    provider: 'hetzner',
    container: 'cloud:123',
    image: '',
    workspacePath: '/workspace',
    relayToken: 't',
    createdAt: '',
    cloud: { backend: 'hetzner', sandboxId: '123', controlPlaneUrl: 'https://cp.example' },
    ...over,
  } as BoxRecord;
}

function owner(
  view: { state?: BoxRuntimeState; vncEnabled?: boolean } | null,
  vncUrl: string | null = 'http://127.0.0.1:40757/vnc.html?autoconnect=1&password=s3cret',
): OwningHubLinks & { vncCalls: number } {
  const o = {
    vncCalls: 0,
    box: () => Promise.resolve(view),
    vncUrl: () => {
      o.vncCalls += 1;
      return Promise.resolve(vncUrl);
    },
  };
  return o;
}

describe('prepareAdoptedLinks', () => {
  it('takes the control box state and gives the record its web alias', async () => {
    const persist = vi.fn(() => Promise.resolve());
    const r = await prepareAdoptedLinks({
      box: adopted(),
      kind: 'web',
      owner: owner({ state: 'stopped', vncEnabled: true }),
      rejectsProxyHeaders: false,
      persist,
    });
    expect(r.state).toBe('stopped');
    expect(r.box.portlessAlias).toBe('design-system');
    expect(persist).toHaveBeenCalledWith(r.box);
  });

  it('learns the VNC password from the control box viewer URL, once', async () => {
    const o = owner({ state: 'running', vncEnabled: true });
    const persist = vi.fn(() => Promise.resolve());
    const r = await prepareAdoptedLinks({
      box: adopted(),
      kind: 'vnc',
      owner: o,
      rejectsProxyHeaders: false,
      persist,
    });
    expect(r.box.vncEnabled).toBe(true);
    expect(r.box.vncPassword).toBe('s3cret');
    expect(r.box.portlessVncAlias).toBe('vnc-design-system');
    expect(o.vncCalls).toBe(1);

    // The second click has it on the record and does not ask again.
    const again = await prepareAdoptedLinks({
      box: r.box,
      kind: 'vnc',
      owner: o,
      rejectsProxyHeaders: false,
      persist,
    });
    expect(o.vncCalls).toBe(1);
    expect(again.box).toBe(r.box);
    expect(persist).toHaveBeenCalledTimes(1);
  });

  it('does not ask for a viewer URL of a box that is not running', async () => {
    const o = owner({ state: 'paused', vncEnabled: true });
    const r = await prepareAdoptedLinks({
      box: adopted(),
      kind: 'vnc',
      owner: o,
      rejectsProxyHeaders: false,
      persist: () => Promise.resolve(),
    });
    expect(o.vncCalls).toBe(0);
    expect(r.state).toBe('paused');
    expect(r.box.vncPassword).toBeUndefined();
  });

  it('does not ask for a viewer URL when the control box did not answer', async () => {
    const o = owner(null);
    const r = await prepareAdoptedLinks({
      box: adopted({ vncEnabled: true }),
      kind: 'vnc',
      owner: o,
      rejectsProxyHeaders: false,
      persist: () => Promise.resolve(),
    });
    expect(o.vncCalls).toBe(0);
    expect(r.state).toBeUndefined();
  });

  it('takes a suffixed alias when a box here already holds the name', async () => {
    const r = await prepareAdoptedLinks({
      box: adopted(),
      kind: 'web',
      owner: owner({ state: 'running' }),
      rejectsProxyHeaders: false,
      takenAliases: new Set(['design-system']),
      persist: () => Promise.resolve(),
    });
    expect(r.box.portlessAlias).toBe('design-system-hz-design');
  });

  it('leaves the state to the probe when the control box cannot say', async () => {
    const r = await prepareAdoptedLinks({
      box: adopted(),
      kind: 'web',
      owner: null,
      rejectsProxyHeaders: false,
      persist: () => Promise.resolve(),
    });
    expect(r.state).toBeUndefined();
    expect(r.box.portlessAlias).toBe('design-system');
  });
});

describe('controlBoxLinks', () => {
  const target = { url: 'https://cp.example', apiKey: 'k' };

  it('reads the state and vncEnabled off the control box payload, with its bearer', async () => {
    const fetchImpl = vi.fn((url: string, init?: RequestInit) => {
      expect(url).toBe('https://cp.example/api/v1/boxes/hz-design');
      expect((init?.headers as Record<string, string>).Authorization).toBe('Bearer k');
      return Promise.resolve(
        new Response(JSON.stringify({ state: 'running', vncEnabled: true, webUrl: 'x' })),
      );
    });
    const links = controlBoxLinks(target, fetchImpl as unknown as typeof fetch);
    expect(await links.box('hz-design')).toEqual({ state: 'running', vncEnabled: true });
  });

  it('answers null on an error status or a network failure', async () => {
    const notFound = controlBoxLinks(target, (() =>
      Promise.resolve(new Response('{}', { status: 404 }))) as unknown as typeof fetch);
    expect(await notFound.box('x')).toBeNull();
    const down = controlBoxLinks(target, (() =>
      Promise.reject(new Error('ECONNREFUSED'))) as unknown as typeof fetch);
    expect(await down.vncUrl('x')).toBeNull();
  });
});

describe('Box payload sshForwardLinks', () => {
  it('is set for hetzner and digitalocean boxes and absent for the rest', () => {
    const listed = (provider: string) =>
      ({
        id: 'b1',
        name: 'b1',
        provider,
        container: 'cloud:1',
        createdAt: '2026-12-01T10:00:00.000Z',
        state: 'running',
        agentStatus: {},
        shellSessions: [],
        workspacePath: '/nonexistent/proj',
        projectRoot: '/nonexistent/proj',
      }) as unknown as ListedBox;
    expect(mapBox(listed('hetzner')).sshForwardLinks).toBe(true);
    expect(mapBox(listed('digitalocean')).sshForwardLinks).toBe(true);
    expect(mapBox(listed('vercel')).sshForwardLinks).toBeUndefined();
    expect(mapBox(listed('docker')).sshForwardLinks).toBeUndefined();
  });

  it('is set on a registration-only hetzner row', () => {
    const reg = {
      boxId: 'b2',
      token: 't',
      name: 'b2',
      registeredAt: '2026-12-01T10:00:00.000Z',
      kind: 'cloud',
      backend: 'hetzner',
    } as BoxRegistration;
    expect(mapRegistrationToBox(reg).sshForwardLinks).toBe(true);
  });
});
