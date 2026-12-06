import { createServer, connect, type Server } from 'node:net';
import { request } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { openCallbackForward, requestPath, type CallbackForward } from '../src/link-forward.js';

// The "box" is a plain local HTTP-ish server on another port: the dial opens a
// socket to it, exactly the stream `docker exec -i`/`ssh -W` would hand back.
function boxServer(): Promise<{ server: Server; port: number; hits: string[] }> {
  const hits: string[] = [];
  const server = createServer((sock) => {
    sock.once('data', (b: Buffer) => {
      hits.push(requestPath(b) ?? '?');
      sock.end('HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok');
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({ server, port: typeof addr === 'object' && addr ? addr.port : 0, hits });
    });
  });
}

function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const s = createServer();
    s.listen(0, '127.0.0.1', () => {
      const addr = s.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      s.close(() => resolve(port));
    });
  });
}

function get(port: number, path: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path, agent: false }, (res) => {
      let body = '';
      res.on('data', (c: Buffer) => (body += c.toString()));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

const cleanup: (() => void)[] = [];
afterEach(() => {
  while (cleanup.length) cleanup.pop()!();
});

describe('requestPath', () => {
  it('reads the target of the request line without the query', () => {
    expect(requestPath(Buffer.from('GET /callback?code=1 HTTP/1.1\r\nHost: x\r\n\r\n'))).toBe(
      '/callback',
    );
    expect(requestPath(Buffer.from('garbage'))).toBeNull();
  });
});

describe('openCallbackForward', () => {
  it('carries a request into the box and closes after the callback', async () => {
    const box = await boxServer();
    cleanup.push(() => box.server.close());
    const port = await freePort();
    const res = await openCallbackForward({
      port,
      path: '/callback',
      lingerMs: 50,
      dial: () =>
        new Promise((resolve, reject) => {
          const s = connect({ port: box.port, host: '127.0.0.1' }, () => resolve(s));
          s.once('error', reject);
        }),
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const fwd: CallbackForward = res.forward;
    cleanup.push(() => fwd.close());

    expect(await get(port, '/favicon.ico')).toEqual({ status: 200, body: 'ok' });
    expect(await get(port, '/callback?code=abc')).toEqual({ status: 200, body: 'ok' });
    expect(box.hits).toEqual(['/favicon.ico', '/callback']);
    await fwd.closed;
    await expect(get(port, '/callback')).rejects.toThrow();
  });

  it('refuses a port something already listens on', async () => {
    const box = await boxServer();
    cleanup.push(() => box.server.close());
    const res = await openCallbackForward({
      port: box.port,
      path: '/callback',
      dial: () => Promise.reject(new Error('unused')),
    });
    expect(res).toMatchObject({ ok: false, reason: 'port-in-use' });
  });

  it('answers 502 when the box cannot be reached', async () => {
    const port = await freePort();
    const res = await openCallbackForward({
      port,
      path: '/callback',
      dial: () => Promise.reject(new Error('box is stopped')),
    });
    if (!res.ok) throw new Error(res.message);
    cleanup.push(() => res.forward.close());
    expect((await get(port, '/callback')).status).toBe(502);
  });
});
