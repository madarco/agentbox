import { createServer, request, type Server } from 'node:http';
import { connect, type AddressInfo, type Socket } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import {
  handleScreenRequest,
  handleScreenUpgrade,
  injectStorageShim,
  isHostLocalUrl,
  loopbackPort,
  mintScreenTicket,
  parseScreenPath,
  SCREEN_TICKET_IDLE_MS,
  SCREEN_TICKET_MAX_MS,
  screenViewerPath,
  useScreenTicket,
} from '../app/(boxes)/lib/screen-proxy';

describe('screen tickets', () => {
  it('are usable until idle for too long, and refreshed by each use', () => {
    const t0 = 1_000_000;
    const token = mintScreenTicket('box-1', 4000, t0);
    expect(useScreenTicket(token, t0 + SCREEN_TICKET_IDLE_MS - 1)?.port).toBe(4000);
    // The use above refreshed it.
    expect(useScreenTicket(token, t0 + 2 * SCREEN_TICKET_IDLE_MS - 2)?.boxId).toBe('box-1');
    expect(useScreenTicket(token, t0 + 4 * SCREEN_TICKET_IDLE_MS)).toBeNull();
    // Gone for good once expired.
    expect(useScreenTicket(token, t0)).toBeNull();
  });

  it('never outlive the absolute cap, used or not', () => {
    const t0 = 5_000_000;
    const token = mintScreenTicket('box-2', 4001, t0);
    let now = t0;
    while (now + SCREEN_TICKET_IDLE_MS / 2 < t0 + SCREEN_TICKET_MAX_MS) {
      now += SCREEN_TICKET_IDLE_MS / 2;
      expect(useScreenTicket(token, now)).not.toBeNull();
    }
    expect(useScreenTicket(token, t0 + SCREEN_TICKET_MAX_MS + 1)).toBeNull();
  });

  it('refuse an unknown token', () => {
    expect(useScreenTicket('not-a-real-token-at-all')).toBeNull();
  });
});

