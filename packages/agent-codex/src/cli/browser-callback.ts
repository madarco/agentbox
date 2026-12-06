import { createServer, type Server, type Socket } from 'node:net';
import { execa, type ResultPromise } from 'execa';

// Docker port publishing cannot reach a server bound to the helper's loopback.
const CALLBACK_BRIDGE = `
const socket = require('node:net').connect({ host: '127.0.0.1', port: Number(process.argv[1]), allowHalfOpen: true });
socket.setTimeout(60000, () => socket.destroy());
socket.on('connect', () => { process.stdin.pipe(socket); socket.pipe(process.stdout); });
socket.on('error', () => { process.exitCode = 1; process.stdout.end(); });
socket.on('close', () => process.stdin.destroy());
process.stdin.on('error', () => socket.destroy());
process.stdout.on('error', () => socket.destroy());
`;

export interface CodexCallbackForwarder {
  close(): Promise<void>;
}

/** Own both loopback addresses so a localhost callback cannot hit another listener. */
export async function startCodexCallbackForwarder(
  container: string,
  port: number,
  onError: () => void,
): Promise<CodexCallbackForwarder> {
  const servers: Server[] = [];
  const sockets = new Set<Socket>();
  const children = new Set<ResultPromise>();
  let closing = false;

  const terminateConnections = (): void => {
    for (const socket of sockets) socket.destroy();
    for (const child of children) child.kill();
  };

  const close = async (): Promise<void> => {
    closing = true;
    // Let the browser receive /success before removing the native login helper.
    const drainTimer = setTimeout(terminateConnections, 2_000);
    try {
      await Promise.all(
        servers.map((server) => new Promise<void>((resolve) => server.close(() => resolve()))),
      );
    } finally {
      clearTimeout(drainTimer);
      terminateConnections();
    }
  };

  const connect = (socket: Socket): void => {
    if (closing || sockets.size >= 8) {
      socket.destroy();
      return;
    }
    sockets.add(socket);
    const child = execa(
      'docker',
      ['exec', '-i', '--user', 'vscode', container, 'node', '-e', CALLBACK_BRIDGE, String(port)],
      {
        stdin: 'pipe',
        stdout: 'pipe',
        stderr: 'ignore',
        buffer: false,
        reject: false,
      },
    );
    children.add(child);
    socket.pipe(child.stdin!);
    child.stdout!.pipe(socket);
    child.stdin!.on('error', () => socket.destroy());
    child.stdout!.on('error', () => socket.destroy());
    socket.on('error', () => child.kill());
    socket.once('close', () => {
      sockets.delete(socket);
      child.kill();
    });
    void child
      .then((result) => {
        if (result.exitCode !== 0) socket.destroy();
      })
      .catch(() => socket.destroy())
      .finally(() => children.delete(child));
  };

  try {
    for (const host of ['127.0.0.1', '::1']) {
      const server = createServer({ allowHalfOpen: true }, connect);
      try {
        await new Promise<void>((resolve, reject) => {
          server.once('error', reject);
          server.listen({ host, port, exclusive: true, ipv6Only: host === '::1' }, () => {
            server.removeListener('error', reject);
            resolve();
          });
        });
        server.on('error', onError);
        servers.push(server);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (host === '::1' && (code === 'EAFNOSUPPORT' || code === 'EADDRNOTAVAIL')) continue;
        throw new Error(
          code === 'EADDRINUSE'
            ? `Codex browser callback port ${String(port)} is already in use; leave the other process running and retry after its sign-in completes.`
            : 'Could not open the Codex browser callback on local loopback.',
        );
      }
    }
    return { close };
  } catch (error) {
    await close();
    throw error;
  }
}
