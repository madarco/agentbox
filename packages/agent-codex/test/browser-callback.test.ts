import type { EventEmitter } from 'node:events';
import type { ListenOptions, Socket } from 'node:net';
import { Duplex, PassThrough } from 'node:stream';
import { beforeEach, describe, expect, it, vi } from 'vitest';

interface FakeServer extends EventEmitter {
  options?: ListenOptions;
  connect: (socket: Socket) => void;
  listen: (options: ListenOptions, done: () => void) => FakeServer;
  close: ReturnType<typeof vi.fn>;
}
const fake = vi.hoisted(() => ({
  servers: [] as FakeServer[],
  bindErrors: [] as (string | undefined)[],
  docker: vi.fn(),
}));
vi.mock('execa', () => ({ execa: fake.docker }));
vi.mock('node:net', async () => {
  const { EventEmitter } = await import('node:events');
  return {
    createServer: (_options: unknown, connect: (socket: Socket) => void) => {
      const server = new EventEmitter() as FakeServer;
      server.connect = connect;
      server.listen = (options, done) => {
        server.options = options;
        const code = fake.bindErrors.shift();
        queueMicrotask(() =>
          code ? server.emit('error', Object.assign(new Error('bind failed'), { code })) : done(),
        );
        return server;
      };
      server.close = vi.fn((done: () => void) => queueMicrotask(done));
      fake.servers.push(server);
      return server;
    },
  };
});

import { startCodexCallbackForwarder } from '../src/cli/browser-callback.js';

beforeEach(() => {
  fake.servers.length = 0;
  fake.bindErrors.length = 0;
  fake.docker.mockReset();
});

describe('owned Codex callback forwarding', () => {
  it('reserves both host loopback addresses, without binding a wildcard interface', async () => {
    const forwarder = await startCodexCallbackForwarder('owned-helper', 1455, vi.fn());
    expect(fake.servers.map((server) => server.options)).toEqual([
      { host: '127.0.0.1', port: 1455, exclusive: true, ipv6Only: false },
      { host: '::1', port: 1455, exclusive: true, ipv6Only: true },
    ]);
    await forwarder.close();
    expect(fake.servers.every((server) => server.close.mock.calls.length === 1)).toBe(true);
    expect(fake.docker).not.toHaveBeenCalled();
  });

  it('releases its IPv4 reservation when an unrelated IPv6 listener owns the port', async () => {
    fake.bindErrors.push(undefined, 'EADDRINUSE');
    await expect(startCodexCallbackForwarder('owned-helper', 1455, vi.fn())).rejects.toThrow(
      'already in use',
    );
    expect(fake.servers[0]!.close).toHaveBeenCalledOnce();
    expect(fake.docker).not.toHaveBeenCalled();
  });

  it('permits a machine without IPv6, but reports unexpected later listener failure', async () => {
    fake.bindErrors.push(undefined, 'EAFNOSUPPORT');
    const failed = vi.fn();
    const forwarder = await startCodexCallbackForwarder('owned-helper', 1455, failed);
    fake.servers[0]!.emit('error', new Error('listener failed'));
    expect(failed).toHaveBeenCalledOnce();
    await forwarder.close();
  });

  it.each([false, true])(
    'uses non-PTY exec for bytes and handles stdin failure (fail=%s)',
    async (fail) => {
      let finish!: (result: { exitCode: number }) => void;
      const child = Object.assign(
        new Promise<{ exitCode: number }>((resolve) => {
          finish = resolve;
        }),
        {
          stdin: new PassThrough(),
          stdout: new PassThrough(),
          kill: vi.fn(),
        },
      );
      fake.docker.mockReturnValue(child);
      const output: Buffer[] = [];
      const input: Buffer[] = [];
      child.stdin.on('data', (chunk: Buffer) => input.push(chunk));
      const socket = new Duplex({
        read() {},
        write(chunk: Buffer, _encoding, done) {
          output.push(chunk);
          done();
        },
      }) as Socket;
      const forwarder = await startCodexCallbackForwarder('owned-helper', 1455, vi.fn());
      fake.servers[0]!.connect(socket);
      const [, args] = fake.docker.mock.calls[0]! as [string, string[]];
      expect(args.slice(0, 5)).toEqual(['exec', '-i', '--user', 'vscode', 'owned-helper']);
      expect(args).not.toContain('-t');
      expect(args).not.toContain('-it');
      expect(args.at(-1)).toBe('1455');
      if (fail) {
        child.stdin.emit('error', Object.assign(new Error('exec pipe closed'), { code: 'EPIPE' }));
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(socket.destroyed).toBe(true);
      } else {
        const request = Buffer.from(
          'GET /auth/callback?code=synthetic&state=synthetic HTTP/1.1\r\nHost: localhost\r\n\r\n',
        );
        const response = Buffer.from(
          'HTTP/1.1 302 Found\r\nLocation: /success\r\nContent-Length: 0\r\n\r\n',
        );
        socket.push(request);
        child.stdout.write(response);
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(Buffer.concat(input)).toEqual(request);
        expect(Buffer.concat(output)).toEqual(response);
      }
      finish({ exitCode: fail ? 1 : 0 });
      await forwarder.close();
      expect(socket.destroyed).toBe(true);
    },
  );
});
