import { request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { adminGateAllows, isLocalRequest, isLoopbackAddress } from '../src/admin-gate.js';
import { startRelayServer, type RelayServerHandle } from '../src/server.js';

describe('adminGateAllows', () => {
  it('always allows loopback callers (laptop CLI/tray, unchanged)', () => {
    expect(adminGateAllows(true, undefined, '')).toBe(true);
    expect(adminGateAllows(true, 'anything', 'tok')).toBe(true);
  });

  it('rejects non-loopback when no admin token is configured (laptop relay)', () => {
    expect(adminGateAllows(false, undefined, '')).toBe(false);
    expect(adminGateAllows(false, 'guess', '')).toBe(false);
  });

  it('allows non-loopback only with the matching admin bearer (control box)', () => {
    expect(adminGateAllows(false, 'secret-token', 'secret-token')).toBe(true);
    expect(adminGateAllows(false, 'wrong', 'secret-token')).toBe(false);
    expect(adminGateAllows(false, undefined, 'secret-token')).toBe(false);
    expect(adminGateAllows(false, '', 'secret-token')).toBe(false);
  });

  it('is not prefix-tolerant', () => {
    expect(adminGateAllows(false, 'secret-token-longer', 'secret-token')).toBe(false);
    expect(adminGateAllows(false, 'secret-toke', 'secret-token')).toBe(false);
  });
});

describe('isLoopbackAddress', () => {
  it.each(['127.0.0.1', '127.0.0.5', '::1', '::ffff:127.0.0.1'])('%s is loopback', (a) =>
    expect(isLoopbackAddress(a)).toBe(true),
  );
  it.each(['172.17.0.1', '10.0.0.4', '::ffff:10.0.0.4', '', undefined, '1127.0.0.1'])(
    '%s is not loopback',
    (a) => expect(isLoopbackAddress(a)).toBe(false),
  );
});

describe('isLocalRequest', () => {
  const lo = '127.0.0.1';

  it('trusts a loopback peer naming this machine with no proxy headers', () => {
    for (const host of [
      '127.0.0.1:8787',
      'localhost:8787',
      'localhost',
      '[::1]:8787',
      '127.0.0.2:1',
      'agentbox.localhost',
    ]) {
      expect(isLocalRequest(lo, { host }), host).toBe(true);
    }
    expect(isLocalRequest('::1', { host: '[::1]:8787' })).toBe(true);
    expect(isLocalRequest('::ffff:127.0.0.1', { host: 'localhost:8787' })).toBe(true);
  });

  it('refuses a non-loopback peer whatever it claims', () => {
    expect(isLocalRequest('172.17.0.2', { host: '127.0.0.1:8787' })).toBe(false);
    expect(isLocalRequest(undefined, { host: '127.0.0.1:8787' })).toBe(false);
  });

  it('refuses a loopback peer whose Host is not this machine (a tunnel keeps the public Host)', () => {
    for (const host of [
      'abc-def.trycloudflare.com',
      'node.tailnet.ts.net',
      'host.docker.internal:8787',
      '192.168.1.10:8787',
      'localhost.evil.com',
      '127.0.0.1.nip.io',
      '[::1]x',
      '',
    ]) {
      expect(isLocalRequest(lo, { host }), host).toBe(false);
    }
    expect(isLocalRequest(lo, {})).toBe(false);
    expect(isLocalRequest(lo, { host: ['localhost', 'evil.com'] })).toBe(false);
  });

  it('refuses a local Host when a tunnel header is present', () => {
    const host = '127.0.0.1:8787';
    for (const h of [
      { 'cf-connecting-ip': '203.0.113.9' },
      { 'cf-ray': '8a1b-AMS' },
      { 'cdn-loop': 'cloudflare' },
      { 'tailscale-funnel-request': '?1' },
      { 'tailscale-user-login': 'someone@example.com' },
      { forwarded: 'for=203.0.113.9' },
      { via: '1.1 proxy' },
      { 'x-real-ip': '127.0.0.1' },
      { 'true-client-ip': '203.0.113.9' },
      { 'x-client-ip': '203.0.113.9' },
    ]) {
      expect(isLocalRequest(lo, { host, ...h }), JSON.stringify(h)).toBe(false);
    }
  });

  it('tolerates X-Forwarded-* only when every hop is local (the Portless proxy)', () => {
    const portless = {
      host: 'agentbox.localhost',
      'x-forwarded-for': '127.0.0.1',
      'x-forwarded-host': 'agentbox.localhost',
      'x-forwarded-proto': 'https',
      'x-forwarded-port': '443',
    };
    expect(isLocalRequest(lo, portless)).toBe(true);
    expect(isLocalRequest(lo, { ...portless, 'x-forwarded-for': '::ffff:127.0.0.1' })).toBe(true);
    // A LAN caller reaching the proxy: its address is appended after any it sent.
    expect(isLocalRequest(lo, { ...portless, 'x-forwarded-for': '127.0.0.1, 192.168.1.20' })).toBe(
      false,
    );
    expect(isLocalRequest(lo, { ...portless, 'x-forwarded-for': '' })).toBe(false);
    expect(isLocalRequest(lo, { ...portless, 'x-forwarded-host': 'abc.trycloudflare.com' })).toBe(
      false,
    );
  });
});

/** One request through the real relay server, with full control of `Host`. */
function call(
  port: number,
  path: string,
  headers: Record<string, string>,
  method = 'GET',
): Promise<number> {
  return new Promise((resolve, reject) => {
    const r = request({ host: '127.0.0.1', port, path, method, headers }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode ?? 0));
    });
    r.on('error', reject);
    r.end(method === 'POST' ? '{}' : undefined);
  });
}