describe('screen paths and urls', () => {
  it('parses /screen/<token>/<rest>?<query> and nothing else', () => {
    const tok = 'A'.repeat(32);
    expect(parseScreenPath(`/screen/${tok}/vnc.html?autoconnect=1`)).toEqual({
      token: tok,
      path: '/vnc.html',
      search: '?autoconnect=1',
    });
    expect(parseScreenPath(`/screen/${tok}`)).toEqual({ token: tok, path: '/', search: '' });
    expect(parseScreenPath('/screen/short/vnc.html')).toBeNull();
    expect(parseScreenPath(`/boxes/${tok}/vnc`)).toBeNull();
    expect(parseScreenPath(`/screen/${tok}!/x`)).toBeNull();
  });

  it('builds a viewer path whose WebSocket stays under the ticket', () => {
    const p = screenViewerPath('T'.repeat(32), 'pa ss');
    const u = new URL(p, 'https://hub.example');
    expect(u.pathname).toBe(`/screen/${'T'.repeat(32)}/vnc.html`);
    expect(u.searchParams.get('path')).toBe(`screen/${'T'.repeat(32)}/websockify`);
    expect(u.searchParams.get('password')).toBe('pa ss');
    expect(u.searchParams.get('autoconnect')).toBe('1');
  });

  it('knows which URLs only resolve on the hub machine', () => {
    for (const local of [
      'http://127.0.0.1:6080/vnc.html',
      'http://localhost:1/',
      'http://[::1]:5/',
      'https://box-vnc.localhost/vnc.html',
      'http://agentbox-x.orb.local:6080/',
    ]) {
      expect(isHostLocalUrl(local), local).toBe(true);
    }
    for (const remote of ['https://6080-abc.e2b.app/', 'https://hub.example/', 'not a url']) {
      expect(isHostLocalUrl(remote), remote).toBe(false);
    }
  });

  it('puts the storage shim before every script of the page', () => {
    expect(injectStorageShim('<!DOCTYPE html><HTML><Head lang="en"><script src=a.js>')).toMatch(
      /^<!DOCTYPE html><HTML><Head lang="en"><script>\(function\(\)\{try\{window\.localStorage.*<\/script><script src=a\.js>$/,
    );
    expect(injectStorageShim('<p>no head</p>')).toMatch(/^<script>.*<\/script><p>no head<\/p>$/);
  });

  it('proxies only a 127.0.0.1 http port', () => {
    expect(loopbackPort('http://127.0.0.1:54321/vnc.html?x=1')).toBe(54321);
    expect(loopbackPort('https://127.0.0.1:54321/')).toBeNull();
    expect(loopbackPort('http://box.localhost:54321/')).toBeNull();
    expect(loopbackPort('http://127.0.0.1/')).toBeNull();
  });
});

describe('the proxy', () => {
  const servers: Server[] = [];
  const sockets = new Set<Socket>();
  afterEach(async () => {
    for (const s of sockets) s.destroy();
    sockets.clear();
    await Promise.all(servers.splice(0).map((s) => new Promise((r) => s.close(r))));
  });

  async function listen(s: Server): Promise<number> {
    servers.push(s);
    s.on('connection', (c) => sockets.add(c));
    await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
    return (s.address() as AddressInfo).port;
  }

  async function hubWith(): Promise<number> {
    const hub = createServer((req, res) => {
      if (!handleScreenRequest(req, res)) {
        res.writeHead(404);
        res.end();
      }
    });
    hub.on('upgrade', (req, socket, head: Buffer) => {
      if (!handleScreenUpgrade(req, socket, head)) socket.destroy();
    });
    return listen(hub);
  }

  function get(
    port: number,
    path: string,
    headers: Record<string, string> = {},
  ): Promise<{ status: number; headers: Record<string, unknown>; body: string }> {
    return new Promise((resolve, reject) => {
      const r = request({ host: '127.0.0.1', port, path, headers }, (res) => {
        let body = '';
        res.on('data', (c: Buffer) => (body += c.toString()));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
      });
      r.on('error', reject);
      r.end();
    });
  }

  it('serves the box page sandboxed, without the browser cookies or a box cookie', async () => {
    let seen: Record<string, unknown> = {};
    const box = createServer((req, res) => {
      seen = { ...req.headers, url: req.url };
      res.writeHead(200, { 'content-type': 'text/html', 'set-cookie': 'evil=1' });
      res.end('<html><head><title>noVNC</title></head></html>');
    });
    const boxPort = await listen(box);
    const hubPort = await hubWith();
    const token = mintScreenTicket('box-1', boxPort);

    const r = await get(hubPort, `/screen/${token}/vnc.html?autoconnect=1`, {
      cookie: 'agentbox_hub_token=secret',
      authorization: 'Bearer secret',
      'x-agentbox-role': 'owner',
    });
    expect(r.status).toBe(200);
    expect(r.body).toMatch(/^<html><head><script>.*localStorage.*<\/script><title>noVNC/);
    expect(r.headers['content-length']).toBe(String(Buffer.byteLength(r.body)));
    expect(r.headers['set-cookie']).toBeUndefined();
    expect(String(r.headers['content-security-policy'])).toMatch(/^sandbox /);
    expect(String(r.headers['content-security-policy'])).not.toContain('allow-same-origin');
    expect(seen.url).toBe('/vnc.html?autoconnect=1');
    expect(seen.cookie).toBeUndefined();
    expect(seen.authorization).toBeUndefined();
    expect(seen['x-agentbox-role']).toBeUndefined();
  });

  it('refuses an unknown ticket and leaves other paths to the caller', async () => {
    const hubPort = await hubWith();
    expect((await get(hubPort, `/screen/${'x'.repeat(32)}/vnc.html`)).status).toBe(403);
    expect((await get(hubPort, '/boxes/x/vnc')).status).toBe(404);
  });

  it('splices a WebSocket upgrade onto the box port, dropping cookies', async () => {
    let upgradeHeaders: Record<string, unknown> = {};
    const box = createServer();
    box.on('upgrade', (req, socket) => {
      upgradeHeaders = { ...req.headers, url: req.url };
      socket.write(
        'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\nRFB 003.008\n',
      );
    });
    const boxPort = await listen(box);
    const hubPort = await hubWith();
    const token = mintScreenTicket('box-1', boxPort);

    const got = await new Promise<string>((resolve, reject) => {
      const s = connect(hubPort, '127.0.0.1', () => {
        s.write(
          [
            `GET /screen/${token}/websockify HTTP/1.1`,
            'Host: hub.example',
            'Upgrade: websocket',
            'Connection: Upgrade',
            'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
            'Sec-WebSocket-Version: 13',
            'Cookie: agentbox_hub_token=secret',
            '',
            '',
          ].join('\r\n'),
        );
      });
      let buf = '';
      s.on('data', (c: Buffer) => {
        buf += c.toString();
        if (buf.includes('RFB 003.008')) {
          s.destroy();
          resolve(buf);
        }
      });
      s.on('error', reject);
    });
    expect(got).toMatch(/^HTTP\/1\.1 101/);
    expect(upgradeHeaders.url).toBe('/websockify');
    expect(upgradeHeaders.cookie).toBeUndefined();
    expect(upgradeHeaders['sec-websocket-key']).toBe('dGhlIHNhbXBsZSBub25jZQ==');
  });
});
