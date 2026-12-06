import { createServer, request, type IncomingMessage, type Server } from 'node:http';
import { connect, type AddressInfo, type Socket } from 'node:net';
import { Duplex } from 'node:stream';
import type { TenantFilter } from '@agentbox/core';
import { afterEach, describe, expect, it } from 'vitest';
import {
  handleScreenRequest,
  handleScreenUpgrade,
  injectStorageShim,
  installScreenUpgrade,
  isHostLocalUrl,
  isWebSocketUpgrade,
  loopbackPort,
  mintScreenTicket,
  parseScreenPath,
  rebuildHandshake,
  SCREEN_TICKET_IDLE_MS,
  SCREEN_TICKET_MAX_MS,
  screenViewerPath,
  useScreenTicket,
  type ScreenPortResolver,
} from '../app/(boxes)/lib/screen-proxy';

const SCOPE = { organizationId: 'org-1', teamId: null } as unknown as TenantFilter;

describe('screen tickets', () => {
  it('are usable until idle for too long, and refreshed by each use', () => {
    const t0 = 1_000_000;
    const token = mintScreenTicket('box-1', SCOPE, t0);
    expect(useScreenTicket(token, t0 + SCREEN_TICKET_IDLE_MS - 1)?.boxId).toBe('box-1');
    // The use above refreshed it.
    expect(useScreenTicket(token, t0 + 2 * SCREEN_TICKET_IDLE_MS - 2)?.scope).toBe(SCOPE);
    expect(useScreenTicket(token, t0 + 4 * SCREEN_TICKET_IDLE_MS)).toBeNull();
    // Gone for good once expired.
    expect(useScreenTicket(token, t0)).toBeNull();
  });

  it('never outlive the absolute cap, used or not', () => {
    const t0 = 5_000_000;
    const token = mintScreenTicket('box-2', SCOPE, t0);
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

  it('takes only websocket upgrades', () => {
    const req = (upgrade?: string) => ({ headers: upgrade ? { upgrade } : {} }) as IncomingMessage;
    expect(isWebSocketUpgrade(req('websocket'))).toBe(true);
    expect(isWebSocketUpgrade(req('WebSocket'))).toBe(true);
    expect(isWebSocketUpgrade(req('h2c'))).toBe(false);
    expect(isWebSocketUpgrade(req())).toBe(false);
  });

  it("rebuilds the box's handshake from the allowlist and refuses anything but a 101", () => {
    const answer = rebuildHandshake(
      [
        'HTTP/1.1 101 Switching Protocols',
        'Upgrade: websocket',
        'Connection: Upgrade',
        'Sec-WebSocket-Accept: abc=',
        'Sec-WebSocket-Protocol: binary',
        'Set-Cookie: agentbox_hub_token=evil; Path=/',
        'Clear-Site-Data: "cookies"',
      ].join('\r\n'),
    );
    expect(answer).toBe(
      'HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\nconnection: Upgrade\r\nsec-websocket-accept: abc=\r\nsec-websocket-protocol: binary\r\n\r\n',
    );
    expect(rebuildHandshake('HTTP/1.1 200 OK\r\nSet-Cookie: x=1')).toBeNull();
  });
});

/** A socket that records what is written and lets a test fire its events. */
class FakeSocket extends Duplex {
  written = '';
  override _read(): void {}
  override _write(chunk: Buffer, _enc: BufferEncoding, cb: () => void): void {
    this.written += chunk.toString();
    cb();
  }
}

describe('an upgrade socket that errors', () => {
  it('never crashes the hub, whatever the request (no error listener of its own)', () => {
    const server = createServer();
    installScreenUpgrade(server, { ownsUpgrades: true, resolve: async () => null });
    for (const url of [`/screen/${'x'.repeat(32)}/websockify`, '/other']) {
      const socket = new FakeSocket();
      const req = { url, headers: { upgrade: 'websocket' } } as unknown as IncomingMessage;
      server.emit('upgrade', req, socket, Buffer.alloc(0));
      // An emit with no listener throws: this is the ECONNRESET a client causes.
      expect(() => socket.emit('error', new Error('ECONNRESET'))).not.toThrow();
    }
  });

  it('is guarded by handleScreenUpgrade on its own too', () => {
    const socket = new FakeSocket();
    const req = { url: `/screen/${'y'.repeat(32)}/websockify`, headers: {} } as IncomingMessage;
    handleScreenUpgrade(req, socket, Buffer.alloc(0), async () => null);
    expect(() => socket.emit('error', new Error('ECONNRESET'))).not.toThrow();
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

  async function hubWith(resolve: ScreenPortResolver): Promise<number> {
    const hub = createServer((req, res) => {
      if (handleScreenRequest(req, res, resolve)) return;
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end(`hub ${req.url ?? ''}`);
    });
    installScreenUpgrade(hub, { ownsUpgrades: true, resolve });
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
        res.on('error', reject);
      });
      r.on('error', reject);
      r.end();
    });
  }

  /** Send a raw WebSocket upgrade; resolves with what came back once `until` shows or it closes. */
  function upgrade(port: number, path: string, until: RegExp): Promise<string> {
    return new Promise((resolve, reject) => {
      const s = connect(port, '127.0.0.1', () => {
        s.write(
          [
            `GET ${path} HTTP/1.1`,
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
      sockets.add(s);
      let buf = '';
      s.on('data', (c: Buffer) => {
        buf += c.toString();
        if (until.test(buf)) {
          s.destroy();
          resolve(buf);
        }
      });
      s.on('close', () => resolve(buf));
      s.on('error', reject);
    });
  }

  function boxWs(extraHeaders: string[] = [], status = '101 Switching Protocols') {
    const seen: { headers: Record<string, unknown> } = { headers: {} };
    const box = createServer();
    box.on('upgrade', (req, socket) => {
      seen.headers = { ...req.headers, url: req.url };
      socket.write(
        [
          `HTTP/1.1 ${status}`,
          'Upgrade: websocket',
          'Connection: Upgrade',
          'Sec-WebSocket-Accept: s3pPLMBiTxaQ9kYGzzhZRbK+xOo=',
          ...extraHeaders,
          '',
          'RFB 003.008\n',
        ].join('\r\n'),
      );
    });
    return { box, seen };
  }

  it('serves the box page sandboxed, with only allowlisted headers either way', async () => {
    let seen: Record<string, unknown> = {};
    const box = createServer((req, res) => {
      seen = { ...req.headers, url: req.url };
      res.writeHead(200, {
        'content-type': 'text/html',
        'set-cookie': 'evil=1',
        'clear-site-data': '"cookies", "storage"',
        'x-frame-options': 'DENY',
        etag: '"v1"',
      });
      res.end('<html><head><title>noVNC</title></head></html>');
    });
    const boxPort = await listen(box);
    const hubPort = await hubWith(async () => boxPort);
    const token = mintScreenTicket('box-1', SCOPE);

    const r = await get(hubPort, `/screen/${token}/vnc.html?autoconnect=1`, {
      cookie: 'agentbox_hub_token=secret',
      authorization: 'Bearer secret',
      'x-agentbox-role': 'owner',
    });
    expect(r.status).toBe(200);
    expect(r.body).toMatch(/^<html><head><script>.*localStorage.*<\/script><title>noVNC/);
    expect(r.headers['content-length']).toBe(String(Buffer.byteLength(r.body)));
    expect(r.headers['set-cookie']).toBeUndefined();
    expect(r.headers['clear-site-data']).toBeUndefined();
    expect(r.headers['x-frame-options']).toBeUndefined();
    expect(r.headers.etag).toBe('"v1"');
    expect(String(r.headers['content-security-policy'])).toMatch(/^sandbox /);
    expect(String(r.headers['content-security-policy'])).not.toContain('allow-same-origin');
    expect(seen.url).toBe('/vnc.html?autoconnect=1');
    expect(seen.cookie).toBeUndefined();
    expect(seen.authorization).toBeUndefined();
    expect(seen['x-agentbox-role']).toBeUndefined();
  });

  it('refuses an unknown ticket, and a box that is no longer there', async () => {
    const hubPort = await hubWith(async () => null);
    expect((await get(hubPort, `/screen/${'x'.repeat(32)}/vnc.html`)).status).toBe(403);
    const token = mintScreenTicket('gone', SCOPE);
    const r = await get(hubPort, `/screen/${token}/vnc.html`);
    expect(r.status).toBe(409);
    expect(r.body).toMatch(/not available now/);
    expect(await upgrade(hubPort, `/screen/${token}/websockify`, /\r\n\r\n/)).toMatch(
      /^HTTP\/1\.1 409/,
    );
  });

  it('resolves the box again for every WebSocket, with the scope that minted it', async () => {
    const a = boxWs(['X-Box: a']);
    const b = boxWs(['X-Box: b']);
    const ports = [await listen(a.box), await listen(b.box)];
    const asked: unknown[] = [];
    let next = 0;
    const hubPort = await hubWith(async (t) => {
      asked.push(t.scope);
      return ports[next]!;
    });
    const token = mintScreenTicket('box-1', SCOPE);
    await upgrade(hubPort, `/screen/${token}/websockify`, /RFB/);
    next = 1;
    await upgrade(hubPort, `/screen/${token}/websockify`, /RFB/);
    expect(a.seen.headers.url).toBe('/websockify');
    expect(b.seen.headers.url).toBe('/websockify');
    expect(asked).toEqual([SCOPE, SCOPE]);
  });

  it("splices a WebSocket, rebuilding the box's handshake and dropping cookies both ways", async () => {
    const { box, seen } = boxWs([
      'Set-Cookie: agentbox_hub_token=fixated; Path=/',
      'Clear-Site-Data: "cookies"',
    ]);
    const boxPort = await listen(box);
    const hubPort = await hubWith(async () => boxPort);
    const token = mintScreenTicket('box-1', SCOPE);

    const got = await upgrade(hubPort, `/screen/${token}/websockify`, /RFB 003\.008/);
    expect(got).toMatch(/^HTTP\/1\.1 101 Switching Protocols\r\n/);
    expect(got).toContain('sec-websocket-accept: s3pPLMBiTxaQ9kYGzzhZRbK+xOo=');
    expect(got).not.toMatch(/set-cookie|clear-site-data/i);
    expect(got).toMatch(/\r\n\r\nRFB 003\.008\n$/);
    expect(seen.headers.cookie).toBeUndefined();
    expect(seen.headers['sec-websocket-key']).toBe('dGhlIHNhbXBsZSBub25jZQ==');
  });

  it('refuses a WebSocket the box does not accept', async () => {
    const { box } = boxWs(['Set-Cookie: x=1'], '200 OK');
    const boxPort = await listen(box);
    const hubPort = await hubWith(async () => boxPort);
    const token = mintScreenTicket('box-1', SCOPE);
    const got = await upgrade(hubPort, `/screen/${token}/websockify`, /refused/);
    expect(got).toMatch(/^HTTP\/1\.1 502/);
    expect(got).not.toMatch(/set-cookie/i);
  });

  it('closes an open viewer when its ticket reaches the absolute cap', async () => {
    const { box } = boxWs();
    const boxPort = await listen(box);
    const hubPort = await hubWith(async () => boxPort);
    const token = mintScreenTicket('box-1', SCOPE);
    useScreenTicket(token)!.created = Date.now() - SCREEN_TICKET_MAX_MS + 300;
    const started = Date.now();
    const got = await new Promise<string>((resolve, reject) => {
      const s = connect(hubPort, '127.0.0.1', () => {
        s.write(
          `GET /screen/${token}/websockify HTTP/1.1\r\nHost: h\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n`,
        );
      });
      let buf = '';
      s.on('data', (c: Buffer) => (buf += c.toString()));
      s.on('close', () => resolve(buf));
      s.on('error', reject);
    });
    expect(got).toMatch(/^HTTP\/1\.1 101/);
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it('ends the browser response when the box stops mid-body', async () => {
    const box = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/javascript', 'content-length': '1000' });
      res.write('x'.repeat(10));
      setTimeout(() => res.socket?.destroy(), 50);
    });
    const boxPort = await listen(box);
    const hubPort = await hubWith(async () => boxPort);
    const token = mintScreenTicket('box-1', SCOPE);
    const outcome = await new Promise<string>((resolve) => {
      const r = request(
        { host: '127.0.0.1', port: hubPort, path: `/screen/${token}/app.js` },
        (res) => {
          res.on('data', () => undefined);
          res.on('end', () => resolve('end'));
          res.on('error', () => resolve('error'));
          res.on('close', () => resolve(res.complete ? 'end' : 'aborted'));
        },
      );
      r.on('error', () => resolve('error'));
      r.end();
      setTimeout(() => resolve('hung'), 4_000);
    });
    expect(outcome).not.toBe('hung');
    expect(outcome).not.toBe('end');
  });

  it('leaves an Upgrade: h2c request an ordinary request', async () => {
    const hubPort = await hubWith(async () => null);
    const r = await get(hubPort, '/api/v1/boxes', {
      connection: 'Upgrade, HTTP2-Settings',
      upgrade: 'h2c',
      'http2-settings': 'AAMAAABkAAQCAAAAAAIAAAAA',
    });
    expect(r.status).toBe(200);
    expect(r.body).toBe('hub /api/v1/boxes');
  });

  it('serves it as a request on a Node that sends every upgrade to the listener', async () => {
    const hub = createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end(`hub ${req.url ?? ''}`);
    });
    installScreenUpgrade(hub, { ownsUpgrades: true, resolve: async () => null });
    // Node before 24.9 has no shouldUpgradeCallback: every upgrade reaches 'upgrade'.
    (hub as unknown as { shouldUpgradeCallback: () => boolean }).shouldUpgradeCallback = () => true;
    const hubPort = await listen(hub);
    const r = await get(hubPort, '/api/v1/boxes', {
      connection: 'Upgrade, HTTP2-Settings',
      upgrade: 'h2c',
      'http2-settings': 'AAMAAABkAAQCAAAAAAIAAAAA',
    });
    expect(r.status).toBe(200);
    expect(r.body).toBe('hub /api/v1/boxes');
  });

  it('refuses any other WebSocket in production', async () => {
    const hubPort = await hubWith(async () => null);
    expect(await upgrade(hubPort, '/_next/webpack-hmr', /\r\n\r\n/)).toMatch(/^HTTP\/1\.1 404/);
  });
});