describe('the /admin/* gate over real HTTP', () => {
  const ADMIN = 'admin-secret';
  let laptop: RelayServerHandle;
  let control: RelayServerHandle;
  let laptopPort: number;
  let controlPort: number;

  beforeAll(async () => {
    // A laptop relay sets no admin token; a control box / exposed hub sets one.
    laptop = await startRelayServer({ port: 0, host: '127.0.0.1', githubApp: null });
    control = await startRelayServer({
      port: 0,
      host: '127.0.0.1',
      adminToken: ADMIN,
      githubApp: null,
    });
    laptopPort = (laptop.server.address() as AddressInfo).port;
    controlPort = (control.server.address() as AddressInfo).port;
  });
  afterAll(async () => {
    await laptop.close();
    await control.close();
  });

  const tunnel = {
    host: 'abc-def.trycloudflare.com',
    'cf-connecting-ip': '203.0.113.9',
    'cf-ray': '8a1b-AMS',
    'x-forwarded-for': '203.0.113.9',
    'x-forwarded-proto': 'https',
  };

  it('lets a local caller in with no bearer (CLI, tray, hub)', async () => {
    for (const port of [laptopPort, controlPort]) {
      expect(await call(port, '/admin/registry', { host: `127.0.0.1:${String(port)}` })).toBe(200);
      expect(await call(port, '/admin/registry', { host: `localhost:${String(port)}` })).toBe(200);
    }
  });

  it('refuses a tunnelled caller without the bearer', async () => {
    for (const port of [laptopPort, controlPort]) {
      expect(await call(port, '/admin/registry', tunnel)).toBe(403);
      expect(
        await call(
          port,
          '/admin/host-initiated/mint',
          { ...tunnel, 'content-type': 'application/json' },
          'POST',
        ),
      ).toBe(403);
    }
  });

  it('refuses a spoofed public Host with no proxy headers', async () => {
    expect(await call(laptopPort, '/admin/registry', { host: 'abc-def.trycloudflare.com' })).toBe(
      403,
    );
  });

  it('refuses tunnel headers next to a local Host', async () => {
    const host = `127.0.0.1:${String(laptopPort)}`;
    expect(
      await call(laptopPort, '/admin/registry', { host, 'cf-connecting-ip': '203.0.113.9' }),
    ).toBe(403);
    expect(
      await call(laptopPort, '/admin/registry', { host, 'x-forwarded-for': '203.0.113.9' }),
    ).toBe(403);
    expect(
      await call(laptopPort, '/admin/registry', { host, 'tailscale-funnel-request': '?1' }),
    ).toBe(403);
  });

  it('lets a tunnelled caller in with the admin bearer, only where one is configured', async () => {
    expect(
      await call(controlPort, '/admin/registry', { ...tunnel, authorization: `Bearer ${ADMIN}` }),
    ).toBe(200);
    expect(
      await call(controlPort, '/admin/registry', { ...tunnel, authorization: 'Bearer wrong' }),
    ).toBe(403);
    expect(
      await call(laptopPort, '/admin/registry', { ...tunnel, authorization: `Bearer ${ADMIN}` }),
    ).toBe(403);
  });

  it('keeps the Portless shape working', async () => {
    expect(
      await call(laptopPort, '/admin/registry', {
        host: 'agentbox.localhost',
        'x-forwarded-for': '127.0.0.1',
        'x-forwarded-host': 'agentbox.localhost',
        'x-forwarded-proto': 'https',
      }),
    ).toBe(200);
  });
});
